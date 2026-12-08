// git as a process, in one repository. Everything that talks to git goes through here, so a test can use a real
// repository and a fake never has to imitate one.
import { exec, type ExecResult } from './exec.js';

export interface RunOptions {
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export class Git {
  constructor(readonly dir: string) {}

  /** Runs `git <args>` in the repository. Never throws for a failing command: the exit code says. */
  run(args: readonly string[], { env = {}, timeoutMs = 60_000 }: RunOptions = {}): Promise<ExecResult> {
    return exec('git', args, { cwd: this.dir, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, timeoutMs });
  }

  /** The output of a command that must succeed. */
  async out(args: readonly string[], options?: RunOptions): Promise<string> {
    const r = await this.run(args, options);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim() || `exit ${r.code}`}`);
    return r.stdout.trim();
  }
}
