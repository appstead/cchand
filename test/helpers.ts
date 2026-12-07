// Real git repositories in temporary folders: an origin, and a clone of it for each machine.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();

export const tmp = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `cchand-${prefix}-`));

export function commitFile({ dir, name, text, message }: { dir: string; name: string; text: string; message: string }): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, 'add', name);
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
}

export function clone(origin: string, name: string): string {
  const dir = path.join(tmp(name), 'repo');
  git(path.dirname(dir), 'clone', '-q', origin, 'repo');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'config', 'commit.gpgsign', 'true'); // a signature that cannot be made: the saving must not ask for one
  return dir;
}

/** An origin with one commit on `main`, and a clone for the laptop and one for the server, both at that commit. */
export function machines(): { origin: string; laptop: string; server: string } {
  const origin = path.join(tmp('origin'), 'origin.git');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '--bare', '--initial-branch=main');
  const seed = clone(origin, 'seed');
  git(seed, 'config', 'commit.gpgsign', 'false');
  commitFile({ dir: seed, name: 'README.md', text: 'hello\n', message: 'init' });
  git(seed, 'push', '-q', 'origin', 'main');
  const laptop = clone(origin, 'laptop');
  const server = clone(origin, 'server');
  git(laptop, 'checkout', '-q', '-b', 'feat/x');
  return { origin, laptop, server };
}
