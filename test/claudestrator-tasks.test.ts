// Claudestrator's tasks on each server, as the plugin's Tasks page lists them: the machine found by its ssh host or
// name, its command line run there with its workspace, the answer narrowed, kept a little, the last list kept.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { machineOf, parseTaskList, serverTasks } from '../src/claudestrator-tasks.js';
import type { ExecResult } from '../src/exec.js';
import type { Remote } from '../src/remote.js';
import type { Server, TaskMachine } from '../src/servers.js';

const ORACLE: Server = { name: 'oracle', ssh: 'claudestrator-oracle', reachableForPhone: false };
const BOX: Server = { name: 'box', ssh: 'me@box', reachableForPhone: false };
const MACHINES: TaskMachine[] = [{ name: 'droplet', ssh: 'claudestrator-oracle', workspace: '~/workspace', cli: '~/.local/bin/claudestrator' }];
const LINE = { taskId: 'CP-1487', title: 'Bet buttons', scenario: 'deliver', status: 'Plan approval', state: 'waiting', updatedAt: '2026-12-14T18:07:42.023Z' };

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
  assert.deepEqual(parseTaskList(JSON.stringify([LINE, { title: 'no id' }, 7, { taskId: 'T-2', offeredTo: 'laptop', title: 3 }])), [
    { id: 'CP-1487', title: 'Bet buttons', status: 'Plan approval', state: 'waiting', scenario: 'deliver', updatedAt: '2026-12-14T18:07:42.023Z', offeredTo: null },
    { id: 'T-2', title: 'T-2', status: '', state: '', scenario: null, updatedAt: null, offeredTo: 'laptop' },
  ]);
  assert.equal(parseTaskList('{"taskId":"T-1"}'), null);
  assert.equal(parseTaskList('Usage: claudestrator'), null);
});

test('machineOf: by ssh host first, then by name', () => {
  assert.equal(machineOf({ server: ORACLE, machines: MACHINES })?.name, 'droplet');
  assert.equal(machineOf({ server: { ...BOX, name: 'droplet' }, machines: MACHINES })?.name, 'droplet');
  assert.equal(machineOf({ server: BOX, machines: MACHINES }), null);
});

test("serverTasks: the machine's command line runs in its home with its workspace; a server that is no machine says so", async () => {
  let now = 0;
  const { ran, remoteOf } = remotes(() => ({ code: 0, stdout: JSON.stringify([LINE]), stderr: '' }));
  const read = serverTasks({ remoteOf, nowMs: () => now });
  const [oracle, box] = await read({ servers: [ORACLE, BOX], machines: MACHINES });
  assert.deepEqual(ran, [{ host: 'claudestrator-oracle', command: '.local/bin/claudestrator', args: ['tasks', '--json', '--workspace', 'workspace'] }]);
  assert.deepEqual([oracle?.machine, oracle?.tasks?.map((t) => t.id), oracle?.error], ['droplet', ['CP-1487'], undefined]);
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
  const read = serverTasks({ remoteOf, nowMs: () => now });
  await read({ servers: [ORACLE], machines: MACHINES });
  now = 60_000;
  answer = { code: 255, stdout: '', stderr: 'ssh: connect to host oracle port 22: Connection refused\n' };
  const [down] = await read({ servers: [ORACLE], machines: MACHINES });
  assert.deepEqual([down?.error, down?.tasks?.length, down?.at], ['ssh: connect to host oracle port 22: Connection refused', 1, new Date(0).toISOString()]);
  now = 120_000;
  answer = new Error('ssh timed out');
  const [first] = await serverTasks({ remoteOf, nowMs: () => now })({ servers: [ORACLE], machines: MACHINES });
  assert.deepEqual([first?.error, first?.tasks, first?.at], ['ssh timed out', null, undefined]);
  answer = { code: 0, stdout: 'not json', stderr: '' };
  const [odd] = await serverTasks({ remoteOf, nowMs: () => now })({ servers: [ORACLE], machines: MACHINES });
  assert.equal(odd?.error, 'claudestrator there did not answer with a list of tasks');
});
