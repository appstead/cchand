// Claudestrator's tasks on each server, as the plugin's Tasks page lists them: the machine found by its ssh host or
// name, its command line run there with its workspace, the answer narrowed, kept a little, the last list kept.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { actOnTask, machineOf, parseTaskList, serverTasks, taskQuestion } from '../src/claudestrator-tasks.js';
import type { ExecResult } from '../src/exec.js';
import type { Remote } from '../src/remote.js';
import type { Server, TaskMachine } from '../src/servers.js';

const ORACLE: Server = { name: 'oracle', ssh: 'claudestrator-oracle', reachableForPhone: false };
const BOX: Server = { name: 'box', ssh: 'me@box', reachableForPhone: false };
const MACHINES: TaskMachine[] = [{ name: 'droplet', ssh: 'claudestrator-oracle', workspace: '~/workspace', cli: '~/.local/bin/claudestrator' }];
const LINE = { taskId: 'SHOP-87', title: 'Cart buttons', scenario: 'deliver', status: 'Plan approval', state: 'waiting', updatedAt: '2026-12-14T18:07:42.023Z' };

function remotes(answer: () => ExecResult | Error) {
  const ran: { host: string; command: string; args: readonly string[] }[] = [];
  const remoteOf = (host: string): Remote => ({
    host,
    run: async (command, args) => {
      ran.push({ host, command, args });
      const a = answer();
      if (a instanceof Error) throw a;
      return a;
    },
    upload: async () => assert.fail('nothing is copied'),
    download: async () => assert.fail('nothing is copied'),
  });
  return { ran, remoteOf };
}

test('parseTaskList: the task lines, one out of form left out; not a list is null', () => {
  assert.deepEqual(parseTaskList([LINE, { title: 'no id' }, 7, { taskId: 'T-2', offeredTo: 'laptop', title: 3, issue: 'SHOP-7', repos: ['api', 4], steps: [{ kind: 'agent', status: 'done', agent: 'planner' }, { kind: 'human' }, 'x'] }]), [
    { id: 'SHOP-87', title: 'Cart buttons', status: 'Plan approval', state: 'waiting', scenario: 'deliver', updatedAt: '2026-12-14T18:07:42.023Z', offeredTo: null, issue: null, repos: [], steps: [] },
    { id: 'T-2', title: 'T-2', status: '', state: '', scenario: null, updatedAt: null, offeredTo: 'laptop', issue: 'SHOP-7', repos: ['api'], steps: [{ kind: 'agent', status: 'done', agent: 'planner', repo: '' }] },
  ]);
  assert.equal(parseTaskList({ taskId: 'T-1' }), null);
});

test('machineOf: by ssh host first, then by name', () => {
  assert.equal(machineOf({ server: ORACLE, machines: MACHINES })?.name, 'droplet');
  assert.equal(machineOf({ server: { ...BOX, name: 'droplet' }, machines: MACHINES })?.name, 'droplet');
  assert.equal(machineOf({ server: BOX, machines: MACHINES }), null);
});

test("serverTasks: the machine's command line runs in its home with its workspace; a server that is no machine says so", async () => {
  let now = 0;
  const { ran, remoteOf } = remotes(() => ({ code: 0, stdout: JSON.stringify([LINE]), stderr: '' }));
  const read = serverTasks({ remoteOf, nowMs: () => now }).list;
  const [oracle, box] = await read({ servers: [ORACLE, BOX], machines: MACHINES });
  assert.deepEqual(ran, [{ host: 'claudestrator-oracle', command: '.local/bin/claudestrator', args: ['tasks', '--json', '--workspace', 'workspace'] }]);
  assert.deepEqual([oracle?.machine, oracle?.tasks?.map((t) => t.id), oracle?.error], ['droplet', ['SHOP-87'], undefined]);
  assert.deepEqual(box, { server: 'box', machine: null, tasks: null });

  now = 5_000;
  await Promise.all([read({ servers: [ORACLE], machines: MACHINES }), read({ servers: [ORACLE], machines: MACHINES })]);
  assert.equal(ran.length, 1, 'read again only after a while');
  now = 20_000;
  await Promise.all([read({ servers: [ORACLE], machines: MACHINES }), read({ servers: [ORACLE], machines: MACHINES })]);
  assert.equal(ran.length, 2, 'and once, however many ask at the same time');
});

test('serverTasks: one that cannot be read says why, and shows the last list read, with when', async () => {
  let now = 0;
  let answer: ExecResult | Error = { code: 0, stdout: JSON.stringify([LINE]), stderr: '' };
  const { remoteOf } = remotes(() => answer);
  const read = serverTasks({ remoteOf, nowMs: () => now }).list;
  await read({ servers: [ORACLE], machines: MACHINES });
  now = 60_000;
  answer = { code: 255, stdout: '', stderr: 'ssh: connect to host oracle port 22: Connection refused\n' };
  const [down] = await read({ servers: [ORACLE], machines: MACHINES });
  assert.deepEqual([down?.error, down?.tasks?.length, down?.at], ['ssh: connect to host oracle port 22: Connection refused', 1, new Date(0).toISOString()]);
  now = 120_000;
  answer = new Error('ssh timed out');
  const [first] = await serverTasks({ remoteOf, nowMs: () => now }).list({ servers: [ORACLE], machines: MACHINES });
  assert.deepEqual([first?.error, first?.tasks, first?.at], ['ssh timed out', null, undefined]);
  answer = { code: 0, stdout: 'not json', stderr: '' };
  const [odd] = await serverTasks({ remoteOf, nowMs: () => now }).list({ servers: [ORACLE], machines: MACHINES });
  assert.equal(odd?.error, 'claudestrator there did not answer in JSON');
});

test('actOnTask: each action is its claudestrator command there, in the workspace; its error as it says it, a bad id never sent', async () => {
  let answer: ExecResult = { code: 0, stdout: '{"taskId":"T-1","stopped":true}', stderr: '' };
  const { ran, remoteOf } = remotes(() => answer);
  const at = { remote: remoteOf('claudestrator-oracle'), machine: MACHINES[0]!, taskId: 'SHOP-84' };
  assert.deepEqual(await actOnTask({ ...at, action: { kind: 'stop' } }), { ok: true, value: { taskId: 'T-1', stopped: true } });
  await actOnTask({ ...at, action: { kind: 'resume' } });
  await actOnTask({ ...at, action: { kind: 'bring', to: 'mac.local' } });
  await actOnTask({ ...at, action: { kind: 'answer', option: 'change', feedback: 'Keep v1; no $(rm)', yes: false } });
  await actOnTask({ ...at, action: { kind: 'answer', option: 'confirm', feedback: null, yes: true } });
  const tail = ['--json', '--workspace', 'workspace'];
  assert.deepEqual(
    ran.map((r) => r.args),
    [['stop', 'SHOP-84', ...tail], ['resume', 'SHOP-84', ...tail], ['handoff', 'offer', 'SHOP-84', '--to', 'mac.local', ...tail], ['answer', 'SHOP-84', 'change', '--feedback', 'Keep v1; no $(rm)', ...tail], ['answer', 'SHOP-84', 'confirm', '--yes', ...tail]],
  );

  answer = { code: 1, stdout: '', stderr: '{"error":{"code":"needs_yes","message":"confirm pushes 2 branches"}}\n' };
  assert.deepEqual(await actOnTask({ ...at, action: { kind: 'answer', option: 'confirm', feedback: null, yes: false } }), { ok: false, code: 'needs_yes', message: 'confirm pushes 2 branches' });
  answer = { code: 2, stdout: '', stderr: 'claudestrator: unknown option --to\n' };
  assert.deepEqual(await actOnTask({ ...at, action: { kind: 'bring', to: 'mac' } }), { ok: false, code: 'failed', message: 'unknown option --to' });
  const before = ran.length;
  assert.equal((await actOnTask({ ...at, taskId: '--help', action: { kind: 'stop' } })).ok, false);
  assert.equal(ran.length, before, 'not one that reads as an option');
});

test('taskQuestion: the question and its options, from its status there; none when it waits for nothing', async () => {
  let value: object = { taskId: 'SHOP-84', status: 'Plan approval', checkpoint: { id: 'approve-plan', options: ['approve', 'change', 'stop', 'Rm -rf'], text: '## Plan' } };
  const { ran, remoteOf } = remotes(() => ({ code: 0, stdout: JSON.stringify(value), stderr: '' }));
  const at = { remote: remoteOf('claudestrator-oracle'), machine: MACHINES[0]!, taskId: 'SHOP-84' };
  assert.deepEqual(await taskQuestion(at), { ok: true, status: 'Plan approval', question: { id: 'approve-plan', options: ['approve', 'change', 'stop'], text: '## Plan' } });
  assert.deepEqual(ran[0]?.args, ['status', 'SHOP-84', '--json', '--workspace', 'workspace']);
  value = { taskId: 'SHOP-84', status: 'Running', checkpoint: null };
  assert.deepEqual(await taskQuestion(at), { ok: true, status: 'Running', question: null });
});
