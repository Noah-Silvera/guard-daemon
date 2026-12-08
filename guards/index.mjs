// Registry of the guards this daemon runs. A guard is { name, tools, check(event, ctx) -> null | { reason } | { context } };
// ctx = { sessionName, env, nonceStore }. `shadowOnly: true` guards run only in shadow mode (never enforced by /guard/PreToolUse);
// `failOpen: true` allows (and logs) when a guard throws; `event: 'PostToolUse'` marks a context-only guard; `defaultTool` is the
// tool assumed for an event with no tool_name. A guard that throws without failOpen makes the server answer 5xx, so a hook
// registered with onFailure "block" fails closed. Add a guard by importing it here.
import jjDisciplineGuard from './jj-discipline-guard.mjs';
import bashFileReadGuard from './bash-file-read-guard.mjs';
import gitleaksPrecommit from './gitleaks-precommit.mjs';
import overrideNonceWriteGuard from './override-nonce-write-guard.mjs';

export const guards = [jjDisciplineGuard, bashFileReadGuard, gitleaksPrecommit, overrideNonceWriteGuard];
