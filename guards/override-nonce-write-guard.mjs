// Port of scripts/hooks/override-nonce-write-guard.sh: block Edit/Write to a path containing `override-nonces`
// (a speed bump against sloppy self-approval of a pending nonce, not a defense against an adversarial agent).
const REASON = 'BLOCKED: the override-nonce state is only writable by the passkey approval service (or root approve-override).';

export default {
  name: 'override-nonce-write-guard',
  tools: ['Edit', 'Write'],
  check(event) {
    const p = event?.tool_input?.file_path;
    if (typeof p !== 'string' || !p) return null;
    return p.includes('override-nonces') ? { reason: REASON } : null;
  },
};
