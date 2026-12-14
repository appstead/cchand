// The record a machine keeps of a session it handed to another one: where it went, and the hash of the transcript as
// it left. While it is there the session belongs to the other machine; opening it here is warned about.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { parseLaptopName } from './laptop-id.js';
import { parseSessionId, type SessionId } from './session-id.js';

export interface Handoff {
  id: SessionId;
  /** The ssh host it went to, as the user named it. */
  host: string;
  /** sha256 of the transcript as it left: a copy here that differs was written after the handoff. */
  sha256: string;
  /** The session's working directory on this machine: where its code comes back to. */
  cwd: string;
  /** UTC, ISO 8601. */
  at: string;
  /** Sent to wait on the server for another laptop: its name. */
  for?: string;
  /** That laptop took it: the session goes on there, and going on here splits it. */
  moved?: { to: string; at: string };
}

/** An ssh host as `push --to` takes it: a name, an address, `user@host`; never an option or a path. */
const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@:[\]-]{0,254}$/;

export const isHost = (value: string): boolean => HOST.test(value);

const fileOf = ({ stateDir, id }: { stateDir: string; id: SessionId }): string => path.join(stateDir, 'handoffs', `${id}.json`);

export async function recordHandoff({ stateDir, handoff }: { stateDir: string; handoff: Handoff }): Promise<void> {
  if (!isHost(handoff.host)) throw new Error(`recordHandoff: not an ssh host: ${handoff.host}`);
  await writeAtomic({ target: fileOf({ stateDir, id: handoff.id }), data: `${JSON.stringify(handoff)}\n`, mode: 0o644 });
}

export function parseHandoff(value: unknown): Handoff | null {
  if (typeof value !== 'object' || value === null) return null;
  const v: Record<string, unknown> = { ...value };
  const id = parseSessionId(v['id']);
  const { host, sha256, at, cwd } = v;
  if (id === null || typeof host !== 'string' || !isHost(host)) return null;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  const forName = v['for'] === undefined ? undefined : parseLaptopName(v['for']);
  if (forName === null) return null;
  const moved = v['moved'];
  let movedTo: Handoff['moved'];
  if (moved !== undefined) {
    const m: Record<string, unknown> = typeof moved === 'object' && moved !== null ? { ...moved } : {};
    const to = parseLaptopName(m['to']);
    if (to === null || typeof m['at'] !== 'string' || !Number.isFinite(Date.parse(m['at']))) return null;
    movedTo = { to, at: m['at'] };
  }
  return { id, host, sha256, at, cwd, ...(forName !== undefined && { for: forName }), ...(movedTo !== undefined && { moved: movedTo }) };
}

/** The record of this session, or null when it was not handed off. A record that cannot be read is an error, not "not handed off". */
export async function readHandoff({ stateDir, id }: { stateDir: string; id: SessionId }): Promise<Handoff | null> {
  const file = fileOf({ stateDir, id });
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`readHandoff: ${file} is not valid JSON`, { cause: e });
  }
  const handoff = parseHandoff(parsed);
  if (handoff === null || handoff.id !== id) throw new Error(`readHandoff: ${file} is not a handoff record of ${id}`);
  return handoff;
}

/** Notes that the laptop `to` took the session: it went on there. */
export async function markMoved({ stateDir, id, to, at }: { stateDir: string; id: SessionId; to: string; at: string }): Promise<void> {
  const handoff = await readHandoff({ stateDir, id });
  if (handoff === null) return;
  await recordHandoff({ stateDir, handoff: { ...handoff, moved: { to, at } } });
}

/** Forgets the handoff: the session belongs to this machine again. No record is not an error. */
export async function clearHandoff({ stateDir, id }: { stateDir: string; id: SessionId }): Promise<void> {
  await fs.promises.rm(fileOf({ stateDir, id }), { force: true });
}

/** The sessions handed off from this machine whose working directory is `cwd`. */
export async function handoffsIn({ stateDir, cwd }: { stateDir: string; cwd: string }): Promise<Handoff[]> {
  return (await allHandoffs({ stateDir })).filter((h) => h.cwd === cwd);
}

/** Every session handed off from this machine. */
export async function allHandoffs({ stateDir }: { stateDir: string }): Promise<Handoff[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(path.join(stateDir, 'handoffs'));
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
    throw e;
  }
  const found: Handoff[] = [];
  for (const name of names) {
    const id = name.endsWith('.json') ? parseSessionId(name.slice(0, -'.json'.length)) : null;
    if (id === null) continue;
    const handoff = await readHandoff({ stateDir, id });
    if (handoff !== null) found.push(handoff);
  }
  return found;
}
