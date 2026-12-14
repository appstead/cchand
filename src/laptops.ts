// The laptops a server knows: each one that opened its tunnel here says its id and name first (`cchand laptop hello`),
// and each session it sends is recorded with it, so a bring-back goes to the laptop it came from.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { parseLaptopId, parseLaptopName, type Laptop, type LaptopId } from './laptop-id.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { listening } from './watch.js';

export interface KnownLaptop extends Laptop {
  /** UTC, ISO 8601: when it last opened its tunnel. */
  seenAt: string;
}

/** The most laptops a list holds; the ones seen last are kept. */
export const MAX_LAPTOPS = 20;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as unknown;
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null;
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

/**
 * A laptop opens its tunnel: its record is written, and a socket left of its own earlier tunnel goes, since sshd does
 * not bind over one. Another laptop's socket is never touched. The answer is the path `ssh -R` binds.
 */
export async function helloLaptop({ home, laptop, nowMs }: { home: string; laptop: Laptop; nowMs: number }): Promise<{ socket: string }> {
  const paths = serverPaths(home);
  await fs.promises.mkdir(paths.laptops, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(paths.laptops, 0o700);
  const record: KnownLaptop = { id: laptop.id, name: laptop.name, seenAt: new Date(nowMs).toISOString() };
  await writeAtomic({ target: paths.laptopRecord(laptop.id), data: `${JSON.stringify(record)}\n`, mode: 0o600 });
  const socket = paths.laptopSocket(laptop.id);
  await fs.promises.rm(socket, { force: true });
  return { socket };
}

/** The laptops that ever opened a tunnel here, the one seen last first. A record out of its form is left out. */
export async function knownLaptops({ home }: { home: string }): Promise<KnownLaptop[]> {
  const dir = serverPaths(home).laptops;
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
    throw new Error('knownLaptops: reading the laptops here', { cause: e });
  }
  const ids = names.flatMap((n) => (n.endsWith('.json') ? (parseLaptopId(n.slice(0, -'.json'.length)) ?? []) : []));
  const found = await Promise.all(
    ids.map(async (id): Promise<KnownLaptop | null> => {
      const v = await readJson(path.join(dir, `${id}.json`));
      if (!isRecord(v) || v['id'] !== id || !isIso(v['seenAt'])) return null;
      const name = parseLaptopName(v['name']);
      return name === null ? null : { id, name, seenAt: v['seenAt'] };
    }),
  );
  return found
    .filter((l): l is KnownLaptop => l !== null)
    .sort((a, b) => Date.parse(b.seenAt) - Date.parse(a.seenAt))
    .slice(0, MAX_LAPTOPS);
}

/** The laptops whose tunnel is up now, by id, sorted: one string, so a watch sees a change as a new value. */
export async function connectedLaptops({ home }: { home: string }): Promise<string> {
  const laptops = await knownLaptops({ home });
  const up = await Promise.all(laptops.map(async (l) => ((await listening(serverPaths(home).laptopSocket(l.id))) ? l.id : null)));
  return up.filter((id): id is LaptopId => id !== null).sort().join(',');
}

/** Where a session here came from. */
export interface Origin extends Laptop {
  /** UTC, ISO 8601: when it arrived. */
  at: string;
}

export async function recordOrigin({ home, id, laptop, nowMs }: { home: string; id: SessionId; laptop: Laptop; nowMs: number }): Promise<void> {
  const origin: Origin = { id: laptop.id, name: laptop.name, at: new Date(nowMs).toISOString() };
  await writeAtomic({ target: serverPaths(home).originOf(id), data: `${JSON.stringify(origin)}\n`, mode: 0o600 });
}

/** The laptop the session came from; null when that is not known (sent before laptops had ids, or a record out of form). */
export async function readOrigin({ home, id }: { home: string; id: SessionId }): Promise<Origin | null> {
  const v = await readJson(serverPaths(home).originOf(id));
  if (!isRecord(v) || !isIso(v['at'])) return null;
  const laptop = parseLaptopId(v['id']);
  const name = parseLaptopName(v['name']);
  return laptop === null || name === null ? null : { id: laptop, name, at: v['at'] };
}

/** The origins of these sessions, read at once; a session without one is left out. */
export async function readOrigins({ home, ids }: { home: string; ids: readonly SessionId[] }): Promise<Map<SessionId, Origin>> {
  const found = await Promise.all(ids.map(async (id) => [id, await readOrigin({ home, id })] as const));
  return new Map(found.flatMap(([id, o]) => (o === null ? [] : [[id, o] as const])));
}

export async function clearOrigin({ home, id }: { home: string; id: SessionId }): Promise<void> {
  await fs.promises.rm(serverPaths(home).originOf(id), { force: true });
}
