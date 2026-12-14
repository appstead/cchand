// Sending from the web UI through the laptop's real client: the job's steps, and every way it stops with nothing
// running on the server and the session still the laptop's.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { serveClient } from '../src/connect.js';
import type { Runner } from '../src/exec.js';
import { readHandoff } from '../src/handoff.js';
import { helloLaptop, readOrigin } from '../src/laptops.js';
import { serverPaths } from '../src/server-paths.js';
import { parseSessionId } from '../src/session-id.js';
import type { ApiReply, Routes } from '../src/web.js';
import { webRoutes } from '../src/web-api.js';
import type { Device } from '../src/web-auth.js';
import type { Changes } from '../src/server-changes.js';
import type { Job } from '../src/web-jobs.js';
import { git, laptopWithSession, LINUX, MAC, serverHome, sessionLine } from './helpers.js';

const parsed = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(parsed);
const id = parsed;
const NOW = Date.now();
const OLD = NOW - 10 * 60_000;
const device: Device = { id: 'd', sha256: '0'.repeat(64), name: 'test', pairedAt: new Date(NOW).toISOString() };

const signedIn: Runner = { run: async (_c, args) => (args[0] === '--version' ? { code: 0, stdout: '2.1.337\n', stderr: '' } : { code: 0, stdout: '{"loggedIn":true}', stderr: '' }) };
const signedOut: Runner = { run: async (_c, args) => (args[0] === '--version' ? { code: 0, stdout: '2.1.337\n', stderr: '' } : { code: 1, stdout: '{"loggedIn":false}', stderr: '' }) };

interface Setup {
  l: ReturnType<typeof laptopWithSession>;
  home: string;
  routes: Routes;
  tmux: string[][];
  close: () => Promise<void>;
}

/** A laptop with a session behind its client, and a server whose tmux is a fake that records what it is asked. */
async function setup({ claude = signedIn, onStart = () => undefined }: { claude?: Runner; onStart?: (l: ReturnType<typeof laptopWithSession>) => void } = {}): Promise<Setup> {
  const l = laptopWithSession({ id, oldMs: OLD });
  const home = serverHome();
  const { socket } = await helloLaptop({ home, laptop: MAC, nowMs: NOW });
  const client = await serveClient({ socket, ctx: { claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, nowMs: () => NOW, host: 'droplet', cli: { node: '/n', script: '/s' } } });
  fs.mkdirSync(l.stateDir, { recursive: true });
  const tmux: string[][] = [];
  const runner: Runner = {
    run: async (_c, args) => {
      tmux.push([...args]);
      if (args[0] === 'new-session') onStart(l);
      return { code: args[0] === 'has-session' || args[0] === 'list-sessions' ? 1 : 0, stdout: '', stderr: '' };
    },
  };
  const routes = webRoutes({ home, runner, claudeRunner: claude, cli: { node: '/usr/bin/node', script: '/opt/cchand/dist/src/cli.js' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined });
  return { l, home, routes, tmux, close: () => new Promise((resolve) => client.close(() => resolve())) };
}

async function call({ routes, key, body = null, query = '' }: { routes: Routes; key: string; body?: unknown; query?: string }): Promise<ApiReply> {
  const route = routes[key];
  assert.ok(route, key);
  const [method = '', p = ''] = key.split(' ');
  return route({ method, path: p, query: new URLSearchParams(query), body, device, via: 'browser' });
}

/** Waits for a job to end. */
async function ended(routes: Routes, jobId: string): Promise<Job> {
  const until = Date.now() + 20_000;
  for (;;) {
    const job = ((await call({ routes, key: 'GET /api/job', query: `id=${jobId}` })).body as { job: Job }).job;
    if (job.state !== 'running') return job;
    assert.ok(Date.now() < until, 'the job did not end');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Starts a send and waits for its job to end. */
async function send(routes: Routes, laptop: string = MAC.id): Promise<Job> {
  const started = await call({ routes, key: 'POST /api/send', body: { id, laptop } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return ended(routes, (started.body as { job: Job }).job.id);
}

/** The kinds of what cchand wrote to the server's events, for the bot. */
const moves = (s: Setup): string[] => {
  const file = path.join(serverPaths(s.home).state, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => String((JSON.parse(line) as { kind: string }).kind)) : [];
};

const laptopLog = (s: Setup): string[] => fs.readFileSync(path.join(s.l.stateDir, 'client.log'), 'utf8').trim().split('\n').map((line) => String((JSON.parse(line) as { method: string }).method));

test('send: the session runs on the server, and only then is it recorded as away on the laptop', async () => {
  const s = await setup();
  try {
    const job = await send(s.routes);
    assert.equal(job.state, 'done', JSON.stringify(job.failure));
    assert.deepEqual(job.steps.map((x) => x.state), ['done', 'done', 'done', 'done']);
    assert.equal(job.result?.['trust'], 'no_prompt');
    const cwd = String(job.result?.['cwd']);
    assert.equal(fs.readFileSync(path.join(cwd, 'wip.txt'), 'utf8'), 'unsaved\n');
    assert.ok(s.tmux.some((a) => a[0] === 'new-session'));
    assert.equal((await readHandoff({ stateDir: s.l.stateDir, id }))?.host, 'droplet');
    assert.deepEqual(laptopLog(s), ['get-session', 'get-code', 'confirm-handoff']);
    assert.deepEqual(moves(s), ['handed']);

    const again = await send(s.routes);
    assert.deepEqual([again.state, again.failure?.reason], ['failed', 'already_here']);
  } finally {
    await s.close();
  }
});

test('send: a credential in the unsaved work stops it, named by file and kind, and nothing reaches the server', async () => {
  const s = await setup();
  try {
    const value = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    fs.writeFileSync(path.join(s.l.repo, 'pkg', 'deploy.sh'), `TOKEN=${value}\n`);
    const job = await send(s.routes);
    assert.deepEqual([job.state, job.failure?.reason, job.steps[1]?.state], ['failed', 'secrets', 'failed']);
    assert.ok(job.failure?.findings?.some((f) => f.file.endsWith('deploy.sh')));
    assert.ok(!JSON.stringify(job).includes(value), 'the value is never in the job');
    assert.ok(!fs.existsSync(serverPaths(s.home).incoming(id)));
    assert.ok(!fs.existsSync(serverPaths(s.home).workOf(id)));
    assert.equal(await readHandoff({ stateDir: s.l.stateDir, id }), null);
  } finally {
    await s.close();
  }
});

test('send: when the laptop wrote the session meanwhile, what started on the server stops and the session stays the laptop\'s', async () => {
  const s = await setup({ onStart: (l) => fs.appendFileSync(l.transcript, sessionLine({ id, n: 3, cwd: '/x' })) });
  try {
    const job = await send(s.routes);
    assert.deepEqual([job.state, job.failure?.reason, job.steps[3]?.state], ['failed', 'changed_here', 'failed']);
    assert.ok(s.tmux.some((a) => a[0] === 'kill-session' && a[2] === `=cchand-${id}`), 'claude is stopped');
    assert.ok(!fs.existsSync(serverPaths(s.home).workOf(id)), 'the worktree is gone');
    assert.deepEqual(moves(s), [], 'a send the laptop did not confirm is not told as handed');
    assert.equal(await readHandoff({ stateDir: s.l.stateDir, id }), null);
  } finally {
    await s.close();
  }
});

test('send: a server where Claude is not signed in asks nothing of the laptop', async () => {
  const s = await setup({ claude: signedOut });
  try {
    const job = await send(s.routes);
    assert.deepEqual([job.state, job.failure?.reason, job.steps.map((x) => x.state)], ['failed', 'not_ready', ['failed', 'waiting', 'waiting', 'waiting']]);
    assert.ok(!fs.existsSync(path.join(s.l.stateDir, 'client.log')) || laptopLog(s).length === 0);
  } finally {
    await s.close();
  }
});

test('send: from the laptop named only; one not connected, or never seen here, sends nothing', async () => {
  const s = await setup();
  try {
    await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW + 1000 }); // connected last, but nothing listens behind it
    const away = await send(s.routes, LINUX.id);
    assert.deepEqual([away.state, away.failure?.reason], ['failed', 'not_connected']);
    const stranger = await send(s.routes, '00000000-0000-4000-8000-000000000000');
    assert.deepEqual([stranger.state, stranger.failure?.reason], ['failed', 'unknown_laptop']);
    assert.ok(!fs.existsSync(serverPaths(s.home).workOf(id)));
    assert.equal(fs.existsSync(path.join(s.l.stateDir, 'client.log')), false, 'the laptop that has the session was asked nothing');

    const sent = await send(s.routes, MAC.id);
    assert.equal(sent.state, 'done', JSON.stringify(sent.failure));
  } finally {
    await s.close();
  }
});

test('bring back: a session with no record of its laptop goes to the connected one that lists it as handed off', async () => {
  const s = await setup();
  try {
    const sent = await send(s.routes);
    workOnServer({ home: s.home, cwd: String(sent.result?.['cwd']), n: 3 });
    fs.rmSync(serverPaths(s.home).originOf(id)); // as sent by a cchand from before laptops had ids
    await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW + 1000 });
    const job = await bringBack(s.routes);
    assert.equal(job.state, 'done', JSON.stringify(job.failure));
    assert.deepEqual(job.result?.['laptop'], MAC);
  } finally {
    await s.close();
  }
});

test('send: one job per session at a time, and a session named by its id only', async () => {
  const s = await setup();
  try {
    const first = await call({ routes: s.routes, key: 'POST /api/send', body: { id, laptop: MAC.id } });
    const second = await call({ routes: s.routes, key: 'POST /api/send', body: { id, laptop: MAC.id } });
    assert.deepEqual([first.status, second.status, (second.body as { reason: string }).reason], [202, 409, 'busy']);
    for (const body of [null, {}, { id: '../etc', laptop: MAC.id }, { id: 5 }, { id }, { id, laptop: '../mac' }]) assert.equal((await call({ routes: s.routes, key: 'POST /api/send', body })).status, 400);
    await ended(s.routes, (first.body as { job: Job }).job.id);
  } finally {
    await s.close();
  }
});

/** The session's transcript on the server, after a send. */
function serverTranscript(home: string): string {
  const projects = path.join(serverPaths(home).claude, 'projects');
  const file = fs.readdirSync(projects).map((d) => path.join(projects, d, `${id}.jsonl`)).find((f) => fs.existsSync(f));
  assert.ok(file);
  return file;
}

/** Claude on the server wrote line `n` and a file, a while ago. */
function workOnServer({ home, cwd, n }: { home: string; cwd: string; n: number }): void {
  fs.writeFileSync(path.join(cwd, 'server.txt'), 'from the server\n');
  const t = serverTranscript(home);
  fs.appendFileSync(t, sessionLine({ id, n, cwd }));
  fs.utimesSync(t, new Date(OLD), new Date(OLD));
}

async function bringBack(routes: Routes): Promise<Job> {
  const started = await call({ routes, key: 'POST /api/bring-back', body: { id } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return ended(routes, (started.body as { job: Job }).job.id);
}

test('bring back: the transcript and the server\'s work reach the laptop, and the server lets the session go', async () => {
  const s = await setup();
  try {
    const sent = await send(s.routes);
    workOnServer({ home: s.home, cwd: String(sent.result?.['cwd']), n: 3 });
    const cwd = String(sent.result?.['cwd']);
    fs.writeFileSync(path.join(cwd, 'wip.txt'), 'changed\non the server\n');
    git(cwd, 'add', 'wip.txt');
    git(cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'server work');
    const changes = ((await call({ routes: s.routes, key: 'GET /api/changes', query: `id=${id}` })).body as { changes: Changes }).changes;
    assert.deepEqual(
      { ...changes, files: changes.files.map((f) => [f.status, path.basename(f.path)]) },
      { files: [['M', 'wip.txt'], ['?', 'server.txt']], total: 2, commits: 1, added: 2, removed: 1 },
    );
    assert.equal((await call({ routes: s.routes, key: 'GET /api/changes', query: 'id=00000000-0000-4000-8000-000000000000' })).status, 404, 'not a session here');
    const job = await bringBack(s.routes);
    assert.equal(job.state, 'done', JSON.stringify(job.failure));
    assert.deepEqual(job.result, { outcome: 'updated', forkId: null, branch: `handoff/${id}`, writtenHereAfterHandoff: false, laptop: MAC });
    assert.match(fs.readFileSync(s.l.transcript, 'utf8'), /"n":3/);
    assert.equal(git(s.l.repo, 'show', `handoff/${id}:pkg/server.txt`), 'from the server');
    assert.equal(await readHandoff({ stateDir: s.l.stateDir, id }), null);
    assert.ok(!fs.existsSync(serverPaths(s.home).workOf(id)));
    assert.deepEqual(moves(s), ['handed', 'returned']);
  } finally {
    await s.close();
  }
});

test('bring back: the session goes to the laptop it came from, not to the one that connected since', async () => {
  const s = await setup();
  try {
    const sent = await send(s.routes);
    assert.equal(sent.state, 'done', JSON.stringify(sent.failure));
    assert.deepEqual((await readOrigin({ home: s.home, id }))?.name, MAC.name);
    workOnServer({ home: s.home, cwd: String(sent.result?.['cwd']), n: 3 });
    await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW + 1000 }); // nothing listens behind it
    const job = await bringBack(s.routes);
    assert.equal(job.state, 'done', JSON.stringify(job.failure));
    assert.equal(await readHandoff({ stateDir: s.l.stateDir, id }), null, 'the laptop it came from has it back');
    assert.equal(await readOrigin({ home: s.home, id }), null);
  } finally {
    await s.close();
  }
});

test('bring back: when both copies went on, the laptop keeps both and names the new id', async () => {
  const s = await setup();
  try {
    const sent = await send(s.routes);
    workOnServer({ home: s.home, cwd: String(sent.result?.['cwd']), n: 3 });
    fs.appendFileSync(s.l.transcript, sessionLine({ id, n: 'laptop', cwd: '/x' }));
    fs.utimesSync(s.l.transcript, new Date(OLD), new Date(OLD));
    const job = await bringBack(s.routes);
    assert.equal(job.state, 'done', JSON.stringify(job.failure));
    assert.deepEqual([job.result?.['outcome'], job.result?.['writtenHereAfterHandoff']], ['forked', true]);
    assert.ok(parseSessionId(job.result?.['forkId']) !== null && job.result?.['forkId'] !== id);
    assert.match(fs.readFileSync(s.l.transcript, 'utf8'), /"n":"laptop"/, 'the laptop copy is as it was');
    assert.deepEqual(moves(s), ['handed', 'conflict']);
  } finally {
    await s.close();
  }
});

test('bring back: without the laptop, or while claude writes, nothing is stopped on the server', async () => {
  const s = await setup();
  try {
    await send(s.routes);
    const busy = await bringBack(s.routes);
    assert.deepEqual([busy.state, busy.failure?.reason], ['failed', 'active'], 'the transcript was just written');
    await s.close();
    const offline = await bringBack(s.routes);
    assert.deepEqual([offline.state, offline.failure?.reason, offline.steps.map((x) => x.state)], ['failed', 'laptop_offline', ['failed', 'waiting', 'waiting', 'waiting']]);
    assert.match(offline.failure?.message ?? '', /^mac is not connected/, 'it names the laptop the session goes back to');
    assert.ok(!s.tmux.some((a) => a[0] === 'kill-session'), 'claude was never stopped');
    assert.ok(fs.existsSync(serverPaths(s.home).workOf(id)));
  } finally {
    await s.close().catch(() => undefined);
  }
});

test('pane and reply: only for a session that runs here; anything else is not found', async () => {
  const s = await setup();
  try {
    for (const q of ['', 'id=../etc', `id=${id}`]) assert.equal((await call({ routes: s.routes, key: 'GET /api/pane', query: q })).status, 404, q);
    assert.equal((await call({ routes: s.routes, key: 'POST /api/reply', body: { id, text: 'hi' } })).status, 404);
    await send(s.routes);
    assert.equal((await call({ routes: s.routes, key: 'GET /api/pane', query: `id=${id}` })).status, 200);
    const replied = await call({ routes: s.routes, key: 'POST /api/reply', body: { id, text: 'use a mock' } });
    assert.equal(replied.status, 409, 'the fake tmux says the session is not running');
    assert.equal((await call({ routes: s.routes, key: 'POST /api/reply', body: { id, text: 'a\nb' } })).status, 400);
  } finally {
    await s.close();
  }
});
