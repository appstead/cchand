// The other machine, as the laptop reaches it: a program run in the remote user's home folder, and a folder copied
// there or back. Over ssh and scp here; tests give a fake that runs on this machine in a temporary home.
import * as path from 'node:path';
import { exec, type ExecResult } from './exec.js';
import { isHost } from './handoff.js';

export interface RunRemoteOptions {
  /** Set for the program only. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface Remote {
  readonly host: string;
  /** Runs `command args…` in the remote home folder; the arguments arrive as they are, whatever the remote shell. */
  run(command: string, args: readonly string[], options?: RunRemoteOptions): Promise<ExecResult>;
  /** Copies a local folder to `to`, a path under the remote home that does not exist yet. */
  upload(args: { from: string; to: string }): Promise<void>;
  /** Copies the remote folder `from`, under the remote home, to the local path `to`, which does not exist yet. */
  download(args: { from: string; to: string }): Promise<void>;
}

/** One word for a POSIX shell: inside single quotes nothing is special but the quote itself. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** A path under the home folder as scp takes it: relative, plain, never an option or another host. */
const HOME_PATH = /^(?!-)[A-Za-z0-9._/-]{1,500}$/;

function checkHomePath(p: string): string {
  if (!HOME_PATH.test(p) || p.split('/').some((part) => part === '..' || part === '')) throw new Error(`not a path under the remote home: ${p}`);
  return p;
}

const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];
const COPY_TIMEOUT_MS = 30 * 60_000;

/** The remote command line: `env` so the variables reach the program in any login shell, every word quoted. */
export function remoteCommand({ command, args, env = {} }: { command: string; args: readonly string[]; env?: Readonly<Record<string, string>> }): string {
  const vars = Object.entries(env).map(([k, v]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`not an environment variable name: ${k}`);
    return shellQuote(`${k}=${v}`);
  });
  return ['env', ...vars, shellQuote(command), ...args.map(shellQuote)].join(' ');
}

export function sshRemote(host: string): Remote {
  if (!isHost(host)) throw new Error(`not an ssh host: ${host}`);
  const failed = (what: string, r: ExecResult): Error => new Error(`${what} on ${host}: ${r.stderr.trim() || `exit ${r.code}`}`);
  return {
    host,
    run: (command, args, { env, timeoutMs = 10 * 60_000 } = {}) =>
      exec('ssh', [...SSH_OPTIONS, host, '--', remoteCommand({ command, args, ...(env === undefined ? {} : { env }) })], { env: process.env, timeoutMs }),
    // Local paths go to scp absolute: it takes a word with a `:` before any `/` for a host.
    upload: async ({ from, to }) => {
      const r = await exec('scp', ['-q', '-r', ...SSH_OPTIONS, '--', path.resolve(from), `${host}:${checkHomePath(to)}`], { env: process.env, timeoutMs: COPY_TIMEOUT_MS });
      if (r.code !== 0) throw failed(`copying ${from} to ${to}`, r);
    },
    download: async ({ from, to }) => {
      const r = await exec('scp', ['-q', '-r', ...SSH_OPTIONS, '--', `${host}:${checkHomePath(from)}`, path.resolve(to)], { env: process.env, timeoutMs: COPY_TIMEOUT_MS });
      if (r.code !== 0) throw failed(`copying ${from} from it`, r);
    },
  };
}
