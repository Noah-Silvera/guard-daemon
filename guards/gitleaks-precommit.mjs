// Port of scripts/hooks/gitleaks-precommit.sh: block a `jj describe|commit|squash` whose change introduces a new
// secret, by running <repo>/scripts/scan-secrets.sh --diff [--rev R] in the JJ workspace the command runs in
// (nearest .jj dir above event.cwd, else the root repo). Subcommand detection is token-aware: its own quote-aware
// split on && || ; | (no wrapper unwrapping, unlike lib/segment-split), then shlex per segment, so words inside a
// curl body or `--help` don't match. The scan is the only subprocess and only runs on a match; it is spawned
// async with a 30s cap so a slow scan never stalls the resident daemon. A nested repo without its own scanner
// uses the root repo's, with SCAN_REPO pointing at the nested repo. A timeout allows with a loud warning (and a
// subprocess-failure line); scan exit 1 denies; 126/127 or no scanner at all denies as "scanner unavailable";
// any other non-zero status (scan-secrets.sh exit 2: no diff to scan) denies and is logged through ctx.logFailure (#3529). Result shape: permissionOutput (see server.mjs /run).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { shlexSplit } from '../lib/segment-split.mjs';
import { splitSegments } from '../lib/py-segments.mjs';

// Fallback scanner when the repo has no scripts/scan-secrets.sh (RULE_TOOLKIT_SCAN_SCRIPT); none by default.
const ROOT_SCANNER = process.env.RULE_TOOLKIT_SCAN_SCRIPT || '';
const SCAN_TIMEOUT_MS = 30000;
const isExecutable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };

// -> null (no finalizing jj subcommand) or { rev } ('' when no -r/--revision given; the last one wins).
export function detect(cmd) {
  let hit = null;
  for (const seg of splitSegments(cmd)) {
    let tokens;
    try { tokens = shlexSplit(seg); } catch { tokens = seg.split(/\s+/).filter(Boolean); }
    if (tokens.length < 2 || tokens[0] !== 'jj' || !['describe', 'commit', 'squash'].includes(tokens[1])) continue;
    const args = tokens.slice(2);
    if (args.includes('--help') || args.includes('-h')) continue;
    hit = { rev: hit?.rev ?? '' };
    for (let i = 0; i < args.length;) {
      const t = args[i];
      if ((t === '-r' || t === '--revision') && i + 1 < args.length) { hit.rev = args[i + 1]; i += 2; continue; }
      if (t.startsWith('-r=') || t.startsWith('--revision=')) { hit.rev = t.slice(t.indexOf('=') + 1); i++; continue; }
      i++;
    }
  }
  return hit;
}

function findRepo(cwd) {
  for (let d = cwd; d && d !== '/'; d = path.dirname(d)) {
    try { if (fs.statSync(path.join(d, '.jj')).isDirectory()) return d; } catch { /* keep walking */ }
  }
  return cwd;
}

// Runs the scan with stdout+stderr merged in arrival order; resolves { status, out, timedOut }.
function runScan(scanner, repo, args, extraEnv) {
  return new Promise((resolve) => {
    // A scan must never prompt or touch the network (see the gh-auth-hang note in the old hook).
    const env = { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_ASKPASS: '/bin/true', GCM_INTERACTIVE: 'never', SCAN_REPO: repo };
    const c = spawn(scanner, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', timedOut = false, done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ out: out.replace(/\n+$/, ''), timedOut, ...r }); };
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-c.pid, 'SIGKILL'); } catch { /* already gone */ } }, SCAN_TIMEOUT_MS);
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', (err) => finish({ status: 127, out: String(err.message) })); // not runnable: the old `timeout 30s` exit 126/127, which allowed
    c.on('close', (status) => finish({ status }));
  });
}

export default {
  name: 'gitleaks-precommit',
  shadowOnly: true, // stays a command hook (owner decision 2026-10-23); dropped from the enforce set
  tools: ['Bash'],
  defaultTool: 'Bash',
  permissionOutput: true,
  async check(event, ctx = {}) {
    const cmd = event?.tool_input?.command;
    if (typeof cmd !== 'string' || !cmd) return null;
    if (!cmd.includes('jj')) return null; // cheap prefilter: the old settings entry only fired on Bash(*jj *)
    const hit = detect(cmd);
    if (!hit) return null;
    const repo = findRepo(typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd());
    let scanner = path.join(repo, 'scripts/scan-secrets.sh');
    if (!isExecutable(scanner)) scanner = ctx.testEnv?.GITLEAKS_FALLBACK_SCANNER || ROOT_SCANNER;
    const unavailable = () => ({ reason: `SECRET SCAN BLOCKED this commit: secret scanner unavailable (${scanner}). A guard that cannot run must not let a commit through. Restore the scanner, then retry.` });
    if (!isExecutable(scanner)) return unavailable();
    const r = await runScan(scanner, repo, hit.rev ? ['--diff', '--rev', hit.rev] : ['--diff'], ctx.testEnv);
    if (r.status === 126 || r.status === 127) return unavailable();
    if (r.timedOut || r.status === 124) {
      ctx.logFailure?.('gitleaks-precommit', { status: 124, out: 'scan timed out after 30s' });
      return { context: 'SECRET SCAN TIMED OUT after 30s (did not block the commit). This is abnormal for a local diff scan and may indicate a hung scanner subprocess; please look at it.' };
    }
    if (r.status === 1) {
      return { reason: `SECRET SCAN BLOCKED this commit. The current change introduces what looks like a credential:\n\n${r.out}\n\nMove real secrets to a gitignored *.secrets.env and reference via env, then retry. If this is a false positive, add it to ${repo}/.gitleaks.toml allowlist.` };
    }
    if (r.status !== 0) {
      ctx.logFailure?.('gitleaks-precommit', { status: r.status, out: Array.from(r.out).slice(0, 300).join('') });
      return { reason: `SECRET SCAN BLOCKED this commit: the scanner could not scan the change (exit ${r.status}):\n\n${r.out}\n\nFix the error above (e.g. jj workspace update-stale for a stale working copy), then retry.` };
    }
    return null;
  },
};
