// Port of ~/.claude/hooks/jj-discipline-guard.sh; same rules, order and BLOCKED text. Parity is tested by
// running the bash suite through client.mjs (parity-suites.test.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { buildSegments, shlexSplit } from '../lib/segment-split.mjs';

const S = '[ \\t\\n\\v\\f\\r]'; // [[:space:]]
const N = '[^ \\t\\n\\v\\f\\r]'; // [^[:space:]]
const re = (src) => new RegExp(src);
const JJ_MUTATING_RE = re(`^jj${S}+(describe|commit|new|edit|squash|split|rebase|abandon|restore|(bookmark${S}+(set|move|create|delete))|(git${S}+push)|(workspace${S}+(add|forget))|(op${S}+(restore|undo))|duplicate|backout|resolve)(${S}|$)`);
const GIT_MUTATING_RE = re(`^git${S}+(commit|push|reset|rebase|checkout|switch|merge|cherry-pick|am|stash|tag|clean|restore)(${S}|$)`);
const GH_MUTATING_RE = re(`^gh${S}+pr${S}+(create|merge|close|edit|comment|review)(${S}|$)`);
const GIT_BRANCH_RE = re(`^git${S}+branch${S}`);
const GIT_BRANCH_FLAG_RE = re(`(^|${S})(-[dDm]|--delete|--move)(${S}|$)`);
const R_FLAG_RE = re(`^jj${S}+(-R|--repository)${S}`);
const R_PATH_RE = re(`^jj${S}+(-R|--repository)${S}+(${N}+)`);
const CHECKOUT_VERB_RE = re(`(^|${S})(new|edit|describe|squash|commit|abandon|restore)(${S}|$)`);
const WS_ADD_RE = re(`^jj${S}+workspace${S}+add(${S}|$)`);
const SQUASH_RE = re(`^jj${S}+squash(${S}|$)`);
const SQUASH_ARG_RE = re(`(^|${S})(--from|--into|--to|-r|--revision|-i|--interactive)(${S}|=|$)`);
const SPLIT_RE = re(`^jj${S}+split(${S}|$)`);
const MSG_FLAG_RE = re(`(^|${S})(-m|--message)(${S}|=|$)`);
const EDITOR_PREFIX_RE = re(`(^|${S})(JJ_EDITOR|EDITOR)=`);
const PY_BLANK_RE = /^[\s\x1c-\x1f\x85]*$/; // python str.strip() == ''

const MSG = {
  body: "BLOCKED: Commit messages need a body: title, blank line, then why/impact/trade-offs. A single -m with no blank-line-separated second paragraph isn't enough — use multiple -m flags (jj joins them with a blank line) or a single -m whose text has a real body paragraph.",
  rootFlag: "BLOCKED: jj -R <path> does not scope which workspace's checkout new/edit/describe/squash/commit/abandon/restore mutate — it only sets the repo root for the CLI invocation. cd into the target workspace instead of using -R for a checkout-mutating command. (Read-only commands and 'jj -R x rebase' are fine with -R.)",
  wsAdd: "BLOCKED: jj workspace add from inside a running session is invisible to whatever tracks workspace leases and may get reaped. Use your workspace helper instead (one that registers the workspace with the lease tracker).",
  squash: "BLOCKED: bare 'jj squash' squashes @ into its parent regardless of which files you meant to move, and silently merges the two commit descriptions. Use 'jj squash --from X --into Y' or 'jj squash -r X' instead.",
  split: "BLOCKED: 'jj split <files>' alone still opens $EDITOR (nano) for the commit message and fails non-interactively. Use 'jj split <files> -m \"<message>\"', or 'JJ_EDITOR=true jj split <files>' followed by 'jj describe -r @- -m \"<message>\"' if the message isn't known yet.",
};

// jq -r '.x // empty': null/false/missing -> ''.
const jq = (v) => (v === undefined || v === null || v === false ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

// Rule 6 (runs on the raw command, not segments: build_segments flattens newlines).
function rule6Blocks(cmd) {
  let toks;
  try { toks = shlexSplit(cmd); } catch { return false; }
  const n = toks.length;
  let i = 0;
  while (i < n) {
    if (toks[i] === 'jj' && i + 1 < n && (toks[i + 1] === 'describe' || toks[i + 1] === 'commit')) {
      let j = i + 2;
      const messages = [];
      let hasHelp = false;
      while (j < n) {
        const t = toks[j];
        if (t === '--help' || t === '-h') { hasHelp = true; j++; continue; }
        if (t === '-m' || t === '--message') {
          if (j + 1 < n) { messages.push(toks[j + 1]); j += 2; continue; }
          j++;
          continue;
        }
        if (t === '&&' || t === '||' || t === ';' || t === '|') break;
        j++;
      }
      if (!hasHelp && messages.length) {
        const bodyOk = messages.length >= 2 || messages[0].split('\n\n').filter((p) => !PY_BLANK_RE.test(p)).length >= 2;
        if (!bodyOk) return true;
      }
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

// `realpath -m`: resolve symlinks in the existing prefix, normalise the rest lexically.
export function realpathM(p, base) {
  let parts = (p.startsWith('/') ? p : `${path.resolve(base)}/${p}`).split('/');
  let resolved = '/';
  let links = 0;
  while (parts.length) {
    const comp = parts.shift();
    if (comp === '' || comp === '.') continue;
    if (comp === '..') { resolved = path.dirname(resolved); continue; }
    const cand = path.join(resolved, comp);
    let st = null;
    try { st = fs.lstatSync(cand); } catch { /* nonexistent: stay lexical */ }
    if (st?.isSymbolicLink()) {
      if (++links > 40) return cand;
      const target = fs.readlinkSync(cand);
      if (target.startsWith('/')) resolved = '/';
      parts = target.split('/').concat(parts);
      continue;
    }
    resolved = cand;
  }
  return resolved;
}

// Nearest ancestor holding .jj, from the logical (cd; pwd) form of dir; '' if none.
function findWorkspaceRoot(dir) {
  let d;
  try {
    d = path.resolve(dir);
    if (!fs.statSync(d).isDirectory()) return '';
  } catch { return ''; }
  while (d !== '/') {
    try { if (fs.statSync(path.join(d, '.jj')).isDirectory()) return d; } catch { /* none here */ }
    d = path.dirname(d);
  }
  return '';
}

export default {
  name: 'jj-discipline-guard',
  tools: ['Bash', 'Monitor'],
  check(event, ctx = {}) {
    const cmd = jq(event?.tool_input?.command);
    if (!cmd) return null;
    const sessionId = jq(event.session_id);
    const agentId = jq(event.agent_id);
    const jjCwd = jq(event.cwd) || process.cwd();
    const segments = buildSegments(cmd);

    if (rule6Blocks(cmd)) return { reason: MSG.body };

    const workspaceRoot = findWorkspaceRoot(jjCwd);

    for (const { raw, stripped: seg } of segments) {
      if (!seg) continue;

      // Rule 1: subagent VCS ops (nonce-gated); an allow skips the other rules for this segment.
      if (agentId) {
        const branchMutating = GIT_BRANCH_RE.test(seg) && GIT_BRANCH_FLAG_RE.test(seg);
        if (JJ_MUTATING_RE.test(seg) || GIT_MUTATING_RE.test(seg) || GH_MUTATING_RE.test(seg) || branchMutating) {
          const g = ctx.nonceStore.gate({ cmd, sessionId, reason: 'subagent VCS operation', sessionName: ctx.sessionName ?? '', guard: 'jj-discipline-guard' });
          if (!g.allow) return { reason: g.message };
          continue;
        }
      }

      // Rule 2: jj -R <path> + checkout-mutating verb, unless <path> is the workspace root.
      if (R_FLAG_RE.test(seg)) {
        const rflagPath = R_PATH_RE.exec(seg)?.[2] ?? '';
        if (CHECKOUT_VERB_RE.test(seg)) {
          const targetReal = rflagPath ? realpathM(rflagPath, jjCwd) : '';
          if (!workspaceRoot || targetReal !== workspaceRoot) return { reason: MSG.rootFlag };
        }
      }

      // Rule 3: jj workspace add inside a running session.
      if (WS_ADD_RE.test(seg) && ctx.sessionName) return { reason: MSG.wsAdd };

      // Rule 4: bare jj squash.
      if (SQUASH_RE.test(seg) && !SQUASH_ARG_RE.test(seg)) return { reason: MSG.squash };

      // Rule 5: jj split without -m and without an editor prefix.
      if (SPLIT_RE.test(seg) && !MSG_FLAG_RE.test(seg) && !EDITOR_PREFIX_RE.test(raw)) return { reason: MSG.split };

      // Rules 7/8 (conflict markers, landed rewrite) stay in scripts/hooks/jj-discipline-guard.sh (guard daemon Step 9a: guarddaemon cannot read 0600 jj repo files).
    }
    return null;
  },
};
