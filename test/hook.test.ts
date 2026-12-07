// What cchand does on Claude Code's hook events, with a temporary state folder.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { eventsFile } from '../src/events.js';
import { readHandoff, recordHandoff } from '../src/handoff.js';
import { cchandHooks, handleHook } from '../src/hook.js';
import { parseSessionId } from '../src/session-id.js';
import { tmp } from './helpers.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const NOW = Date.parse('2026-12-07T12:00:00Z');
const AT = '2026-12-07T12:00:00.000Z';
const AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;
const SHA = 'a'.repeat(64);
const base = { session_id: id, transcript_path: '/x.jsonl', cwd: '/work/api' };
const events = (stateDir: string): unknown[] =>
  fs.existsSync(eventsFile(stateDir)) ? fs.readFileSync(eventsFile(stateDir), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];

test('handleHook: a question to the user becomes an event with its first line; other notifications do not', async () => {
  const stateDir = tmp('state');
  const ask = { ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash\nmore' };
  assert.deepEqual(await handleHook({ payload: ask, stateDir, nowMs: NOW }), { exitCode: 0, stderr: '' });
  await handleHook({ payload: { ...base, hook_event_name: 'Notification', notification_type: 'auth_success', message: 'ok' }, stateDir, nowMs: NOW });
  assert.deepEqual(events(stateDir), [{ at: AT, session: id, kind: 'needs-answer', message: 'Claude needs your permission to use Bash' }]);
});

test('handleHook: a message that holds what looks like a credential is not kept, only that a question waits', async () => {
  const stateDir = tmp('state');
  await handleHook({ payload: { ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: `export KEY=${AWS}` }, stateDir, nowMs: NOW });
  assert.deepEqual(events(stateDir), [{ at: AT, session: id, kind: 'needs-answer' }]);
  assert.ok(!fs.readFileSync(eventsFile(stateDir), 'utf8').includes(AWS));
});

test('handleHook: Stop is an event, without what Claude said, and never exits with 2, which would keep Claude going', async () => {
  const stateDir = tmp('state');
  const r = await handleHook({ payload: { ...base, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'the file says…' }, stateDir, nowMs: NOW });
  assert.deepEqual(r, { exitCode: 0, stderr: '' });
  assert.deepEqual(events(stateDir), [{ at: AT, session: id, kind: 'stopped' }]);
});

test('handleHook: opening a handed-off session warns the user, with the host and how to bring it back', async () => {
  const stateDir = tmp('state');
  const start = { ...base, hook_event_name: 'SessionStart', source: 'resume' };
  assert.deepEqual(await handleHook({ payload: start, stateDir, nowMs: NOW }), { exitCode: 0, stderr: '' }, 'not handed off: nothing to say');
  await recordHandoff({ stateDir, handoff: { id, host: 'droplet', sha256: SHA, at: AT, cwd: '/work/api' } });
  const r = await handleHook({ payload: start, stateDir, nowMs: NOW });
  assert.equal(r.exitCode, 2);
  assert.match(r.stderr, /handed to droplet/);
  assert.match(r.stderr, new RegExp(`cchand pull ${id} --from droplet`));
  assert.deepEqual(events(stateDir), [], 'the laptop keeps no events');
});

test('handleHook: input that is not a hook of a session does nothing', async () => {
  const stateDir = tmp('state');
  for (const payload of [null, 'text', [], { hook_event_name: 'Stop' }, { ...base, session_id: '../../etc/passwd', hook_event_name: 'Stop' }, { ...base, hook_event_name: 'PreToolUse' }]) {
    assert.deepEqual(await handleHook({ payload, stateDir, nowMs: NOW }), { exitCode: 0, stderr: '' });
  }
  assert.deepEqual(events(stateDir), []);
});

test('handoff: a record is read back; a broken one is an error, not "not handed off"', async () => {
  const stateDir = tmp('state');
  assert.equal(await readHandoff({ stateDir, id }), null);
  await recordHandoff({ stateDir, handoff: { id, host: 'dev@10.0.0.5', sha256: SHA, at: AT, cwd: '/work/api' } });
  assert.deepEqual(await readHandoff({ stateDir, id }), { id, host: 'dev@10.0.0.5', sha256: SHA, at: AT, cwd: '/work/api' });
  fs.writeFileSync(path.join(stateDir, 'handoffs', `${id}.json`), '{"id":"x"}');
  await assert.rejects(readHandoff({ stateDir, id }), /not a handoff record/);
});

test('handoff: a host that could be read as an ssh option or a path is refused', async () => {
  const stateDir = tmp('state');
  for (const host of ['-oProxyCommand=sh', '/tmp/x', 'a b', '']) {
    await assert.rejects(recordHandoff({ stateDir, handoff: { id, host, sha256: SHA, at: AT, cwd: '/work/api' } }), /not an ssh host/, host);
  }
});

test('cchandHooks: the server tells of questions and stops, the laptop checks sessions as they open', () => {
  const group = { hooks: [{ type: 'command', command: 'cchand hook', timeout: 10 }] };
  assert.deepEqual(cchandHooks({ command: 'cchand', role: 'server' }), { Notification: [group], Stop: [group] });
  assert.deepEqual(cchandHooks({ command: 'cchand', role: 'laptop' }), { SessionStart: [group] });
});
