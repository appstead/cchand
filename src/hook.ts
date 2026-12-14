// `cchand hook`: what Claude Code runs on its hook events. On the server, `Notification` and `Stop` become events for
// the UI and the bot; on the laptop, `SessionStart` of a session handed to the server warns the user. A hook of cchand
// never holds Claude up: for `Stop`, exit 2 would keep Claude from stopping, so only `SessionStart` ever exits with 2.
import { appendEvent, type SessionEvent } from './events.js';
import { readHandoff } from './handoff.js';
import { scanText } from './secrets.js';
import { parseSessionId } from './session-id.js';
import { shellQuote } from './remote.js';
import type { HookGroup, Hooks } from './settings.js';

export interface HookOutcome {
  /** 2 only for `SessionStart`, where Claude Code shows stderr to the user and goes on. */
  exitCode: 0 | 2;
  stderr: string;
}

/** The notifications that wait for the user, by `notification_type`; the others are not events. */
const NEEDS_ANSWER: ReadonlySet<string> = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);
const MAX_MESSAGE = 200;
/** Seconds Claude Code gives each hook of cchand; the default is ten minutes. */
const TIMEOUT_S = 10;

const DONE: HookOutcome = { exitCode: 0, stderr: '' };

/** The first line of what Claude asks, cut short; nothing when it holds what looks like a credential. */
function safeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = (value.split('\n')[0] ?? '').trim().slice(0, MAX_MESSAGE);
  if (line === '' || scanText({ file: 'notification', text: line }).length > 0) return undefined;
  return line;
}

/** The command line of a hook that runs this cchand: node and the script by their full paths, for `sh -c`. */
export const cchandCommand = ({ node, script }: { node: string; script: string }): string => `${shellQuote(node)} ${shellQuote(script)}`;

/** A group cchand added, from this install or another one (an `npx` cache moves): the one it adds next replaces it. */
export function isCchandGroup(group: HookGroup): boolean {
  const hooks = group['hooks'];
  return (
    Array.isArray(hooks) &&
    hooks.length > 0 &&
    hooks.every((h: unknown) => typeof h === 'object' && h !== null && 'command' in h && typeof h.command === 'string' && /\/cchand\/dist\/src\/cli\.js'? hook$/.test(h.command))
  );
}

/** The hooks cchand adds to `settings.json`: on the server to tell about sessions, on the laptop to warn about handed-off ones. */
export function cchandHooks({ command, role }: { command: string; role: 'server' | 'laptop' }): Hooks {
  const group = { hooks: [{ type: 'command', command: `${command} hook`, timeout: TIMEOUT_S }] };
  return role === 'server' ? { Notification: [group], Stop: [group] } : { SessionStart: [group] };
}

export async function handleHook({ payload, stateDir, nowMs }: { payload: unknown; stateDir: string; nowMs: number }): Promise<HookOutcome> {
  if (typeof payload !== 'object' || payload === null) return DONE;
  const p: Record<string, unknown> = { ...payload };
  const session = parseSessionId(p['session_id']);
  if (session === null) return DONE;
  const at = new Date(nowMs).toISOString();
  switch (p['hook_event_name']) {
    case 'Notification': {
      if (typeof p['notification_type'] !== 'string' || !NEEDS_ANSWER.has(p['notification_type'])) return DONE;
      const message = safeMessage(p['message']);
      const event: SessionEvent = message === undefined ? { at, session, kind: 'needs-answer' } : { at, session, kind: 'needs-answer', message };
      await appendEvent({ stateDir, event });
      return DONE;
    }
    case 'Stop':
      await appendEvent({ stateDir, event: { at, session, kind: 'stopped' } });
      return DONE;
    case 'SessionStart': {
      const handoff = await readHandoff({ stateDir, id: session });
      if (handoff === null) return DONE;
      if (handoff.moved !== undefined) {
        return {
          exitCode: 2,
          stderr:
            `cchand: this session went on on ${handoff.moved.to} at ${handoff.moved.at}. Going on here splits it. ` +
            `To go on here anyway, send a copy under a new id: cchand push ${session} --fork --to <host>\n`,
        };
      }
      return {
        exitCode: 2,
        stderr:
          `cchand: this session was handed to ${handoff.host} at ${handoff.at} and goes on there. ` +
          `Writing it here too leaves two versions of it. Bring it back first: cchand pull ${session} --from ${handoff.host}\n`,
      };
    }
    default:
      return DONE;
  }
}
