// Port of scripts/hooks/bash-file-read-guard.sh. Env-derived inputs come only from ctx.env (request headers),
// never the daemon's process.env; the kill-switch marker is read at ctx.home (default: the daemon's home).
// Its segment splitter splits on &&/||/; only (not |), i.e. buildSegments(cmd, { splitPipes: false }).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSegments } from '../lib/segment-split.mjs';

const S = '[ \\t\\n\\v\\f\\r]'; // [[:space:]]
const re = (src) => new RegExp(src);
const TMP_CMD_RE = re(`^(cat|head|tail)${S}`);
const TMP_ARG_RE = re(`(^|${S})/tmp/[^ \\t\\n\\v\\f\\r]*(${S}|$)`);
const HEAD_TAIL_RE = re(`^(head|tail)${S}`);
const BYTES_RE = re(`(^|${S})(-c|--bytes)(${S}|=|[0-9])`);
const CAT_RE = re(`^cat${S}+(-[A-Za-z0-9]+${S}+)*[^-<|&;][^|&;]*$`);
const HEAD_RE = re(`^head${S}`);
const TAIL_RE = re(`^tail${S}`);
const STDIN_RE = re(`<<|<<<|^cat${S}+-${S}*$`);
const FIND_RE = re(`^find${S}`);
const FIND_HELP_RE = re(`^find${S}+(--help|--version|-V)(${S}|$)`);
const FIND_ACTION_RE = re(`-(delete|exec|execdir|print0|ok|okdir|fprint|fprintf|fprint0|prune)(${S}|$|\\+|\\\\)`);
const SEDAWK_RE = re(`^(sed|awk)${S}`);
const SED_INPLACE_RE = re(`^sed${S}+(-[a-zA-Z]*i|--in-place)`);

const MSG = {
  cat: 'Blocked: use the Read tool instead of cat/head/tail for file contents. The Read tool is cheaper (no shell context overhead) and produces reviewable tool calls. Per CLAUDE.md policy.',
  find: 'Blocked: use the Glob tool instead of the find command for file discovery. The Glob tool is cheaper and produces reviewable tool calls. For action-oriented find (-delete, -exec), this block does not apply. Per CLAUDE.md policy.',
  sedawk: 'Blocked: use the Read tool instead of sed/awk for printing file contents. The Read tool is cheaper (no shell context overhead) and produces reviewable tool calls. Per CLAUDE.md policy.',
};

// grep -q semantics on piped text: ^/$ anchor per line and classes never span lines.
const grepq = (r, text) => text.split('\n').some((l) => r.test(l));
const jq = (v) => (v === undefined || v === null || v === false ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

export default {
  name: 'bash-file-read-guard',
  tools: ['Bash', 'Monitor'],
  check(event, ctx = {}) {
    const cmd = jq(event?.tool_input?.command).replace(/\n+$/, ''); // $(...) drops trailing newlines
    if (!cmd) return null;
    const env = ctx.env ?? {};
    if (env.CLAUDE_BASH_FILE_READ_GUARD === 'off' || fs.existsSync(path.join(ctx.home ?? os.homedir(), '.claude/.bash-read-guard-off'))) return null;

    // sed 's/^[[:space:]]*//' runs per line.
    const trimmed = cmd.split('\n').map((l) => l.replace(/^[ \t\n\v\f\r]+/, '')).join('\n').replace(/\n+$/, '');

    if (grepq(TMP_CMD_RE, trimmed) && grepq(TMP_ARG_RE, trimmed)) return null;
    if (grepq(HEAD_TAIL_RE, trimmed) && grepq(BYTES_RE, trimmed)) return null;

    const sdk = env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli';
    const segments = buildSegments(trimmed, { splitPipes: false }).map((s) => s.stripped);

    if (grepq(CAT_RE, trimmed) || grepq(HEAD_RE, trimmed) || grepq(TAIL_RE, trimmed)) {
      if (grepq(STDIN_RE, trimmed)) return null;
      return { reason: MSG.cat };
    }

    for (const seg of segments) {
      if (!seg || !FIND_RE.test(seg)) continue;
      if (FIND_HELP_RE.test(seg)) continue;
      if (sdk) continue;
      if (FIND_ACTION_RE.test(seg)) continue;
      return { reason: MSG.find };
    }

    for (const seg of segments) {
      if (!seg || !SEDAWK_RE.test(seg)) continue;
      const cmdName = seg.split(/[ \t\n]+/)[0];
      if (re(`^${cmdName}${S}+(--help|--version|-V)(${S}|$)`).test(seg)) continue;
      if (sdk) continue;
      if (SED_INPLACE_RE.test(seg)) continue;
      if (seg.includes('<<')) continue;
      if (seg.includes('|')) continue;
      const fields = seg.split(/[ \t\n]+/).filter(Boolean);
      const last = fields[fields.length - 1] ?? '';
      if (!/^-[neE]+$/.test(last) && /^-|['"]$/.test(last)) continue; // bash `echo -n` prints nothing, so such a token never matched
      return { reason: MSG.sedawk };
    }
    return null;
  },
};
