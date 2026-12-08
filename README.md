# guard-daemon

A resident local server that runs Claude Code guard hooks in-process instead of one shell process per hook: generic guard ports, enforce and shadow modes, nonce-bound owner overrides, and an installer that takes the user and paths as arguments.

One loopback Node process runs the guards for every hook event, so a session pays one HTTP call instead of a bash and jq process per guard. A block is HTTP 200 plus a deny; anything wrong with the daemon itself is a non-2xx, so a hook registered with `onFailure: "block"` fails closed.

Modes: `GUARD_DAEMON_MODE=shadow` (default) answers `{}` and logs every verdict, so you can compare against what you would have blocked; `enforce` returns the deny.

Guards in the box (ports of the standalone hooks): `jj-discipline-guard`, `bash-file-read-guard`, `override-nonce-write-guard`, and `gitleaks-precommit` (shadow-only: it needs a scanner script, set `RULE_TOOLKIT_SCAN_SCRIPT` or ship `scripts/scan-secrets.sh` in the repo, and it never blocks in enforce mode). A guard is one module in `guards/` returning `null`, `{ reason }` (block) or `{ context }` (allow with a note); add one by importing it in `guards/index.mjs`.

Owner overrides: a guard that blocks something the owner may still want mints a nonce record bound to the exact command and session. Pair it with the `passkey-approvals` plugin: the owner approves by passkey, the identical command then runs once. Without it, a block names the `approve-override <nonce>` command.

Install (as root; the code is copied root-owned so sessions cannot edit it, and the daemon user owns the state directory):

```
sudo bash install.sh --user guard-daemon --dest /opt/guard-daemon --state-dir /var/lib/rule-toolkit --port 4390 [--mode enforce] [--dry-run]
bash register-hook.sh --url http://127.0.0.1:4390/guard/PreToolUse      # as yourself, not from a session
```

Config: `RULE_TOOLKIT_STATE_DIR` (state root, default `${XDG_STATE_HOME:-~/.local/state}/rule-toolkit`), `GUARD_DAEMON_PORT`, `GUARD_DAEMON_MODE`, `GUARD_DAEMON_NONCE_DIR`, `GUARD_DAEMON_APPROVAL_URL` (public URL of the approval page: blocks then carry a link), `RULE_TOOLKIT_NOTIFY_URL` (optional webhook told when a link is waiting). Needs Node 20.11+. Test: `node --test guard-daemon.test.mjs` is not shipped; the toolkit's staging spec runs the daemon from env alone against a fixture.

## Install

```
/plugin marketplace add Noah-Silvera/guard-daemon
/plugin install guard-daemon@guard-daemon
```

Part of the rule-enforcement toolkit for Claude Code (fail closed, block and never rewrite, ratchet baselines, report a bypass instead of using it). MIT licensed.
