// Two copies of a transcript, on real files: which continues which, and what installing does about it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { folderOf, installTranscript, relate } from '../src/transcript.js';
import { listSessions } from '../src/sessions.js';
import { parseSessionId } from '../src/session-id.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'cchand-tr-'));
const file = (dir: string, name: string, text: string): string => {
  const f = path.join(dir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
const L = (n: number): string => Array.from({ length: n }, (_, i) => `{"n":${i}}\n`).join('');

test('folderOf: every character but a letter or a digit becomes a dash, as Claude Code names its folders', () => {
  assert.equal(folderOf('/private/tmp/claude-502/s/a'), '-private-tmp-claude-502-s-a');
  assert.equal(folderOf('/Users/Yurii B/My App.v2'), '-Users-Yurii-B-My-App-v2');
});

test('relate: same, one continuing the other, or split', async () => {
  const d = tmp();
  const three = file(d, 'three', L(3));
  assert.equal(await relate({ here: three, incoming: file(d, 'three2', L(3)) }), 'same');
  assert.equal(await relate({ here: three, incoming: file(d, 'five', L(5)) }), 'incoming-ahead');
  assert.equal(await relate({ here: file(d, 'five2', L(5)), incoming: three }), 'here-ahead');
  assert.equal(await relate({ here: three, incoming: file(d, 'other', `${L(2)}{"n":"x"}\n${L(4)}`) }), 'diverged');
  assert.equal(await relate({ here: file(d, 'empty', ''), incoming: three }), 'incoming-ahead');
});

test('relate: a copy cut in the middle of a line is not a beginning to build on', async () => {
  const d = tmp();
  const cut = file(d, 'cut', `${L(2)}{"n":2`);
  assert.equal(await relate({ here: cut, incoming: file(d, 'whole', L(4)) }), 'diverged');
  assert.equal(await relate({ here: file(d, 'whole2', L(4)), incoming: cut }), 'diverged');
});

test('relate: a transcript larger than one chunk is compared whole, and a change late in it is found', async () => {
  const d = tmp();
  const big = Array.from({ length: 6000 }, (_, i) => `{"n":${i},"pad":"${'x'.repeat(30)}"}\n`).join('');
  const changed = `${big.slice(0, big.length - 40)}Z${big.slice(big.length - 39)}`;
  assert.ok(big.length > 3 * 64 * 1024);
  assert.equal(await relate({ here: file(d, 'big', big), incoming: file(d, 'big2', big) }), 'same');
  assert.equal(await relate({ here: file(d, 'big3', big), incoming: file(d, 'changed', changed) }), 'diverged');
});

test('installTranscript: a session new to this machine goes in the folder of its cwd, and is found there', async () => {
  const claude = tmp();
  const src = file(tmp(), 'in.jsonl', `${JSON.stringify({ cwd: '/work/api' })}\n`);
  const r = await installTranscript({ claudeDir: claude, id, cwd: '/work/api', source: src });
  assert.deepEqual(r, { ok: true, outcome: 'created', file: path.join(claude, 'projects', '-work-api', `${id}.jsonl`) });
  assert.deepEqual((await listSessions({ claudeDir: claude })).map((s) => [s.id, s.cwd]), [[id, '/work/api']]);
  assert.deepEqual(fs.readdirSync(path.join(claude, 'projects', '-work-api')), [`${id}.jsonl`], 'no temporary file is left');
});

test('installTranscript: the same transcript changes nothing; a longer one replaces it and the old one is kept aside', async () => {
  const claude = tmp();
  const target = file(claude, `projects/-work-api/${id}.jsonl`, L(3));
  assert.deepEqual(await installTranscript({ claudeDir: claude, id, cwd: '/work/api', source: file(tmp(), 'same', L(3)) }), { ok: true, outcome: 'unchanged', file: target });
  assert.equal(fs.readFileSync(target, 'utf8'), L(3));
  const r = await installTranscript({ claudeDir: claude, id, cwd: '/work/api', source: file(tmp(), 'longer', L(5)), now: () => 7 });
  assert.deepEqual(r, { ok: true, outcome: 'updated', file: target, kept: `${target}.bak-7` });
  assert.equal(fs.readFileSync(target, 'utf8'), L(5));
  assert.equal(fs.readFileSync(`${target}.bak-7`, 'utf8'), L(3));
  assert.equal((await listSessions({ claudeDir: claude })).length, 1, 'the kept copy is not a session');
});

test('installTranscript: a session already here stays in the folder it is in, even when the cwd names another', async () => {
  const claude = tmp();
  const target = file(claude, `projects/-old-place/${id}.jsonl`, L(1));
  const r = await installTranscript({ claudeDir: claude, id, cwd: '/new/place', source: file(tmp(), 'longer', L(2)) });
  assert.ok(r.ok && r.file === target);
  assert.equal(fs.existsSync(path.join(claude, 'projects', '-new-place')), false);
});

test('installTranscript: a copy here that is ahead, or that has split, is refused and nothing is written', async () => {
  const claude = tmp();
  const target = file(claude, `projects/-p/${id}.jsonl`, L(5));
  const ahead = await installTranscript({ claudeDir: claude, id, cwd: '/p', source: file(tmp(), 'short', L(3)) });
  assert.deepEqual(ahead, { ok: false, relation: 'here-ahead', file: target });
  const split = await installTranscript({ claudeDir: claude, id, cwd: '/p', source: file(tmp(), 'other', `{"n":"x"}\n${L(6)}`) });
  assert.deepEqual(split, { ok: false, relation: 'diverged', file: target });
  assert.equal(fs.readFileSync(target, 'utf8'), L(5));
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [`${id}.jsonl`]);
});
