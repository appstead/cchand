// A program run to its end, its output kept. Every child process of cchand starts here.
import { execFile } from 'node:child_process';

export interface ExecResult {
  /** The exit code; 127 when the program is not there, as a shell says it. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const MAX_OUTPUT = 256 * 1024 * 1024;
const NOT_FOUND = 127;

/** Runs `command args…` without a shell. Never throws for a failing program: the exit code says. */
export function exec(command: string, args: readonly string[], { cwd, env, timeoutMs = 60_000 }: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { cwd, env, encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: timeoutMs }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : error.code === 'ENOENT' ? NOT_FOUND : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

/** Where a program runs: this machine, or (later) the server over ssh. Tests give a fake that answers as the program would. */
export interface Runner {
  run(command: string, args: readonly string[]): Promise<ExecResult>;
}

/** Runs on this machine, with a bound: a program that hangs must not hang cchand. */
export const localRunner: Runner = { run: (command, args) => exec(command, args, { env: process.env, timeoutMs: 30_000 }) };
