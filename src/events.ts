// What happened to the sessions on this machine, one JSON line each, for the web UI and the Telegram bot to tell. An
// event holds the session, the kind and at most a short line of what Claude asked: never file contents or secrets.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseSessionId, type SessionId } from './session-id.js';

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

/** How much of the end of the file is read: the latest events, which say what each session waits for now. */
const TAIL_BYTES = 256 * 1024;

function parseEvent(line: string): SessionEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const { at, session, kind, message } = v as Record<string, unknown>;
  const id = parseSessionId(session);
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || id === null || (kind !== 'needs-answer' && kind !== 'stopped')) return null;
  return typeof message === 'string' ? { at, session: id, kind, message: message.slice(0, 200) } : { at, session: id, kind };
}

/** The last event of each session, from the end of the file. No file is no events. */
export async function latestEvents(stateDir: string): Promise<Map<SessionId, SessionEvent>> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(eventsFile(stateDir), 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw new Error('reading the events', { cause: e });
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    // The first line may start mid-way when the file is longer than what was read.
    const whole = start > 0 ? lines.slice(1) : lines;
    const latest = new Map<SessionId, SessionEvent>();
    for (const line of whole) {
      const e = parseEvent(line);
      if (e !== null) latest.set(e.session, e);
    }
    return latest;
  } finally {
    await handle.close();
  }
}
