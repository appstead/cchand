// A session coming back from the server, on real files: no version is lost, and a split becomes a fork.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readHandoff, recordHandoff } from '../src/handoff.js';
import { pullTranscript } from '../src/pull.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { listSessions } from '../src/sessions.js';
import { tmp } from './helpers.js';

const sid = (s: string): SessionId => {
  const id = parseSessionId(s);
  assert.ok(id);
  return id;
};
const id = sid('a674947e-59dc-49d6-9e65-d665e9ae4821');
const forkId = sid('0b5a3f0e-1c1d-4e7a-9a43-7d1b2c3d4e5f');
const line = (n: number | string, session = id): string => `${JSON.stringify({ sessionId: session, cwd: '/work/api', n })}\n`;
const lines = (...ns: (number | string)[]): string => ns.map((n) => line(n)).join('');
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const put = (file: string, text: string): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

/** A laptop that handed the session off when its transcript was `atHandoff`, and holds `here` now. */
async function laptop({ atHandoff, here }: { atHandoff: string; here: string }): Promise<{ claudeDir: string; stateDir: string; file: string }> {
  const claudeDir = tmp('claude');
  const stateDir = tmp('state');
  const file = put(path.join(claudeDir, 'projects', '-work-api', `${id}.jsonl`), here);
  await recordHandoff({ stateDir, handoff: { id, host: 'droplet', sha256: sha(atHandoff), at: '2026-12-07T12:00:00Z', cwd: '/work/api' } });
  return { claudeDir, stateDir, file };
}
const pull = (l: { claudeDir: string; stateDir: string }, server: string) =>
  pullTranscript({ ...l, id, cwd: '/work/api', source: put(path.join(tmp('in'), 'in.jsonl'), server), newId: () => forkId, now: () => 7 });

test('pullTranscript: the server went on, so its copy replaces this one, the old one kept, and the handoff is forgotten', async () => {
  const l = await laptop({ atHandoff: lines(1, 2), here: lines(1, 2) });
  const r = await pull(l, lines(1, 2, 3));
  assert.deepEqual(r.outcome, { kind: 'updated', file: l.file, kept: `${l.file}.bak-7` });
  assert.equal(r.writtenHereAfterHandoff, false);
  assert.equal(r.handoff?.host, 'droplet');
  assert.equal(fs.readFileSync(l.file, 'utf8'), lines(1, 2, 3));
  assert.equal(await readHandoff({ stateDir: l.stateDir, id }), null);
});

test('pullTranscript: a session new to this machine is put in the folder of its cwd', async () => {
  const claudeDir = tmp('claude');
  const r = await pullTranscript({ claudeDir, stateDir: tmp('state'), id, cwd: '/work/api', source: put(path.join(tmp('in'), 'in.jsonl'), lines(1)) });
  assert.deepEqual(r, { outcome: { kind: 'created', file: path.join(claudeDir, 'projects', '-work-api', `${id}.jsonl`) }, handoff: null, writtenHereAfterHandoff: false });
});

test('pullTranscript: a copy here that holds more than the server is left as it is, and says it was written here', async () => {
  const l = await laptop({ atHandoff: lines(1), here: lines(1, 2) });
  const r = await pull(l, lines(1));
  assert.deepEqual(r.outcome, { kind: 'here-ahead', file: l.file });
  assert.equal(r.writtenHereAfterHandoff, true);
  assert.equal(fs.readFileSync(l.file, 'utf8'), lines(1, 2));
});

test('pullTranscript: when both went on, this copy stays and the server one becomes a fork under a new id, as claude forks', async () => {
  const l = await laptop({ atHandoff: lines(1), here: lines(1, 'laptop') });
  const server = `${lines(1, 'server')}not json\n${JSON.stringify({ type: 'summary' })}\n${line('other', forkId)}`;
  const r = await pull(l, server);
  const forkFile = path.join(path.dirname(l.file), `${forkId}.jsonl`);
  assert.deepEqual(r.outcome, { kind: 'forked', file: l.file, fork: { id: forkId, file: forkFile } });
  assert.equal(r.writtenHereAfterHandoff, true);
  assert.equal(fs.readFileSync(l.file, 'utf8'), lines(1, 'laptop'), 'this copy is untouched');
  assert.equal(
    fs.readFileSync(forkFile, 'utf8'),
    `${line(1, forkId)}${line('server', forkId)}not json\n${JSON.stringify({ type: 'summary' })}\n${line('other', forkId)}`,
    'every line of the session carries the new id; the rest is as it came',
  );
  assert.deepEqual((await listSessions({ claudeDir: l.claudeDir })).map((s) => s.id).sort(), [forkId, id].sort());
  assert.equal(await readHandoff({ stateDir: l.stateDir, id }), null);
  assert.deepEqual(fs.readdirSync(path.dirname(l.file)).sort(), [`${forkId}.jsonl`, `${id}.jsonl`].sort(), 'no temporary file is left');
});
