// The code of a session, to another machine and back. The work not committed yet is saved as a commit of its own that
// is built beside the checkout (a temporary index, `commit-tree`): the user's branch, index and files are not touched,
// no hook runs, and nothing is signed. It lives under `refs/cchand/handoff/<id>`, not as a branch, and goes as a git
// bundle that holds only what the other machine lacks. Nothing is published to any remote.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Git } from './git.js';
import { scanDiff, type SecretFinding } from './secrets.js';
import type { SessionId } from './session-id.js';

const refOf = (id: SessionId): string => `refs/cchand/handoff/${id}`;
const branchOf = (id: SessionId): string => `handoff/${id}`;

/** How many ignored names are listed: a hint of what to set up on the other machine, not an inventory of `node_modules`. */
const MAX_IGNORED = 100;

const WIP_IDENTITY = { GIT_AUTHOR_NAME: 'cchand', GIT_AUTHOR_EMAIL: 'cchand@localhost', GIT_COMMITTER_NAME: 'cchand', GIT_COMMITTER_EMAIL: 'cchand@localhost' };

export type ExportBlock = 'not_repo' | 'no_commits' | 'detached' | 'secrets';

export type ExportResult =
  | {
      ok: true;
      branch: string;
      /** The commit that goes: the branch's head, or the commit of the saved work on top of it. */
      head: string;
      /** The commit the bundle starts from, which the other machine must have; null when the bundle holds the whole history. */
      base: string | null;
      /** Whether work not committed yet was saved as a commit. */
      saved: boolean;
      /** The bundle file written to `out`; null when the other machine has everything already. */
      bundle: string | null;
      /** Ignored files and folders the repo holds, by name: they do not go. */
      ignored: string[];
    }
  | { ok: false; reason: ExportBlock; findings?: SecretFinding[] };

export interface ExportArgs {
  /** The working directory of the session: anywhere in the repository. */
  cwd: string;
  id: SessionId;
  /** The bundle file to write. */
  out: string;
  /**
   * The commit the other machine has, for the bundle to start from; null to send the whole history. Left out, it is
   * guessed from the branch's upstream and origin. One that is not an ancestor of what goes is taken as null.
   */
  base?: string | null;
}

/** The tree of the checkout as it is, built on a temporary index, or null when nothing is unsaved. */
async function unsavedTree(git: Git): Promise<string | null> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cchand-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    await git.out(['read-tree', 'HEAD'], { env });
    await git.out(['add', '-A', '--', '.'], { env });
    const tree = await git.out(['write-tree'], { env });
    return tree === (await git.out(['rev-parse', 'HEAD^{tree}'])) ? null : tree;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

/** The commit of the unsaved work, or null when nothing is unsaved. */
async function saveUnsaved({ git, id }: { git: Git; id: SessionId }): Promise<string | null> {
  const tree = await unsavedTree(git);
  if (tree === null) return null;
  return git.out(['commit-tree', tree, '-p', 'HEAD', '-m', `wip: the unsaved work of session ${id}, saved to hand it to another machine`], { env: WIP_IDENTITY });
}

export type CodeCheck = { ok: true; branch: string; unsaved: boolean; findings: SecretFinding[] } | { ok: false; reason: Exclude<ExportBlock, 'secrets'> };

/** What `exportCode` would find, without saving or writing anything: whether work is unsaved, and credentials in it. */
export async function checkCode({ cwd }: { cwd: string }): Promise<CodeCheck> {
  const inside = await new Git(cwd).run(['rev-parse', '--show-toplevel']);
  if (inside.code !== 0) return { ok: false, reason: 'not_repo' };
  const git = new Git(inside.stdout.trim());
  if ((await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) return { ok: false, reason: 'no_commits' };
  const branch = (await git.run(['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
  if (branch === '') return { ok: false, reason: 'detached' };
  const tree = await unsavedTree(git);
  const findings = tree === null ? [] : scanDiff(await git.out(['diff', '--no-color', '--no-ext-diff', 'HEAD', tree]));
  return { ok: true, branch, unsaved: tree !== null, findings };
}

/** Where the other machine most likely already has history: the branch's upstream, the same branch on origin, else origin's default branch. */
async function baseOf({ git, head, branch }: { git: Git; head: string; branch: string }): Promise<string | null> {
  for (const ref of ['@{upstream}', `origin/${branch}`, 'origin/HEAD']) {
    const r = await git.run(['merge-base', head, ref]);
    if (r.code === 0 && r.stdout.trim() !== '') return r.stdout.trim();
  }
  return null;
}

/** Saves the session's work and bundles it, or says what stands in the way and writes nothing. */
/** The commit `exportCode` would start the bundle from, to ask the other machine whether it has it; null when there is none. */
export async function suggestBase({ cwd }: { cwd: string }): Promise<string | null> {
  const probe = new Git(cwd);
  const top = await probe.run(['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return null;
  const git = new Git(top.stdout.trim());
  const branch = (await git.run(['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
  if (branch === '' || (await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) return null;
  return baseOf({ git, head: 'HEAD', branch });
}

export async function exportCode({ cwd, id, out, base: wanted }: ExportArgs): Promise<ExportResult> {
  const probe = new Git(cwd);
  const inside = await probe.run(['rev-parse', '--show-toplevel']);
  if (inside.code !== 0) return { ok: false, reason: 'not_repo' };
  const git = new Git(inside.stdout.trim());
  if ((await git.run(['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) return { ok: false, reason: 'no_commits' };
  const branch = (await git.run(['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim();
  if (branch === '') return { ok: false, reason: 'detached' };

  const tip = await git.out(['rev-parse', 'HEAD']);
  const wip = await saveUnsaved({ git, id });
  if (wip !== null) {
    // What is looked at is what would leave: the added lines of the saved work, not the history the other machine has.
    const findings = scanDiff(await git.out(['diff', '--no-color', '--no-ext-diff', tip, wip]));
    if (findings.length > 0) return { ok: false, reason: 'secrets', findings };
  }
  const head = wip ?? tip;
  const ref = refOf(id);
  await git.out(['update-ref', ref, head]);

  const base =
    wanted === undefined ? await baseOf({ git, head, branch }) : wanted !== null && (await git.run(['merge-base', '--is-ancestor', wanted, head])).code === 0 ? wanted : null;
  const carries = base === null || (await git.out(['rev-list', '--count', `${base}..${head}`])) !== '0';
  if (carries) await git.out(['bundle', 'create', out, ref, ...(base === null ? [] : [`^${base}`])], { timeoutMs: 10 * 60_000 });
  const ignored = (await git.out(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']))
    .split('\0')
    .filter((f) => f !== '')
    .sort()
    .slice(0, MAX_IGNORED);
  return { ok: true, branch, head, base, saved: wip !== null, bundle: carries ? out : null, ignored };
}

export type ImportBlock = 'not_repo' | 'base_missing' | 'bad_bundle' | 'branch_diverged';

export type ImportResult = { ok: true; branch: string | null; head: string } | { ok: false; reason: ImportBlock; message: string };

export interface ImportArgs {
  /** A checkout of the same repository on this machine. */
  dir: string;
  id: SessionId;
  /** The bundle that arrived, or null when the sender said it carries nothing. */
  bundle: string | null;
  /** The commit the sender says goes: it must be here when it is not in the bundle. */
  head: string;
}

/**
 * Takes the arriving code into the repository as the branch `handoff/<id>`. The branch is only ever moved forward: one
 * that has gone another way is left as it is. No file of the working tree is touched; the next step checks it out.
 */
export async function importCode({ dir, id, bundle, head }: ImportArgs): Promise<ImportResult> {
  const git = new Git(dir);
  if ((await git.run(['rev-parse', '--is-inside-work-tree'])).code !== 0) return { ok: false, reason: 'not_repo', message: `${dir} is not a git repository` };
  if (bundle === null) {
    return (await git.run(['cat-file', '-e', `${head}^{commit}`])).code === 0
      ? { ok: true, branch: null, head }
      : { ok: false, reason: 'base_missing', message: `this repository does not have commit ${head.slice(0, 10)}: fetch it, and send the session again` };
  }
  const verified = await git.run(['bundle', 'verify', bundle]);
  if (verified.code !== 0) {
    const missing = /does not have|needs|prerequisite/i.test(verified.stderr);
    return missing
      ? { ok: false, reason: 'base_missing', message: `this repository lacks the commit the bundle starts from: fetch it, and send the session again` }
      : { ok: false, reason: 'bad_bundle', message: `the bundle is not valid: ${verified.stderr.trim()}` };
  }
  const ref = refOf(id);
  if (!(await git.out(['bundle', 'list-heads', bundle])).split('\n').some((l) => l.endsWith(` ${ref}`))) {
    return { ok: false, reason: 'bad_bundle', message: `the bundle does not hold ${ref}` };
  }
  const branch = branchOf(id);
  // No leading `+`: a branch that is not an ancestor of the arriving one is not overwritten.
  const fetched = await git.run(['fetch', '--quiet', bundle, `${ref}:refs/heads/${branch}`]);
  if (fetched.code !== 0) return { ok: false, reason: 'branch_diverged', message: `the branch ${branch} here has commits the arriving one does not: ${fetched.stderr.trim()}` };
  const got = await git.out(['rev-parse', `refs/heads/${branch}`]);
  if (got !== head) return { ok: false, reason: 'bad_bundle', message: `the bundle brought ${got.slice(0, 10)}, not ${head.slice(0, 10)} that the sender named` };
  return { ok: true, branch, head: got };
}
