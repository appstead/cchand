// A session from one laptop to another, through this server. The server never pushes anything to a laptop: the session
// waits here (`parked`), and the laptop takes it, as `pull` does. A session that runs here is parked by `release --for`;
// one sent straight from a laptop by `park`, which takes its code but starts nothing and needs no Claude sign-in.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runner } from './exec.js';
import { Git } from './git.js';
import { sha256File } from './hash.js';
import type { Laptop } from './laptop-id.js';
import { readOrigin, recordOrigin } from './laptops.js';
import { recordMove } from './moves.js';
import { arrivedDir, MAX_HAVE, readParked, recordMoved, writeParked, type Parked } from './parked-records.js';
import { accept, exists, handoffRef, notHereYet, release, releaseDone, subdirHere, takeCode, type AcceptResult, type Failure } from './server.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { findSession } from './sessions.js';
import { acceptTrust, attachCommand, startInTmux, type TrustOutcome } from './tmux.js';
import { BUNDLE, readTransfer, TRANSCRIPT, writeManifest } from './transfer.js';
import { repoOfWorktree } from './web-sessions.js';

const notParked = (id: SessionId): Failure => ({ ok: false, reason: 'not_parked', message: `session ${id} does not wait here for a laptop` });

/** `release --for`: stops the session here, saves its work, and lets it wait for `forLaptop`. Its checkout stays. */
export async function parkRunning({ home, id, runner, nowMs, forLaptop }: { home: string; id: SessionId; runner: Runner; nowMs: number; forLaptop: Laptop }): Promise<{ ok: true; parked: Parked } | Failure> {
  const paths = serverPaths(home);
  const work = paths.workOf(id);
  if (!(await exists(work))) return { ok: false, reason: 'not_here', message: `session ${id} does not run on this server` };
  if ((await readParked({ home, id })) !== null) return { ok: false, reason: 'parked', message: `session ${id} waits for a laptop already` };
  // `release` refuses while claude writes, stops it, and saves the work on the ref a bundle is built from.
  const released = await release({ home, id, runner, nowMs });
  if (!released.ok && released.reason === 'active') return { ok: false, reason: 'active', message: 'claude is writing the session right now: let it finish, then move it' };
  if (!released.ok) return released;
  const read = await readTransfer({ dir: paths.outgoing(id), id });
  await fs.promises.rm(paths.outgoing(id), { recursive: true, force: true });
  if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
  const { code } = read.manifest;
  const origin = await readOrigin({ home, id });
  const parked: Parked = {
    for: forLaptop,
    from: origin === null ? null : { id: origin.id, name: origin.name },
    at: new Date(nowMs).toISOString(),
    repo: code.repo,
    subdir: await subdirHere({ repoDir: paths.repoOf(code.repo), id }),
    branch: code.branch,
    head: code.head,
    remote: code.remote,
  };
  await writeParked({ home, id, parked });
  await recordMove({ home, id, kind: 'parked', nowMs, project: code.repo, laptop: forLaptop.name });
  return { ok: true, parked };
}

/** `park`: what a laptop uploaded to `incoming/` waits for `forLaptop`, its code taken into the repository here. */
export async function parkArrived({ home, id, nowMs, forLaptop, from }: { home: string; id: SessionId; nowMs: number; forLaptop: Laptop; from: Laptop | null }): Promise<{ ok: true; parked: Parked } | Failure> {
  const paths = serverPaths(home);
  const refused = await notHereYet({ home, id });
  if (refused !== null) return refused;
  const dir = paths.incoming(id);
  const read = await readTransfer({ dir, id });
  if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
  const { code } = read.manifest;
  const taken = await takeCode({ home, id, dir, code });
  if (!taken.ok) return taken;
  await fs.promises.mkdir(paths.parkedOf(id), { recursive: true, mode: 0o700 });
  await fs.promises.rename(dir, arrivedDir({ home, id }));
  const parked: Parked = { for: forLaptop, from, at: new Date(nowMs).toISOString(), repo: code.repo, subdir: code.subdir, branch: code.branch, head: code.head, remote: code.remote };
  await writeParked({ home, id, parked });
  // A bring-back of a session that waits goes to the laptop it came from, as for one that runs here.
  if (from !== null) await recordOrigin({ home, id, laptop: from, nowMs });
  await recordMove({ home, id, kind: 'parked', nowMs, project: code.repo, laptop: forLaptop.name });
  return { ok: true, parked };
}

export type UnparkResult = { ok: true; again: true; cwd: string; tmux: string; attach: string[] } | (Extract<AcceptResult, { ok: true }> & { again?: false; trust: TrustOutcome }) | Failure;

export interface UnparkArgs {
  home: string;
  id: SessionId;
  runner: Runner;
  cli: { node: string; script: string };
  nowMs: number;
  /** Waits while claude starts, to answer its trust prompt. */
  pause: (ms: number) => Promise<void>;
}

/** Runs a waiting session here: again in its checkout, or for the first time from what arrived. It waits no more. */
export async function unpark({ home, id, runner, cli, nowMs, pause }: UnparkArgs): Promise<UnparkResult> {
  const paths = serverPaths(home);
  const parked = await readParked({ home, id });
  if (parked === null) return notParked(id);
  const work = paths.workOf(id);
  if (await exists(work)) {
    const cwd = path.join(work, ...parked.subdir.split('/').filter((p) => p !== ''));
    const started = await startInTmux({ runner, id, cwd, env: { CLAUDE_CONFIG_DIR: paths.claude } });
    if (!started.ok) return started;
    await fs.promises.rm(paths.parkedOf(id), { recursive: true, force: true });
    return { ok: true, again: true, cwd, tmux: started.name, attach: attachCommand(id) };
  }
  // `accept` takes it from `incoming/`, as a push brings it; refused, it goes back to waiting as it was.
  await fs.promises.rm(paths.incoming(id), { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(paths.incoming(id)), { recursive: true });
  await fs.promises.rename(arrivedDir({ home, id }), paths.incoming(id));
  await fs.promises.rm(paths.parkedOf(id), { recursive: true, force: true });
  const accepted = await accept({ home, id, cli, runner });
  if (!accepted.ok) {
    await fs.promises.mkdir(paths.parkedOf(id), { recursive: true, mode: 0o700 });
    await fs.promises.rename(paths.incoming(id), arrivedDir({ home, id }));
    await writeParked({ home, id, parked });
    return accepted;
  }
  const trust = await acceptTrust({ runner, id, worktree: work, repo: accepted.repo, pause });
  await recordMove({ home, id, kind: 'handed', nowMs, project: parked.repo });
  return { ...accepted, trust };
}

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const isCommit = (s: string): boolean => COMMIT.test(s);

/**
 * Packs a waiting session for the laptop that takes it, into `outgoing/<id>/`: the bundle starts from the first commit
 * of `have` the repository here has under the session's work, or holds the whole history when there is none.
 */
export async function bundleFor({ home, id, have }: { home: string; id: SessionId; have: readonly string[] }): Promise<{ ok: true; base: string | null; wholeHistory: boolean } | Failure> {
  if (have.length > MAX_HAVE || !have.every(isCommit)) return { ok: false, reason: 'bad_request', message: `name at most ${MAX_HAVE} commits, each by its full hash` };
  const paths = serverPaths(home);
  const parked = await readParked({ home, id });
  if (parked === null) return notParked(id);
  const git = new Git(paths.repoOf(parked.repo));
  const ref = handoffRef(id);
  if ((await git.run(['rev-parse', '--verify', '--quiet', ref])).stdout.trim() !== parked.head) return { ok: false, reason: 'bad_state', message: `the work of ${id} is not where it was saved` };
  let base: string | null = null;
  for (const sha of have) {
    if ((await git.run(['cat-file', '-e', `${sha}^{commit}`])).code === 0 && (await git.run(['merge-base', '--is-ancestor', sha, ref])).code === 0) {
      base = sha;
      break;
    }
  }
  const out = paths.outgoing(id);
  await fs.promises.rm(out, { recursive: true, force: true });
  await fs.promises.mkdir(out, { recursive: true });
  const carries = base === null || (await git.out(['rev-list', '--count', `${base}..${ref}`])) !== '0';
  if (carries) await git.out(['bundle', 'create', path.join(out, BUNDLE), ref, ...(base === null ? [] : [`^${base}`])], { timeoutMs: 10 * 60_000 });
  const ran = await findSession({ claudeDir: paths.claude, id });
  const source = (await exists(paths.workOf(id))) && ran !== null ? ran.file : path.join(arrivedDir({ home, id }), TRANSCRIPT);
  const transcript = path.join(out, TRANSCRIPT);
  await fs.promises.copyFile(source, transcript);
  await writeManifest({
    dir: out,
    manifest: {
      id,
      transcriptSha256: await sha256File(transcript),
      code: { repo: parked.repo, subdir: parked.subdir, branch: parked.branch, head: parked.head, base, bundle: carries, remote: parked.remote },
      settings: null,
    },
  });
  return { ok: true, base, wholeHistory: base === null };
}

/** `taken`: the laptop `by` has the session now. Everything of it here goes; where it went is kept 30 days. */
export async function taken({ home, id, by, nowMs }: { home: string; id: SessionId; by: Laptop; nowMs: number }): Promise<{ ok: true } | Failure> {
  const parked = await readParked({ home, id });
  if (parked === null) return notParked(id);
  const project = (await repoOfWorktree(serverPaths(home).workOf(id))) ?? parked.repo;
  await releaseDone({ home, id });
  await recordMoved({ home, id, moved: { from: parked.from, to: by, at: new Date(nowMs).toISOString() } });
  await recordMove({ home, id, kind: 'moved', nowMs, project, laptop: by.name });
  return { ok: true };
}
