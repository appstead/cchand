// What the server changed in a session's code since it arrived, for the bring-back screen: files with their kind of
// change, commits, lines added and removed, saved or not. Read from its worktree; nothing leaves but names and counts.
import * as fs from 'node:fs';
import { Git } from './git.js';
import { arrivedRef } from './server.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';

export interface Changes {
  /** The first MAX_FILES; `total` says how many there are. */
  files: { status: 'A' | 'M' | 'D' | 'T' | '?'; path: string }[];
  total: number;
  commits: number;
  added: number;
  removed: number;
}

const MAX_FILES = 50;
const STATUS: ReadonlySet<string> = new Set(['A', 'M', 'D', 'T']);

/** The changes of a session that runs here, or null when it does not, or arrived without a commit to compare with. */
export async function serverChanges({ home, id }: { home: string; id: SessionId }): Promise<Changes | null> {
  const work = serverPaths(home).workOf(id);
  if (!(await fs.promises.access(work).then(() => true, () => false))) return null;
  const git = new Git(work);
  const base = (await git.run(['rev-parse', '--verify', '--quiet', `${arrivedRef(id)}^{commit}`])).stdout.trim();
  if (base === '') return null;
  const [count, names, numbers, untracked] = await Promise.all([
    git.out(['rev-list', '--count', `${base}..HEAD`]),
    git.out(['diff', '--no-renames', '--name-status', '-z', base]),
    git.out(['diff', '--no-renames', '--numstat', '-z', base]),
    git.out(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const files: Changes['files'] = [];
  const parts = names.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] ?? '';
    files.push({ status: STATUS.has(status) ? (status as 'A' | 'M' | 'D' | 'T') : 'M', path: parts[i + 1] ?? '' });
  }
  for (const p of untracked.split('\0')) if (p !== '') files.push({ status: '?', path: p });
  let added = 0;
  let removed = 0;
  for (const entry of numbers.split('\0')) {
    const [a, r] = entry.split('\t');
    // A binary file counts as "-": no lines.
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  return { files: files.slice(0, MAX_FILES), total: files.length, commits: Number(count) || 0, added, removed };
}
