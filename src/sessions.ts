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
  size: number;
  mtimeMs: number;
}

/** Where Claude Code keeps its files: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeDir({ env, home }: { env: Readonly<Record<string, string | undefined>>; home: string }): string {
  const set = env['CLAUDE_CONFIG_DIR'];
  return set !== undefined && set !== '' ? set : path.join(home, '.claude');
}

/** How much of a transcript is read to find its working directory: it is on the first lines that have one. */
const HEAD_BYTES = 256 * 1024;

async function cwdOf(file: string): Promise<string | null> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    // The last line may be cut off by the limit: it is not looked at unless the whole file was read.
    for (const line of bytesRead === HEAD_BYTES ? lines.slice(0, -1) : lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed === 'object' && parsed !== null && 'cwd' in parsed && typeof parsed.cwd === 'string' && parsed.cwd !== '') return parsed.cwd;
    }
    return null;
  } finally {
    await handle.close();
  }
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
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    for (const entry of await fs.promises.readdir(path.join(projects, folder.name), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = parseSessionId(entry.name.slice(0, -'.jsonl'.length));
      if (id === null) continue;
      const file = path.join(projects, folder.name, entry.name);
      const stat = await fs.promises.stat(file);
      found.push({ id, file, folder: folder.name, cwd: await cwdOf(file), size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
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
