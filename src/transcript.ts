// Putting a session's transcript on a machine without ever losing a version of it. A transcript only grows, so of two
// copies of one session either one is the beginning of the other, or they have split. Only the first case is merged
// (the shorter is replaced by the longer, the shorter kept aside); a split is refused and nothing is written.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findSession } from './sessions.js';
import type { SessionId } from './session-id.js';

/** How the copy here relates to the copy that arrives. */
export type Relation = 'same' | 'incoming-ahead' | 'here-ahead' | 'diverged';

const CHUNK = 64 * 1024;

/** The folder name Claude Code uses for a working directory: every character that is not a letter or a digit becomes `-`. */
export function folderOf(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

async function endsWithNewline(handle: fs.promises.FileHandle, size: number): Promise<boolean> {
  if (size === 0) return true;
  const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
  return buffer[0] === 0x0a;
}

/**
 * Whether `incoming` continues `here`, the other way round, or neither. Compared in chunks: a transcript can be large.
 * The shorter one counts as the beginning of the longer only when it ends at a line: a cut-off line means one of the
 * two was being written, and that is not a version to build on.
 */
export async function relate({ here, incoming }: { here: string; incoming: string }): Promise<Relation> {
  const a = await fs.promises.open(here, 'r');
  try {
    const b = await fs.promises.open(incoming, 'r');
    try {
      const [sa, sb] = [(await a.stat()).size, (await b.stat()).size];
      const common = Math.min(sa, sb);
      for (let at = 0; at < common; at += CHUNK) {
        const n = Math.min(CHUNK, common - at);
        const [x, y] = await Promise.all([a.read(Buffer.alloc(n), 0, n, at), b.read(Buffer.alloc(n), 0, n, at)]);
        if (!x.buffer.subarray(0, x.bytesRead).equals(y.buffer.subarray(0, y.bytesRead))) return 'diverged';
      }
      if (sa === sb) return 'same';
      return sa < sb
        ? (await endsWithNewline(a, sa)) ? 'incoming-ahead' : 'diverged'
        : (await endsWithNewline(b, sb)) ? 'here-ahead' : 'diverged';
    } finally {
      await b.close();
    }
  } finally {
    await a.close();
  }
}

export type InstallResult =
  | { ok: true; outcome: 'created' | 'unchanged' | 'updated'; file: string; /** The copy that was replaced, kept next to it. */ kept?: string }
  | { ok: false; relation: 'here-ahead' | 'diverged'; file: string };

export interface InstallArgs {
  claudeDir: string;
  id: SessionId;
  /** The working directory of the session: where a copy new to this machine is put. */
  cwd: string;
  /** The transcript that arrives. */
  source: string;
  now?: () => number;
}

async function copyInto({ source, target }: { source: string; target: string }): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    await fs.promises.copyFile(source, tmp);
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

/** Puts the arriving transcript where `claude --resume` finds it, or says why it did not. */
export async function installTranscript({ claudeDir, id, cwd, source, now = Date.now }: InstallArgs): Promise<InstallResult> {
  // A session already here stays in the folder it is in, wherever that is.
  const existing = await findSession({ claudeDir, id });
  const target = existing?.file ?? path.join(claudeDir, 'projects', folderOf(cwd), `${id}.jsonl`);
  if (existing === null) {
    await copyInto({ source, target });
    return { ok: true, outcome: 'created', file: target };
  }
  const relation = await relate({ here: target, incoming: source });
  if (relation === 'same') return { ok: true, outcome: 'unchanged', file: target };
  if (relation !== 'incoming-ahead') return { ok: false, relation, file: target };
  // `.bak-…` does not end in `.jsonl`, so the kept copy is not a session of its own.
  const kept = `${target}.bak-${now()}`;
  await fs.promises.copyFile(target, kept);
  await copyInto({ source, target });
  return { ok: true, outcome: 'updated', file: target, kept };
}
