// One list of sessions for the web UI: each laptop's, as its client sends them, and the ones running here. A session
// handed to this server shows once, as it is here; the laptop's own copy of it is the past.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { latestEvents, type SessionEvent } from './events.js';
import type { Runner } from './exec.js';
import type { Laptop } from './laptop-id.js';
import { parkedIds, readParked } from './parked-records.js';
import { serverPaths, WORK } from './server-paths.js';
import { scanText } from './secrets.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { isActive, listSessions } from './sessions.js';
import { tmuxName } from './tmux.js';

export interface LaptopSession {
  id: SessionId;
  cwd: string | null;
  mtimeMs: number;
  active: boolean;
  handedTo: string | null;
}

/** `parked`: stopped, waiting for a laptop to take it. */
export type ServerState = 'running' | 'waiting' | 'idle' | 'stopped' | 'parked';

export interface ServerSession {
  id: SessionId;
  /** The repository's name under `~/.cchand/repos`; null when the worktree does not say. */
  repo: string | null;
  cwd: string | null;
  /** The name it goes by, unless that looks like it holds a credential. */
  title?: string;
  mtimeMs: number;
  state: ServerState;
  /** Written within ACTIVE_WITHIN_MS: a bring-back is refused until it settles, whatever the state. */
  writing: boolean;
  /** What Claude asks, when it waits. */
  question?: string;
  /** For a parked session: the laptop it waits for. */
  for?: Laptop;
}

export type RowState = 'active' | 'idle' | 'handed' | ServerState;

export interface SessionRow {
  id: SessionId;
  where: 'laptop' | 'server';
  /** For a laptop's session: which laptop lists it. */
  laptop?: Laptop;
  /** For a session here: the laptop it came from, and that a bring-back goes to; null when that is not known. */
  from?: Laptop | null;
  state: RowState;
  project: string | null;
  title?: string;
  cwd: string | null;
  /** UTC, ISO 8601: when the transcript was last written. */
  updatedAt: string;
  question?: string;
  handedTo?: string;
  /** For a session here: see ServerSession.writing. */
  writing?: boolean;
  /** For a session here that waits for a laptop: which. */
  for?: Laptop;
}

/** The most rows one list holds; the newest are kept. */
export const MAX_ROWS = 200;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The laptop's list, narrowed: an entry not in its form is left out rather than shown half-read. */
export function parseLaptopSessions(list: readonly unknown[]): LaptopSession[] {
  return list.flatMap((v): LaptopSession[] => {
    if (!isRecord(v)) return [];
    const id = parseSessionId(v['id']);
    const { cwd, mtimeMs, active, handedTo } = v;
    if (id === null || (cwd !== null && typeof cwd !== 'string') || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || typeof active !== 'boolean' || (handedTo !== null && typeof handedTo !== 'string')) return [];
    return [{ id, cwd: cwd === null ? null : cwd.slice(0, 4096), mtimeMs, active, handedTo: handedTo === null ? null : handedTo.slice(0, 255) }];
  });
}

/**
 * The state of a session running here. It waits when Claude asked something after its last write; an answer is a
 * new line in the transcript. The clocks of the hook and of the file can differ by a moment, hence the slack.
 */
export function serverState({ alive, active, event, mtimeMs }: { alive: boolean; active: boolean; event: SessionEvent | undefined; mtimeMs: number }): ServerState {
  if (!alive) return 'stopped';
  if (event?.kind === 'needs-answer' && Date.parse(event.at) >= mtimeMs - 2000) return 'waiting';
  return active ? 'running' : 'idle';
}

/** The tmux sessions alive here, by name, in one call. No tmux server running is none alive. */
async function aliveTmux(runner: Runner): Promise<Set<string>> {
  const r = await runner.run('tmux', ['list-sessions', '-F', '#{session_name}']);
  return new Set(r.code === 0 ? r.stdout.split('\n').filter((l) => l !== '') : []);
}

/** The repository a worktree belongs to, from its `.git` file (`gitdir: …/.cchand/repos/<name>/.git/worktrees/<id>`). */
export async function repoOfWorktree(work: string): Promise<string | null> {
  try {
    const text = await fs.promises.readFile(path.join(work, '.git'), 'utf8');
    return /\/\.cchand\/repos\/([^/\n]+)\/\.git\/worktrees\//.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * The sessions handed to this server and not yet brought back: one worktree each under `~/.cchand/work`, and the ones
 * that wait here for a laptop without having run here.
 */
export async function serverSessions({ home, runner, nowMs }: { home: string; runner: Runner; nowMs: number }): Promise<ServerSession[]> {
  const paths = serverPaths(home);
  let names: string[];
  try {
    names = await fs.promises.readdir(path.join(home, ...WORK.split('/')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('reading the sessions here', { cause: e });
    names = [];
  }
  const ids = names.flatMap((n) => parseSessionId(n) ?? []);
  const parkedOnly = (await parkedIds({ home })).filter((id) => !ids.includes(id));
  const waiting = await Promise.all(parkedOnly.map(async (id) => ({ id, parked: await readParked({ home, id }) })));
  const arrived = waiting.flatMap(({ id, parked }): ServerSession[] => (parked === null ? [] : [{ id, repo: parked.repo, cwd: null, mtimeMs: Date.parse(parked.at), state: 'parked', writing: false, for: parked.for }]));
  if (ids.length === 0) return arrived;
  const transcripts = new Map((await listSessions({ claudeDir: paths.claude })).map((s) => [s.id, s]));
  const alive = await aliveTmux(runner);
  const events = await latestEvents(paths.state);
  const out: ServerSession[] = [];
  for (const id of ids) {
    const t = transcripts.get(id);
    const mtimeMs = t?.mtimeMs ?? 0;
    const event = events.get(id);
    const writing = t !== undefined && isActive({ session: t, nowMs });
    const state = serverState({ alive: alive.has(tmuxName(id)), active: writing, event, mtimeMs });
    const parked = await readParked({ home, id });
    const row: ServerSession = { id, repo: await repoOfWorktree(paths.workOf(id)), cwd: t?.cwd ?? null, ...shownTitle(t?.title ?? null), mtimeMs, state: parked === null ? state : 'parked', writing };
    if (parked !== null) out.push({ ...row, for: parked.for });
    else out.push(state === 'waiting' && event?.message !== undefined ? { ...row, question: event.message } : row);
  }
  return [...out, ...arrived];
}

const shownTitle = (title: string | null): { title?: string } => (title === null || scanText({ file: 'title', text: title }).length > 0 ? {} : { title: title.slice(0, 200) });

const iso = (ms: number): string => new Date(ms).toISOString();

/** What one laptop listed: now, or as it listed it last while it is away. */
export interface LaptopList {
  laptop: Laptop;
  sessions: readonly LaptopSession[];
}

const laptopOf = ({ id, name }: Laptop): Laptop => ({ id, name });

/**
 * The laptop a session here came from: its recorded origin, else a laptop that lists it as handed off (a session sent
 * before laptops had ids). Null when neither says.
 */
export function originOf({ id, origins, laptops }: { id: SessionId; origins: ReadonlyMap<SessionId, Laptop>; laptops: readonly LaptopList[] }): Laptop | null {
  const recorded = origins.get(id);
  if (recorded !== undefined) return laptopOf(recorded);
  const lister = laptops.find((l) => l.sessions.some((s) => s.id === id && s.handedTo !== null));
  return lister === undefined ? null : laptopOf(lister.laptop);
}

/** One list, newest first: each session running here once, then each laptop's others, one row per laptop listing it. */
export function mergeSessions({ laptops, server, origins }: { laptops: readonly LaptopList[]; server: readonly ServerSession[]; origins: ReadonlyMap<SessionId, Laptop> }): SessionRow[] {
  const here = new Set(server.map((s) => s.id));
  const rows: SessionRow[] = server.map((s) => {
    const from = originOf({ id: s.id, origins, laptops });
    const fromLaptop = from === null ? undefined : laptops.find((l) => l.laptop.id === from.id)?.sessions.find((l) => l.id === s.id);
    const cwd = fromLaptop?.cwd ?? s.cwd;
    const row: SessionRow = { id: s.id, where: 'server', from, state: s.state, writing: s.writing, project: s.repo ?? (cwd === null ? null : path.basename(cwd)), ...(s.title !== undefined && { title: s.title }), cwd, updatedAt: iso(s.mtimeMs), ...(s.for !== undefined && { for: s.for }) };
    return s.question === undefined ? row : { ...row, question: s.question };
  });
  for (const { laptop, sessions } of laptops) {
    for (const l of sessions) {
      if (here.has(l.id)) continue;
      const row: SessionRow = { id: l.id, where: 'laptop', laptop: laptopOf(laptop), state: l.handedTo !== null ? 'handed' : l.active ? 'active' : 'idle', project: l.cwd === null ? null : path.basename(l.cwd), cwd: l.cwd, updatedAt: iso(l.mtimeMs) };
      rows.push(l.handedTo === null ? row : { ...row, handedTo: l.handedTo });
    }
  }
  return rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, MAX_ROWS);
}
