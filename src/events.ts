// What happened to the sessions on this machine, one JSON line each, for the web UI and the Telegram bot to tell: what
// Claude's hooks say, and what cchand did. An event holds the session, the kind, its repository's name and at most a
// short line of what Claude asked: never file contents or secrets.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseLaptopName } from './laptop-id.js';
import { parseSessionId, type SessionId } from './session-id.js';

export type EventKind = 'needs-answer' | 'stopped' | 'handed' | 'returned' | 'conflict' | 'parked' | 'moved';
const KINDS: ReadonlySet<string> = new Set<EventKind>(['needs-answer', 'stopped', 'handed', 'returned', 'conflict', 'parked', 'moved']);

export interface SessionEvent {
  /** UTC, ISO 8601. */
  at: string;
  session: SessionId;
  kind: EventKind;
  /** What Claude asks, cut to a line; absent when there was nothing safe to show. */
  message?: string;
  /** The repository's name, when cchand wrote the event and knew it. */
  project?: string;
  /** For `parked` and `moved`: the name of the laptop it waits for, or went to. */
  laptop?: string;
}

export const eventsFile = (stateDir: string): string => path.join(stateDir, 'events.jsonl');

/** Adds one line. Hooks of two sessions may append at once: one small append to a local file is not interleaved. */
export async function appendEvent({ stateDir, event }: { stateDir: string; event: SessionEvent }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true });
  await fs.promises.appendFile(eventsFile(stateDir), `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

/** How much of the end of the file is read: the latest events, which say what each session waits for now. */
const TAIL_BYTES = 256 * 1024;

export function parseEvent(line: string): SessionEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const { at, session, kind, message, project } = v as Record<string, unknown>;
  const laptop = parseLaptopName((v as Record<string, unknown>)['laptop']);
  const id = parseSessionId(session);
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || id === null || typeof kind !== 'string' || !KINDS.has(kind)) return null;
  return {
    at,
    session: id,
    kind: kind as EventKind,
    ...(typeof message === 'string' && { message: message.slice(0, 200) }),
    ...(typeof project === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(project) && { project }),
    ...(laptop !== null && { laptop }),
  };
}

/** The most read in one go: what is past it is read on the next call. */
const READ_BYTES = 256 * 1024;

/**
 * The events written since `offset`, and where the next read starts: whole lines only, so one still being written waits.
 * A file shorter than `offset` was replaced: it is read from its start.
 */
export async function eventsSince({ stateDir, offset }: { stateDir: string; offset: number }): Promise<{ events: SessionEvent[]; offset: number }> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(eventsFile(stateDir), 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], offset: 0 };
    throw new Error('reading the events', { cause: e });
  }
  try {
    const { size } = await handle.stat();
    const from = size < offset ? 0 : offset;
    const length = Math.min(size - from, READ_BYTES);
    if (length <= 0) return { events: [], offset: from };
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, from);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const end = text.lastIndexOf('\n') + 1;
    // A single line longer than a whole read is skipped, or the reader would never move past it.
    if (end === 0) return { events: [], offset: length === READ_BYTES ? from + length : from };
    const events = text
      .slice(0, end)
      .split('\n')
      .map(parseEvent)
      .filter((e): e is SessionEvent => e !== null);
    return { events, offset: from + Buffer.byteLength(text.slice(0, end)) };
  } finally {
    await handle.close();
  }
}

/** Where the file ends now: a reader that starts here tells only what comes after. */
export async function eventsEnd(stateDir: string): Promise<number> {
  return fs.promises.stat(eventsFile(stateDir)).then(
    (st) => st.size,
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return 0;
      throw new Error('reading the events', { cause: e });
    },
  );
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
