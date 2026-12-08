import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Port of build_segments in ~/.claude/hooks/lib/segment-split.sh (its embedded python); quirks kept on purpose.

const SHELL_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash']);
const MAX_DEPTH = 3;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Python str.isspace() set (differs from JS \s / trim()).
const PY_SPACE = new Set(['\t', '\n', '\v', '\f', '\r', '\x1c', '\x1d', '\x1e', '\x1f', ' ', '\x85', '\xa0', ' ', ' ', ' ', ' ', ' ', '　',
  ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i))]);

function pyStrip(s) {
  let a = 0, b = s.length;
  while (a < b && PY_SPACE.has(s[a])) a++;
  while (b > a && PY_SPACE.has(s[b - 1])) b--;
  return s.slice(a, b);
}

function pySplitWs(s) {
  const out = [];
  let cur = '';
  for (const c of s) {
    if (PY_SPACE.has(c)) { if (cur) { out.push(cur); cur = ''; } } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

// Quote-aware split on 2-char ops (checked first) then 1-char ops.
function splitOps(text, ops2, ops1) {
  const segments = [];
  const opsBefore = ['']; // opsBefore[k] = operator that precedes segments[k]
  let current = '';
  let i = 0;
  const n = text.length;
  let inSingle = false, inDouble = false;
  while (i < n) {
    const c = text[i];
    if (inSingle) {
      current += c;
      if (c === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (c === '\\' && i + 1 < n && '\\"$`'.includes(text[i + 1])) {
        current += c + text[i + 1];
        i += 2;
        continue;
      }
      current += c;
      if (c === '"') inDouble = false;
      i++;
      continue;
    }
    if (c === "'") { inSingle = true; current += c; i++; continue; }
    if (c === '"') { inDouble = true; current += c; i++; continue; }
    if (c === '\\' && i + 1 < n) {
      current += c + text[i + 1];
      i += 2;
      continue;
    }
    let matched = false;
    for (const op of ops2) {
      if (text.slice(i, i + op.length) === op) {
        segments.push(current);
        opsBefore.push(op);
        current = '';
        i += op.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (ops1.includes(c)) { segments.push(current); opsBefore.push(c); current = ''; i++; continue; }
    current += c;
    i++;
  }
  segments.push(current);
  segments.opsBefore = opsBefore;
  return segments;
}

const splitChains = (text) => splitOps(text, ['&&', '||'], [';', '\n']);
const splitPipeline = (text) => splitOps(text, [], ['|']).map(pyStrip);

// Effective directory after `cd X` / `pushd X` (null when not statically known: `cd`, `cd -`, `$VAR`, `$(..)`).
function cdTarget(t, cwd) {
  if (t[0] !== 'cd' && t[0] !== 'pushd') return null;
  let rest = t.slice(1);
  while (rest.length && (rest[0] === '--' || /^-[LPe@]+$/.test(rest[0]))) rest = rest.slice(1);
  if (!rest.length || rest[0] === '-' || /[$`*?]/.test(rest[0])) return null;
  let target = rest[0];
  if (target === '~' || target.startsWith('~/')) target = path.join(process.env.HOME || '/', target.slice(1));
  else if (target.startsWith('~')) return null;
  return path.resolve(cwd, target);
}

// shlex.split(posix=True, comments off); throws on unbalanced quote / trailing escape.
export function shlexSplit(s) {
  const WS = ' \t\r\n';
  const tokens = [];
  let i = 0;
  const n = s.length;
  for (;;) {
    let state = ' ', escapedstate = ' ', token = '', quoted = false;
    for (;;) {
      const eof = i >= n;
      const ch = eof ? '' : s[i++];
      if (state === ' ') {
        if (eof) break;
        if (WS.includes(ch)) { if (token || quoted) break; continue; }
        if (ch === '\\') { escapedstate = 'a'; state = ch; }
        else if (ch === "'" || ch === '"') state = ch;
        else { token += ch; state = 'a'; }
      } else if (state === "'" || state === '"') {
        quoted = true;
        if (eof) throw new Error('No closing quotation');
        if (ch === state) state = 'a';
        else if (ch === '\\' && state === '"') { escapedstate = state; state = ch; }
        else token += ch;
      } else if (state === '\\') {
        if (eof) throw new Error('No escaped character');
        if ((escapedstate === "'" || escapedstate === '"') && ch !== state && ch !== escapedstate) token += state;
        token += ch;
        state = escapedstate;
      } else { // 'a'
        if (eof) break;
        if (WS.includes(ch)) { state = ' '; if (token || quoted) break; continue; }
        if (ch === "'" || ch === '"') state = ch;
        else if (ch === '\\') { escapedstate = 'a'; state = ch; }
        else token += ch;
      }
    }
    if (!token && !quoted) return tokens; // EOF with nothing pending
    tokens.push(token);
  }
}

function tokenize(seg) {
  try { return shlexSplit(seg); } catch { return pySplitWs(seg); }
}

function stripEnvPrefix(tokens) {
  let i = 0;
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i])) i++;
  return tokens.slice(i);
}

function dropLeadingFlags(tokens, valueFlags = []) {
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) i += valueFlags.includes(tokens[i]) ? 2 : 1;
  return tokens.slice(i);
}

const HEREDOC_RE = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/;

// Drop heredoc bodies (data) unless the opener feeds a shell runner/eval/source.
function stripHeredocBodies(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    out.push(line);
    i++;
    const m = HEREDOC_RE.exec(line);
    if (!m || line.includes('<<<')) continue;
    if (tokenize(line).some((t) => SHELL_RUNNERS.has(t) || t === 'eval' || t === 'source' || t === '.')) continue;
    const [, dash, , tag] = m;
    while (i < lines.length) {
      const end = dash ? pyStrip(lines[i]) : lines[i];
      i++;
      if (end === tag) break;
    }
  }
  return out.join('\n');
}

const MAX_SCRIPT_BYTES = 262144;
// Sanctioned deploy scripts police themselves (allowlisted by name in prod-safety-guard); never expanded.
const SANCTIONED_SCRIPT_RE = /(^|\/)scripts\/(deploy-[A-Za-z0-9_-]+|promote-app|rollback-app|upgrade-app)\.sh$/;

// Text of a shell script FILE this stage runs (bash f, source f, . f, ./f), else null. Records its digest.
function scriptBody(t, { cwd, digests }) {
  const head = t[0];
  let p = null;
  const runner = SHELL_RUNNERS.has(head);
  const sourced = head === 'source' || head === '.';
  if (runner && !t.includes('-c')) {
    // -n / -o noexec only parse the script (bash -n is a syntax check); nothing in its body runs.
    for (let i = 1; i < t.length && t[i].startsWith('-'); i++) {
      if (/^-[A-Za-z]*n[A-Za-z]*$/.test(t[i]) || (t[i] === '-o' && t[i + 1] === 'noexec')) return null;
    }
    const rest = dropLeadingFlags(t.slice(1), ['-o', '-O', '--rcfile', '--init-file']);
    p = rest.length ? rest[0] : null;
  } else if (sourced) p = t.length > 1 ? t[1] : null;
  else if (head.includes('/')) p = head;
  if (!p || SANCTIONED_SCRIPT_RE.test(p)) return null;
  try {
    const abs = path.resolve(cwd, p);
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) return null;
    const raw = fs.readFileSync(abs);
    const text = raw.toString('utf8');
    if (!runner && !sourced && !text.startsWith('#!')) return null;
    if (text.startsWith('#!') && !text.split('\n', 1)[0].includes('sh')) return null;
    digests.set(p, crypto.createHash('sha256').update(raw).digest('hex'));
    return stripHeredocBodies(text.replaceAll('\\\n', ' '));
  } catch { return null; }
}

// Digest lines for the nonce hash, byte-compatible with the bash hook's SCRIPT_DIGEST.
export const scriptDigestText = (digests) => [...digests.keys()].sort().map((k) => `${k}:${digests.get(k)}`).join('\n');

// scripts: { cwd, digests: Map } opts in to reading script files (prod-safety-guard only).
// A segment gets a `cwd` property only when a preceding `cd`/`pushd` (joined by && or ;, not in a pipeline) moved it
// away from opts.cwd (default process.cwd()); callers use `seg.cwd ?? theirCwd`.
export function buildSegments(cmd, { splitPipes = true, scripts = null, cwd: startCwd = process.cwd() } = {}) {
  const effective = [];
  const add = (raw, stripped, moved) => {
    raw = pyStrip(raw);
    stripped = pyStrip(stripped);
    if (stripped) effective.push(moved === undefined ? { raw, stripped } : { raw, stripped, cwd: moved });
  };

  // st = { cwd, moved }: directory in force for this text; moved is set once a cd changed it.
  function expand(text, depth, st = { cwd: startCwd, moved: undefined }) {
    const chains = splitChains(text);
    for (let ci = 0; ci < chains.length; ci++) {
      const chain = chains[ci];
      const joinOp = chains.opsBefore[ci];
      const stages = splitPipes ? splitPipeline(chain) : [chain];
      const n = stages.length;
      stages.forEach((stage, idx) => {
        if (!pyStrip(stage)) return;
        const toks = tokenize(stage);
        const t = stripEnvPrefix(toks);
        if (!t.length) return;
        const head = t[0];
        const segCwd = st.moved; // cwd for this stage: a cd takes effect for the NEXT chain item
        const sub = () => ({ cwd: st.cwd, moved: st.moved });

        // true => handled (python `continue`), false => fall through to the plain-command path
        const wrapper = () => {
          if (depth >= MAX_DEPTH) return false;
          const rec = (rest) => { expand(rest.join(' '), depth + 1, sub()); return true; };
          if (SHELL_RUNNERS.has(head) && t.includes('-c')) {
            const ci = t.indexOf('-c');
            if (ci + 1 < t.length) { expand(t[ci + 1], depth + 1, sub()); return true; }
          }
          if (head === 'eval' || head === 'exec') {
            const payload = t.slice(1).join(' ');
            if (payload) expand(payload, depth + 1, sub());
            return true;
          }
          if (head === 'su' && t.includes('-c')) {
            const ci = t.indexOf('-c');
            if (ci + 1 < t.length) expand(t[ci + 1], depth + 1, sub());
            return true;
          }
          if (head === 'sudo') {
            const rest = dropLeadingFlags(t.slice(1), ['-u', '-g', '-p']);
            if (rest.length) return rec(rest);
          }
          if (head === 'nohup') {
            const rest = t.slice(1);
            if (rest.length) return rec(rest);
          }
          if (head === 'timeout') {
            let rest = dropLeadingFlags(t.slice(1), ['-s', '--signal', '-k', '--kill-after']);
            if (rest.length) rest = rest.slice(1);
            if (rest.length) return rec(rest);
          }
          if (head === 'nice' || head === 'ionice') {
            const rest = dropLeadingFlags(t.slice(1), ['-n', '-c', '--adjustment', '--class']);
            if (rest.length) return rec(rest);
          }
          if (head === 'flock') {
            let rest = dropLeadingFlags(t.slice(1), ['-w', '--timeout']);
            if (rest.length) rest = rest.slice(1);
            if (rest.length) return rec(rest);
          }
          if (head === 'env') {
            let rest = stripEnvPrefix(t.slice(1));
            rest = dropLeadingFlags(rest, ['-u']);
            if (rest.length) return rec(rest);
          }
          if (head === 'xargs') {
            const rest = dropLeadingFlags(t.slice(1), ['-n', '-I', '-P', '-d', '-E']);
            if (rest.length) return rec(rest);
          }
          if (head === 'script') {
            let payload = null;
            for (let j = 0; j < t.length; j++) {
              const tk = t[j];
              if (tk.startsWith('-') && !tk.startsWith('--') && tk.includes('c') && j + 1 < t.length) { payload = t[j + 1]; break; }
            }
            if (payload) { expand(payload, depth + 1, sub()); return true; }
          }
          if (scripts) {
            const body = scriptBody(t, scripts);
            if (body !== null) { expand(body, depth + 1, sub()); return true; }
          }
          return false;
        };
        if (wrapper()) return;

        add(stage, t.join(' '), segCwd);

        // cd/pushd moves the shell only when it is a plain chain item joined by && or ; (not a pipeline subshell, not after ||)
        if (n === 1 && joinOp !== '||') {
          const next = cdTarget(t, st.cwd);
          if (next) { st.cwd = next; st.moved = next; }
        }

        // `echo "<literal>" | bash`: recurse into the echoed text.
        if (depth < MAX_DEPTH && idx === n - 2) {
          const next = stripEnvPrefix(tokenize(stages[idx + 1]));
          if (next.length && SHELL_RUNNERS.has(next[0]) && !next.includes('-c') && (head === 'echo' || head === 'printf')) {
            const literal = t.slice(1).join(' ');
            if (literal) expand(literal, depth + 1, sub());
          }
        }
      });
    }
  }

  expand(stripHeredocBodies(cmd ?? ''), 0);
  return effective.map(({ raw, stripped, cwd }) => (cwd === undefined
    ? { raw: raw.replaceAll('\n', ' '), stripped: stripped.replaceAll('\n', ' ') }
    : { raw: raw.replaceAll('\n', ' '), stripped: stripped.replaceAll('\n', ' '), cwd }));
}
