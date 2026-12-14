// A session from one laptop to another through the server: it waits there, a laptop takes it, and the laptop it left
// learns where it went. Real cchand runs as the server would run it; its tmux and claude are fakes on its PATH.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveClient } from '../src/connect.js';
import { exec, type ExecResult, type Runner } from '../src/exec.js';
import { webRoutes } from '../src/web-api.js';
import type { Device } from '../src/web-auth.js';
import { importCode } from '../src/code.js';
import { fetchSession } from '../src/laptop-link.js';
import { helloLaptop, readOrigin } from '../src/laptops.js';
import { pruneMoves, readMoved, readParked } from '../src/parked-records.js';
import { serverPaths } from '../src/server-paths.js';
import { parseSessionId } from '../src/session-id.js';
import { readTransfer } from '../src/transfer.js';
import { serverSessions } from '../src/web-sessions.js';
import { clone, commitFile, git, laptopWithSession, LINUX, MAC, serverHome } from './helpers.js';

const parsed = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(parsed);
const id = parsed;
const NOW = Date.now();
const OLD = NOW - 10 * 60_000;
const cliScript = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const signedIn = `case "$1" in --version) echo "2.1.337";; auth) echo '{"loggedIn":true,"loginExpiresAt":null}';; esac`;
const signedOut = `case "$1" in --version) echo "2.1.337";; auth) echo '{"loggedIn":false,"loginExpiresAt":null}'; exit 1;; esac`;
const listTmux = { run: async () => ({ code: 1, stdout: '', stderr: '' }) };

interface Server {
  home: string;
  /** Runs commands as cchand serve there would: its fakes first on the PATH. */
  runner: Runner;
  run: (...args: string[]) => Promise<ExecResult & { json: Record<string, unknown> }>;
  tmuxLog: () => string;
}

/** A server that knows both laptops, with fake `claude` and `tmux` (which logs what it is asked) first on its PATH. */
async function server({ claude = signedIn }: { claude?: string } = {}): Promise<Server> {
  const home = serverHome();
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n${claude}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> "$HOME/tmux.log"\ncase "$1" in has-session|capture-pane) exit 1;; esac\n`, { mode: 0o755 });
  await helloLaptop({ home, laptop: MAC, nowMs: NOW });
  await helloLaptop({ home, laptop: LINUX, nowMs: NOW });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}` };
  delete env['CLAUDE_CONFIG_DIR'];
  return {
    home,
    runner: { run: (command, args) => exec(command, args, { env }) },
    run: async (...args) => {
      const r = await exec(process.execPath, [cliScript, ...args], { cwd: home, env });
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(r.stdout) as Record<string, unknown>;
      } catch {
        // Not every refusal is JSON: a bad session id is told on stderr.
      }
      return { ...r, json };
    },
    tmuxLog: () => (fs.existsSync(path.join(home, 'tmux.log')) ? fs.readFileSync(path.join(home, 'tmux.log'), 'utf8') : ''),
  };
}

/** What `mac` sends, laid out in the server's `incoming/` as a push lays it out. */
async function arrive(s: Server): Promise<ReturnType<typeof laptopWithSession>> {
  const l = laptopWithSession({ id, oldMs: OLD });
  fs.mkdirSync(l.stateDir, { recursive: true }); // the client's log
  const socket = path.join(s.home, 'c.sock');
  const client = await serveClient({ socket, ctx: { claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, nowMs: () => NOW, host: 'droplet', cli: { node: '/n', script: '/s' } } });
  try {
    const r = await fetchSession({ socket, id, base: null, dir: serverPaths(s.home).incoming(id) });
    assert.ok(r.ok, JSON.stringify(r));
  } finally {
    await new Promise((resolve) => client.close(resolve));
  }
  return l;
}

/** The session runs on the server: arrived from `mac` and accepted, its transcript last written a while ago. */
async function running(s: Server): Promise<ReturnType<typeof laptopWithSession>> {
  const l = await arrive(s);
  const r = await s.run('accept', id, '--from', MAC.id, '--name', MAC.name);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  settle(s);
  return l;
}

/** Claude last wrote the server's transcript long enough ago for it to move. */
function settle(s: Server): void {
  const projects = path.join(serverPaths(s.home).claude, 'projects');
  for (const d of fs.readdirSync(projects)) {
    const f = path.join(projects, d, `${id}.jsonl`);
    if (fs.existsSync(f)) fs.utimesSync(f, new Date(OLD), new Date(OLD));
  }
}

const serverRepo = (s: Server): string => serverPaths(s.home).repoOf('repo');

test('release --for: a session claude writes is not stopped; a quiet one stops and waits for the laptop, its checkout kept', async () => {
  const s = await server();
  await arrive(s);
  assert.equal((await s.run('accept', id, '--from', MAC.id, '--name', MAC.name)).code, 0);
  const busy = await s.run('release', id, '--for', LINUX.id);
  assert.deepEqual([busy.code, busy.json['reason']], [1, 'active']);
  assert.equal(await readParked({ home: s.home, id }), null);

  settle(s);
  const unknown = await s.run('release', id, '--for', '00000000-0000-4000-8000-000000000000');
  assert.equal(unknown.json['reason'], 'unknown_laptop');
  const r = await s.run('release', id, '--for', LINUX.id);
  assert.equal(r.code, 0, r.stdout);
  const parked = await readParked({ home: s.home, id });
  assert.deepEqual([parked?.for, parked?.from, parked?.subdir], [LINUX, MAC, 'pkg']);
  assert.match(s.tmuxLog(), new RegExp(`kill-session -t =cchand-${id}`));
  assert.ok(fs.existsSync(serverPaths(s.home).workOf(id)), 'it can still run here again');
  const [row] = await serverSessions({ home: s.home, runner: listTmux, nowMs: NOW });
  assert.deepEqual([row?.state, row?.for], ['parked', LINUX]);

  const again = await s.run('unpark', id);
  assert.deepEqual([again.code, again.json['again']], [0, true], again.stdout);
  assert.equal(s.tmuxLog().match(/new-session/g)?.length, 2, 'claude started again in its checkout');
  assert.match(s.tmuxLog().trim().split('\n').pop() ?? '', new RegExp(` -c ${path.join(serverPaths(s.home).workOf(id), 'pkg')} `), 'where it ran before');
  assert.equal(await readParked({ home: s.home, id }), null);
});

test('park: what a laptop sends waits without Claude signed in on the server, and runs once unparked', async () => {
  const s = await server({ claude: signedOut });
  const l = await arrive(s);
  const r = await s.run('park', id, '--for', LINUX.id, '--from', MAC.id, '--name', MAC.name);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(s.tmuxLog(), '', 'nothing starts');
  assert.ok(!fs.existsSync(serverPaths(s.home).workOf(id)));
  assert.equal(git(serverRepo(s), 'rev-parse', `handoff/${id}`), (await readParked({ home: s.home, id }))?.head);
  assert.equal((await readOrigin({ home: s.home, id }))?.name, 'mac', 'a bring-back goes to the laptop it came from');
  const [row] = await serverSessions({ home: s.home, runner: listTmux, nowMs: NOW });
  assert.deepEqual([row?.state, row?.for?.name, row?.repo], ['parked', 'thinkpad', 'repo']);
  assert.equal(git(l.repo, 'config', 'remote.origin.url') !== '', true);
  assert.match(String((await readParked({ home: s.home, id }))?.remote), /^local\//, 'the origin, as a name');

  assert.equal((await s.run('accept', id)).json['reason'], 'parked', 'a send of it meanwhile is refused');
  const unparked = await s.run('unpark', id);
  assert.equal(unparked.code, 0, unparked.stdout);
  assert.ok(fs.existsSync(path.join(serverPaths(s.home).workOf(id), 'pkg', 'wip.txt')), 'checked out here now');
  assert.match(s.tmuxLog(), /new-session/);
  assert.equal(await readParked({ home: s.home, id }), null);
});

test('bundle --have: from the first commit the server has, else the whole history; a hash out of form is refused', async () => {
  const s = await server();
  const l = await arrive(s);
  assert.equal((await s.run('park', id, '--for', LINUX.id)).code, 0);
  const origin = git(l.repo, 'config', 'remote.origin.url');
  const b = clone(origin, 'b');
  const main = git(b, 'rev-parse', 'HEAD');
  commitFile({ dir: b, name: 'b-only.txt', text: 'b\n', message: 'only on b' });
  const bOnly = git(b, 'rev-parse', 'HEAD');

  const shared = await s.run('bundle', id, '--have', bOnly, main);
  assert.deepEqual([shared.code, shared.json['base'], shared.json['wholeHistory']], [0, main, false], shared.stdout);
  const out = serverPaths(s.home).outgoing(id);
  const read = await readTransfer({ dir: out, id });
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual([read.manifest.code.subdir, read.manifest.code.base, read.manifest.code.bundle], ['pkg', main, true]);
  const imported = await importCode({ dir: b, id, bundle: path.join(out, 'code.bundle'), head: read.manifest.code.head });
  assert.ok(imported.ok, JSON.stringify(imported));
  assert.equal(git(b, 'show', `handoff/${id}:pkg/wip.txt`), 'unsaved');

  const none = await s.run('bundle', id, '--have', bOnly);
  assert.deepEqual([none.json['base'], none.json['wholeHistory']], [null, true]);
  for (const bad of [['HEAD'], ['--upload-pack=x'], ['a'.repeat(39)], Array.from({ length: 21 }, () => main)]) {
    assert.equal((await s.run('bundle', id, '--have', ...bad)).json['reason'], 'bad_request', bad.join(' '));
  }
});

test('taken: everything of the session goes from the server; where it went is kept, and a pull is told so', async () => {
  const s = await server();
  await running(s);
  assert.equal((await s.run('release', id, '--for', LINUX.id)).code, 0);
  const r = await s.run('taken', id, '--by', LINUX.id, '--name', LINUX.name);
  assert.equal(r.code, 0, r.stdout);
  const paths = serverPaths(s.home);
  for (const gone of [paths.workOf(id), paths.parkedOf(id), paths.originOf(id), paths.outgoing(id)]) assert.ok(!fs.existsSync(gone), gone);
  assert.equal((await exec('git', ['-C', serverRepo(s), 'rev-parse', '--verify', '--quiet', `handoff/${id}`])).code, 1);
  const moved = await readMoved({ home: s.home, id });
  assert.deepEqual([moved?.from, moved?.to], [MAC, LINUX]);
  const events = fs.readFileSync(path.join(paths.state, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { kind: string; laptop?: string });
  assert.deepEqual(events.slice(-2).map((e) => [e.kind, e.laptop]), [['parked', 'thinkpad'], ['moved', 'thinkpad']]);

  const pull = await s.run('release', id);
  assert.deepEqual([pull.code, pull.json['reason'], (pull.json['to'] as { name: string }).name], [1, 'moved', 'thinkpad']);
  assert.equal((await s.run('taken', id, '--by', LINUX.id, '--name', LINUX.name)).json['reason'], 'not_parked', 'taken once');
});

test('release of a session that waits as it arrived gives the laptop it came from the same work back, without a bundle', async () => {
  const s = await server();
  const l = await arrive(s);
  assert.equal((await s.run('park', id, '--for', LINUX.id, '--from', MAC.id, '--name', MAC.name)).code, 0);
  const r = await s.run('release', id);
  assert.equal(r.code, 0, r.stdout);
  const read = await readTransfer({ dir: serverPaths(s.home).outgoing(id), id });
  assert.ok(read.ok);
  assert.equal(read.manifest.code.bundle, false);
  assert.equal(git(l.repo, 'cat-file', '-t', read.manifest.code.head), 'commit', 'the laptop has what goes back');
  assert.equal((await s.run('release', id, '--done')).code, 0);
  assert.equal(await readParked({ home: s.home, id }), null);
});

test('pruneMoves: a move older than 30 days is forgotten, a newer one kept', async () => {
  const home = serverHome();
  const paths = serverPaths(home);
  fs.mkdirSync(paths.moves, { recursive: true });
  const other = parseSessionId('b674947e-59dc-49d6-9e65-d665e9ae4822');
  assert.ok(other);
  const write = (sid: string, daysAgo: number): void => fs.writeFileSync(path.join(paths.moves, `${sid}.json`), JSON.stringify({ from: null, to: LINUX, at: new Date(NOW - daysAgo * 86_400_000).toISOString() }));
  write(id, 31);
  write(other, 29);
  assert.equal(await pruneMoves({ home, nowMs: NOW }), 1);
  assert.equal(await readMoved({ home, id }), null);
  assert.equal((await readMoved({ home, id: other }))?.to.name, 'thinkpad');
});

test('POST /api/park and /api/unpark: Move to laptop and Run here again, from the page or the phone', async () => {
  const s = await server();
  await running(s);
  const routes = webRoutes({ home: s.home, runner: s.runner, claudeRunner: s.runner, cli: { node: process.execPath, script: cliScript }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined });
  const device: Device = { id: 'd', name: 'phone', pairedAt: new Date(NOW).toISOString(), sha256: 'x' };
  const call = async (key: string, body: unknown) => {
    const route = routes[key];
    assert.ok(route, key);
    return route({ method: 'POST', path: '', query: new URLSearchParams(), body, device, via: 'telegram' });
  };
  assert.equal((await call('POST /api/park', { id, laptop: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await call('POST /api/park', { id: 'b674947e-59dc-49d6-9e65-d665e9ae4822', laptop: LINUX.id })).status, 404);
  const parked = await call('POST /api/park', { id, laptop: LINUX.id });
  assert.deepEqual([parked.status, parked.body], [200, { ok: true, for: LINUX }]);
  const [row] = await serverSessions({ home: s.home, runner: listTmux, nowMs: NOW });
  assert.equal(row?.state, 'parked');
  assert.equal((await call('POST /api/park', { id, laptop: LINUX.id })).status, 409, 'it waits already');

  assert.equal((await call('POST /api/unpark', { id })).status, 200);
  assert.equal(await readParked({ home: s.home, id }), null);
  assert.deepEqual((await call('POST /api/unpark', { id })).body, { ok: false, reason: 'not_parked', message: `session ${id} does not wait here for a laptop` });
});

test('GET /api/moved: which of the sessions asked about another laptop took; ids out of form are skipped', async () => {
  const home = serverHome();
  const paths = serverPaths(home);
  fs.mkdirSync(paths.moves, { recursive: true });
  const at = new Date(NOW).toISOString();
  fs.writeFileSync(paths.movedOf(id), JSON.stringify({ from: MAC, to: LINUX, at }));
  const routes = webRoutes({ home, runner: { run: async () => ({ code: 1, stdout: '', stderr: '' }) }, claudeRunner: { run: async () => ({ code: 1, stdout: '', stderr: '' }) }, cli: { node: '/n', script: '/s' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined });
  const route = routes['GET /api/moved'];
  assert.ok(route);
  const device: Device = { id: 'd', name: 'owner', pairedAt: at, sha256: 'x' };
  const r = await route({ method: 'GET', path: '/api/moved', query: new URLSearchParams({ ids: `${id},b674947e-59dc-49d6-9e65-d665e9ae4822,../x` }), body: null, device, via: 'owner' });
  assert.deepEqual(r.body, { ok: true, moved: [{ id, to: LINUX, at }] });
});
