// The web UI's one list of sessions: the laptop's through its client, the ones running here, and their states.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { serveClient } from '../src/connect.js';
import { helloLaptop } from '../src/laptops.js';
import { appendEvent, eventsFile, latestEvents } from '../src/events.js';
import type { Runner } from '../src/exec.js';
import { serverPaths } from '../src/server-paths.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { webRoutes } from '../src/web-api.js';
import { mergeSessions, parseLaptopSessions, serverSessions, serverState, type LaptopSession, type ServerSession } from '../src/web-sessions.js';
import type { Device } from '../src/web-auth.js';
import { saidOf, TAIL_MESSAGES, transcriptTail } from '../src/transcript-tail.js';
import { laptopWithSession, LINUX, MAC, serverHome, sessionLine, tmp } from './helpers.js';

const sid = (s: string): SessionId => {
  const id = parseSessionId(s);
  assert.ok(id);
  return id;
};
const A = sid('a674947e-59dc-49d6-9e65-d665e9ae4821');
const B = sid('b674947e-59dc-49d6-9e65-d665e9ae4822');
const C = sid('c674947e-59dc-49d6-9e65-d665e9ae4823');
const D = sid('d674947e-59dc-49d6-9e65-d665e9ae4824');
const NOW = Date.UTC(2026, 11, 7, 12);
const OLD = NOW - 10 * 60_000;

test('parseLaptopSessions: an entry not in its form is left out, the rest kept', () => {
  const good = { id: A, cwd: '/home/u/app', mtimeMs: OLD, size: 10, active: false, handedTo: null };
  const out = parseLaptopSessions([good, { ...good, id: '../x' }, { ...good, cwd: 5 }, { ...good, active: 'no' }, { ...good, handedTo: 7 }, null, 'x']);
  assert.deepEqual(out, [{ id: A, cwd: '/home/u/app', mtimeMs: OLD, active: false, handedTo: null }]);
});

test('serverState: it waits when Claude asked after its last write; an answer written since ends the wait', () => {
  const asked = { at: new Date(OLD).toISOString(), session: A, kind: 'needs-answer' as const };
  assert.equal(serverState({ alive: true, active: false, event: asked, mtimeMs: OLD - 500 }), 'waiting');
  assert.equal(serverState({ alive: true, active: true, event: asked, mtimeMs: OLD + 60_000 }), 'running');
  assert.equal(serverState({ alive: true, active: false, event: { ...asked, kind: 'stopped' }, mtimeMs: OLD }), 'idle');
  assert.equal(serverState({ alive: false, active: false, event: asked, mtimeMs: OLD }), 'stopped');
});

test('latestEvents: the last event of each session; broken lines and a missing file are nothing', async () => {
  const stateDir = tmp('events');
  assert.equal((await latestEvents(stateDir)).size, 0);
  await appendEvent({ stateDir, event: { at: new Date(OLD).toISOString(), session: A, kind: 'needs-answer', message: 'first?' } });
  fs.appendFileSync(eventsFile(stateDir), '{not json\n{"at":"x","session":"y","kind":"needs-answer"}\n');
  await appendEvent({ stateDir, event: { at: new Date(OLD + 1).toISOString(), session: A, kind: 'stopped' } });
  await appendEvent({ stateDir, event: { at: new Date(OLD).toISOString(), session: B, kind: 'needs-answer', message: 'go on?' } });
  const latest = await latestEvents(stateDir);
  assert.deepEqual([...latest.keys()].sort(), [A, B]);
  assert.equal(latest.get(A)?.kind, 'stopped');
  assert.equal(latest.get(B)?.message, 'go on?');
});

/** A server home with session `id` handed here: its worktree of repo `app`, its transcript written at `mtimeMs`. */
function serverWith({ id, mtimeMs }: { id: SessionId; mtimeMs: number }): string {
  const home = serverHome();
  const paths = serverPaths(home);
  fs.mkdirSync(paths.workOf(id), { recursive: true });
  fs.writeFileSync(path.join(paths.workOf(id), '.git'), `gitdir: ${home}/.cchand/repos/app/.git/worktrees/${id}\n`);
  const t = path.join(paths.claude, 'projects', paths.workOf(id).replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, sessionLine({ id, n: 1, cwd: paths.workOf(id) }));
  fs.utimesSync(t, new Date(mtimeMs), new Date(mtimeMs));
  return home;
}

const tmuxWith = (names: string[]): Runner => ({ run: async (c, args) => (c === 'tmux' && args[0] === 'list-sessions' ? { code: 0, stdout: names.map((n) => `${n}\n`).join(''), stderr: '' } : { code: 127, stdout: '', stderr: '' }) });

test('serverSessions: a session handed here, its repo, and the question it waits on', async () => {
  const home = serverWith({ id: A, mtimeMs: OLD });
  fs.mkdirSync(path.join(home, '.cchand', 'work', 'not-a-session'));
  await appendEvent({ stateDir: serverPaths(home).state, event: { at: new Date(OLD + 1000).toISOString(), session: A, kind: 'needs-answer', message: 'Allow running `terraform plan`?' } });
  const [s, ...rest] = await serverSessions({ home, runner: tmuxWith([`cchand-${A}`, 'other']), nowMs: NOW });
  assert.equal(rest.length, 0);
  assert.deepEqual(s, { id: A, repo: 'app', cwd: serverPaths(home).workOf(A), mtimeMs: OLD, state: 'waiting', writing: false, question: 'Allow running `terraform plan`?' });
  assert.equal((await serverSessions({ home, runner: tmuxWith([]), nowMs: NOW }))[0]?.state, 'stopped');
  assert.deepEqual(await serverSessions({ home: tmp('empty-home'), runner: tmuxWith([]), nowMs: NOW }), []);
});

test('serverSessions: written a moment ago it is writing, whether it waits or its tmux ended, as a bring-back sees it', async () => {
  const home = serverWith({ id: A, mtimeMs: NOW - 30_000 });
  await appendEvent({ stateDir: serverPaths(home).state, event: { at: new Date(NOW - 29_000).toISOString(), session: A, kind: 'needs-answer', message: 'Go on?' } });
  const waits = (await serverSessions({ home, runner: tmuxWith([`cchand-${A}`]), nowMs: NOW }))[0];
  assert.deepEqual([waits?.state, waits?.writing], ['waiting', true]);
  const ended = (await serverSessions({ home, runner: tmuxWith([]), nowMs: NOW }))[0];
  assert.deepEqual([ended?.state, ended?.writing], ['stopped', true]);
  assert.equal((await serverSessions({ home, runner: tmuxWith([]), nowMs: NOW + 2 * 60_000 }))[0]?.writing, false);
});

test('mergeSessions: a session here shows once, from the laptop it came from; each laptop\'s others by their state, newest first', () => {
  const mac: LaptopSession[] = [
    { id: A, cwd: '/Users/u/app', mtimeMs: OLD - 5000, active: false, handedTo: 'droplet' },
    { id: B, cwd: '/Users/u/web', mtimeMs: NOW - 1000, active: true, handedTo: null },
  ];
  const thinkpad: LaptopSession[] = [{ id: C, cwd: null, mtimeMs: OLD - 9000, active: false, handedTo: 'other-host' }];
  const server: ServerSession[] = [
    { id: A, repo: 'app', cwd: '/srv/work', mtimeMs: OLD, state: 'waiting', writing: true, question: 'Go on?' },
    { id: D, repo: null, cwd: '/srv/api', mtimeMs: OLD - 1000, state: 'idle', writing: false },
  ];
  const laptops = [
    { laptop: MAC, sessions: mac },
    { laptop: LINUX, sessions: thinkpad },
  ];
  assert.deepEqual(mergeSessions({ laptops, server, origins: new Map([[D, { ...LINUX, at: new Date(OLD).toISOString() }]]) }), [
    { id: B, where: 'laptop', laptop: MAC, state: 'active', project: 'web', cwd: '/Users/u/web', updatedAt: new Date(NOW - 1000).toISOString() },
    { id: A, where: 'server', from: MAC, state: 'waiting', writing: true, project: 'app', cwd: '/Users/u/app', updatedAt: new Date(OLD).toISOString(), question: 'Go on?' },
    { id: D, where: 'server', from: LINUX, state: 'idle', writing: false, project: 'api', cwd: '/srv/api', updatedAt: new Date(OLD - 1000).toISOString() },
    { id: C, where: 'laptop', laptop: LINUX, state: 'handed', project: null, cwd: null, updatedAt: new Date(OLD - 9000).toISOString(), handedTo: 'other-host' },
  ]);
  assert.deepEqual(mergeSessions({ laptops: [], server, origins: new Map() }).map((r) => [r.id, r.cwd, r.from]), [[A, '/srv/work', null], [D, '/srv/api', null]], 'no laptop says where it came from');
});

test('mergeSessions: a session two laptops list shows once for each of them', () => {
  const row: LaptopSession = { id: B, cwd: '/w', mtimeMs: OLD, active: false, handedTo: null };
  const rows = mergeSessions({ laptops: [{ laptop: MAC, sessions: [row] }, { laptop: LINUX, sessions: [row] }], server: [], origins: new Map() });
  assert.deepEqual(rows.map((r) => [r.id, r.laptop?.name]), [[B, 'mac'], [B, 'thinkpad']]);
});

const device: Device = { id: 'd', sha256: '0'.repeat(64), name: 'test', pairedAt: new Date(NOW).toISOString() };

test('GET /api/sessions: each laptop through its own client and the sessions here; one away shows its last list, marked', async () => {
  const home = serverWith({ id: B, mtimeMs: OLD });
  const { socket } = await helloLaptop({ home, laptop: MAC, nowMs: NOW });
  await helloLaptop({ home, laptop: LINUX, nowMs: NOW - 1000 }); // nothing listens behind it
  const routes = webRoutes({ home, runner: tmuxWith([`cchand-${B}`]), claudeRunner: tmuxWith([]), cli: { node: '/n', script: '/s' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined });
  const call = async () => {
    const route = routes['GET /api/sessions'];
    assert.ok(route);
    return (await route({ method: 'GET', path: '/api/sessions', query: new URLSearchParams(), body: null, device, via: 'browser' })).body as Record<string, unknown>;
  };

  const offline = await call();
  assert.deepEqual(offline['laptops'], [
    { id: MAC.id, name: 'mac', connected: false, reason: 'not_connected' },
    { id: LINUX.id, name: 'thinkpad', connected: false, reason: 'not_connected' },
  ]);
  assert.deepEqual((offline['sessions'] as { id: string; state: string }[]).map((s) => [s.id, s.state]), [[B, 'idle']]);

  const l = laptopWithSession({ id: A, oldMs: OLD });
  fs.mkdirSync(l.stateDir, { recursive: true }); // the client's log; its socket here is in the server's folder
  const client = await serveClient({ socket, ctx: { claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, nowMs: () => NOW, host: 'droplet', cli: { node: '/n', script: '/s' } } });
  try {
    const online = await call();
    assert.deepEqual((online['laptops'] as { name: string; connected: boolean }[]).map((x) => [x.name, x.connected]), [['mac', true], ['thinkpad', false]]);
    assert.deepEqual((online['sessions'] as { id: string; where: string; laptop?: { name: string } }[]).map((s) => [s.id, s.where, s.laptop?.name]).sort(), [[A, 'laptop', 'mac'], [B, 'server', undefined]]);
  } finally {
    await new Promise((resolve) => client.close(resolve));
  }
  const away = await call();
  assert.deepEqual((away['laptops'] as unknown[])[0], { id: MAC.id, name: 'mac', connected: false, reason: 'not_connected', cachedAt: new Date(NOW).toISOString() }, 'the laptop gone, its last list stays, marked as from then');
  assert.deepEqual((away['sessions'] as { id: string }[]).map((s) => s.id).sort(), [A, B]);
});

test('GET /api/status: Claude here is asked at most every 30 s; since when the server is up; whose sign-in it is, only to its owner', async () => {
  let now = NOW;
  let calls = 0;
  const claude: Runner = {
    run: async (_c, args) => {
      calls++;
      return args[0] === '--version' ? { code: 0, stdout: '2.1.337 (Claude Code)\n', stderr: '' } : { code: 0, stdout: '{"loggedIn":true,"loginExpiresAt":null,"email":"you@example.com"}', stderr: '' };
    },
  };
  const home = tmp('server-home');
  const routes = webRoutes({ home, runner: tmuxWith([]), claudeRunner: claude, cli: { node: '/n', script: '/s' }, nowMs: () => now, log: () => undefined, pause: async () => undefined });
  const status = async (via: 'browser' | 'owner' | 'telegram' = 'browser') => {
    const route = routes['GET /api/status'];
    assert.ok(route);
    return (await route({ method: 'GET', path: '/api/status', query: new URLSearchParams(), body: null, device, via })).body as Record<string, unknown>;
  };
  const { upSince, ...first } = await status();
  assert.deepEqual(first, { ok: true, claude: { claude: '2.1.337', login: { state: 'signed-in', expiresAt: null }, ready: true }, laptops: [] });
  assert.ok(Date.parse(String(upSince)) < now);
  assert.doesNotMatch(JSON.stringify(await status('telegram')), /example\.com/);
  assert.match(JSON.stringify(await status('owner')), /you@example\.com/);
  now += 29_000;
  await status();
  assert.equal(calls, 2);
  now += 1_000;
  await status();
  assert.equal(calls, 4);
});

test('saidOf: what you wrote and what Claude answered, as text; tools, thinking, side chains and commands are not shown', () => {
  const line = (v: object) => JSON.stringify(v);
  assert.deepEqual(saidOf(line({ type: 'user', timestamp: 't1', message: { role: 'user', content: 'Write e2e tests' } })), { who: 'you', text: 'Write e2e tests', at: 't1' });
  assert.deepEqual(saidOf(line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Reading src/auth' }, { type: 'tool_use', name: 'Read' }] } })), { who: 'claude', text: 'Reading src/auth', at: null });
  for (const v of [
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'file text' }] } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'agent' }] } },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'summary', summary: 'x' },
  ])
    assert.equal(saidOf(line(v)), null, JSON.stringify(v));
  assert.equal(saidOf('{broken'), null);
  assert.match(saidOf(line({ type: 'user', message: { content: 'the key is AKIAABCDEFGHIJKLMNOP' } }))?.text ?? '', /^\(hidden/);
});

test('transcriptTail: with steps, the files Claude changed and the commands it ran, how each went; a command with a credential is hidden', async () => {
  const file = path.join(tmp('transcript'), 't.jsonl');
  const use = (id: string, name: string, input: object) => ({ type: 'assistant', cwd: '/w/api', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, o: object = {}, toolUseResult?: object) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, ...o }] }, ...(toolUseResult && { toolUseResult }) });
  const lines = [
    { type: 'user', message: { content: 'Seed the orders' } },
    use('1', 'Write', { file_path: '/w/api/k6/a.js' }),
    result('1', {}, { type: 'create', content: 'a\nb\n', structuredPatch: [] }),
    use('2', 'Edit', { file_path: '/etc/hosts' }),
    result('2', {}, { structuredPatch: [{ lines: [' x', '+a', '+b', '-c'] }] }),
    use('3', 'Bash', { command: 'npm test\necho done' }),
    result('3', { is_error: true }),
    use('4', 'Bash', { command: 'curl -H AKIAABCDEFGHIJKLMNOP x' }),
    use('5', 'Read', { file_path: '/w/api/x' }),
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: '6', name: 'Bash', input: { command: 'ls' } }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual((await transcriptTail({ file, steps: true })).map((t) => ('step' in t ? t.step : t.text)), [
    'Seed the orders',
    { kind: 'file', what: 'k6/a.js', ok: true, added: 2, removed: 0 },
    { kind: 'file', what: '/etc/hosts', ok: true, added: 2, removed: 1 },
    { kind: 'run', what: 'npm test', ok: false },
    { kind: 'run', what: '(hidden: it looks like it holds a credential)', ok: null },
  ]);
  assert.equal((await transcriptTail({ file, steps: false })).length, 1, 'the phone gets the words alone');
});

test('GET /api/transcript, GET /api/changes and POST /api/stop: only for a session that runs here', async () => {
  const home = serverWith({ id: B, mtimeMs: OLD });
  const t = path.join(serverPaths(home).claude, 'projects', serverPaths(home).workOf(B).replace(/[^A-Za-z0-9]/g, '-'), `${B}.jsonl`);
  for (let i = 0; i < TAIL_MESSAGES + 5; i++) fs.appendFileSync(t, `${JSON.stringify({ type: i % 2 ? 'assistant' : 'user', message: { content: `m${i}` } })}\n`);
  const tmux: string[][] = [];
  const runner: Runner = { run: async (_c, args) => (tmux.push([...args]), { code: 0, stdout: '', stderr: '' }) };
  const routes = webRoutes({ home, runner, claudeRunner: tmuxWith([]), cli: { node: '/n', script: '/s' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined });
  const call = async (key: string, { query = '', body = null }: { query?: string; body?: unknown } = {}) => {
    const route = routes[key];
    assert.ok(route, key);
    return route({ method: key.split(' ')[0] ?? '', path: '', query: new URLSearchParams(query), body, device, via: 'telegram' });
  };
  const said = ((await call('GET /api/transcript', { query: `id=${B}` })).body as { said: { text: string }[] }).said;
  assert.equal(said.length, TAIL_MESSAGES);
  assert.equal(said.at(-1)?.text, `m${TAIL_MESSAGES + 4}`);
  assert.equal((await call('GET /api/transcript', { query: `id=${A}` })).status, 404);
  assert.equal((await call('GET /api/transcript', { query: 'id=../../etc' })).status, 404);
  assert.deepEqual((await call('GET /api/changes', { query: `id=${B}` })).body, { ok: true, changes: null }, 'no record of where it arrived: nothing to compare');
  assert.equal((await call('GET /api/changes', { query: `id=${A}` })).status, 404);
  assert.equal((await call('POST /api/stop', { body: { id: A } })).status, 404);
  assert.equal((await call('POST /api/stop', { body: { id: B } })).status, 200);
  assert.deepEqual(tmux, [['kill-session', '-t', `=cchand-${B}`]]);
});
