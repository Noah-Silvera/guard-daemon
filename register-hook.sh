#!/usr/bin/env bash
# Register the guard daemon as an http PreToolUse hook (Bash and Edit|Write matcher groups) in a Claude Code settings file.
#
#   bash register-hook.sh [--settings FILE] [--url URL] [--on-failure continue|block]
#
# Defaults: ~/.claude/settings.json, http://127.0.0.1:4390/guard/PreToolUse, continue.
# "continue" lets a session through when the daemon is down (use while the daemon is in shadow mode); "block" fails closed.
# Idempotent per group; writes a dated backup and validates the result before replacing the file. Run it yourself,
# not from a session. Needs jq.
set -euo pipefail
SETTINGS=${HOME}/.claude/settings.json
URL=http://127.0.0.1:4390/guard/PreToolUse
ON_FAILURE=continue
usage() { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --settings) SETTINGS=${2:?--settings needs a value}; shift 2 ;;
    --url) URL=${2:?--url needs a value}; shift 2 ;;
    --on-failure) ON_FAILURE=${2:?--on-failure needs a value}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "register-hook.sh: unknown argument $1" >&2; usage >&2; exit 2 ;;
  esac
done
case "$ON_FAILURE" in continue|block) ;; *) echo "register-hook.sh: --on-failure must be continue or block" >&2; exit 2 ;; esac
command -v jq >/dev/null || { echo "register-hook.sh: jq is required" >&2; exit 1; }
[ -f "$SETTINGS" ] || { mkdir -p "$(dirname "$SETTINGS")"; echo '{}' > "$SETTINGS"; }
HOOK=$(jq -nc --arg url "$URL" --arg of "$ON_FAILURE" '{type:"http",url:$url,timeout:5,onFailure:$of,headers:{"X-Claude-Session-Name":"$CLAUDE_SESSION_NAME"},allowedEnvVars:["CLAUDE_SESSION_NAME"]}')
GROUPS_JSON='["Bash","Edit|Write"]'
stale=$(jq -c --argjson hook "$HOOK" --argjson want "$GROUPS_JSON" '
  . as $s | [$want[] as $m | select([$s.hooks.PreToolUse[]? | select(.matcher == $m) | .hooks[]? | select(. == $hook)] | length == 0) | $m]' "$SETTINGS")
[ "$stale" = "[]" ] && { echo "already registered"; exit 0; }
cp "$SETTINGS" "$SETTINGS.bak-$(date +%F)-rule-toolkit"
tmp=$(mktemp)
jq --argjson hook "$HOOK" --argjson stale "$stale" '
  reduce $stale[] as $m (.;
    .hooks.PreToolUse = (.hooks.PreToolUse // [])
    | if (.hooks.PreToolUse | map(.matcher == $m) | index(true)) == null then .hooks.PreToolUse += [{matcher:$m,hooks:[]}] else . end
    | (.hooks.PreToolUse | map(.matcher == $m) | index(true)) as $i
    | .hooks.PreToolUse[$i].hooks |= (map(select(.url != $hook.url)) + [$hook]))' "$SETTINGS" > "$tmp"
jq -e . "$tmp" >/dev/null   # a bad settings file stops every session: validate before replacing
cat "$tmp" > "$SETTINGS"; rm -f "$tmp"
echo "registered $URL on $stale in $SETTINGS"
