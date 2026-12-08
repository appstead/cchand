// The user's own Claude Code settings that go with a session, chosen by an allowlist: `CLAUDE.md` and the Markdown
// files beside it that it imports, the folders `skills`, `agents`, `commands` and `hooks`, and the `hooks` of
// `settings.json`. Nothing else under the Claude folder is read: not `.credentials.json`, MCP servers or the `env`.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeAtomic } from './atomic.js';
import { scanText, type SecretFinding } from './secrets.js';

const FOLDERS: readonly string[] = ['skills', 'agents', 'commands', 'hooks'];
const MEMORY = 'CLAUDE.md';
const SETTINGS = 'settings.json';
/** Claude Code follows imports five hops deep, no further. */
const MAX_IMPORT_HOPS = 5;
const MAX_FILES = 2000;
const MAX_BYTES = 32 * 1024 * 1024;

/** `settings.json` → `hooks`: the event name, then its matcher groups as Claude Code reads them. */
export type Hooks = Record<string, Record<string, unknown>[]>;

export interface SettingsFile {
  /** Relative to the Claude folder, `/`-separated; one the allowlist lets go (`isAllowedPath`). */
  path: string;
  size: number;
  sha256: string;
  /** Whether it is run as a program (a hook script): it arrives with the same bit. */
  executable: boolean;
}

export interface SettingsManifest {
  files: SettingsFile[];
  hooks: Hooks | null;
}

export type CollectResult =
  | { ok: true; manifest: SettingsManifest; /** What was found and left behind, by name and why. */ skipped: string[] }
  | { ok: false; reason: 'secrets'; findings: SecretFinding[] }
  | { ok: false; reason: 'too_large'; message: string };

/** Whether a path, relative to the Claude folder, is one the allowlist lets go and lets arrive. */
export function isAllowedPath(rel: string): boolean {
  if (rel.length > 1024 || /[\\:\0]/.test(rel)) return false;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  const [first = ''] = parts;
  return parts.length === 1 ? first.endsWith('.md') : FOLDERS.includes(first);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The `hooks` of a settings file, or null when they are not in the shape Claude Code reads. */
export function parseHooks(value: unknown): Hooks | null {
  if (!isRecord(value)) return null;
  const hooks: Hooks = {};
  for (const [event, groups] of Object.entries(value)) {
    if (!Array.isArray(groups) || !groups.every(isRecord)) return null;
    hooks[event] = groups;
  }
  return hooks;
}

const isMissing = (e: unknown): boolean => e instanceof Error && 'code' in e && e.code === 'ENOENT';

async function lstatOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(file);
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

async function statOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(file);
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

interface Found {
  rel: string;
  abs: string;
}

/**
 * The files of one allowed folder. A link is followed only as the folder itself or an entry right in it (a skill
 * installed as a link to its repository); deeper links could lead anywhere and are left, by name.
 */
async function walk({ abs, rel, depth, found, skipped }: { abs: string; rel: string; depth: number; found: Found[]; skipped: string[] }): Promise<void> {
  for (const entry of await fs.promises.readdir(abs, { withFileTypes: true })) {
    const childAbs = path.join(abs, entry.name);
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory() && entry.name === '.git') continue;
    let kind: fs.Dirent | fs.Stats | null = entry;
    if (entry.isSymbolicLink()) {
      if (depth > 0) {
        skipped.push(`${childRel}: a link inside a folder`);
        continue;
      }
      kind = await statOrNull(childAbs);
    }
    if (kind?.isDirectory()) await walk({ abs: childAbs, rel: childRel, depth: depth + 1, found, skipped });
    else if (kind?.isFile()) found.push({ rel: childRel, abs: childAbs });
    else skipped.push(`${childRel}: ${kind === null ? 'a link to nothing' : 'not a file or a folder'}`);
    if (found.length > MAX_FILES) return;
  }
}

/** Where an `@import` of a Markdown file leads: relative to the importing file, or from the home folder with `~/`. */
function resolveImport({ ref, from, home }: { ref: string; from: string; home: string }): string {
  if (ref.startsWith('~/')) return path.join(home, ref.slice(2));
  return path.resolve(path.dirname(from), ref);
}

/** `CLAUDE.md` and the Markdown files right in the Claude folder it imports, hop by hop. */
async function memoryFiles({ dir, home, found, skipped }: { dir: string; home: string; found: Found[]; skipped: string[] }): Promise<void> {
  const seen = new Set<string>();
  let wave = [path.join(dir, MEMORY)];
  for (let hop = 0; hop <= MAX_IMPORT_HOPS && wave.length > 0; hop++) {
    const next: string[] = [];
    for (const file of wave) {
      if (seen.has(file)) continue;
      seen.add(file);
      const stat = await statOrNull(file);
      if (!stat?.isFile()) continue;
      found.push({ rel: path.basename(file), abs: file });
      const text = await fs.promises.readFile(file, 'utf8');
      for (const m of text.matchAll(/(?:^|\s)@([^\s`'"()<>]+)/g)) {
        const ref = m[1] ?? '';
        const target = resolveImport({ ref, from: file, home });
        if (path.dirname(target) === dir && target.endsWith('.md')) next.push(target);
        else if ((await statOrNull(target))?.isFile()) skipped.push(`${path.basename(file)} imports ${ref}: not in the allowlist`);
      }
    }
    wave = next;
  }
}

async function hooksOf({ dir, skipped }: { dir: string; skipped: string[] }): Promise<Hooks | null> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(dir, SETTINGS), 'utf8');
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    skipped.push(`${SETTINGS}: not valid JSON, so its hooks do not go`);
    return null;
  }
  if (!isRecord(parsed) || parsed['hooks'] === undefined) return null;
  const hooks = parseHooks(parsed['hooks']);
  if (hooks === null) skipped.push(`${SETTINGS}: hooks in a shape Claude Code does not read, so they do not go`);
  return hooks;
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** What of the user's settings goes, with the hash of each file, or why nothing does. Reads; writes nothing. */
export async function collectSettings({ claudeDir, home }: { claudeDir: string; home: string }): Promise<CollectResult> {
  const dir = path.resolve(claudeDir);
  const found: Found[] = [];
  const skipped: string[] = [];
  await memoryFiles({ dir, home, found, skipped });
  for (const folder of FOLDERS) {
    const abs = path.join(dir, folder);
    if ((await statOrNull(abs))?.isDirectory()) await walk({ abs, rel: folder, depth: 0, found, skipped });
    if (found.length > MAX_FILES) return { ok: false, reason: 'too_large', message: `more than ${MAX_FILES} files in ${folder}` };
  }
  const hooks = await hooksOf({ dir, skipped });

  const files: SettingsFile[] = [];
  const findings: SecretFinding[] = [];
  let total = 0;
  for (const { rel, abs } of found.sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
    if (!isAllowedPath(rel)) {
      skipped.push(`${rel}: a name the other machine would refuse`);
      continue;
    }
    const data = await fs.promises.readFile(abs);
    total += data.length;
    if (total > MAX_BYTES) return { ok: false, reason: 'too_large', message: `more than ${MAX_BYTES / 1024 / 1024} MiB of settings, at ${rel}` };
    findings.push(...scanText({ file: rel, text: data.toString('utf8') }));
    const { mode } = await fs.promises.stat(abs);
    files.push({ path: rel, size: data.length, sha256: sha256(data), executable: (mode & 0o111) !== 0 });
  }
  if (hooks !== null) findings.push(...scanText({ file: `${SETTINGS} → hooks`, text: JSON.stringify(hooks, null, 2) }));
  if (findings.length > 0) return { ok: false, reason: 'secrets', findings };
  return { ok: true, manifest: { files, hooks }, skipped };
}

const sameKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

function parseFile(v: unknown): SettingsFile | null {
  if (!isRecord(v) || !sameKeys(v, ['path', 'size', 'sha256', 'executable'])) return null;
  const { path: p, size, sha256: hash, executable } = v;
  if (typeof p !== 'string' || !isAllowedPath(p)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES) return null;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || typeof executable !== 'boolean') return null;
  return { path: p, size, sha256: hash, executable };
}

/** A manifest that arrived, checked whole before anything is trusted: unknown fields, a name outside the allowlist, a file in place of a folder. */
export function parseManifest(value: unknown): SettingsManifest | null {
  if (!isRecord(value) || !sameKeys(value, ['files', 'hooks']) || !Array.isArray(value['files'])) return null;
  const raw: unknown[] = value['files'];
  if (raw.length > MAX_FILES) return null;
  const files: SettingsFile[] = [];
  for (const v of raw) {
    const f = parseFile(v);
    if (f === null) return null;
    files.push(f);
  }
  const paths = new Set(files.map((f) => f.path));
  if (paths.size !== files.length) return null;
  const fileInPlaceOfFolder = files.some((f) => {
    const parts = f.path.split('/');
    return parts.slice(0, -1).some((_, i) => paths.has(parts.slice(0, i + 1).join('/')));
  });
  if (fileInPlaceOfFolder || files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return null;
  const hooks = value['hooks'] === null ? null : parseHooks(value['hooks']);
  if (value['hooks'] !== null && hooks === null) return null;
  return { files, hooks };
}

/** The incoming groups not already here, added after the ones here; nothing here is removed or changed. */
export function mergeHooks({ here, incoming }: { here: Hooks; incoming: Hooks }): { hooks: Hooks; added: number } {
  const hooks: Hooks = Object.fromEntries(Object.entries(here).map(([event, groups]) => [event, [...groups]]));
  let added = 0;
  for (const [event, groups] of Object.entries(incoming)) {
    const list = (hooks[event] ??= []);
    for (const group of groups) {
      if (list.some((g) => isDeepStrictEqual(g, group))) continue;
      list.push(group);
      added++;
    }
  }
  return { hooks, added };
}

export type ApplyBlock = 'missing' | 'hash_mismatch' | 'in_the_way' | 'bad_settings';

export type ApplyResult =
  | { ok: true; written: string[]; unchanged: string[]; /** Copies of what was replaced, kept beside it. */ kept: string[]; hooksAdded: number }
  | { ok: false; reason: ApplyBlock; path: string };

export interface ApplyArgs {
  /** The Claude folder of this machine. */
  claudeDir: string;
  /** A folder laid out as the manifest says: the files that arrived. */
  source: string;
  manifest: SettingsManifest;
  now?: () => number;
}

/** Whether a link or something that is not a file stands where `rel` is written: writing through it could land anywhere. */
async function inTheWay({ dir, rel }: { dir: string; rel: string }): Promise<boolean> {
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const stat = await lstatOrNull(path.join(dir, ...parts.slice(0, i)));
    if (stat === null) return false;
    if (stat.isSymbolicLink()) return true;
    if (i < parts.length ? !stat.isDirectory() : !stat.isFile()) return true;
  }
  return false;
}

async function readSettings(file: string): Promise<{ settings: Record<string, unknown>; mode: number } | null | 'bad'> {
  const stat = await lstatOrNull(file);
  if (stat === null) return null;
  if (!stat.isFile()) return 'bad';
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return 'bad';
  }
  return isRecord(parsed) ? { settings: parsed, mode: stat.mode & 0o777 } : 'bad';
}

interface HooksPlan {
  added: number;
  removed: number;
  /** Writes `settings.json` when anything changed; the copy of the old one it kept, if there was one. */
  write(stamp: number): Promise<string | null>;
}

/** A matcher group of `settings.json` → `hooks`. */
export type HookGroup = Hooks[string][number];

/**
 * Hooks merged into this machine's `settings.json`, read and checked now and written later; 'bad' when it cannot be
 * read. `stale` picks groups here to take out first, unless one of the incoming groups is the same.
 */
async function planHooks({ dir, hooks: incoming, stale = () => false }: { dir: string; hooks: Hooks; stale?: (group: HookGroup) => boolean }): Promise<HooksPlan | 'bad'> {
  const file = path.join(dir, SETTINGS);
  const read = await readSettings(file);
  if (read === 'bad') return 'bad';
  const current = read?.settings ?? {};
  const here = current['hooks'] === undefined ? {} : parseHooks(current['hooks']);
  if (here === null) return 'bad';
  const wanted = Object.values(incoming).flat();
  let removed = 0;
  const kept = Object.fromEntries(
    Object.entries(here).map(([event, groups]) => [
      event,
      groups.filter((g) => {
        const drop = stale(g) && !wanted.some((w) => isDeepStrictEqual(w, g));
        if (drop) removed++;
        return !drop;
      }),
    ]),
  );
  const { hooks, added } = mergeHooks({ here: kept, incoming });
  return {
    added,
    removed,
    write: async (stamp) => {
      if (added === 0 && removed === 0) return null;
      let copy: string | null = null;
      if (read !== null) {
        await fs.promises.copyFile(file, `${file}.bak-${stamp}`);
        copy = `${SETTINGS}.bak-${stamp}`;
      }
      await writeAtomic({ target: file, data: `${JSON.stringify({ ...current, hooks }, null, 2)}\n`, mode: read?.mode ?? 0o600 });
      return copy;
    },
  };
}

export interface AddHooksArgs {
  claudeDir: string;
  hooks: Hooks;
  /** Groups here that the new ones replace, such as cchand's own from another install; nothing else is removed. */
  stale?: (group: HookGroup) => boolean;
  now?: () => number;
}

/** Adds hooks to this machine's `settings.json`, keeping the old file beside it. */
export async function addHooks({ claudeDir, hooks, stale, now = Date.now }: AddHooksArgs): Promise<{ ok: true; added: number; removed: number; kept: string | null } | { ok: false; reason: 'bad_settings' }> {
  const plan = await planHooks({ dir: path.resolve(claudeDir), hooks, ...(stale === undefined ? {} : { stale }) });
  if (plan === 'bad') return { ok: false, reason: 'bad_settings' };
  return { ok: true, added: plan.added, removed: plan.removed, kept: await plan.write(now()) };
}

/**
 * Puts the settings that arrived into this machine's Claude folder. Everything is checked before the first write: each
 * file against its hash, each place for a link in the way, `settings.json` for being readable. A file that differs is
 * replaced and the old one kept beside it; hooks are only ever added.
 */
export async function applySettings({ claudeDir, source, manifest, now = Date.now }: ApplyArgs): Promise<ApplyResult> {
  const dir = path.resolve(claudeDir);
  const incoming: { file: SettingsFile; data: Buffer }[] = [];
  for (const file of manifest.files) {
    const from = path.join(source, ...file.path.split('/'));
    if (!(await lstatOrNull(from))?.isFile()) return { ok: false, reason: 'missing', path: file.path };
    const data = await fs.promises.readFile(from);
    if (data.length !== file.size || sha256(data) !== file.sha256) return { ok: false, reason: 'hash_mismatch', path: file.path };
    if (await inTheWay({ dir, rel: file.path })) return { ok: false, reason: 'in_the_way', path: file.path };
    incoming.push({ file, data });
  }
  const hooks = manifest.hooks === null ? null : await planHooks({ dir, hooks: manifest.hooks });
  if (hooks === 'bad') return { ok: false, reason: 'bad_settings', path: SETTINGS };

  const stamp = now();
  const written: string[] = [];
  const unchanged: string[] = [];
  const kept: string[] = [];
  for (const { file, data } of incoming) {
    const target = path.join(dir, ...file.path.split('/'));
    const mode = file.executable ? 0o755 : 0o644;
    const existing = await lstatOrNull(target);
    if (existing !== null && sha256(await fs.promises.readFile(target)) === file.sha256) {
      if ((existing.mode & 0o777) !== mode) await fs.promises.chmod(target, mode);
      unchanged.push(file.path);
      continue;
    }
    if (existing !== null) {
      await fs.promises.copyFile(target, `${target}.bak-${stamp}`);
      kept.push(`${file.path}.bak-${stamp}`);
    }
    await writeAtomic({ target, data, mode });
    written.push(file.path);
  }
  const keptSettings = await hooks?.write(stamp);
  if (keptSettings) kept.push(keptSettings);
  return { ok: true, written, unchanged, kept, hooksAdded: hooks?.added ?? 0 };
}
