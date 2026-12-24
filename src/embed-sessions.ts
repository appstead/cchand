// The plugin's one list: this laptop's sessions (read here), each server's (through its link), the ones that wait on a
// server for this laptop, and those of other laptops as the servers list them, each laptop once however many servers
// it is connected to. What a server says arrives as `unknown` and is narrowed here; an entry out of form is left out.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { allHandoffs } from './handoff.js';
import { parseLaptopId, parseLaptopName, type Laptop } from './laptop-id.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { isActive, listSessions } from './sessions.js';
import { MAX_ROWS } from './web-sessions.js';

/** A session of this laptop: `away` on a server, `waiting` there for another laptop, `moved` on to one. */
export interface LocalRow {
  id: SessionId;
  state: 'active' | 'idle' | 'away' | 'waiting' | 'moved';
  project: string | null;
  cwd: string | null;
  /** The name it goes by: /rename's, Claude Code's, else its first prompt. */
  title: string | null;
  /** Its working directory is not there any more (a worktree removed, say): its code cannot be sent. */
  gone?: true;
  /** UTC, ISO 8601. */
  updatedAt: string;
  /** The ssh host it went to. */
  host?: string;
  for?: string;
  movedTo?: string;
}

export async function localRows({ claudeDir, stateDir, nowMs }: { claudeDir: string; stateDir: string; nowMs: number }): Promise<LocalRow[]> {
  const [sessions, handoffs] = await Promise.all([listSessions({ claudeDir }), allHandoffs({ stateDir })]);
  const away = new Map(handoffs.map((h) => [h.id, h]));
  const shown = sessions.slice(0, MAX_ROWS);
  const gone = await Promise.all(shown.map(async (s) => s.cwd !== null && (await fs.promises.lstat(s.cwd).catch(() => null)) === null));
  return shown.map((s, i): LocalRow => {
    const h = away.get(s.id);
    const base = { id: s.id, project: s.cwd === null ? null : path.basename(s.cwd), cwd: s.cwd, title: s.title, ...(gone[i] === true && { gone: true as const }), updatedAt: new Date(s.mtimeMs).toISOString() };
    if (h === undefined) return { ...base, state: isActive({ session: s, nowMs }) ? 'active' : 'idle' };
    if (h.moved !== undefined) return { ...base, state: 'moved', host: h.host, movedTo: h.moved.to };
    return h.for === undefined ? { ...base, state: 'away', host: h.host } : { ...base, state: 'waiting', host: h.host, for: h.for };
  });
}

/** A server's `GET /api/moved`, narrowed: which sessions another laptop took, and when. */
export function parseMovedList(body: unknown): { id: SessionId; to: Laptop; at: string }[] {
  if (!isRecord(body) || body['ok'] !== true || !Array.isArray(body['moved'])) return [];
  return body['moved'].slice(0, MAX_ROWS).flatMap((v) => {
    if (!isRecord(v)) return [];
    const id = parseSessionId(v['id']);
    const to = laptopOf(v['to']);
    const at = text(v['at'], 40);
    return id === null || to === null || at === null || !Number.isFinite(Date.parse(at)) ? [] : [{ id, to, at }];
  });
}

/** A row of a server's list, as far as the plugin reads it. */
export interface RemoteRow {
  id: SessionId;
  where: 'laptop' | 'server';
  state: string;
  project: string | null;
  title?: string;
  cwd: string | null;
  updatedAt: string;
  laptop?: Laptop;
  from?: Laptop | null;
  for?: Laptop;
  question?: string;
  writing?: boolean;
  handedTo?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function laptopOf(v: unknown): Laptop | null {
  if (!isRecord(v)) return null;
  const id = parseLaptopId(v['id']);
  const name = parseLaptopName(v['name']);
  return id === null || name === null ? null : { id, name };
}

const text = (v: unknown, max: number): string | null => (typeof v === 'string' ? v.slice(0, max) : null);

export function parseRemoteRow(v: unknown): RemoteRow | null {
  if (!isRecord(v)) return null;
  const id = parseSessionId(v['id']);
  const where = v['where'];
  const state = text(v['state'], 20);
  const updatedAt = text(v['updatedAt'], 40);
  if (id === null || (where !== 'laptop' && where !== 'server') || state === null || updatedAt === null || !Number.isFinite(Date.parse(updatedAt))) return null;
  const row: RemoteRow = { id, where, state, project: text(v['project'], 255), cwd: text(v['cwd'], 4096), updatedAt };
  const title = text(v['title'], 200);
  if (title !== null) row.title = title;
  const laptop = laptopOf(v['laptop']);
  if (laptop !== null) row.laptop = laptop;
  if (v['from'] === null) row.from = null;
  const from = laptopOf(v['from']);
  if (from !== null) row.from = from;
  const forLaptop = laptopOf(v['for']);
  if (forLaptop !== null) row.for = forLaptop;
  const question = text(v['question'], 2000);
  if (question !== null) row.question = question;
  if (typeof v['writing'] === 'boolean') row.writing = v['writing'];
  const handedTo = text(v['handedTo'], 255);
  if (handedTo !== null) row.handedTo = handedTo;
  return row;
}

/** A laptop as a server lists it: connected to it now, or as it last listed its sessions there. */
export interface RemoteLaptop extends Laptop {
  connected: boolean;
  cachedAt?: string;
}

export function parseRemoteLaptop(v: unknown): RemoteLaptop | null {
  const l = laptopOf(v);
  if (l === null || !isRecord(v) || typeof v['connected'] !== 'boolean') return null;
  const cachedAt = text(v['cachedAt'], 40);
  return { ...l, connected: v['connected'], ...(cachedAt !== null && Number.isFinite(Date.parse(cachedAt)) && { cachedAt }) };
}

/** A server's `GET /api/sessions`, narrowed. */
export function parseServerList(body: unknown): { sessions: RemoteRow[]; laptops: RemoteLaptop[] } | null {
  if (!isRecord(body) || body['ok'] !== true || !Array.isArray(body['sessions']) || !Array.isArray(body['laptops'])) return null;
  return {
    sessions: body['sessions'].slice(0, MAX_ROWS * 4).flatMap((v) => parseRemoteRow(v) ?? []),
    laptops: body['laptops'].slice(0, 100).flatMap((v) => parseRemoteLaptop(v) ?? []),
  };
}

export interface ServerView {
  name: string;
  /** The link's state: `ready`, `unreachable`… */
  state: string;
  error?: string;
  /** Its list now, or as it was when last read (`cachedAt`), or none yet. */
  list: { sessions: RemoteRow[]; laptops: RemoteLaptop[] } | null;
  cachedAt?: string;
}

export interface OtherLaptop extends Laptop {
  /** The servers it is connected to now. */
  via: string[];
  /** When the list shown was made, for a laptop connected nowhere now. */
  cachedAt?: string;
  sessions: RemoteRow[];
}

/**
 * Each server's sessions, those waiting for `me`, and the other laptops merged by id: a laptop connected to two servers
 * is shown once, with both in `via`, its sessions as the first of them lists them (else the newest list of them).
 */
export function mergeServers({ me, servers }: { me: Laptop; servers: readonly ServerView[] }): { waiting: (RemoteRow & { server: string })[]; others: OtherLaptop[]; servers: { name: string; state: string; error?: string; cachedAt?: string; sessions: RemoteRow[] | null; laptops: RemoteLaptop[] }[] } {
  const waiting: (RemoteRow & { server: string })[] = [];
  const others = new Map<string, OtherLaptop & { listedAt: number }>();
  const shown = servers.map((s) => {
    const rows = s.list?.sessions ?? [];
    for (const r of rows) if (r.where === 'server' && r.state === 'parked' && r.for?.id === me.id) waiting.push({ ...r, server: s.name });
    for (const l of s.list?.laptops ?? []) {
      if (l.id === me.id) continue;
      const theirs = rows.filter((r) => r.where === 'laptop' && r.laptop?.id === l.id);
      const listedAt = l.connected ? Number.POSITIVE_INFINITY : Date.parse(l.cachedAt ?? '') || 0;
      const seen = others.get(l.id);
      const via = [...(seen?.via ?? []), ...(l.connected && s.state === 'ready' ? [s.name] : [])];
      if (seen === undefined || listedAt > seen.listedAt) {
        others.set(l.id, { id: l.id, name: l.name, via, sessions: theirs, listedAt, ...(!l.connected && l.cachedAt !== undefined && { cachedAt: l.cachedAt }) });
      } else seen.via = via;
    }
    return {
      name: s.name,
      state: s.state,
      ...(s.error !== undefined && { error: s.error }),
      ...(s.cachedAt !== undefined && { cachedAt: s.cachedAt }),
      sessions: s.list === null ? null : rows.filter((r) => r.where === 'server' && !(r.state === 'parked' && r.for?.id === me.id)),
      laptops: s.list?.laptops ?? [],
    };
  });
  // "Last seen" only for a laptop connected nowhere now.
  const list = [...others.values()].map(({ listedAt: _l, cachedAt, ...o }) => (o.via.length === 0 && cachedAt !== undefined ? { ...o, cachedAt } : o));
  return { waiting, others: list.sort((a, b) => a.name.localeCompare(b.name)), servers: shown };
}
