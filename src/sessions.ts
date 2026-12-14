// The sessions Claude Code keeps on this machine: `<config>/projects/<folder>/<id>.jsonl`, one folder per working
// directory. Only the top level of each folder is read (a session's own sub-folders hold its sub-agents), only regular
// files (a link could lead anywhere), and only names that are session ids.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseSessionId, type SessionId } from './session-id.js';

export interface Session {
  id: SessionId;
  file: string;
  /** The folder under `projects/` the transcript is in: the working directory with each non-alphanumeric character as `-`. */
  folder: string;
  /** The working directory the session ran in, as its transcript records it; null when no line says. */
  cwd: string | null;
  /** The name it goes by (see `metaOf`); null when it has none and no prompt yet. */
  title: string | null;
  size: number;
  mtimeMs: number;
}

/** Where Claude Code keeps its files: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeDir({ env, home }: { env: Readonly<Record<string, string | undefined>>; home: string }): string {
  const set = env['CLAUDE_CONFIG_DIR'];
  return set !== undefined && set !== '' ? set : path.join(home, '.claude');
}

/** How much of a transcript is read from each end: its working directory and first prompt are near its start, the name it goes by near its end. */
const END_BYTES = 256 * 1024;
/** The longest name shown: a first prompt is cut there. */
export const MAX_TITLE = 120;

interface Meta {
  cwd: string | null;
  title: string | null;
}

/** Each transcript's working directory and name, read again only once it changed: the list is read every few seconds. */
const metaCache = new Map<string, { size: number; mtimeMs: number; meta: Meta }>();

const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : null);

/** What a person typed: not a command's output, a reminder or a caveat Claude Code put in their name. */
function promptOf(line: Record<string, unknown>): string | null {
  if (line['type'] !== 'user' || line['isMeta'] === true) return null;
  const message = line['message'];
  if (typeof message !== 'object' || message === null || !('content' in message)) return null;
  const content = message.content;
  const said = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: unknown) => (typeof c === 'object' && c !== null && 'type' in c && c.type === 'text' && 'text' in c && typeof c.text === 'string' ? c.text : '')).join(' ') : '';
  const text = said.trim();
  return text.startsWith('<') || text.startsWith('Caveat:') ? null : textOf(text);
}

async function readEnds(file: string, size: number): Promise<{ head: string[]; tail: string[] }> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const read = async (at: number, length: number): Promise<string> => {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, at);
      return buffer.subarray(0, bytesRead).toString('utf8');
    };
    if (size <= 2 * END_BYTES) return { head: (await read(0, size)).split('\n'), tail: [] };
    // A line cut by either limit is not looked at.
    const head = (await read(0, END_BYTES)).split('\n').slice(0, -1);
    const tail = (await read(size - END_BYTES, END_BYTES)).split('\n').slice(1);
    return { head, tail };
  } finally {
    await handle.close();
  }
}

/**
 * Where the session ran, and the name it goes by: the one given with /rename, else the one Claude Code gave it, else
 * its summary, else its first prompt. A name written again later wins.
 */
async function metaOf(file: string, size: number): Promise<Meta> {
  const { head, tail } = await readEnds(file, size);
  let cwd: string | null = null;
  let prompt: string | null = null;
  const named: { custom: string | null; ai: string | null; summary: string | null } = { custom: null, ai: null, summary: null };
  for (const raw of [...head, ...tail]) {
    if (raw === '') continue;
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof line !== 'object' || line === null || Array.isArray(line)) continue;
    const l = line as Record<string, unknown>;
    if (cwd === null && typeof l['cwd'] === 'string' && l['cwd'] !== '') cwd = l['cwd'];
    if (l['type'] === 'custom-title') named.custom = textOf(l['customTitle']) ?? named.custom;
    else if (l['type'] === 'ai-title') named.ai = textOf(l['aiTitle']) ?? named.ai;
    else if (l['type'] === 'summary') named.summary = textOf(l['summary']) ?? named.summary;
    else if (prompt === null) prompt = promptOf(l);
  }
  return { cwd, title: named.custom ?? named.ai ?? named.summary ?? prompt };
}

async function cachedMeta(file: string, stat: fs.Stats): Promise<Meta> {
  const known = metaCache.get(file);
  if (known !== undefined && known.size === stat.size && known.mtimeMs === stat.mtimeMs) return known.meta;
  const meta = await metaOf(file, stat.size);
  metaCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, meta });
  return meta;
}

/** Every session under `<claude dir>/projects`, the most recently written first. A missing folder is no sessions. */
export async function listSessions({ claudeDir: dir }: { claudeDir: string }): Promise<Session[]> {
  const projects = path.join(dir, 'projects');
  let folders: fs.Dirent[];
  try {
    folders = await fs.promises.readdir(projects, { withFileTypes: true });
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
    throw e;
  }
  const found: Session[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    for (const entry of await fs.promises.readdir(path.join(projects, folder.name), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = parseSessionId(entry.name.slice(0, -'.jsonl'.length));
      if (id === null) continue;
      const file = path.join(projects, folder.name, entry.name);
      const stat = await fs.promises.stat(file);
      const { cwd, title } = await cachedMeta(file, stat);
      seen.add(file);
      found.push({ id, file, folder: folder.name, cwd, title, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  for (const file of metaCache.keys()) if (!seen.has(file)) metaCache.delete(file);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The session with this id, or null. The same id in two folders (a session resumed from another directory) is the one written last. */
export async function findSession({ claudeDir: dir, id }: { claudeDir: string; id: SessionId }): Promise<Session | null> {
  return (await listSessions({ claudeDir: dir })).find((s) => s.id === id) ?? null;
}

/** A transcript written this recently belongs to a running `claude`: handing it over now would leave two writers. */
export const ACTIVE_WITHIN_MS = 2 * 60 * 1000;

export function isActive({ session, nowMs, within = ACTIVE_WITHIN_MS }: { session: Session; nowMs: number; within?: number }): boolean {
  return nowMs - session.mtimeMs < within;
}
