// The plugin's list and moves, on the laptop: the merge of what each server lists, this laptop's own sessions, the
// checks before a send, and Send, Bring back and Take run as jobs against a real cchand on a fake server.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { embedApi, proxyToServers, type EmbedContext } from '../src/embed-api.js';
import { localRows, mergeServers, parseServerList, type RemoteRow, type ServerView } from '../src/embed-sessions.js';
import type { EmbedReply, EmbedRoutes } from '../src/embed.js';
import { readHandoff, recordHandoff } from '../src/handoff.js';
import type { LinkReply, LinkState, ServerLink, ServerLinks } from '../src/host-link.js';
import { parseLaptopId, type Laptop } from '../src/laptop-id.js';
import { helloLaptop } from '../src/laptops.js';
import { checkSend, PULL_STEPS, PUSH_STEPS } from '../src/laptop.js';
import type { PhoneTunnels } from '../src/phone-links.js';
import { serverPaths } from '../src/server-paths.js';
import { serversFile } from '../src/servers.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { TAKE_STEPS } from '../src/take.js';
import { folderOf } from '../src/transcript.js';
import { Jobs, type Job } from '../src/web-jobs.js';
import { clone, CLI_SCRIPT, fakeRemote, git, laptopWithSession, LINUX, MAC, server, sessionLine, tmp } from './helpers.js';

const sid = (text: string): SessionId => {
  const id = parseSessionId(text);
  assert.ok(id);
  return id;
};
const id = sid('a674947e-59dc-49d6-9e65-d665e9ae4821');
const NOW = Date.now();
const OLD = NOW - 10 * 60_000;
const AT = new Date(OLD).toISOString();
const PIXEL: Laptop = { id: (parseLaptopId('5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e') ?? assert.fail()), name: 'pixelbook' };
const AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;

const row = (over: Partial<RemoteRow> & Pick<RemoteRow, 'id' | 'where' | 'state'>): RemoteRow => ({ project: 'p', cwd: '/w', updatedAt: AT, ...over });

test('mergeServers: another laptop on two servers is shown once with both; one connected nowhere is "last seen"; only sessions for this laptop wait for it', () => {
  const s1 = sid('b0000000-0000-4000-8000-000000000001');
  const s2 = sid('b0000000-0000-4000-8000-000000000002');
  const s3 = sid('b0000000-0000-4000-8000-000000000003');
  const views: ServerView[] = [
    {
      name: 'oracle',
      state: 'ready',
      list: {
        laptops: [{ ...LINUX, connected: true }, { ...MAC, connected: true }, { ...PIXEL, connected: false, cachedAt: AT }],
        sessions: [
          row({ id: s1, where: 'laptop', state: 'idle', laptop: LINUX }),
          row({ id: s2, where: 'server', state: 'parked', for: MAC, from: LINUX }),
          row({ id: s3, where: 'server', state: 'parked', for: LINUX, from: MAC }),
          row({ id, where: 'laptop', state: 'idle', laptop: PIXEL }),
        ],
      },
    },
    { name: 'droplet', state: 'ready', list: { laptops: [{ ...LINUX, connected: true }], sessions: [row({ id: s1, where: 'laptop', state: 'idle', laptop: LINUX })] } },
    { name: 'gone', state: 'unreachable', error: 'ssh: connect to host gone port 22: Connection refused', list: null },
  ];
  const merged = mergeServers({ me: MAC, servers: views });
  assert.deepEqual(merged.waiting.map((w) => [w.id, w.server]), [[s2, 'oracle']], 'the one for thinkpad does not wait here');
  assert.deepEqual(
    merged.others.map((o) => [o.name, o.via, o.cachedAt ?? null, o.sessions.map((s) => s.id)]),
    [
      ['pixelbook', [], AT, [id]],
      ['thinkpad', ['oracle', 'droplet'], null, [s1]],
    ],
  );
  assert.deepEqual(merged.servers.map((s) => [s.name, s.state, s.sessions?.map((r) => r.id) ?? null]), [
    ['oracle', 'ready', [s3]],
    ['droplet', 'ready', []],
    ['gone', 'unreachable', null],
  ]);
});

test('parseServerList leaves out what is not in form, and a list that is not one is none', () => {
  const parsed = parseServerList({ ok: true, laptops: [{ ...LINUX, connected: true }, { id: 'x', name: 'y', connected: true }], sessions: [row({ id, where: 'server', state: 'idle' }), { id: '../x', where: 'server' }, null] });
  assert.equal(parsed?.laptops.length, 1);
  assert.equal(parsed?.sessions.length, 1);
  assert.equal(parseServerList({ ok: false }), null);
  assert.equal(parseServerList('<html>'), null);
});

test('localRows: a session here, one away, one waiting for another laptop, one that moved on', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const cwd = path.join(a.repo, 'pkg');
  const write = (other: SessionId, mtime: number): void => {
    const file = path.join(a.claudeDir, 'projects', folderOf(cwd), `${other}.jsonl`);
    fs.writeFileSync(file, sessionLine({ id: other, n: 1, cwd }));
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
  };
  const [away, waiting, moved] = [sid('c0000000-0000-4000-8000-000000000001'), sid('c0000000-0000-4000-8000-000000000002'), sid('c0000000-0000-4000-8000-000000000003')];
  for (const [n, other] of [away, waiting, moved].entries()) write(other, OLD - (n + 1) * 1000);
  const h = { sha256: 'a'.repeat(64), at: AT, cwd };
  await recordHandoff({ stateDir: a.stateDir, handoff: { id: away, host: 'oracle', ...h } });
  await recordHandoff({ stateDir: a.stateDir, handoff: { id: waiting, host: 'oracle', for: 'thinkpad', ...h } });
  await recordHandoff({ stateDir: a.stateDir, handoff: { id: moved, host: 'oracle', for: 'thinkpad', moved: { to: 'thinkpad', at: AT }, ...h } });
  const rows = await localRows({ claudeDir: a.claudeDir, stateDir: a.stateDir, nowMs: NOW });
  assert.deepEqual(
    rows.map((r) => [r.id, r.state, r.host ?? null, r.for ?? null, r.movedTo ?? null, r.project]),
    [
      [id, 'idle', null, null, null, 'pkg'],
      [away, 'away', 'oracle', null, null, 'pkg'],
      [waiting, 'waiting', 'oracle', 'thinkpad', null, 'pkg'],
      [moved, 'moved', 'oracle', null, 'thinkpad', 'pkg'],
    ],
  );
  fs.utimesSync(a.transcript, new Date(NOW), new Date(NOW));
  assert.equal((await localRows({ claudeDir: a.claudeDir, stateDir: a.stateDir, nowMs: NOW }))[0]?.state, 'active');
});

test('localRows: each row carries its name, and a session whose folder is gone says so', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const goneDir = path.join(a.repo, 'removed-worktree');
  const other = sid('c0000000-0000-4000-8000-000000000009');
  const file = path.join(a.claudeDir, 'projects', folderOf(goneDir), `${other}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: goneDir, message: { content: 'Fix the bets limit' } })}\n`);
  fs.utimesSync(file, new Date(OLD - 1000), new Date(OLD - 1000));
  const rows = await localRows({ claudeDir: a.claudeDir, stateDir: a.stateDir, nowMs: NOW });
  assert.deepEqual(rows.map((r) => [r.id, r.gone ?? false]), [[id, false], [other, true]]);
  assert.equal(rows[1]?.title, 'Fix the bets limit');
  const check = await checkSend({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, id: other, nowMs: NOW, fork: false });
  assert.ok(check.ok);
  const repo = check.checks.find((c) => c.key === 'repo');
  assert.deepEqual([repo?.ok, repo?.label], [false, 'The folder it ran in is gone, so its code cannot go']);
  assert.match(repo?.detail ?? '', /removed-worktree was removed or moved/);
});

test('POST /api/sessions/delete and /restore: by ids only, at most 500; what went and what did not, then back again', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const routes = embedApi(context({ laptop: MAC, ...a, links: linksOf({}), remoteOf: () => assert.fail() })).routes;
  for (const body of [null, { ids: [] }, { ids: ['../x'] }, { ids: Array.from({ length: 501 }, () => id) }, { ids: id }]) {
    assert.equal((await ask(routes, 'POST /api/sessions/delete', body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  const other = sid('c0000000-0000-4000-8000-000000000008');
  const deleted = await ask(routes, 'POST /api/sessions/delete', { ids: [id, other] });
  assert.deepEqual(deleted.body, { ok: true, trashed: [id], refused: [{ id: other, reason: 'no_session', message: `no session ${other} on this laptop` }] });
  assert.equal(fs.existsSync(a.transcript), false);
  const listed = (await ask(routes, 'GET /api/sessions')).body as { laptop: unknown[] };
  assert.deepEqual(listed.laptop, []);
  const back = await ask(routes, 'POST /api/sessions/restore', { ids: [id] });
  assert.deepEqual(back.body, { ok: true, restored: [id], refused: [] });
  assert.ok(fs.existsSync(a.transcript));
});

const failed = (check: Awaited<ReturnType<typeof checkSend>>): string[] => (check.ok ? check.checks.filter((c) => c.ok === false).map((c) => c.key) : [check.reason]);

test('checkSend: each thing that stops a send is told, credentials by file and kind with no value, and nothing is saved', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const args = { claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, id, nowMs: NOW, fork: false };
  const clean = await checkSend(args);
  assert.ok(clean.ok);
  assert.deepEqual(failed(clean), []);
  assert.deepEqual(clean.checks.map((c) => [c.key, c.ok]), [['active', true], ['here', true], ['repo', true], ['unsaved', null], ['code_secrets', true], ['settings', true]]);
  assert.match(clean.checks.find((c) => c.key === 'unsaved')?.label ?? '', /WIP commit/);
  const refs = git(a.repo, 'for-each-ref');

  assert.deepEqual(failed(await checkSend({ ...args, id: sid('d0000000-0000-4000-8000-000000000001') })), ['no_session']);
  fs.utimesSync(a.transcript, new Date(NOW), new Date(NOW));
  assert.deepEqual(failed(await checkSend(args)), ['active']);
  fs.utimesSync(a.transcript, new Date(OLD), new Date(OLD));

  fs.writeFileSync(path.join(a.repo, 'pkg', 'deploy.sh'), `export AWS_ACCESS_KEY_ID=${AWS}\n`);
  fs.writeFileSync(path.join(a.claudeDir, 'agents', 'deployer.md'), `key ${AWS}\n`);
  const secrets = await checkSend(args);
  assert.ok(secrets.ok && secrets.blocked);
  assert.deepEqual(failed(secrets), ['code_secrets', 'settings']);
  assert.deepEqual(secrets.checks.find((c) => c.key === 'code_secrets')?.findings?.map((f) => [f.file, f.what]), [['pkg/deploy.sh', 'an AWS access key']]);
  assert.deepEqual(secrets.checks.find((c) => c.key === 'settings')?.findings?.map((f) => f.file), ['agents/deployer.md']);
  assert.ok(!JSON.stringify(secrets).includes(AWS), 'never the value');
  fs.rmSync(path.join(a.repo, 'pkg', 'deploy.sh'));
  fs.rmSync(path.join(a.claudeDir, 'agents', 'deployer.md'));
  assert.equal(git(a.repo, 'for-each-ref'), refs, 'nothing saved');

  git(a.repo, 'checkout', '-q', '--detach');
  assert.deepEqual(failed(await checkSend(args)), ['repo']);
  git(a.repo, 'checkout', '-q', '-');

  const h = { id, host: 'oracle', sha256: 'a'.repeat(64), at: AT, cwd: path.join(a.repo, 'pkg') };
  await recordHandoff({ stateDir: a.stateDir, handoff: h });
  assert.deepEqual(failed(await checkSend(args)), ['here']);
  await recordHandoff({ stateDir: a.stateDir, handoff: { ...h, moved: { to: 'thinkpad', at: AT } } });
  const moved = await checkSend(args);
  assert.ok(moved.ok && /went on on thinkpad/.test(moved.checks.find((c) => c.key === 'here')?.label ?? ''));
  assert.deepEqual(failed(await checkSend({ ...args, fork: true })), [], 'a copy may go');
});

/** A link that answers as a server would: its status, its list, and what it was asked. */
function fakeLink({ state, sessions = { ok: true, laptops: [], sessions: [] }, claudeReady = true }: { state: LinkState; sessions?: object; claudeReady?: boolean }): ServerLink & { asked: { route: string; body: unknown }[] } {
  const asked: { route: string; body: unknown }[] = [];
  return {
    asked,
    state: () => state,
    retry: () => undefined,
    call: async ({ route, body }): Promise<LinkReply> => {
      asked.push({ route, body });
      if (state.state !== 'ready') return { status: 503, body: { ok: false } };
      if (route === 'status') return { status: 200, body: { ok: true, claude: { ready: claudeReady } } };
      if (route === 'sessions') return { status: 200, body: sessions };
      return { status: 202, body: { ok: true, job: { id: 'j1' } } };
    },
  };
}

const READY: LinkState = { state: 'ready', version: '0.9.0', started: false };

function linksOf(byName: Record<string, ServerLink>): ServerLinks {
  return { sync: () => undefined, get: (name) => byName[name] };
}

const NO_PHONE: PhoneTunnels = { state: () => ({ state: 'off' }), sync: async () => undefined, reconnect: async () => undefined };

function context({ laptop, claudeDir, stateDir, home, links, remoteOf }: Pick<EmbedContext, 'claudeDir' | 'stateDir' | 'home' | 'links' | 'remoteOf'> & { laptop: Laptop }): EmbedContext {
  return { me: () => laptop, rename: async () => assert.fail('not renamed'), phone: NO_PHONE, claudeDir, stateDir, home, links, remoteOf, version: '0.9.0', jobs: new Jobs({ nowMs: Date.now, log: () => undefined }), cli: { node: process.execPath, script: CLI_SCRIPT }, nowMs: () => NOW };
}

async function ask(routes: EmbedRoutes, key: string, body: unknown = null, query = ''): Promise<EmbedReply> {
  const handler = routes[key];
  assert.ok(handler, key);
  return handler({ query: new URLSearchParams(query), body });
}

/** The job, once it has ended. */
async function ended(routes: EmbedRoutes, reply: EmbedReply): Promise<Job> {
  assert.equal(reply.status, 202, JSON.stringify(reply.body));
  const jobId = (reply.body as { job: Job }).job.id;
  for (let i = 0; i < 1000; i++) {
    const job = ((await ask(routes, 'GET /api/job', null, `id=${jobId}`)).body as { job: Job }).job;
    if (job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail('the job did not end');
}

test('send check: a server not reachable or not signed in blocks it; one the session only waits on needs no Claude', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  fs.mkdirSync(a.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(a.stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle' }, { name: 'gone', ssh: 'gone' }]));
  const links = linksOf({
    oracle: fakeLink({ state: READY, claudeReady: false }),
    gone: fakeLink({ state: { state: 'unreachable', error: 'ssh: connect to host gone port 22: Connection refused', retryAt: AT } }),
  });
  const routes = embedApi(context({ laptop: MAC, ...a, links, remoteOf: () => assert.fail('nothing is sent') })).routes;
  const check = async (body: object) => (await ask(routes, 'POST /api/send/check', { id, ...body })).body as { blocked: boolean; checks: { key: string; ok: boolean | null; label: string; detail?: string }[] };
  const server = async (body: object) => (await check(body)).checks.find((c) => c.key === 'server');
  assert.deepEqual(await server({ server: 'gone' }), { key: 'server', ok: false, label: 'gone is not reachable now', detail: 'ssh: connect to host gone port 22: Connection refused' });
  assert.equal((await server({ server: 'oracle' }))?.ok, false);
  assert.equal((await check({ server: 'oracle' })).blocked, true);
  assert.equal((await server({ server: 'oracle', for: LINUX.id }))?.ok, true);
  assert.equal((await check({ server: 'oracle', for: LINUX.id })).blocked, false);
  assert.equal((await ask(routes, 'POST /api/send/check', { id, server: 'nope' })).status, 400);
});

test('the list: this laptop, its servers (one unreachable, last seen), and the sessions that wait for it', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  fs.mkdirSync(a.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(a.stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle' }]));
  const parked = sid('e0000000-0000-4000-8000-000000000001');
  let state: LinkState = READY;
  const link: ServerLink = {
    state: () => state,
    retry: () => undefined,
    call: async () => (state.state === 'ready' ? { status: 200, body: { ok: true, laptops: [{ ...MAC, connected: true }], sessions: [row({ id: parked, where: 'server', state: 'parked', for: MAC, from: LINUX })] } } : { status: 503, body: { ok: false } }),
  };
  const routes = embedApi(context({ laptop: MAC, ...a, links: linksOf({ oracle: link }), remoteOf: () => assert.fail() })).routes;
  type List = { me: Laptop; laptop: { id: string }[]; waiting: { id: string; server: string }[]; servers: { name: string; state: string; cachedAt?: string; sessions: unknown[] | null }[] };
  const first = (await ask(routes, 'GET /api/sessions')).body as List;
  assert.deepEqual([first.me, first.laptop.map((r) => r.id), first.waiting.map((w) => [w.id, w.server])], [MAC, [id], [[parked, 'oracle']]]);
  state = { state: 'unreachable', error: 'ssh: Connection timed out', retryAt: AT };
  const later = (await ask(routes, 'GET /api/sessions')).body as List;
  assert.equal(later.servers[0]?.state, 'unreachable');
  assert.ok(later.servers[0]?.cachedAt !== undefined, 'shown as last seen');
  assert.deepEqual(later.waiting.map((w) => w.id), [parked]);
});

test('Send, then Bring back, as jobs with their steps; a session Claude writes on the server is not brought back', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const s = server();
  const remote = fakeRemote(s);
  fs.mkdirSync(a.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(a.stateDir), JSON.stringify([{ name: 'droplet', ssh: 'droplet' }]));
  const routes = embedApi(context({ laptop: MAC, ...a, links: linksOf({ droplet: fakeLink({ state: READY }) }), remoteOf: () => remote })).routes;

  const sent = await ended(routes, await ask(routes, 'POST /api/send', { id, server: 'droplet' }));
  assert.equal(sent.state, 'done', JSON.stringify(sent.failure));
  assert.deepEqual(sent.steps.map((st) => [st.key, st.state]), PUSH_STEPS.map((st) => [st.key, 'done']));
  assert.equal(sent.result?.['server'], 'droplet');
  const again = await ended(routes, await ask(routes, 'POST /api/send', { id, server: 'droplet' }));
  assert.deepEqual([again.state, again.failure?.reason], ['failed', 'handed_off']);

  const serverTranscript = path.join(s.home, '.cchand', 'claude', 'projects');
  const touch = (ms: number): void => {
    for (const f of fs.readdirSync(serverTranscript, { recursive: true, encoding: 'utf8' })) if (f.endsWith(`${id}.jsonl`)) fs.utimesSync(path.join(serverTranscript, f), new Date(ms), new Date(ms));
  };
  touch(Date.now());
  const busy = await ended(routes, await ask(routes, 'POST /api/bring-back', { id }));
  assert.deepEqual([busy.state, busy.failure?.reason], ['failed', 'active']);
  touch(OLD);
  fs.writeFileSync(path.join(serverPaths(s.home).workOf(id), 'pkg', 'server.txt'), 'from the server\n');

  const back = await ended(routes, await ask(routes, 'POST /api/bring-back', { id }));
  assert.equal(back.state, 'done', JSON.stringify(back.failure));
  assert.deepEqual(back.steps.map((st) => st.key), PULL_STEPS.map((st) => st.key));
  assert.equal(back.result?.['branch'], `handoff/${id}`);
  assert.equal((await ask(routes, 'POST /api/bring-back', { id })).status, 404, 'it is here');
});

test('Send to another laptop, then Take there: without a checkout it asks for one, then takes it into the one named', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const s = server();
  const remote = fakeRemote(s);
  await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW });
  fs.mkdirSync(a.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(a.stateDir), JSON.stringify([{ name: 'droplet', ssh: 'droplet' }]));
  const fromA = embedApi(context({ laptop: MAC, ...a, links: linksOf({ droplet: fakeLink({ state: READY }) }), remoteOf: () => remote })).routes;
  const sent = await ended(fromA, await ask(fromA, 'POST /api/send', { id, server: 'droplet', for: LINUX.id }));
  assert.equal(sent.state, 'done', JSON.stringify(sent.failure));
  assert.deepEqual(sent.result?.['for'], LINUX);

  const bHome = tmp('b-home');
  const b = { home: bHome, claudeDir: path.join(bHome, '.claude'), stateDir: path.join(bHome, '.cchand') };
  fs.mkdirSync(b.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(b.stateDir), JSON.stringify([{ name: 'droplet', ssh: 'droplet' }]));
  const onB = embedApi(context({ laptop: LINUX, ...b, links: linksOf({ droplet: fakeLink({ state: READY }) }), remoteOf: () => remote })).routes;
  const asked = await ended(onB, await ask(onB, 'POST /api/take', { id, server: 'droplet' }));
  assert.deepEqual([asked.state, asked.failure?.reason], ['failed', 'need_checkout']);

  const checkout = clone(git(a.repo, 'config', 'remote.origin.url'), 'b');
  const taken = await ended(onB, await ask(onB, 'POST /api/take', { id, server: 'droplet', into: checkout }));
  assert.equal(taken.state, 'done', JSON.stringify(taken.failure));
  assert.deepEqual(taken.steps.map((st) => st.key), TAKE_STEPS.map((st) => st.key));
  assert.deepEqual([taken.result?.['checkout'], taken.result?.['branch']], [checkout, `handoff/${id}`]);

  assert.deepEqual((await localRows({ claudeDir: a.claudeDir, stateDir: a.stateDir, nowMs: NOW })).find((r) => r.id === id)?.state, 'waiting', 'A learns it moved when it asks for it back');
});

test('the list asks each server which sessions this laptop sent it another laptop took: they show moved, and a send of them is refused', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  fs.mkdirSync(a.stateDir, { recursive: true });
  fs.writeFileSync(serversFile(a.stateDir), JSON.stringify([{ name: 'oracle', ssh: 'me@oracle' }]));
  const cwd = path.join(a.repo, 'pkg');
  await recordHandoff({ stateDir: a.stateDir, handoff: { id, host: 'me@oracle', sha256: 'a'.repeat(64), at: AT, cwd } });
  const asked: string[] = [];
  const link: ServerLink = {
    state: () => READY,
    retry: () => undefined,
    call: async ({ route, query }) => {
      asked.push(`${route}?${query.toString()}`);
      if (route === 'moved') return { status: 200, body: { ok: true, moved: [{ id, to: LINUX, at: AT }, { id: sid('f0000000-0000-4000-8000-000000000001'), to: LINUX, at: AT }] } };
      return { status: 200, body: { ok: true, laptops: [], sessions: [] } };
    },
  };
  const routes = embedApi(context({ laptop: MAC, ...a, links: linksOf({ oracle: link }), remoteOf: () => assert.fail() })).routes;
  const list = (await ask(routes, 'GET /api/sessions')).body as { laptop: { id: string; state: string; movedTo?: string }[] };
  assert.deepEqual(list.laptop.map((r) => [r.id, r.state, r.movedTo]), [[id, 'moved', 'thinkpad']]);
  assert.ok(asked.includes(`moved?ids=${id}`), JSON.stringify(asked));
  assert.deepEqual((await readHandoff({ stateDir: a.stateDir, id }))?.moved, { to: 'thinkpad', at: AT });
  const check = await checkSend({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, id, nowMs: NOW, fork: false });
  assert.ok(check.ok && check.checks.some((c) => c.key === 'here' && c.ok === false));
  asked.length = 0;
  await ask(routes, 'GET /api/sessions');
  assert.ok(!asked.some((q) => q.startsWith('moved')), 'once known, not asked again');
});

test("another laptop's session: Send and Bring back go to the server through its link, with what the page sent", async () => {
  const link = fakeLink({ state: READY });
  const proxy = proxyToServers({ links: linksOf({ oracle: link }) });
  const body = { id, laptop: LINUX.id };
  assert.equal((await proxy({ method: 'POST', path: '/api/servers/oracle/send', query: new URLSearchParams(), body }))?.status, 202);
  assert.equal((await proxy({ method: 'POST', path: '/api/servers/oracle/bring-back', query: new URLSearchParams(), body: { id } }))?.status, 202);
  assert.deepEqual(link.asked, [{ route: 'send', body }, { route: 'bring-back', body: { id } }]);
});

test("the Tasks page's calls: each server's tasks, a task's question, and an action on it, by Claudestrator's command there; what is out of form never goes", async () => {
  const home = tmp('home');
  const stateDir = path.join(tmp('state'), '.cchand');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serversFile(stateDir), JSON.stringify([{ name: 'oracle', ssh: 'claudestrator-oracle' }, { name: 'box', ssh: 'me@box' }]));
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(path.join(home, '.claudestrator', 'machines.yaml'), 'machines:\n  - { name: oracle, ssh: claudestrator-oracle, workspace: ~/workspace, cli: ~/.local/bin/claudestrator }\n');
  const ran: string[][] = [];
  let answer = { code: 0, stdout: '', stderr: '' };
  const remoteOf = (host: string) => ({
    host,
    run: async (command: string, args: readonly string[]) => {
      ran.push([host, command, ...args]);
      if (args[0] === 'tasks') return { code: 0, stdout: JSON.stringify([{ taskId: 'SHOP-84', title: 'Session timeout', status: 'Plan approval', state: 'waiting', updatedAt: AT }]), stderr: '' };
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ taskId: 'SHOP-84', status: 'Plan approval', checkpoint: { id: 'approve-plan', options: ['change', 'stop'], text: '## Plan' } }), stderr: '' };
      return answer;
    },
    upload: async () => assert.fail('nothing is copied'),
    download: async () => assert.fail('nothing is copied'),
  });
  const routes = embedApi(context({ laptop: MAC, claudeDir: path.join(home, '.claude'), stateDir, home, links: linksOf({}), remoteOf })).routes;

  const listed = (await ask(routes, 'GET /api/tasks')).body as { servers: { server: string; machine: string | null; tasks: { id: string }[] | null }[] };
  assert.deepEqual(listed.servers.map((s) => [s.server, s.machine, s.tasks?.map((t) => t.id) ?? null]), [['oracle', 'oracle', ['SHOP-84']], ['box', null, null]]);

  const asked = await ask(routes, 'GET /api/tasks/question', null, 'server=oracle&task=SHOP-84');
  assert.deepEqual(asked.body, { ok: true, status: 'Plan approval', question: { id: 'approve-plan', options: ['change', 'stop'], text: '## Plan' } });

  answer = { code: 0, stdout: '{"offer":{"to":"x"}}', stderr: '' };
  assert.equal((await ask(routes, 'POST /api/tasks/act', { server: 'oracle', taskId: 'SHOP-84', action: 'bring' })).status, 200);
  assert.deepEqual(ran.at(-1), ['claudestrator-oracle', '.local/bin/claudestrator', 'handoff', 'offer', 'SHOP-84', '--to', os.hostname(), '--json', '--workspace', 'workspace'], 'offered to this laptop as Claudestrator here names it');
  await ask(routes, 'POST /api/tasks/act', { server: 'oracle', taskId: 'SHOP-84', action: 'answer', option: 'change', feedback: 'Plan it on the laptop' });
  assert.deepEqual(ran.at(-1)?.slice(2, 7), ['answer', 'SHOP-84', 'change', '--feedback', 'Plan it on the laptop']);
  answer = { code: 1, stdout: '', stderr: '{"error":{"code":"needs_yes","message":"push sends this out"}}' };
  assert.deepEqual(await ask(routes, 'POST /api/tasks/act', { server: 'oracle', taskId: 'SHOP-84', action: 'answer', option: 'push' }), { status: 409, body: { ok: false, reason: 'needs_yes', message: 'push sends this out' } });

  const before = ran.length;
  const bad: [unknown, number][] = [
    [{ server: 'oracle', taskId: 'SHOP-84', action: 'rm' }, 400],
    [{ server: 'oracle', taskId: 'SHOP-84', action: 'answer', option: '--yes' }, 400],
    [{ server: 'oracle', taskId: 'SHOP-84', action: 'answer', option: 'change', feedback: 'x'.repeat(4001) }, 400],
    [{ server: 'oracle', taskId: '--help', action: 'stop' }, 400],
    [{ server: 'nowhere', taskId: 'SHOP-84', action: 'stop' }, 400],
    [{ server: 'box', taskId: 'SHOP-84', action: 'stop' }, 404],
  ];
  for (const [body, status] of bad) assert.equal((await ask(routes, 'POST /api/tasks/act', body)).status, status, JSON.stringify(body).slice(0, 80));
  assert.equal((await ask(routes, 'GET /api/tasks/question', null, 'server=oracle&task=-x')).status, 400);
  assert.equal(ran.length, before, 'none of them reached the server');
});

test('POST /api/servers/retry wakes the link of a server in the list; /install needs a yes and a server in the list', async () => {
  const home = tmp('home');
  const stateDir = path.join(tmp('state'), '.cchand');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serversFile(stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle' }]));
  let woken = 0;
  const link: ServerLink = { ...fakeLink({ state: READY }), retry: () => void woken++ };
  const ran: string[] = [];
  const remoteOf = (host: string) => ({
    host,
    run: async (command: string) => (ran.push(`${host} ${command}`), { code: 127, stdout: '', stderr: '' }),
    upload: async () => assert.fail('nothing is copied'),
    download: async () => assert.fail('nothing is copied'),
  });
  const { routes } = embedApi(context({ laptop: MAC, claudeDir: path.join(home, '.claude'), stateDir, home, links: linksOf({ oracle: link }), remoteOf }));
  assert.equal((await ask(routes, 'POST /api/servers/retry', { server: 'oracle' })).status, 200);
  assert.equal(woken, 1);
  assert.equal((await ask(routes, 'POST /api/servers/retry', { server: 'nowhere' })).status, 400);
  assert.equal((await ask(routes, 'POST /api/servers/install', { server: 'oracle' })).status, 409);
  assert.equal((await ask(routes, 'POST /api/servers/install', { server: '-oProxyCommand=x', confirmed: true })).status, 400);
  assert.deepEqual(ran, []);
  const started = (await ask(routes, 'POST /api/servers/install', { server: 'oracle', confirmed: true })).body as { job: { id: string; kind: string; session: null } };
  assert.deepEqual([started.job.kind, started.job.session], ['install', null]);
  for (let i = 0; i < 50 && ran.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  const ended = (await ask(routes, 'GET /api/job', null, `id=${started.job.id}`)).body as { job: { state: string; failure: { reason: string } } };
  assert.deepEqual([ended.job.state, ended.job.failure.reason, ran], ['failed', 'no_node', ['oracle node']]);
});
