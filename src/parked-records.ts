// The server's records of a session moving from one laptop to another: it waits here for a laptop (`parked/<id>/`),
// and once that laptop took it, where it went (`moves/<id>.json`, kept 30 days so the laptop it left learns of it).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { isRemote } from './git-remote.js';
import { parseLaptopId, parseLaptopName, type Laptop } from './laptop-id.js';
import { serverPaths } from './server-paths.js';
import { parseSessionId, type SessionId } from './session-id.js';

export interface Parked {
  /** The laptop it waits for. Any of the user's laptops may take it; this one is told it is for it. */
  for: Laptop;
  /** The laptop it came from, when known. */
  from: Laptop | null;
  /** UTC, ISO 8601. */
  at: string;
  repo: string;
  /** Where in the repository it ran, `/`-separated: the laptop that takes it runs it there in its own checkout. */
  subdir: string;
  branch: string;
  /** The commit that goes: `refs/cchand/handoff/<id>` in the server's repository. */
  head: string;
  remote: string | null;
}

export interface Moved {
  from: Laptop | null;
  to: Laptop;
  /** UTC, ISO 8601. */
  at: string;
}

/** At most this many commits a laptop names as ones it has, for `bundle --have`. */
export const MAX_HAVE = 20;

/** How long a laptop can still learn where its session went. */
export const MOVES_KEPT_MS = 30 * 24 * 60 * 60_000;

/** The folder of a session that waits as it arrived from a laptop, never having run here: manifest, transcript, bundle. */
export const arrivedDir = ({ home, id }: { home: string; id: SessionId }): string => path.join(serverPaths(home).parkedOf(id), 'arrived');
const parkedFile = ({ home, id }: { home: string; id: SessionId }): string => path.join(serverPaths(home).parkedOf(id), 'parked.json');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

function parseLaptop(v: unknown): Laptop | null {
  if (!isRecord(v)) return null;
  const id = parseLaptopId(v['id']);
  const name = parseLaptopName(v['name']);
  return id === null || name === null ? null : { id, name };
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as unknown;
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null;
    throw new Error(`reading ${file}`, { cause: e });
  }
}

/** A record of this server's: still checked, since a path is built from what it says. A record out of form is an error. */
function parseParked(v: unknown): Parked | null {
  if (!isRecord(v)) return null;
  const forLaptop = parseLaptop(v['for']);
  const from = v['from'] === null ? null : parseLaptop(v['from']);
  const { at, repo, subdir, branch, head, remote } = v;
  if (forLaptop === null || (v['from'] !== null && from === null) || !isIso(at)) return null;
  if (typeof repo !== 'string' || !/^[^/\\:\0-][^/\\:\0]{0,254}$/.test(repo) || repo === '.' || repo === '..') return null;
  if (typeof subdir !== 'string' || subdir.split('/').includes('..') || subdir.startsWith('/')) return null;
  if (typeof branch !== 'string' || typeof head !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return null;
  if (remote !== null && (typeof remote !== 'string' || !isRemote(remote))) return null;
  return { for: forLaptop, from, at, repo, subdir, branch, head, remote };
}

/** The waiting of a session, or null when it does not wait here. */
export async function readParked({ home, id }: { home: string; id: SessionId }): Promise<Parked | null> {
  const v = await readJson(parkedFile({ home, id }));
  if (v === null) return null;
  const parked = parseParked(v);
  if (parked === null) throw new Error(`readParked: ${parkedFile({ home, id })} is not a record cchand reads`);
  return parked;
}

export async function writeParked({ home, id, parked }: { home: string; id: SessionId; parked: Parked }): Promise<void> {
  await writeAtomic({ target: parkedFile({ home, id }), data: `${JSON.stringify(parked)}\n`, mode: 0o600 });
}

/** The sessions that wait here. */
export async function parkedIds({ home }: { home: string }): Promise<SessionId[]> {
  try {
    return (await fs.promises.readdir(serverPaths(home).parked)).flatMap((n) => parseSessionId(n) ?? []);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function readMoved({ home, id }: { home: string; id: SessionId }): Promise<Moved | null> {
  const v = await readJson(serverPaths(home).movedOf(id));
  if (!isRecord(v) || !isIso(v['at'])) return null;
  const to = parseLaptop(v['to']);
  const from = v['from'] === null ? null : parseLaptop(v['from']);
  return to === null ? null : { from, to, at: v['at'] };
}

export async function recordMoved({ home, id, moved }: { home: string; id: SessionId; moved: Moved }): Promise<void> {
  await writeAtomic({ target: serverPaths(home).movedOf(id), data: `${JSON.stringify(moved)}\n`, mode: 0o600 });
}

/** Forgets moves older than 30 days; a record that cannot be read goes too. Returns how many went. */
export async function pruneMoves({ home, nowMs }: { home: string; nowMs: number }): Promise<number> {
  let names: string[];
  try {
    names = await fs.promises.readdir(serverPaths(home).moves);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return 0;
    throw e;
  }
  const ids = names.flatMap((n) => (n.endsWith('.json') ? (parseSessionId(n.slice(0, -'.json'.length)) ?? []) : []));
  const old = await Promise.all(
    ids.map(async (id) => {
      const moved = await readMoved({ home, id }).catch(() => null);
      return moved === null || nowMs - Date.parse(moved.at) > MOVES_KEPT_MS ? id : null;
    }),
  );
  const gone = old.filter((id): id is SessionId => id !== null);
  await Promise.all(gone.map((id) => fs.promises.rm(serverPaths(home).movedOf(id), { force: true })));
  return gone.length;
}
