// Sessions as Claude Code lays them out on disk, made in a temporary config folder.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ACTIVE_WITHIN_MS, claudeDir, findSession, isActive, listSessions } from '../src/sessions.js';
import { parseSessionId } from '../src/session-id.js';

const A = 'a674947e-59dc-49d6-9e65-d665e9ae4821';
const B = 'b1111111-2222-4333-8444-555555555555';

function config(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cchand-claude-'));
}

function write({ dir, folder, name, text, mtime }: { dir: string; folder: string; name: string; text: string; mtime?: Date }): string {
  const file = path.join(dir, 'projects', folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

const line = (o: object): string => `${JSON.stringify(o)}\n`;

test('claudeDir: CLAUDE_CONFIG_DIR when it is set, else ~/.claude', () => {
  assert.equal(claudeDir({ env: { CLAUDE_CONFIG_DIR: '/x/work' }, home: '/h' }), '/x/work');
  assert.equal(claudeDir({ env: {}, home: '/h' }), path.join('/h', '.claude'));
  assert.equal(claudeDir({ env: { CLAUDE_CONFIG_DIR: '' }, home: '/h' }), path.join('/h', '.claude'));
});

test('listSessions: a missing projects folder is no sessions', async () => {
  assert.deepEqual(await listSessions({ claudeDir: path.join(config(), 'nothing') }), []);
});

test('listSessions: sessions of every folder, newest first, each with the cwd its transcript records', async () => {
  const dir = config();
  write({ dir, folder: '-work-api', name: `${A}.jsonl`, text: line({ type: 'summary' }) + line({ cwd: '/work/api', type: 'user' }), mtime: new Date('2026-12-07T10:00:00Z') });
  write({ dir, folder: '-work-web', name: `${B}.jsonl`, text: line({ cwd: '/work/web' }), mtime: new Date('2026-12-07T11:00:00Z') });
  const found = await listSessions({ claudeDir: dir });
  assert.deepEqual(found.map((s) => [s.id, s.folder, s.cwd]), [[B, '-work-web', '/work/web'], [A, '-work-api', '/work/api']]);
  assert.equal(found[1]?.size, fs.statSync(path.join(dir, 'projects', '-work-api', `${A}.jsonl`)).size);
});

test('listSessions: a transcript that never names a cwd has none; a broken line is skipped', async () => {
  const dir = config();
  write({ dir, folder: '-p', name: `${A}.jsonl`, text: `{broken\n${line({ type: 'summary' })}` });
  assert.equal((await listSessions({ claudeDir: dir }))[0]?.cwd, null);
});

test('listSessions: only session ids, only regular files, only the top of a folder', async () => {
  const dir = config();
  write({ dir, folder: '-p', name: `${A}.jsonl`, text: line({ cwd: '/p' }) });
  write({ dir, folder: '-p', name: 'agent-a1b2c3d.jsonl', text: '{}\n' });
  write({ dir, folder: '-p', name: `${B}.txt`, text: '{}\n' });
  write({ dir, folder: '-p', name: `${B}/subagents/agent-x.jsonl`, text: '{}\n' });
  fs.symlinkSync('/etc/hosts', path.join(dir, 'projects', '-p', 'c2222222-3333-4444-8555-666666666666.jsonl'));
  fs.writeFileSync(path.join(dir, 'projects', 'stray-file'), 'x');
  assert.deepEqual((await listSessions({ claudeDir: dir })).map((s) => s.id), [A]);
});

test('findSession: by id, and the copy written last when the id is in two folders', async () => {
  const dir = config();
  write({ dir, folder: '-old', name: `${A}.jsonl`, text: line({ cwd: '/old' }), mtime: new Date('2026-12-01T00:00:00Z') });
  write({ dir, folder: '-new', name: `${A}.jsonl`, text: line({ cwd: '/new' }), mtime: new Date('2026-12-02T00:00:00Z') });
  const id = parseSessionId(A);
  assert.ok(id);
  assert.equal((await findSession({ claudeDir: dir, id }))?.folder, '-new');
  const other = parseSessionId(B);
  assert.ok(other);
  assert.equal(await findSession({ claudeDir: dir, id: other }), null);
});

test('isActive: written within the last two minutes is active, older is not', async () => {
  const dir = config();
  const now = Date.parse('2026-12-07T12:00:00Z');
  write({ dir, folder: '-p', name: `${A}.jsonl`, text: '{}\n', mtime: new Date(now - ACTIVE_WITHIN_MS + 1000) });
  const [fresh] = await listSessions({ claudeDir: dir });
  assert.ok(fresh);
  assert.equal(isActive({ session: fresh, nowMs: now }), true);
  assert.equal(isActive({ session: fresh, nowMs: now + 2000 }), false);
  assert.equal(isActive({ session: fresh, nowMs: now + 2000, within: 60 * 60 * 1000 }), true);
});
