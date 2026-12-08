#!/usr/bin/env bash
# Install the guard daemon as a systemd service under its own unprivileged user.
#
#   sudo bash install.sh [--user NAME] [--dest DIR] [--state-dir DIR] [--port N] [--mode shadow|enforce]
#                        [--source DIR] [--dry-run]
#
# Defaults: user rule-toolkit-guard, dest /opt/rule-toolkit/guard-daemon, state dir /var/lib/rule-toolkit,
# port 4390 (loopback only), mode shadow (answers {} and logs verdicts; switch to enforce once the log looks right).
# The code is copied root-owned to --dest so the sessions it guards cannot edit it. The daemon user owns --state-dir
# (nonce records and logs); sessions get no write access there, which is what makes an approval trustworthy.
# --dry-run prints every action and the unit file, changes nothing and needs no root.
set -euo pipefail

USER_NAME=rule-toolkit-guard
DEST=/opt/rule-toolkit/guard-daemon
STATE_DIR=/var/lib/rule-toolkit
PORT=4390
MODE=shadow
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DRY=0

usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --user) USER_NAME=${2:?--user needs a value}; shift 2 ;;
    --dest) DEST=${2:?--dest needs a value}; shift 2 ;;
    --state-dir) STATE_DIR=${2:?--state-dir needs a value}; shift 2 ;;
    --port) PORT=${2:?--port needs a value}; shift 2 ;;
    --mode) MODE=${2:?--mode needs a value}; shift 2 ;;
    --source) SOURCE=${2:?--source needs a value}; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: unknown argument $1" >&2; usage >&2; exit 2 ;;
  esac
done
case "$MODE" in shadow|enforce) ;; *) echo "install.sh: --mode must be shadow or enforce" >&2; exit 2 ;; esac
case "$PORT" in ''|*[!0-9]*) echo "install.sh: --port must be a number" >&2; exit 2 ;; esac
[ -f "$SOURCE/server.mjs" ] || { echo "install.sh: no server.mjs under $SOURCE" >&2; exit 1; }
NODE=$(command -v node || true)
[ -n "$NODE" ] || [ "$DRY" -eq 1 ] || { echo "install.sh: node not found" >&2; exit 1; }
NODE=${NODE:-/usr/bin/node}
UNIT=/etc/systemd/system/rule-toolkit-guard-daemon.service

unit() {
  cat <<UNIT_EOF
[Unit]
Description=Rule-toolkit guard daemon (loopback, $MODE)
After=network.target

[Service]
User=$USER_NAME
ExecStart=$NODE $DEST/server.mjs
Environment=GUARD_DAEMON_PORT=$PORT
Environment=GUARD_DAEMON_MODE=$MODE
Environment=RULE_TOOLKIT_STATE_DIR=$STATE_DIR
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=$STATE_DIR
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT_EOF
}

run() { if [ "$DRY" -eq 1 ]; then echo "+ $*"; else "$@"; fi; }

if [ "$DRY" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  echo "install.sh: must be run as root (or pass --dry-run to see what it would do)" >&2
  exit 1
fi

id "$USER_NAME" >/dev/null 2>&1 || run useradd --system --no-create-home --shell /usr/sbin/nologin "$USER_NAME"
run rm -rf "$DEST.new"
run mkdir -p "$DEST.new"
run cp -r "$SOURCE"/. "$DEST.new"/
run chown -R root:root "$DEST.new"
run chmod -R go-w "$DEST.new"
run rm -rf "$DEST.old"
if [ -d "$DEST" ]; then run mv "$DEST" "$DEST.old"; fi
run mv "$DEST.new" "$DEST"
run rm -rf "$DEST.old"
run install -d -o "$USER_NAME" -g "$USER_NAME" -m 0755 "$STATE_DIR"
if [ "$DRY" -eq 1 ]; then
  echo "+ write $UNIT:"; unit | sed 's/^/    /'
else
  unit > "$UNIT"; chmod 0644 "$UNIT"
fi
run systemctl daemon-reload
run systemctl enable --now rule-toolkit-guard-daemon.service
if [ "$DRY" -eq 1 ]; then echo "+ curl -fsS http://127.0.0.1:$PORT/health"; else sleep 1; curl -fsS "http://127.0.0.1:$PORT/health" && echo; fi
echo "Next: register the hook with  bash $SOURCE/register-hook.sh --url http://127.0.0.1:$PORT/guard/PreToolUse"
