// What the bot tells about the sessions: each new event of `events.jsonl`, as a short line with the session's project,
// if its kind is turned on in Settings. Read from where the last read stopped, so what happened before `cchand serve`
// started is not told again.
import { eventsEnd, eventsSince, type SessionEvent } from './events.js';
import type { NoticeKind } from './serve-settings.js';
import type { SessionId } from './session-id.js';

export interface Notice {
  kind: NoticeKind;
  text: string;
  /** The session it is about: the message's Open button goes to it. */
  session?: SessionId;
}

const KIND_OF: Readonly<Record<SessionEvent['kind'], NoticeKind>> = { 'needs-answer': 'needs-answer', stopped: 'finished', handed: 'moved', returned: 'moved', conflict: 'moved' };

/** The words for an event; `project` names the session, its short id when there is none. */
export function noticeOf({ event, project }: { event: SessionEvent; project: string | null }): Notice {
  const name = event.project ?? project ?? `session ${event.session.slice(0, 8)}`;
  const kind = KIND_OF[event.kind];
  switch (event.kind) {
    case 'needs-answer':
      return { kind, session: event.session, text: `❓ Needs your answer · ${name}${event.message === undefined ? '' : `\n${event.message}`}` };
    case 'stopped':
      return { kind, session: event.session, text: `✅ Claude finished · ${name}` };
    case 'handed':
      return { kind, session: event.session, text: `➡️ Handed to the server · ${name}` };
    case 'returned':
      return { kind, text: `⬅️ Back on the laptop · ${name}` };
    case 'conflict':
      return { kind, text: `⚠️ Conflict on return · ${name}\nBoth copies went on: the laptop's as it was, the server's as a new session.` };
  }
}

export interface NotifierArgs {
  stateDir: string;
  /** The repository of a session that runs here, or null. */
  projectOf: (id: SessionId) => Promise<string | null>;
  /** Whether a kind is turned on now. */
  enabled: (kind: NoticeKind) => Promise<boolean>;
  send: (notice: Notice) => Promise<void>;
  log: (line: string) => void;
  pollMs?: number;
}

const POLL_MS = 2000;

/** Tells each new event once, in order; a failure to send is logged and the next goes on. */
export class Notifier {
  readonly #a: NotifierArgs;
  #offset = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  /** Sessions whose end was told: Claude Code's "waiting for your input" a minute later says nothing new. */
  readonly #toldFinished = new Set<SessionId>();

  constructor(args: NotifierArgs) {
    this.#a = args;
  }

  async start(): Promise<void> {
    this.#offset = await eventsEnd(this.#a.stateDir);
    this.#schedule();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => void this.poll().finally(() => this.#schedule()), this.#a.pollMs ?? POLL_MS);
    this.#timer.unref();
  }

  /** Reads what came since the last read and tells it; tests call it in place of the timer. */
  async poll(): Promise<void> {
    try {
      const { events, offset } = await eventsSince({ stateDir: this.#a.stateDir, offset: this.#offset });
      this.#offset = offset;
      for (const event of events) await this.#tell(event);
    } catch (e) {
      this.#a.log(`cchand serve: notifications: ${(e as Error).message}`);
    }
  }

  async #tell(event: SessionEvent): Promise<void> {
    const after = this.#toldFinished.has(event.session);
    this.#toldFinished.delete(event.session);
    if (event.kind === 'needs-answer' && after && (event.message === undefined || /waiting for your input/i.test(event.message))) return;
    const notice = noticeOf({ event, project: event.project === undefined ? await this.#a.projectOf(event.session) : null });
    if (!(await this.#a.enabled(notice.kind))) return;
    await this.#a.send(notice).catch((e: unknown) => this.#a.log(`cchand serve: telling ${event.kind} of ${event.session}: ${(e as Error).message}`));
    if (event.kind === 'stopped') this.#toldFinished.add(event.session);
  }
}
