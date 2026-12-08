// Port of ~/.claude/hooks/lib/override-nonce.sh (gate only); same <nonce>.json records so the bash and JS libs interoperate.
// Approval is never done here: only the passkey approval service (or root approve-override) flips a record to approved.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const load = (fp) => {
  try {
    const r = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).length ? r : null;
  } catch { return null; }
};
const atomicWrite = (fp, data) => {
  const tmp = fp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, fp);
};
const jsonFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => path.join(dir, f));

// The escalation line appears only when RULE_TOOLKIT_NOTIFY_URL is configured.
const blockedPluginMessage = (reason, nonce) => `BLOCKED: ${reason}. This needs the owner's approval. Ask the owner to approve nonce ${nonce} with your approval command (approve-override ${nonce}). Only the owner can approve it; your own output cannot. Then re-run the identical command once (any change invalidates it). The approval expires in 10 minutes.${process.env.RULE_TOOLKIT_NOTIFY_URL ? ` In a headless session with no owner, don't wait: escalate via POST ${process.env.RULE_TOOLKIT_NOTIFY_URL}.` : ''}`;
const blockedMessage = blockedPluginMessage;
const noSessionMessage = (reason) => `BLOCKED: ${reason}. This needs the user's confirmation, but no session_id is available on this request — confirmation nonces are bound to a session id and can't be issued without one. Nothing typed by the user can approve this until a session id is present.`;

const linkMessage = (reason, nonce, url) => `BLOCKED: ${reason}. This needs the owner's passkey approval. Give the owner this link: ${url}/override/${nonce} . Only a passkey assertion from the owner can approve it; your own output cannot. Then run the approval wait client ('node wait.mjs ${nonce}' from the passkey-approvals plugin) with run_in_background and end your message with '## ▶ Waiting for background task' and a bolded line carrying the link. When the wait exits 0, re-run the IDENTICAL command (any change invalidates it). Expires in 10 minutes.${process.env.RULE_TOOLKIT_NOTIFY_URL ? ` In a headless session with no owner, don't wait: escalate via POST ${process.env.RULE_TOOLKIT_NOTIFY_URL}.` : ''}`;

// approvalUrl set: blocks print a passkey approval link (daemon mode) and records carry what the approval page renders.
export function createNonceStore({ dir, now = () => Math.floor(Date.now() / 1000), approvalUrl = '', onMint = () => {} }) {
  const message = (reason, nonce) => (approvalUrl ? linkMessage(reason, nonce, approvalUrl) : blockedMessage(reason, nonce));
  function gate({ cmd, sessionId, reason, sessionName = '', guard = '' }) {
    if (!sessionId) return { allow: false, message: noSessionMessage(reason) };
    fs.mkdirSync(dir, { recursive: true });
    const hash = crypto.createHash('sha256').update(cmd ?? '', 'utf8').digest('hex');
    const t = now();
    let approved = null, pending = null;
    for (const fp of jsonFiles(dir)) {
      const rec = load(fp);
      if (!rec) continue;
      if (rec.cmd_sha256 !== hash || rec.session_id !== sessionId) continue;
      if (rec.status === 'approved' && (rec.expires ?? 0) > t) { approved = { fp, rec }; break; }
      if (rec.status === 'pending' && (rec.expires ?? 0) > t) pending = { fp, rec };
    }
    if (approved) {
      approved.rec.status = 'used';
      atomicWrite(approved.fp, approved.rec);
      const nonce = approved.rec.nonce;
      return { allow: true, nonce, warnContext: `⚠ PRODUCTION SAFETY: ${reason} — proceeding under user-confirmed nonce ${nonce}.` };
    }
    if (pending) return { allow: false, message: message(reason, pending.rec.nonce) };
    const nonce = crypto.randomBytes(3).toString('hex');
    const record = { nonce, cmd_sha256: hash, session_id: sessionId, created: t, expires: t + 600, status: 'pending' };
    if (approvalUrl) Object.assign(record, { cmd: cmd ?? '', reason, session_name: sessionName, guard });
    atomicWrite(path.join(dir, `${nonce}.json`), record);
    try { onMint(record); } catch { /* a notify failure never changes the verdict */ }
    return { allow: false, message: message(reason, nonce) };
  }

  return { gate };
}
