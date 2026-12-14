// The server's side of a handoff. `accept` takes a session the laptop sent and starts it in tmux; `release` stops it and
// packs it for the laptop, and `release --done`, run once the laptop has it, removes the server's checkout of it. Each
// session gets its own git worktree, so two sessions of one repository do not share files.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exportCode, importCode } from './code.js';
import type { Runner } from './exec.js';
import { Git } from './git.js';
import { sha256File } from './hash.js';
import { cchandCommand, cchandHooks, isCchandGroup } from './hook.js';
import { clearOrigin } from './laptops.js';
import type { Laptop } from './laptop-id.js';
import { arrivedDir, readMoved, readParked } from './parked-records.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { findSession, isActive } from './sessions.js';
import { addHooks, applySettings } from './settings.js';
import { attachCommand, startInTmux, stopTmux } from './tmux.js';
import { installTranscript } from './transcript.js';
import { BUNDLE, readTransfer, SETTINGS_DIR, TRANSCRIPT, writeManifest, type CodeInfo } from './transfer.js';

export type Failure = { ok: false; reason: string; message: string };

export interface AcceptArgs {
  home: string;
  id: SessionId;
  /** node and cchand's script, for the hooks this server's sessions run. */
  cli: { node: string; script: string };
  runner: Runner;
}

export type AcceptResult = { ok: true; cwd: string; repo: string; tmux: string; attach: string[]; settingsWritten: number } | Failure;

export const branchOf = (id: SessionId): string => `handoff/${id}`;
/** The commit that goes on from here: what a bundle to any laptop is built from. */
export const handoffRef = (id: SessionId): string => `refs/cchand/handoff/${id}`;
/** The commit the session arrived at: the laptop has it, so the way back starts from there. */
export const arrivedRef = (id: SessionId): string => `refs/cchand/arrived/${id}`;

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.lstat(p);
    return true;
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return false;
    throw e;
  }
}

/** The branch `handoff/<id>` at `head`, moved only forward; importCode makes it when a bundle came, this when none did. */
async function ensureBranch({ git, id, head }: { git: Git; id: SessionId; head: string }): Promise<Failure | null> {
  const ref = `refs/heads/${branchOf(id)}`;
  const here = await git.run(['rev-parse', '--verify', '--quiet', ref]);
  if (here.code === 0 && here.stdout.trim() !== head && (await git.run(['merge-base', '--is-ancestor', here.stdout.trim(), head])).code !== 0) {
    return { ok: false, reason: 'branch_diverged', message: `the branch ${branchOf(id)} here has commits the arriving one does not` };
  }
  await git.out(['update-ref', ref, head]);
  return null;
}

/** Refused while the session is here already, or waits here for a laptop. */
export async function notHereYet({ home, id }: { home: string; id: SessionId }): Promise<Failure | null> {
  const paths = serverPaths(home);
  if (await exists(paths.workOf(id))) return { ok: false, reason: 'already_here', message: `session ${id} is already on this server: bring it back first` };
  const parked = await readParked({ home, id });
  if (parked !== null) return { ok: false, reason: 'parked', message: `session ${id} waits here for ${parked.for.name}: run it here again, or let a laptop take it` };
  return null;
}

/**
 * The arriving code into the server's repository: the branch `handoff/<id>` and the ref a bundle to a laptop is built
 * from. The repository is made from a bundle of the whole history when there is none yet.
 */
export async function takeCode({ home, id, dir, code }: { home: string; id: SessionId; dir: string; code: CodeInfo }): Promise<{ ok: true; repoDir: string } | Failure> {
  const repoDir = serverPaths(home).repoOf(code.repo);
  if (!(await exists(repoDir))) {
    if (code.base !== null || !code.bundle) return { ok: false, reason: 'base_missing', message: `there is no ${code.repo} here: send the whole history` };
    await fs.promises.mkdir(repoDir, { recursive: true });
    await new Git(repoDir).out(['init', '--quiet']);
  }
  const git = new Git(repoDir);
  const imported = await importCode({ dir: repoDir, id, bundle: code.bundle ? path.join(dir, BUNDLE) : null, head: code.head });
  if (!imported.ok) return imported;
  if (imported.branch === null) {
    const failed = await ensureBranch({ git, id, head: code.head });
    if (failed !== null) return failed;
  }
  await git.out(['update-ref', handoffRef(id), code.head]);
  // Kept by the repository, not the session: a bundle to another laptop names it, and the server has no origin.
  if (code.remote !== null) await git.out(['config', 'cchand.remote', code.remote]);
  return { ok: true, repoDir };
}

/** Where in its checkout a session that runs here runs, in the repository's config; '' for the top. */
const subdirKey = (id: SessionId): string => `cchand.${id}.subdir`;

export async function subdirHere({ repoDir, id }: { repoDir: string; id: SessionId }): Promise<string> {
  return (await new Git(repoDir).run(['config', '--get', subdirKey(id)])).stdout.trim();
}

/** The `origin` a laptop named for this repository, kept by `takeCode`. */
export async function remoteHere(repoDir: string): Promise<string | null> {
  const r = await new Git(repoDir).run(['config', '--get', 'cchand.remote']);
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

export async function accept({ home, id, cli, runner }: AcceptArgs): Promise<AcceptResult> {
  const paths = serverPaths(home);
  const dir = paths.incoming(id);
  const work = paths.workOf(id);
  const refused = await notHereYet({ home, id });
  if (refused !== null) return refused;
  const read = await readTransfer({ dir, id });
  if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
  const { code, settings } = read.manifest;

  const taken = await takeCode({ home, id, dir, code });
  if (!taken.ok) return taken;
  const { repoDir } = taken;
  const git = new Git(repoDir);

  const cwd = path.join(work, ...code.subdir.split('/').filter((p) => p !== ''));
  const installed = await installTranscript({ claudeDir: paths.claude, id, cwd, source: path.join(dir, TRANSCRIPT) });
  if (!installed.ok) {
    return { ok: false, reason: `transcript_${installed.relation}`, message: `the copy of the session here ${installed.relation === 'here-ahead' ? 'is ahead of' : 'has split from'} the one that arrived` };
  }
  let settingsWritten = 0;
  if (settings !== null) {
    const applied = await applySettings({ claudeDir: paths.claude, source: path.join(dir, SETTINGS_DIR), manifest: settings });
    if (!applied.ok) return { ok: false, reason: `settings_${applied.reason}`, message: `the settings could not be put in place at ${applied.path}` };
    settingsWritten = applied.written.length;
  }
  const hooks = await addHooks({ claudeDir: paths.claude, hooks: cchandHooks({ command: cchandCommand(cli), role: 'server' }), stale: isCchandGroup });
  if (!hooks.ok) return { ok: false, reason: 'settings_bad_settings', message: 'settings.json here cannot be read' };

  await git.out(['worktree', 'add', '--quiet', work, branchOf(id)]);
  await git.out(['update-ref', arrivedRef(id), code.head]);
  // The transcript holds the laptop's paths: where in the checkout it runs is kept here, for a laptop that takes it.
  await git.out(['config', subdirKey(id), code.subdir]);
  await fs.promises.mkdir(cwd, { recursive: true });
  const started = await startInTmux({ runner, id, cwd, env: { CLAUDE_CONFIG_DIR: paths.claude } });
  if (!started.ok) {
    // Nothing runs it: the checkout goes, so sending the session again is not refused as "already here".
    await git.out(['worktree', 'remove', '--force', work]);
    await git.out(['update-ref', '-d', arrivedRef(id)]);
    return started;
  }
  await fs.promises.rm(dir, { recursive: true, force: true });
  return { ok: true, cwd, repo: repoDir, tmux: started.name, attach: attachCommand(id), settingsWritten };
}

/** The session went on on another laptop, which took it from here. */
export type MovedAway = { ok: false; reason: 'moved'; message: string; to: Laptop; at: string };

export type ReleaseResult = { ok: true } | Failure | MovedAway;

/** What `release` packs when no checkout runs it: one that waits here as it arrived, or one that left for another laptop. */
async function releaseParked({ home, id }: { home: string; id: SessionId }): Promise<ReleaseResult> {
  const paths = serverPaths(home);
  const parked = await readParked({ home, id });
  if (parked === null) {
    const moved = await readMoved({ home, id });
    if (moved === null) return { ok: false, reason: 'not_here', message: `session ${id} is not on this server` };
    return { ok: false, reason: 'moved', message: `session ${id} went on on ${moved.to.name} (${moved.at}): going on here splits it`, to: moved.to, at: moved.at };
  }
  const out = paths.outgoing(id);
  await fs.promises.rm(out, { recursive: true, force: true });
  await fs.promises.mkdir(out, { recursive: true });
  const transcript = path.join(out, TRANSCRIPT);
  await fs.promises.copyFile(path.join(arrivedDir({ home, id }), TRANSCRIPT), transcript);
  // Nothing ran here: the laptop that sent it has `head`, so no bundle goes.
  const code: CodeInfo = { repo: parked.repo, subdir: '', branch: parked.branch, head: parked.head, base: parked.head, bundle: false, remote: parked.remote };
  await writeManifest({ dir: out, manifest: { id, transcriptSha256: await sha256File(transcript), code, settings: null } });
  return { ok: true };
}

/** Stops the session and packs it, with the server's work saved on its branch, into the outgoing folder. */
export async function release({ home, id, runner, nowMs }: { home: string; id: SessionId; runner: Runner; nowMs: number }): Promise<ReleaseResult> {
  const paths = serverPaths(home);
  const work = paths.workOf(id);
  if (!(await exists(work))) return releaseParked({ home, id });
  const session = await findSession({ claudeDir: paths.claude, id });
  if (session === null) return { ok: false, reason: 'not_here', message: `there is no transcript of ${id} here` };
  if (isActive({ session, nowMs })) return { ok: false, reason: 'active', message: 'claude is writing the session right now: let it finish, then bring it back' };
  await stopTmux({ runner, id });

  const out = paths.outgoing(id);
  await fs.promises.rm(out, { recursive: true, force: true });
  await fs.promises.mkdir(out, { recursive: true });
  const worktree = new Git(work);
  const base = (await worktree.run(['rev-parse', '--verify', '--quiet', arrivedRef(id)])).stdout.trim();
  const exported = await exportCode({ cwd: work, id, out: path.join(out, BUNDLE), base: base === '' ? null : base });
  if (!exported.ok) {
    const what = exported.findings?.map((f) => `${f.file}${f.line === undefined ? '' : `:${f.line}`} (${f.what})`).join(', ');
    return { ok: false, reason: exported.reason, message: what === undefined ? `the code cannot go: ${exported.reason}` : `the server's work holds credentials: ${what}` };
  }
  const transcript = path.join(out, TRANSCRIPT);
  await fs.promises.copyFile(session.file, transcript);
  const repoDir = path.dirname(path.resolve(work, await worktree.out(['rev-parse', '--git-common-dir'])));
  const repo = path.basename(repoDir);
  await writeManifest({
    dir: out,
    manifest: {
      id,
      transcriptSha256: await sha256File(transcript),
      // The subdir is the laptop's to know on the way back: it brings the code to the checkout the session left.
      code: { repo, subdir: '', branch: exported.branch, head: exported.head, base: exported.base, bundle: exported.bundle !== null, remote: await remoteHere(repoDir) },
      settings: null,
    },
  });
  return { ok: true };
}

/**
 * Once a laptop has the session: its checkout, branch, packed copy, origin and waiting go; the transcript stays, as
 * history.
 */
export async function releaseDone({ home, id }: { home: string; id: SessionId }): Promise<ReleaseResult> {
  const paths = serverPaths(home);
  const work = paths.workOf(id);
  const parked = await readParked({ home, id });
  const repoDir = (await exists(work)) ? path.dirname(path.resolve(work, await new Git(work).out(['rev-parse', '--git-common-dir']))) : parked === null ? null : paths.repoOf(parked.repo);
  if (repoDir !== null && (await exists(repoDir))) {
    const git = new Git(repoDir);
    if (await exists(work)) await git.out(['worktree', 'remove', '--force', work]);
    await git.run(['update-ref', '-d', arrivedRef(id)]);
    await git.run(['update-ref', '-d', handoffRef(id)]);
    await git.run(['branch', '--quiet', '-D', branchOf(id)]);
    await git.run(['config', '--remove-section', `cchand.${id}`]);
  }
  await fs.promises.rm(paths.outgoing(id), { recursive: true, force: true });
  await fs.promises.rm(paths.parkedOf(id), { recursive: true, force: true });
  await clearOrigin({ home, id });
  return { ok: true };
}
