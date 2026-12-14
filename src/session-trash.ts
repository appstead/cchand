// Sessions deleted from the plugin: their transcripts (and the folder of their sub-agents) moved out of Claude Code's
// projects into `~/.cchand/trash/<id>-<time>/`, so `claude --resume` no longer lists them, and an Undo puts them back.
// A session Claude writes, or one away on a server, is not deleted. What waits there 30 days is deleted for good.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { clearHandoff, parseHandoff, readHandoff, recordHandoff, type Handoff } from './handoff.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { isActive, listSessions } from './sessions.js';

/** The most sessions one call deletes or puts back. */
export const MAX_TRASHED = 500;
export const TRASH_KEPT_MS = 30 * 24 * 60 * 60_000;

export const trashDir = (stateDir: string): string => path.join(stateDir, 'trash');

/** What a deleted session was: where its transcript goes back to, and the record of a move it had, if any. */
interface Entry {
  id: SessionId;
  file: string;
  at: string;
  handoff?: Handoff;
}

export interface Refusal {
  id: string;
  reason: 'no_session' | 'active' | 'away' | 'busy' | 'not_trashed' | 'taken';
  message: string;
}

const ENTRY = 'entry.json';

/** A rename, or a copy and a delete where the two are on different disks. */
async function move(from: string, to: string): Promise<void> {
  try {
    await fs.promises.rename(from, to);
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EXDEV')) throw e;
    await fs.promises.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.promises.rm(from, { recursive: true, force: true });
  }
}

async function isDir(p: string): Promise<boolean> {
  return (await fs.promises.lstat(p).catch(() => null))?.isDirectory() ?? false;
}

/**
 * Moves these sessions to the trash. Refused, each with why: one not here, one Claude writes, one on a server or
 * waiting there (bring it back first), one a job of this page is moving. A session that moved on to another laptop goes,
 * and its record with it.
 */
export async function trashSessions({ claudeDir, stateDir, ids, nowMs, busy }: { claudeDir: string; stateDir: string; ids: readonly SessionId[]; nowMs: number; busy: (id: SessionId) => boolean }): Promise<{ trashed: SessionId[]; refused: Refusal[] }> {
  const sessions = new Map((await listSessions({ claudeDir })).map((s) => [s.id, s]));
  const trashed: SessionId[] = [];
  const refused: Refusal[] = [];
  for (const id of new Set(ids)) {
    const s = sessions.get(id);
    if (s === undefined) {
      refused.push({ id, reason: 'no_session', message: `no session ${id} on this laptop` });
      continue;
    }
    if (isActive({ session: s, nowMs })) {
      refused.push({ id, reason: 'active', message: `Claude is writing ${id}: close it first` });
      continue;
    }
    if (busy(id)) {
      refused.push({ id, reason: 'busy', message: `${id} is being sent or brought back` });
      continue;
    }
    const handoff = await readHandoff({ stateDir, id });
    if (handoff !== null && handoff.moved === undefined) {
      refused.push({ id, reason: 'away', message: `${id} is on ${handoff.host}: bring it back first` });
      continue;
    }
    const dir = path.join(trashDir(stateDir), `${id}-${nowMs}`);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const entry: Entry = { id, file: s.file, at: new Date(nowMs).toISOString(), ...(handoff !== null && { handoff }) };
    await writeAtomic({ target: path.join(dir, ENTRY), data: `${JSON.stringify(entry)}\n`, mode: 0o600 });
    await move(s.file, path.join(dir, `${id}.jsonl`));
    // Its sub-agents' transcripts, beside it in a folder of its id.
    const own = path.join(path.dirname(s.file), id);
    if (await isDir(own)) await move(own, path.join(dir, id));
    if (handoff !== null) await clearHandoff({ stateDir, id });
    trashed.push(id);
  }
  return { trashed, refused };
}

function parseEntry(v: unknown): Entry | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const id = parseSessionId(r['id']);
  if (id === null || typeof r['file'] !== 'string' || !path.isAbsolute(r['file']) || path.basename(r['file']) !== `${id}.jsonl` || typeof r['at'] !== 'string') return null;
  const handoff = r['handoff'] === undefined ? null : parseHandoff(r['handoff']);
  return { id, file: r['file'], at: r['at'], ...(handoff !== null && handoff.id === id && { handoff }) };
}

/** The trash's entries, the newest first, each with its folder. */
async function entries(stateDir: string): Promise<{ dir: string; entry: Entry }[]> {
  const root = trashDir(stateDir);
  const names = await fs.promises.readdir(root).catch(() => [] as string[]);
  const out: { dir: string; entry: Entry }[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const text = await fs.promises.readFile(path.join(dir, ENTRY), 'utf8').catch(() => null);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const entry = parseEntry(parsed);
    if (entry !== null) out.push({ dir, entry });
  }
  return out.sort((a, b) => Date.parse(b.entry.at) - Date.parse(a.entry.at));
}

/** Puts sessions back where they were, the last deleted copy of each; one whose place is taken again stays in the trash. */
export async function restoreSessions({ stateDir, ids }: { stateDir: string; ids: readonly SessionId[] }): Promise<{ restored: SessionId[]; refused: Refusal[] }> {
  const all = await entries(stateDir);
  const restored: SessionId[] = [];
  const refused: Refusal[] = [];
  for (const id of new Set(ids)) {
    const found = all.find((e) => e.entry.id === id);
    if (found === undefined) {
      refused.push({ id, reason: 'not_trashed', message: `${id} is not in the trash` });
      continue;
    }
    const { dir, entry } = found;
    const own = path.join(path.dirname(entry.file), id);
    if ((await fs.promises.lstat(entry.file).catch(() => null)) !== null || (await fs.promises.lstat(own).catch(() => null)) !== null) {
      refused.push({ id, reason: 'taken', message: `a session ${id} is there again: the deleted one stays in the trash` });
      continue;
    }
    await fs.promises.mkdir(path.dirname(entry.file), { recursive: true });
    await move(path.join(dir, `${id}.jsonl`), entry.file);
    if (await isDir(path.join(dir, id))) await move(path.join(dir, id), own);
    if (entry.handoff !== undefined && (await readHandoff({ stateDir, id })) === null) await recordHandoff({ stateDir, handoff: entry.handoff });
    await fs.promises.rm(dir, { recursive: true, force: true });
    restored.push(id);
  }
  return { restored, refused };
}

/** Deletes for good what was deleted more than 30 days ago; returns how many went. */
export async function pruneTrash({ stateDir, nowMs }: { stateDir: string; nowMs: number }): Promise<number> {
  let gone = 0;
  for (const { dir, entry } of await entries(stateDir)) {
    if (nowMs - Date.parse(entry.at) <= TRASH_KEPT_MS) continue;
    await fs.promises.rm(dir, { recursive: true, force: true });
    gone++;
  }
  return gone;
}
