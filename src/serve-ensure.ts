// `cchand serve --ensure`: the serve that runs, or one started in tmux, so that a tool on a laptop (the Claudestrator
// plugin) can ask for it over ssh and get its owner's socket and token back. Two asking at once start one serve.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runner } from './exec.js';
import { isAlive, takeLock } from './lock.js';
import { ownerAnswers, readOwner, type Owner } from './owner.js';

/** The tmux session `serve` runs in, as part 4 of the guide names it. */
export const UI_SESSION = 'cchand-ui';
const ENSURE_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
const LOG_LINES = 20;

export type EnsureResult = { ok: true; owner: Owner; started: boolean } | { ok: false; reason: 'no_tmux' | 'serve_failed' | 'timeout'; message: string };

export interface EnsureArgs {
  stateDir: string;
  /** Runs tmux. */
  runner: Runner;
  /** The shell line that runs serve, its output going to `serve.log`. */
  command: string;
  nowMs: () => number;
  pause: (ms: number) => Promise<void>;
  timeoutMs?: number;
  alive?: (pid: number) => boolean;
}

export const serveLog = (stateDir: string): string => path.join(stateDir, 'serve.log');

/** The serve `owner.json` names, if it runs and answers. */
async function running({ stateDir, alive }: { stateDir: string; alive: (pid: number) => boolean }): Promise<Owner | null> {
  const owner = await readOwner({ stateDir });
  return owner !== null && alive(owner.pid) && (await ownerAnswers({ owner })) ? owner : null;
}

async function lastLines(file: string): Promise<string> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
  return text.trimEnd().split('\n').slice(-LOG_LINES).join('\n');
}

export async function ensureServe({ stateDir, runner, command, nowMs, pause, timeoutMs = ENSURE_TIMEOUT_MS, alive = isAlive }: EnsureArgs): Promise<EnsureResult> {
  const deadline = nowMs() + timeoutMs;
  const timeout = (): EnsureResult => ({ ok: false, reason: 'timeout', message: `cchand serve did not answer within ${timeoutMs / 1000} s; see ${serveLog(stateDir)}` });
  const up = await running({ stateDir, alive });
  if (up !== null) return { ok: true, owner: up, started: false };

  // Another --ensure may be starting it: wait for its lock, then look again.
  const lockFile = path.join(stateDir, 'serve.lock');
  let lock = await takeLock({ file: lockFile, alive });
  while (!lock.ok) {
    if (nowMs() >= deadline) return timeout();
    await pause(POLL_MS);
    lock = await takeLock({ file: lockFile, alive });
  }
  try {
    const now = await running({ stateDir, alive });
    if (now !== null) return { ok: true, owner: now, started: false };
    const has = await runner.run('tmux', ['has-session', '-t', `=${UI_SESSION}`]);
    if (has.code === 127) return { ok: false, reason: 'no_tmux', message: 'tmux is not installed on the server: cchand serve runs in it' };
    // A session of that name with no serve answering is one starting (or one the user runs by hand): it is waited for.
    if (has.code !== 0) {
      const started = await runner.run('tmux', ['new-session', '-d', '-s', UI_SESSION, command]);
      if (started.code !== 0) return { ok: false, reason: 'serve_failed', message: `tmux did not start cchand serve: ${started.stderr.trim() || `exit ${started.code}`}` };
    }
    while (nowMs() < deadline) {
      await pause(POLL_MS);
      const owner = await running({ stateDir, alive });
      if (owner !== null) return { ok: true, owner, started: true };
      if ((await runner.run('tmux', ['has-session', '-t', `=${UI_SESSION}`])).code !== 0) {
        return { ok: false, reason: 'serve_failed', message: `cchand serve stopped as it started:\n${await lastLines(serveLog(stateDir))}` };
      }
    }
    return timeout();
  } finally {
    await lock.release();
  }
}
