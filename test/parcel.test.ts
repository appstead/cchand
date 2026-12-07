// The stream of files between the laptop and the server: what is read is exactly what was named and hashed.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { isParcelPath, readParcel, writeParcel } from '../src/parcel.js';
import { tmp } from './helpers.js';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const raw = (header: object, body = ''): Readable => Readable.from([Buffer.from(`CCHAND-PARCEL 1\n${JSON.stringify(header)}\n${body}`)]);
const all = (): boolean => true;

test('writeParcel and readParcel: files, an empty one included, arrive whole, with the meta', async () => {
  const from = tmp('parcel-from');
  fs.mkdirSync(path.join(from, 'settings', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(from, 'transcript.jsonl'), 'x'.repeat(200_000));
  fs.writeFileSync(path.join(from, 'settings', 'agents', 'a.md'), '');
  fs.writeFileSync(path.join(from, 'code.bundle'), 'bundle');
  const pipe = new PassThrough();
  const into = tmp('parcel-into');
  const [, read] = await Promise.all([
    writeParcel({ out: pipe, meta: { id: 'x' }, dir: from, paths: ['transcript.jsonl', 'settings/agents/a.md', 'code.bundle'] }),
    readParcel({ input: pipe, dir: into, allowed: all, maxBytes: 1e9 }),
  ]);
  assert.ok(read.ok);
  assert.deepEqual(read.meta, { id: 'x' });
  for (const p of ['transcript.jsonl', 'settings/agents/a.md', 'code.bundle']) assert.equal(fs.readFileSync(path.join(into, p), 'utf8'), fs.readFileSync(path.join(from, p), 'utf8'), p);
});

test('readParcel: a path out of the folder, one the caller does not allow, or an unknown field refuses it before anything is written', async () => {
  for (const p of ['../x', '/etc/passwd', 'a\\b', 'C:/x', 'a//b', './x', '']) assert.equal(isParcelPath(p), false, p);
  const file = (p: string) => ({ path: p, size: 1, sha256: sha('x') });
  const cases: [object, (p: string) => boolean][] = [
    [{ meta: {}, files: [file('../x')] }, all],
    [{ meta: {}, files: [file('/etc/x')] }, all],
    [{ meta: {}, files: [file('settings/x')] }, (p) => p === 'transcript.jsonl'],
    [{ meta: {}, files: [file('a')], extra: 1 }, all],
    [{ meta: {}, files: [{ ...file('a'), mode: 0o4755 }] }, all],
    [{ meta: {}, files: [file('a'), file('a')] }, all],
  ];
  for (const [header, allowed] of cases) {
    const into = tmp('parcel-into');
    const r = await readParcel({ input: raw(header, 'x'), dir: into, allowed, maxBytes: 1e9 });
    assert.ok(!r.ok, JSON.stringify(header));
    assert.deepEqual(fs.readdirSync(into), [], 'nothing is written');
  }
});

test('readParcel: a file that is not its hash, a parcel cut short, bytes nobody named, or too many bytes are refused', async () => {
  const one = { meta: {}, files: [{ path: 'a', size: 3, sha256: sha('abc') }] };
  const read = (input: Readable, maxBytes = 1e9) => readParcel({ input, dir: tmp('parcel-into'), allowed: all, maxBytes });
  assert.ok(!(await read(raw(one, 'abd'))).ok, 'another file');
  assert.ok(!(await read(raw(one, 'ab'))).ok, 'cut short');
  assert.ok(!(await read(raw(one, 'abcd'))).ok, 'bytes after the last file');
  assert.ok(!(await read(raw(one, 'abc'), 2)).ok, 'more than allowed');
  assert.ok(!(await read(Readable.from([Buffer.from('GET / HTTP/1.1\n\n')]))).ok, 'not a parcel');
  assert.ok((await read(raw(one, 'abc'))).ok);
});
