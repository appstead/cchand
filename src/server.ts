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
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { findSession, isActive } from './sessions.js';
import { addHooks, applySettings } from './settings.js';
import { attachCommand, startInTmux, stopTmux } from './tmux.js';
import { installTranscript } from './transcript.js';
import { BUNDLE, readTransfer, SETTINGS_DIR, TRANSCRIPT, writeManifest } from './transfer.js';

export type Failure = { ok: false; reason: string; message: string };

export interface AcceptArgs {
  home: string;
  id: SessionId;
  /** node and cchand's script, for the hooks this server's sessions run. */
  cli: { node: string; script: string };
  runner: Runner;
}

export type AcceptResult = { ok: true; cwd: string; repo: string; tmux: string; attach: string[]; settingsWritten: number } | Failure;

const branchOf = (id: SessionId): string => `handoff/${id}`;
/** The commit the session arrived at: the laptop has it, so the way back starts from there. */
export const arrivedRef = (id: SessionId): string => `refs/cchand/arrived/${id}`;

async function exists(p: string): Promise<boolean> {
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

export async function accept({ home, id, cli, runner }: AcceptArgs): Promise<AcceptResult> {
  const paths = serverPaths(home);
  const dir = paths.incoming(id);
  const work = paths.workOf(id);
  if (await exists(work)) return { ok: false, reason: 'already_here', message: `session ${id} is already on this server: bring it back first` };
  const read = await readTransfer({ dir, id });
  if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };
  const { code, settings } = read.manifest;

  const repoDir = paths.repoOf(code.repo);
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

export type ReleaseResult = { ok: true } | Failure;

/** Stops the session and packs it, with the server's work saved on its branch, into the outgoing folder. */
export async function release({ home, id, runner, nowMs }: { home: string; id: SessionId; runner: Runner; nowMs: number }): Promise<ReleaseResult> {
  const paths = serverPaths(home);
  const work = paths.workOf(id);
  if (!(await exists(work))) return { ok: false, reason: 'not_here', message: `session ${id} is not on this server` };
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
  const repo = path.basename(path.dirname(path.resolve(work, await worktree.out(['rev-parse', '--git-common-dir']))));
  await writeManifest({
    dir: out,
    manifest: {
      id,
      transcriptSha256: await sha256File(transcript),
      // The subdir is the laptop's to know on the way back: it brings the code to the checkout the session left.
      code: { repo, subdir: '', branch: exported.branch, head: exported.head, base: exported.base, bundle: exported.bundle !== null },
      settings: null,
    },
  });
  return { ok: true };
}

/** Once the laptop has the session: its checkout, branch, packed copy and origin go; the transcript stays, as history. */
export async function releaseDone({ home, id }: { home: string; id: SessionId }): Promise<ReleaseResult> {
  const paths = serverPaths(home);
  const work = paths.workOf(id);
  if (await exists(work)) {
    const repoDir = path.dirname(path.resolve(work, await new Git(work).out(['rev-parse', '--git-common-dir'])));
    const git = new Git(repoDir);
    await git.out(['worktree', 'remove', '--force', work]);
    await git.out(['update-ref', '-d', arrivedRef(id)]);
    await git.run(['update-ref', '-d', `refs/cchand/handoff/${id}`]);
    await git.out(['branch', '--quiet', '-D', branchOf(id)]);
  }
  await fs.promises.rm(paths.outgoing(id), { recursive: true, force: true });
  await clearOrigin({ home, id });
  return { ok: true };
}
