#!/usr/bin/env -S /usr/bin/node
// Parity client: `client.mjs <guard> < event.json` prints the same stdout/stderr and exits with
// the same code as the old command guard, by asking the daemon. Fails closed (exit 2) when the
// daemon is unreachable or answers non-2xx, like the http hook's onFailure:"block".
import fs from 'node:fs';

const guard = process.argv[2];
const base = process.env.GUARD_DAEMON_URL || 'http://127.0.0.1:4390';
const fail = (msg) => { process.stderr.write(`guard-daemon client: ${msg} (fail-closed)\n`); process.exit(2); };

if (!guard) fail('usage: client.mjs <guard> < event.json');
const input = fs.readFileSync(0, 'utf8');
// Same context the http hook gets from its headers; the nonce-dir header only works on a test daemon.
const headers = { 'content-type': 'application/json' };
if (process.env.CLAUDE_SESSION_NAME) headers['x-claude-session-name'] = process.env.CLAUDE_SESSION_NAME;
if (process.env.OVERRIDE_NONCE_DIR) headers['x-override-nonce-dir'] = process.env.OVERRIDE_NONCE_DIR;
if (process.env.CLAUDE_BASH_FILE_READ_GUARD) headers['x-claude-bash-file-read-guard'] = process.env.CLAUDE_BASH_FILE_READ_GUARD;
if (process.env.CLAUDE_CODE_ENTRYPOINT) headers['x-claude-code-entrypoint'] = process.env.CLAUDE_CODE_ENTRYPOINT;
// The real hook event always carries cwd; the old suites pipe payloads without one and rely on $PWD.
if (process.env.TEST_LOCK_RUN) headers['x-test-lock-run'] = process.env.TEST_LOCK_RUN;
// Env the gitleaks-precommit / targeted-tests-nudge suites set for their hook; only a test daemon honours it.
const testEnv = Object.fromEntries(['STUB_EXIT', 'TARGETED_NUDGE_ROOT', 'TARGETED_NUDGE_SELECTOR', 'TARGETED_NUDGE_SHADOW_TIMEOUT', 'SHADOW_OUT', 'FAKE_SLEEP', 'FAKE_RC', 'CANONICAL_APP_GUARD_ROOT', 'CANONICAL_APP_GUARD_APPS_YAML', 'CANONICAL_APP_GUARD_JJ', 'GITLEAKS_FALLBACK_SCANNER', 'FB_LOG', 'NETFIX', 'NETFIX_CONFIG_FAIL', 'NETFIX_INSPECT_FAIL']
  .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
// prod-safety-guard suite stubs docker via PATH; the in-process daemon needs that PATH to run its docker calls.
if (process.env.NETFIX) testEnv.GUARD_TEST_PATH = process.env.PATH;
if (Object.keys(testEnv).length) headers['x-test-env'] = JSON.stringify(testEnv);
if (process.env.TEST_LOCK_DIR) headers['x-test-lock-dir'] = process.env.TEST_LOCK_DIR;
let body = input;
try {
  const ev = JSON.parse(input);
  if (ev && typeof ev === 'object' && !Array.isArray(ev) && ev.cwd === undefined) body = JSON.stringify({ ...ev, cwd: process.cwd() });
} catch { /* the daemon answers 400 */ }
let res;
try {
  res = await fetch(`${base}/run/${guard}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
} catch (e) {
  fail(`daemon unreachable at ${base}: ${e.cause?.code || e.message}`);
}
if (!res.ok) fail(`daemon answered HTTP ${res.status}`);
const { exit, stdout, stderr } = await res.json();
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exit;
