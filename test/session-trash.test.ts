// Deleting sessions into cchand's trash, and putting them back: what goes, what is refused and why, and what the
// trash keeps for how long.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readHandoff, recordHandoff } from '../src/handoff.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { pruneTrash, restoreSessions, trashDir, trashSessions, TRASH_KEPT_MS } from '../src/session-trash.js';
import { listSessions } from '../src/sessions.js';
import { sessionLine, tmp } from './helpers.js';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const sid = (v: string): SessionId => parseSessionId(v) ?? assert.fail(v);
const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map((x) => sid(`${x}0000000-0000-4000-8000-000000000001`)) as [SessionId, SessionId, SessionId, SessionId, SessionId];

function laptop() {
  const home = tmp('trash-home');
  const claudeDir = path.join(home, '.claude');
  const stateDir = path.join(home, '.cchand');
  const folder = path.join(claudeDir, 'projects', '-w-api');
  fs.mkdirSync(folder, { recursive: true });
  const write = (id: SessionId, ageMs = 10 * 60_000): string => {
    const file = path.join(folder, `${id}.jsonl`);
    fs.writeFileSync(file, sessionLine({ id, n: 1, cwd: '/w/api' }));
    fs.utimesSync(file, new Date(NOW - ageMs), new Date(NOW - ageMs));
    return file;
  };
  return { home, claudeDir, stateDir, folder, write };
}

const handoff = (id: SessionId, more: object = {}) => ({ id, host: 'oracle', sha256: 'a'.repeat(64), at: '2026-12-14T10:00:00.000Z', cwd: '/w/api', ...more });
const ids = async (claudeDir: string): Promise<string[]> => (await listSessions({ claudeDir })).map((s) => s.id).sort();

test('trashSessions: an idle session and its sub-agents go to the trash; one Claude writes, one away, one being moved, and one not here are refused, each saying why', async () => {
  const l = laptop();
  const a = l.write(A);
  fs.mkdirSync(path.join(l.folder, A, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(l.folder, A, 'subagents', 'agent-1.jsonl'), '{}\n');
  l.write(B, 10_000);
  l.write(C);
  await recordHandoff({ stateDir: l.stateDir, handoff: handoff(C) });
  l.write(D);
  const r = await trashSessions({ claudeDir: l.claudeDir, stateDir: l.stateDir, ids: [A, B, C, D, E, A], nowMs: NOW, busy: (id) => id === D });
  assert.deepEqual(r.trashed, [A]);
  assert.deepEqual(r.refused.map((x) => [x.id, x.reason]), [[B, 'active'], [C, 'away'], [D, 'busy'], [E, 'no_session']]);
  assert.match(r.refused[1]?.message ?? '', /on oracle: bring it back first/);
  assert.equal(fs.existsSync(a), false);
  assert.equal(fs.existsSync(path.join(l.folder, A)), false);
  assert.deepEqual(await ids(l.claudeDir), [B, C, D].sort());
  const [dir] = fs.readdirSync(trashDir(l.stateDir));
  assert.equal(dir, `${A}-${NOW}`);
  assert.ok(fs.existsSync(path.join(trashDir(l.stateDir), dir, A, 'subagents', 'agent-1.jsonl')));
});

test('restoreSessions: puts a session back with its sub-agents and the record of its move; one whose place is taken again stays in the trash', async () => {
  const l = laptop();
  const a = l.write(A);
  fs.mkdirSync(path.join(l.folder, A));
  fs.writeFileSync(path.join(l.folder, A, 'x.jsonl'), '{}\n');
  l.write(B);
  await recordHandoff({ stateDir: l.stateDir, handoff: handoff(A, { for: 'thinkpad', moved: { to: 'thinkpad', at: '2026-12-14T11:00:00.000Z' } }) });
  const gone = await trashSessions({ claudeDir: l.claudeDir, stateDir: l.stateDir, ids: [A, B], nowMs: NOW, busy: () => false });
  assert.deepEqual(gone.trashed, [A, B]);
  assert.equal(await readHandoff({ stateDir: l.stateDir, id: A }), null, 'a moved session goes with its record');
  l.write(B);
  const back = await restoreSessions({ stateDir: l.stateDir, ids: [A, B, C] });
  assert.deepEqual(back.restored, [A]);
  assert.deepEqual(back.refused.map((x) => [x.id, x.reason]), [[B, 'taken'], [C, 'not_trashed']]);
  assert.ok(fs.existsSync(a) && fs.existsSync(path.join(l.folder, A, 'x.jsonl')));
  assert.equal((await readHandoff({ stateDir: l.stateDir, id: A }))?.moved?.to, 'thinkpad');
  assert.equal(fs.readdirSync(trashDir(l.stateDir)).length, 1, 'only the one not put back is left');
});

test('pruneTrash: what was deleted more than 30 days ago goes for good, the rest stays; a folder that is no entry is left alone', async () => {
  const l = laptop();
  l.write(A);
  l.write(B);
  const later = NOW + 10 * 86_400_000;
  await trashSessions({ claudeDir: l.claudeDir, stateDir: l.stateDir, ids: [A], nowMs: NOW, busy: () => false });
  await trashSessions({ claudeDir: l.claudeDir, stateDir: l.stateDir, ids: [B], nowMs: later, busy: () => false });
  fs.mkdirSync(path.join(trashDir(l.stateDir), 'not-an-entry'));
  assert.equal(await pruneTrash({ stateDir: l.stateDir, nowMs: NOW + TRASH_KEPT_MS + 1000 }), 1);
  assert.deepEqual(fs.readdirSync(trashDir(l.stateDir)).sort(), [`${B}-${later}`, 'not-an-entry']);
  assert.equal(await pruneTrash({ stateDir: path.join(l.home, 'nothing'), nowMs: NOW }), 0);
});
