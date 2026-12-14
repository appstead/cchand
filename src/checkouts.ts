// Where a session taken from the server goes on this laptop: a checkout of the same repository, matched by its origin.
// The server never names a path here. The choice is kept in `~/.cchand/checkouts.json` (0600), by origin.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './atomic.js';
import { Git } from './git.js';
import { isRemote, remoteOf } from './git-remote.js';
import { listSessions } from './sessions.js';

export type Checkout = { ok: true; dir: string } | { ok: false; reason: 'need_checkout' | 'wrong_checkout'; message: string; candidates: string[] };

const fileOf = (stateDir: string): string => path.join(stateDir, 'checkouts.json');

async function readChoices(stateDir: string): Promise<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(fileOf(stateDir), 'utf8'));
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return {};
    throw new Error(`reading ${fileOf(stateDir)}`, { cause: e });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => isRemote(e[0]) && typeof e[1] === 'string' && path.isAbsolute(e[1])));
}

async function writeChoices({ stateDir, choices }: { stateDir: string; choices: Record<string, string> }): Promise<void> {
  await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeAtomic({ target: fileOf(stateDir), data: `${JSON.stringify(choices, null, 2)}\n`, mode: 0o600 });
}

async function remember({ stateDir, remote, dir }: { stateDir: string; remote: string; dir: string }): Promise<void> {
  await writeChoices({ stateDir, choices: { ...(await readChoices(stateDir)), [remote]: dir } });
}

/** The checkouts chosen, by origin. */
export async function listCheckouts({ stateDir }: { stateDir: string }): Promise<{ remote: string; dir: string }[]> {
  return Object.entries(await readChoices(stateDir)).map(([remote, dir]) => ({ remote, dir })).sort((a, b) => a.remote.localeCompare(b.remote));
}

/** Chooses another checkout for an origin: one whose own origin is that one. */
export async function chooseCheckout({ stateDir, remote, dir }: { stateDir: string; remote: string; dir: string }): Promise<{ ok: true; dir: string } | { ok: false; reason: 'wrong_checkout'; message: string }> {
  const top = path.isAbsolute(dir) ? await topOf(dir) : null;
  if (top === null) return { ok: false, reason: 'wrong_checkout', message: `${dir} is not in a git repository` };
  if ((await remoteOf(top)) !== remote) return { ok: false, reason: 'wrong_checkout', message: `the origin of ${top} is not ${remote}` };
  await remember({ stateDir, remote, dir: top });
  return { ok: true, dir: top };
}

export async function forgetCheckout({ stateDir, remote }: { stateDir: string; remote: string }): Promise<void> {
  const { [remote]: _gone, ...rest } = await readChoices(stateDir);
  await writeChoices({ stateDir, choices: rest });
}

/**
 * The top of the git checkout `dir` is in, or null when it is in none. Reached from `dir` as it is written, not with
 * links resolved as `--show-toplevel` does: Claude names a session's folder by the path it was started in.
 */
async function topOf(dir: string): Promise<string | null> {
  const r = await new Git(dir).run(['rev-parse', '--show-cdup']).catch(() => null);
  return r !== null && r.code === 0 ? path.resolve(dir, r.stdout.trim()) : null;
}

export interface FindArgs {
  stateDir: string;
  claudeDir: string;
  /** The repository's origin as the session's manifest names it; null when it had none. */
  remote: string | null;
  /** Its folder's name on the laptop it came from. */
  repo: string;
  /** The checkout the user named, if any. */
  into: string | null;
}

/**
 * The checkout to take the session into: the one named, else the one chosen before for this origin, else the only
 * checkout of it among this laptop's own sessions. None or several: the user names one.
 */
export async function findCheckout({ stateDir, claudeDir, remote, repo, into }: FindArgs): Promise<Checkout> {
  const ask = (message: string, candidates: string[] = []): Checkout => ({ ok: false, reason: 'need_checkout', message, candidates });
  if (into !== null) {
    const top = await topOf(path.resolve(into));
    if (top === null) return { ok: false, reason: 'wrong_checkout', message: `${into} is not in a git repository`, candidates: [] };
    if (remote === null) {
      // No origin to match: only its folder's name says it is the same repository, and the user named it.
      if (path.basename(top) !== repo) return { ok: false, reason: 'wrong_checkout', message: `${top} is not a checkout of ${repo}`, candidates: [] };
      return { ok: true, dir: top };
    }
    if ((await remoteOf(top)) !== remote) return { ok: false, reason: 'wrong_checkout', message: `the origin of ${top} is not ${remote}`, candidates: [] };
    await remember({ stateDir, remote, dir: top });
    return { ok: true, dir: top };
  }
  if (remote === null) return ask(`${repo} has no origin to find it by: name its checkout here with --into <path>`);

  const chosen = (await readChoices(stateDir))[remote];
  if (chosen !== undefined && (await topOf(chosen)) === chosen && (await remoteOf(chosen)) === remote) return { ok: true, dir: chosen };

  const cwds = [...new Set((await listSessions({ claudeDir })).flatMap((s) => (s.cwd === null ? [] : [s.cwd])))];
  const tops = new Set<string>();
  for (const cwd of cwds) {
    const top = await topOf(cwd);
    if (top !== null && !tops.has(top) && (await remoteOf(top)) === remote) tops.add(top);
  }
  const found = [...tops].sort();
  if (found.length === 1 && found[0] !== undefined) {
    await remember({ stateDir, remote, dir: found[0] });
    return { ok: true, dir: found[0] };
  }
  return found.length === 0 ? ask(`no checkout of ${remote} among this laptop's sessions: name one with --into <path>`) : ask(`${found.length} checkouts of ${remote} here: name one with --into <path>`, found);
}

/** The commits this checkout has that the server may have too: HEAD and the remote-tracking heads, at most `max`. */
export async function commitsHere({ dir, max }: { dir: string; max: number }): Promise<string[]> {
  const git = new Git(dir);
  const head = (await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
  const remotes = (await git.run(['for-each-ref', '--format=%(objectname)', 'refs/remotes/'])).stdout.split('\n').map((l) => l.trim());
  return [...new Set([head, ...remotes].filter((c) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(c)))].slice(0, max);
}
