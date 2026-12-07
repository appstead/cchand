// What happened to the sessions on this machine, one JSON line each, for the web UI and the Telegram bot to tell. An
// event holds the session, the kind and at most a short line of what Claude asked: never file contents or secrets.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionId } from './session-id.js';

export type EventKind = 'needs-answer' | 'stopped';

export interface SessionEvent {
  /** UTC, ISO 8601. */
  at: string;
  session: SessionId;
  kind: EventKind;
  /** What Claude asks, cut to a line; absent when there was nothing safe to show. */
  message?: string;
}

export const eventsFile = (stateDir: string): string => path.join(stateDir, 'events.jsonl');

/** Adds one line. Hooks of two sessions may append at once: one small append to a local file is not interleaved. */
export async function appendEvent({ stateDir, event }: { stateDir: string; event: SessionEvent }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true });
  await fs.promises.appendFile(eventsFile(stateDir), `${JSON.stringify(event)}\n`, { mode: 0o600 });
}
