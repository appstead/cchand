// What travels between the machines, as one folder: the transcript, the code as a git bundle, the settings by allowlist,
// and a manifest that says what each is. The receiver trusts nothing before the manifest is checked whole and the
// transcript matches its hash.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isRemote } from './git-remote.js';
import { sha256File } from './hash.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { parseManifest as parseSettingsManifest, type SettingsManifest } from './settings.js';

export const MANIFEST = 'manifest.json';
export const TRANSCRIPT = 'transcript.jsonl';
export const BUNDLE = 'code.bundle';
export const SETTINGS_DIR = 'settings';

export interface CodeInfo {
  /** The name of the repository's folder: where the other machine keeps its copy. */
  repo: string;
  /** Where in the repository the session ran, `/`-separated; '' for its top. */
  subdir: string;
  /** The branch it ran on. */
  branch: string;
  /** The commit that goes. */
  head: string;
  /** The commit the bundle starts from; null when it holds the whole history. */
  base: string | null;
  /** Whether `code.bundle` is in the folder; without it the other machine has `head` already. */
  bundle: boolean;
  /** The repository's `origin` as `host/org/repo`, without credentials (git-remote.ts); null when it has none. */
  remote: string | null;
}

export interface TransferManifest {
  id: SessionId;
  transcriptSha256: string;
  code: CodeInfo;
  /** The user's settings; null on the way back, when none go. */
  settings: SettingsManifest | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** One folder name: no separator, nothing a shell or scp reads, never `.` or `..`. */
const isName = (s: string): boolean => /^[^/\\:\0-][^/\\:\0]{0,254}$/.test(s) && s !== '.' && s !== '..';
const isSubdir = (s: string): boolean => s === '' || (s.length <= 1024 && s.split('/').every(isName));
/** A branch name as git allows it, narrowed further: no `..`, no `//`, no leading `-` or `/`, no `.lock` end. */
const isBranch = (s: string): boolean =>
  /^[A-Za-z0-9._\/-]{1,200}$/.test(s) && !/(^[-/.])|\.\.|\/\/|\/\.|\.lock$|\/$/.test(s);

const CODE_KEYS = ['repo', 'subdir', 'branch', 'head', 'base', 'bundle'] as const;

function parseCode(v: unknown): CodeInfo | null {
  // `remote` may be missing: a cchand from before it was sent.
  if (!isRecord(v) || !(sameKeys(v, CODE_KEYS) || sameKeys(v, [...CODE_KEYS, 'remote']))) return null;
  const { repo, subdir, branch, head, base, bundle } = v;
  const remote = v['remote'] ?? null;
  if (remote !== null && (typeof remote !== 'string' || !isRemote(remote))) return null;
  if (typeof repo !== 'string' || !isName(repo) || typeof subdir !== 'string' || !isSubdir(subdir)) return null;
  if (typeof branch !== 'string' || !isBranch(branch) || typeof head !== 'string' || !COMMIT.test(head)) return null;
  if (base !== null && (typeof base !== 'string' || !COMMIT.test(base))) return null;
  if (typeof bundle !== 'boolean') return null;
  return { repo, subdir, branch, head, base, bundle, remote };
}

/** The manifest, or null when anything in it is unknown, missing or out of its allowed form. */
export function parseTransferManifest(value: unknown): TransferManifest | null {
  if (!isRecord(value) || !sameKeys(value, ['id', 'transcriptSha256', 'code', 'settings'])) return null;
  const id = parseSessionId(value['id']);
  const sha = value['transcriptSha256'];
  const code = parseCode(value['code']);
  if (id === null || typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha) || code === null) return null;
  const settings = value['settings'] === null ? null : parseSettingsManifest(value['settings']);
  if (value['settings'] !== null && settings === null) return null;
  return { id, transcriptSha256: sha, code, settings };
}

export async function writeManifest({ dir, manifest }: { dir: string; manifest: TransferManifest }): Promise<void> {
  await fs.promises.writeFile(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(file)).isFile();
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return false;
    throw e;
  }
}

export type ReadResult = { ok: true; manifest: TransferManifest } | { ok: false; message: string };

/** The manifest of a folder that arrived, checked, for the session `id`, with the transcript it names. */
export async function readTransfer({ dir, id }: { dir: string; id: SessionId }): Promise<ReadResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(path.join(dir, MANIFEST), 'utf8'));
  } catch (e) {
    return { ok: false, message: `no readable ${MANIFEST}: ${e instanceof Error ? e.message : String(e)}` };
  }
  const manifest = parseTransferManifest(parsed);
  if (manifest === null) return { ok: false, message: `${MANIFEST} is not one cchand reads` };
  if (manifest.id !== id) return { ok: false, message: `${MANIFEST} is for session ${manifest.id}, not ${id}` };
  const transcript = path.join(dir, TRANSCRIPT);
  if (!(await isFile(transcript))) return { ok: false, message: `no ${TRANSCRIPT}` };
  if ((await sha256File(transcript)) !== manifest.transcriptSha256) return { ok: false, message: `${TRANSCRIPT} is not the one the sender hashed` };
  if (manifest.code.bundle && !(await isFile(path.join(dir, BUNDLE)))) return { ok: false, message: `no ${BUNDLE}` };
  return { ok: true, manifest };
}
