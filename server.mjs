#!/usr/bin/env -S /usr/bin/node
// Resident guard daemon (card L1). Loopback-only HTTP server that runs every registered guard
// in-process for a hook event. Contract (hook-cost.md "Step 0"): a block is HTTP 200 + a
// PreToolUse deny object; anything wrong with the daemon itself is a non-2xx so the hook's
// onFailure:"block" closes it. Modes: "enforce" returns the deny; "shadow" always answers {}
// (the old command hooks stay authoritative) and records each verdict for shadow-compare.mjs.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guards as defaultGuards } from './guards/index.mjs';
import { createNonceStore } from './lib/override-nonce.mjs';
import { installedTreeHash } from './lib/tree-hash.mjs';

export const VERSION = '0.1.0';
// RULE_TOOLKIT_STATE_DIR (standalone plugin mode) moves every daemon state path under one root; unset keeps the host defaults.
const TOOLKIT_STATE = process.env.RULE_TOOLKIT_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'rule-toolkit');
const HOOKS_DIR = path.join(TOOLKIT_STATE, 'guard-daemon');
const clip = (s) => Array.from(String(s ?? '')).slice(0, 300).join('');

function appendLine(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(obj) + '\n');
  } catch { /* logging never changes a verdict */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// What the bash guards print for a warn context: python json.dumps (ASCII-escaped, ", " / ": " separators).
export function warnContextLine(context, eventName = 'PreToolUse') {
  const s = JSON.stringify(String(context)).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `{"hookSpecificOutput": {"hookEventName": "${eventName}", "additionalContext": ${s}}}\n`;
}

export const eventOf = (g) => g.event || 'PreToolUse';

// Does the guard handle this event's tool? A guard with defaultTool treats a missing tool_name as that tool (jq `// "Bash"`).
export function appliesTo(g, event) {
  const t = event.tool_name;
  const tool = t === undefined || t === null || t === false ? g.defaultTool : t;
  return g.tools.includes(tool) || (typeof tool === 'string' && (g.toolPrefixes ?? []).some((p) => tool.startsWith(p)));
}

// Run the guards that apply to this tool; returns [{ guard, reason|null, context|null }]. A crash throws, except in a
// failOpen guard, which is reported to onCrash(guard, err) and counts as an allow.
// check may return a promise (a guard that spawns a subprocess must not block the resident daemon's event loop).
export async function runGuards(guards, event, ctx = {}, onCrash = () => {}) {
  const results = [];
  for (const g of guards.filter((x) => appliesTo(x, event))) {
    let r = null;
    try { r = await g.check(event, ctx); } catch (err) { if (!g.failOpen) throw err; onCrash(g, err); }
    results.push({ guard: g.name, reason: r?.reason ?? null, context: r?.context ?? null });
  }
  return results;
}

// Pings the owner (Matrix only) that an override link is waiting; errors are swallowed.
export async function notifyFollowup({ nonce, url, reason, session_name, guard }) {
  const endpoint = process.env.RULE_TOOLKIT_NOTIFY_URL;
  if (!endpoint) return; // optional: a webhook that tells the owner a link is waiting
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `Guard override waiting for your passkey: ${session_name} (${guard}): ${reason}. Approve: ${url} (expires in 10 minutes)`,
        matrix_only: true, dedup_key: `override-${nonce}`, source: 'guard-daemon',
      }),
      signal: AbortSignal.timeout(2000),
    });
  } catch { /* best effort */ }
}

export async function createDaemon({
  port = 4390,
  fd,
  host = '127.0.0.1',
  mode = 'shadow',
  guards = defaultGuards,
  blockLog = path.join(HOOKS_DIR, 'guard-blocks.jsonl'),
  shadowLog = path.join(HOOKS_DIR, 'guard-daemon-shadow.jsonl'),
  nonceDir = process.env.GUARD_DAEMON_NONCE_DIR || path.join(TOOLKIT_STATE, 'override-nonces'),
  approvalUrl = '', // set: blocks carry a passkey approval link
  notify = notifyFollowup,
  allowNonceDirOverride = false, // tests only: lets /run take x-override-nonce-dir
  allowTestLockOverride = false, // tests only: lets /run take x-test-env
} = {}) {
  const onMint = approvalUrl && mode === 'enforce'
    ? (r) => { Promise.resolve().then(() => notify({ nonce: r.nonce, url: `${approvalUrl}/override/${r.nonce}`, reason: r.reason, session_name: r.session_name, guard: r.guard })).catch(() => {}); }
    : undefined;
  const nonces = createNonceStore({ dir: nonceDir, approvalUrl, onMint });
  // A guard whose subprocess failed oddly still allows (the old hook did), but leaves a line shadow-compare counts.
  const logFailure = (guard, detail) => appendLine(shadowLog, { ts: new Date().toISOString(), kind: 'subprocess-failure', guard, detail });
  const makeCtx = (req) => {
    const h = (k) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
    const dir = allowNonceDirOverride ? h('x-override-nonce-dir') : '';
    const env = { CLAUDE_BASH_FILE_READ_GUARD: h('x-claude-bash-file-read-guard'), CLAUDE_CODE_ENTRYPOINT: h('x-claude-code-entrypoint') };
    const testLock = {};
    // tests only: env the original suites set for the hook process (STUB_EXIT, TARGETED_NUDGE_*, ...), forwarded as JSON
    let testEnv = {};
    if (allowTestLockOverride && h('x-test-env')) { try { testEnv = JSON.parse(h('x-test-env')) ?? {}; } catch { /* ignore */ } }
    return { testLock, testEnv, sessionName: h('x-claude-session-name') || '', env, nonceStore: dir ? createNonceStore({ dir }) : nonces, logFailure };
  };
  // The calling session (X-Claude-Session-Name); the daemon's own env has none (Step 8i).
  const sessionOf = (req) => { const v = req.headers['x-claude-session-name']; return (Array.isArray(v) ? v[0] : v) || process.env.CLAUDE_SESSION_NAME || 'unknown'; };
  const logBlock = (guard, event, reason, session) => appendLine(blockLog, {
    ts: new Date().toISOString(), hook: `${guard}.sh`, exit: 2, session,
    tool: event.tool_name || '', cmd: clip(event.tool_input?.command ?? event.tool_input?.file_path), stderr: clip(reason),
    // A guard tags its block "[reason:<slug>]"; the slug becomes a "reason" field, as guard-run.sh does for bash guards.
    ...(/\[reason:([a-z0-9-]+)\]/.exec(reason ?? '') ? { reason: /\[reason:([a-z0-9-]+)\]/.exec(reason)[1] } : {}),
  });

  const logCrash = (g, err) => appendLine(blockLog, { ts: new Date().toISOString(), hook: `${g.name}.sh`, exit: 'crash', stderr: clip(err?.stack || err) });

  const send = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, version: VERSION, mode, treeHash: installedTreeHash(import.meta.dirname), guards: guards.map((g) => ({ name: g.name, tools: g.tools, ...(g.toolPrefixes ? { toolPrefixes: g.toolPrefixes } : {}), ...(g.event ? { event: g.event } : {}) })) });
      }
      const ov = req.method === 'GET' && /^\/override\/([0-9a-f]{6})$/.exec(url.pathname);
      if (ov) { // read-only status for guard-override-wait.mjs; never the command
        let rec = null;
        try { rec = JSON.parse(fs.readFileSync(path.join(nonceDir, `${ov[1]}.json`), 'utf8')); } catch { /* unknown */ }
        if (!rec || typeof rec !== 'object') return send(res, 404, { status: 'unknown' });
        const expires = rec.expires ?? 0;
        const live = rec.status === 'pending' || rec.status === 'approved';
        return send(res, 200, { status: live && expires <= Math.floor(Date.now() / 1000) ? 'expired' : rec.status, expires });
      }
      const m = req.method === 'POST' && /^\/(guard|run)\/([A-Za-z0-9-]+)$/.exec(url.pathname);
      if (!m || (m[1] === 'guard' && !['PreToolUse', 'PostToolUse'].includes(m[2])) || (m[1] === 'run' && !guards.some((g) => g.name === m[2]))) {
        return send(res, 404, { error: 'not found' });
      }
      let event;
      try { event = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad json' }); }
      if (!event || typeof event !== 'object') return send(res, 400, { error: 'bad event' });

      // /run/<guard>: parity endpoint for client.mjs; one guard, raw exit/stdout/stderr, always enforced.
      if (m[1] === 'run') {
        const g = guards.find((x) => x.name === m[2]);
        let r = null;
        if (appliesTo(g, event)) {
          try { r = await g.check(event, makeCtx(req)); } catch (err) { if (!g.failOpen) throw err; logCrash(g, err); }
        }
        if (g.permissionOutput) { // prints a PreToolUse permissionDecision object on stdout and exits 0, as the bash did
          const out = (decision, why) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: why } });
          if (r?.reason) return send(res, 200, { exit: 0, stdout: out('deny', r.reason), stderr: '' });
          return send(res, 200, { exit: 0, stdout: r?.context ? out('allow', r.context) : '', stderr: '' });
        }
        if (r?.reason && g.legacyDecision) return send(res, 200, { exit: 0, stdout: JSON.stringify({ decision: 'block', reason: r.reason }), stderr: '' });
        if (r?.reason) return send(res, 200, { exit: 2, stdout: '', stderr: r.reason + '\n' });
        return send(res, 200, { exit: 0, stdout: r?.context ? warnContextLine(r.context, eventOf(g)) : '', stderr: '' });
      }

      // PostToolUse: context-only guards (a tool result cannot be blocked); the same shadow/enforce modes as PreToolUse.
      if (m[2] === 'PostToolUse') {
        const results = await runGuards(guards.filter((g) => eventOf(g) === 'PostToolUse'), event, makeCtx(req), logCrash);
        if (mode === 'shadow') {
          for (const r of results) appendLine(shadowLog, { ts: new Date().toISOString(), kind: 'verdict', guard: r.guard, event: 'PostToolUse', tool: event.tool_name, session: sessionOf(req), cmd: clip(event.tool_input?.command ?? event.tool_input?.file_path), decision: r.context ? 'context' : 'allow' });
          return send(res, 200, {});
        }
        const contexts = results.filter((r) => r.context).map((r) => r.context);
        return send(res, 200, contexts.length ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: contexts.join('\n') } } : {});
      }

      // shadowOnly guards (owner decision 2026-10-23) run and log in shadow mode, never in enforce
      const results = await runGuards((mode === 'shadow' ? guards : guards.filter((g) => !g.shadowOnly)).filter((g) => eventOf(g) === 'PreToolUse'), event, makeCtx(req), logCrash);
      const blocked = results.filter((r) => r.reason);
      if (mode === 'shadow') {
        for (const r of results) {
          appendLine(shadowLog, { ts: new Date().toISOString(), kind: 'verdict', guard: r.guard, tool: event.tool_name, session: sessionOf(req), cmd: clip(event.tool_input?.command ?? event.tool_input?.file_path), decision: r.reason ? 'block' : 'allow' });
        }
        return send(res, 200, {});
      }
      if (!blocked.length) {
        const contexts = results.filter((r) => r.context).map((r) => r.context);
        return send(res, 200, contexts.length ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: contexts.join('\n') } } : {});
      }
      for (const b of blocked) logBlock(b.guard, event, b.reason, sessionOf(req));
      return send(res, 200, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: blocked.map((b) => b.reason).join('\n') } });
    } catch (err) {
      appendLine(blockLog, { ts: new Date().toISOString(), hook: 'guard-daemon', exit: 'crash', stderr: clip(err?.stack || err) });
      return send(res, 500, { error: 'guard crashed' });
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); (fd === undefined ? server.listen(port, host, resolve) : server.listen({ fd }, resolve)); });
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const opts = { port: Number(env.GUARD_DAEMON_PORT || 4390), mode: env.GUARD_DAEMON_MODE || 'shadow' };
  opts.approvalUrl = env.GUARD_DAEMON_APPROVAL_URL ?? ''; // the approval page's public URL; unset: blocks name the approve-override command
  if (env.GUARD_DAEMON_BLOCK_LOG) opts.blockLog = env.GUARD_DAEMON_BLOCK_LOG;
  if (env.GUARD_DAEMON_SHADOW_LOG) opts.shadowLog = env.GUARD_DAEMON_SHADOW_LOG;
  if (env.LISTEN_FDS === '1' && env.LISTEN_PID === String(process.pid)) opts.fd = 3; // systemd socket activation
  const d = await createDaemon(opts);
  console.error(`guard-daemon ${VERSION} on 127.0.0.1:${d.port} (${opts.mode}${opts.fd ? ', socket-activated' : ''})`);
}
