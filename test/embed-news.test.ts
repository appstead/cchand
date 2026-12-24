// What Claudestrator's Home and rail are told waits here.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ServerTasks } from '../src/claudestrator-tasks.js';
import { NewsReader, type NewsDeps } from '../src/embed-news.js';
import type { RemoteRow } from '../src/embed-sessions.js';
import { parseSessionId } from '../src/session-id.js';

const id = (n: number) => {
  const v = parseSessionId(`a0000000-0000-4000-8000-00000000000${n}`);
  assert.ok(v);
  return v;
};
const row = (n: number, over: Partial<RemoteRow>): RemoteRow => ({ id: id(n), where: 'server', state: 'idle', project: 'api', cwd: null, updatedAt: '2026-12-24T10:00:00.000Z', ...over });
const task = (over: object) => ({ id: 'SHOP-1', title: 'Split the orders', status: 'The plan waits', state: 'waiting', scenario: null, updatedAt: null, offeredTo: null, issue: null, repos: [], steps: [], ...over });

function reader({ sessions = [], waiting = [], state = 'ready', tasks = async () => [], ...rest }: { sessions?: RemoteRow[]; waiting?: RemoteRow[]; state?: string; tasks?: () => Promise<ServerTasks[]> } & Partial<Pick<NewsDeps, 'nowMs' | 'patienceMs'>>) {
  return new NewsReader({ sessions: async () => ({ waiting: waiting.map((r) => ({ ...r, server: 'oracle' })), servers: [{ name: 'oracle', state, sessions }] }), tasks, nowMs: () => 0, ...rest });
}

test('news: what asks you first, tasks, then sessions to take; each opens at its own place', async () => {
  const news = await reader({
    sessions: [row(1, { state: 'waiting', question: 'Which currency?\nEUR or USD', title: 'Load tests' }), row(2, { state: 'running' })],
    waiting: [row(3, { state: 'parked', title: 'Cart test' })],
    tasks: async () => [{ server: 'oracle', machine: 'oracle', tasks: [task({}), task({ id: 'T-2', state: 'running' })] }],
  }).read();
  assert.deepEqual([news?.title, news?.count, news?.tone], ['1 cloud session asks you, 1 task on your servers waits for you, 1 session to take here', 3, 'you']);
  assert.deepEqual(news?.items, [
    { page: 'sessions', id: `oracle/${id(1)}`, title: 'Which currency?', text: 'Load tests · on oracle', action: 'Answer' },
    { page: 'tasks', id: 'oracle/SHOP-1', title: 'Split the orders', text: 'The plan waits · on oracle', action: 'Answer' },
    { page: 'sessions', id: `oracle/${id(3)}`, title: 'Cart test waits for this laptop', text: 'on oracle', action: 'Take' },
  ]);
});

test('news: running ones as a count; nothing as null; a server not reachable is not asked what it said then', async () => {
  assert.deepEqual(await reader({ sessions: [row(1, { state: 'running' })] }).read(), { title: '1 session running on your servers', count: 1, tone: 'run', items: [] });
  assert.equal(await reader({ sessions: [row(1, {})] }).read(), null);
  assert.equal(await reader({ state: 'unreachable', sessions: [row(1, { state: 'waiting' })] }).read(), null);
});

test('news: the count is of all, the items at most five', async () => {
  const news = await reader({ sessions: [1, 2, 3, 4, 5, 6].map((n) => row(n, { state: 'waiting' })) }).read();
  assert.deepEqual([news?.count, news?.items.length], [6, 5]);
});

test('news: tasks are read over ssh every five minutes, sooner after one was acted on; a slow server does not hold the rest up', async () => {
  let now = 0;
  let reads = 0;
  const r = reader({ nowMs: () => now, tasks: async () => (reads++, []) });
  await r.read();
  now = 4 * 60_000;
  await r.read();
  assert.equal(reads, 1);
  now = 5 * 60_000;
  await r.read();
  assert.equal(reads, 2);
  r.forget();
  await r.read();
  assert.equal(reads, 3);
  const slow = reader({ patienceMs: 5, sessions: [row(1, { state: 'waiting' })], tasks: () => new Promise(() => undefined) });
  assert.equal((await slow.read())?.count, 1);
});
