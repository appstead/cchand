// Real git repositories in temporary folders: an origin, and a clone of it for each machine.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from '../src/exec.js';
import type { Remote } from '../src/remote.js';
import { parseLaptopId, type Laptop } from '../src/laptop-id.js';

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();

export const tmp = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `cchand-${prefix}-`));

/** A server home short enough for a laptop's socket under it: a Unix socket path is at most 104 bytes on macOS. */
export const serverHome = (): string => fs.mkdtempSync('/tmp/cchand-s-');

const laptopId = (text: string): Laptop['id'] => {
  const id = parseLaptopId(text);
  if (id === null) throw new Error(`not a laptop id: ${text}`);
  return id;
};

export const MAC: Laptop = { id: laptopId('3f1c9a52-7d4e-4b8a-9c61-0a2b3c4d5e6f'), name: 'mac' };
export const LINUX: Laptop = { id: laptopId('8e2d4f60-1a3b-4c5d-8e9f-a0b1c2d3e4f5'), name: 'thinkpad' };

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

/** One line of a transcript of session `id`, as Claude Code writes them. */
export const sessionLine = ({ id, n, cwd }: { id: string; n: number | string; cwd: string }): string => `${JSON.stringify({ sessionId: id, cwd, n })}\n`;

/**
 * A laptop with a session of `id` in a repo: committed work, unsaved work in `pkg/`, a transcript last written at
 * `oldMs` (so not active), an agent, and a hook that names a path of this machine.
 */
export function laptopWithSession({ id, oldMs }: { id: string; oldMs: number }): { home: string; claudeDir: string; stateDir: string; repo: string; transcript: string } {
  const { laptop: repo } = machines();
  fs.mkdirSync(path.join(repo, 'pkg'));
  fs.writeFileSync(path.join(repo, 'pkg', 'wip.txt'), 'unsaved\n');
  const home = tmp('laptop-home');
  const claudeDir = path.join(home, '.claude');
  const cwd = path.join(repo, 'pkg');
  const transcript = path.join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, sessionLine({ id, n: 1, cwd }) + sessionLine({ id, n: 2, cwd }));
  fs.utimesSync(transcript, new Date(oldMs), new Date(oldMs));
  fs.mkdirSync(path.join(claudeDir, 'agents'));
  fs.writeFileSync(path.join(claudeDir, 'agents', 'planner.md'), '# Planner\n');
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `${home}/bin/guard` }] }] } }));
  return { home, claudeDir, stateDir: path.join(home, '.cchand'), repo, transcript };
}

/** cchand's own script, as built: what the server runs. */
export const CLI_SCRIPT = fileURLToPath(new URL('../src/cli.js', import.meta.url));

/** A server home with fake `claude` and `tmux` first on its PATH; tmux writes what it was asked to `tmux.log`. */
export function server(): { home: string; bin: string } {
  const home = tmp('server-home');
  const bin = tmp('server-bin');
  const script = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script('claude', `case "$1" in --version) echo "2.1.337 (Claude Code)";; auth) echo '{"loggedIn":true,"loginExpiresAt":null}';; esac`);
  script('tmux', `echo "$*" >> "$HOME/tmux.log"\ncase "$1" in has-session|capture-pane) exit 1;; esac`);
  return { home, bin };
}

export function fakeRemote({ home, bin }: { home: string; bin: string }): Remote {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}` };
  delete env['CLAUDE_CONFIG_DIR'];
  return {
    host: 'droplet',
    run: (command, args, options = {}) =>
      command === 'cchand' ? exec(process.execPath, [CLI_SCRIPT, ...args], { cwd: home, env: { ...env, ...options.env } }) : exec(command, args, { cwd: home, env: { ...env, ...options.env } }),
    upload: ({ from, to }) => fs.promises.cp(from, path.join(home, to), { recursive: true }),
    download: ({ from, to }) => fs.promises.cp(path.join(home, from), to, { recursive: true }),
  };
}

