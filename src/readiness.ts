// Whether a machine can take a session: `claude` is there, and it is signed in. Asked through a runner, so the same
// check runs on this machine and, later, over ssh on the server.
import { exec, type ExecResult } from './exec.js';

export interface Runner {
  run(command: string, args: readonly string[]): Promise<ExecResult>;
}

/** Runs on this machine, with a bound: a `claude` that hangs must not hang the check. */
export const localRunner: Runner = { run: (command, args) => exec(command, args, { env: process.env, timeoutMs: 30_000 }) };

export type Login =
  | { state: 'signed-in'; /** When the login ends, as `claude auth status` says; null for a key that does not end. */ expiresAt: string | null }
  | { state: 'signed-out' }
  /** Signed out, and the login it had has run out: screen 5 asks to sign in again. */
  | { state: 'expired'; expiredAt: string }
  /** `claude auth status` said nothing this version of cchand can read. */
  | { state: 'unknown' };

export interface Readiness {
  /** The version `claude --version` names; null when there is no `claude`. */
  claude: string | null;
  login: Login;
  /** Whether a session may be sent here. */
  ready: boolean;
}

const MAX_VERSION_LENGTH = 40;

function versionOf(r: ExecResult): string | null {
  if (r.code !== 0) return null;
  const first = r.stdout.split('\n')[0]?.trim() ?? '';
  return first.match(/^\d+\.\d+\.\d+\S*/)?.[0] ?? (first.slice(0, MAX_VERSION_LENGTH) || 'unknown');
}

/** Reads `claude auth status --json`; it exits with 1 when signed out, so the output is read whatever the code. */
export function parseLogin({ stdout, nowMs }: { stdout: string; nowMs: number }): Login {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { state: 'unknown' };
  }
  if (typeof parsed !== 'object' || parsed === null || !('loggedIn' in parsed) || typeof parsed.loggedIn !== 'boolean') return { state: 'unknown' };
  const raw = 'loginExpiresAt' in parsed ? parsed.loginExpiresAt : null;
  const expiresAt = typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? raw : null;
  if (parsed.loggedIn) return { state: 'signed-in', expiresAt };
  return expiresAt !== null && Date.parse(expiresAt) <= nowMs ? { state: 'expired', expiredAt: expiresAt } : { state: 'signed-out' };
}

export async function checkReadiness({ runner, nowMs }: { runner: Runner; nowMs: number }): Promise<Readiness> {
  const claude = versionOf(await runner.run('claude', ['--version']));
  if (claude === null) return { claude, login: { state: 'unknown' }, ready: false };
  const login = parseLogin({ stdout: (await runner.run('claude', ['auth', 'status', '--json'])).stdout, nowMs });
  return { claude, login, ready: login.state === 'signed-in' };
}
