// Files in one stream, between the laptop's client and the server: a line naming the format, a JSON header with each
// file's path, size and sha256, then the files' bytes one after another. The reader takes only the paths its caller
// allows, checks every size and hash, and refuses unknown fields, a way out of the folder and bytes nobody named.
import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sha256File } from './hash.js';

const MAGIC = 'CCHAND-PARCEL 1\n';
const MAX_HEADER = 1024 * 1024;
const MAX_FILES = 5000;

export interface ParcelFile {
  /** Relative, `/`-separated. */
  path: string;
  size: number;
  sha256: string;
}

/** A path inside the receiving folder: relative, no empty, `.` or `..` part, no `\`, `:` or NUL (`C:`, a host). */
export function isParcelPath(p: string): boolean {
  return p.length > 0 && p.length <= 1024 && !/[\\:\0]/.test(p) && p.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Writes the files of `dir` named by `paths`, with `meta`, and ends `out`. */
export async function writeParcel({ out, meta, dir, paths }: { out: Writable; meta: object; dir: string; paths: readonly string[] }): Promise<void> {
  const files: ParcelFile[] = [];
  for (const p of paths) {
    if (!isParcelPath(p)) throw new Error(`writeParcel: not a parcel path: ${p}`);
    const file = path.join(dir, ...p.split('/'));
    files.push({ path: p, size: (await fs.promises.stat(file)).size, sha256: await sha256File(file) });
  }
  const write = (data: string): Promise<void> => new Promise((resolve, reject) => out.write(data, (e) => (e ? reject(e) : resolve())));
  await write(`${MAGIC}${JSON.stringify({ meta, files })}\n`);
  for (const f of files) await pipeline(fs.createReadStream(path.join(dir, ...f.path.split('/'))), out, { end: false });
  await new Promise<void>((resolve) => out.end(resolve));
}

export type ReadParcelResult = { ok: true; meta: unknown; files: ParcelFile[] } | { ok: false; message: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

function parseHeader({ text, allowed, maxBytes }: { text: string; allowed: (p: string) => boolean; maxBytes: number }): { meta: unknown; files: ParcelFile[] } | string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return 'the header is not JSON';
  }
  if (!isRecord(v) || !sameKeys(v, ['meta', 'files']) || !Array.isArray(v['files']) || v['files'].length > MAX_FILES) return 'the header is not one cchand reads';
  const files: ParcelFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const f of v['files'] as unknown[]) {
    if (!isRecord(f) || !sameKeys(f, ['path', 'size', 'sha256'])) return 'a file entry is not one cchand reads';
    const { path: p, size, sha256 } = f;
    if (typeof p !== 'string' || !isParcelPath(p) || !allowed(p)) return `a path that is not allowed here: ${JSON.stringify(p)}`;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return `a size that is not one: ${p}`;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return `a hash that is not one: ${p}`;
    if (seen.has(p)) return `a path twice: ${p}`;
    seen.add(p);
    total += size;
    files.push({ path: p, size, sha256 });
  }
  if (total > maxBytes) return `more than ${maxBytes} bytes`;
  return { meta: v['meta'], files };
}

/**
 * Reads a parcel from `input` into `dir`, which must be empty. On failure what was written stays for the caller to
 * remove with the folder: the caller owns `dir` either way.
 */
export async function readParcel({ input, dir, allowed, maxBytes }: { input: Readable; dir: string; allowed: (p: string) => boolean; maxBytes: number }): Promise<ReadParcelResult> {
  let head = Buffer.alloc(0);
  let header: { meta: unknown; files: ParcelFile[] } | null = null;
  // The file being written: kept in one object, as `advance` moves it on from inside a closure.
  const at: { index: number; left: number; handle: fs.promises.FileHandle | null; hash: Hash | null } = { index: 0, left: 0, handle: null, hash: null };

  /** Closes the file being written when it is whole, checks it, and opens the next ones (an empty one is whole at once). */
  const advance = async (): Promise<string | null> => {
    while (header !== null && at.index < header.files.length && at.left === 0) {
      const f = header.files[at.index] as ParcelFile;
      if (at.handle === null) {
        const target = path.join(dir, ...f.path.split('/'));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        at.handle = await fs.promises.open(target, 'wx', 0o600);
        at.hash = createHash('sha256');
        at.left = f.size;
        if (at.left > 0) return null;
      }
      await at.handle.close();
      at.handle = null;
      if (at.hash?.digest('hex') !== f.sha256) return `${f.path} is not the file its hash names`;
      at.index++;
    }
    return null;
  };

  try {
    for await (const chunk of input) {
      let data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (header === null) {
        head = Buffer.concat([head, data]);
        const end = head.indexOf(0x0a, MAGIC.length);
        if (end === -1) {
          if (head.length > MAGIC.length + MAX_HEADER) return { ok: false, message: 'the header is too long' };
          continue;
        }
        if (head.subarray(0, MAGIC.length).toString('latin1') !== MAGIC) return { ok: false, message: 'not a cchand parcel' };
        const parsed = parseHeader({ text: head.subarray(MAGIC.length, end).toString('utf8'), allowed, maxBytes });
        if (typeof parsed === 'string') return { ok: false, message: parsed };
        header = parsed;
        data = head.subarray(end + 1);
        const failed = await advance();
        if (failed !== null) return { ok: false, message: failed };
      }
      while (data.length > 0) {
        if (at.handle === null || at.hash === null) return { ok: false, message: 'bytes after the last file' };
        const take = Math.min(at.left, data.length);
        const part = data.subarray(0, take);
        await at.handle.write(part);
        at.hash.update(part);
        at.left -= take;
        data = data.subarray(take);
        const failed = await advance();
        if (failed !== null) return { ok: false, message: failed };
      }
    }
    if (header === null) return { ok: false, message: 'no header' };
    if (at.index < header.files.length) return { ok: false, message: 'the parcel ends before its files do' };
    return { ok: true, meta: header.meta, files: header.files };
  } finally {
    await at.handle?.close();
  }
}
