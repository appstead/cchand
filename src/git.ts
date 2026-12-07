// git as a process, in one repository. Everything that talks to git goes through here, so a test can use a real
// repository and a fake never has to imitate one.
import { execFile } from 'node:child_process';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

const MAX_OUTPUT = 256 * 1024 * 1024;

export class Git {
  constructor(readonly dir: string) {}

  /** Runs `git <args>` in the repository. Never throws for a failing command: the exit code says. */
  run(args: readonly string[], { env = {}, timeoutMs = 60_000 }: RunOptions = {}): Promise<ExecResult> {
    return new Promise((resolve) => {
      execFile(
        'git',
        [...args],
        { cwd: this.dir, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: timeoutMs },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });
  }

  /** The output of a command that must succeed. */
  async out(args: readonly string[], options?: RunOptions): Promise<string> {
    const r = await this.run(args, options);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim() || `exit ${r.code}`}`);
    return r.stdout.trim();
  }
}
