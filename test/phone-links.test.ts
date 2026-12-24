// "Reachable from the phone" from the plugin: the tunnel's lock shared with `cchand connect`, turning it off, a rename
// that says hello again, the end of the backend closing it, and the log of what the servers asked.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { connectFiles, LOG, readClientLog, type TunnelArgs } from '../src/connect.js';
import { exec } from '../src/exec.js';
import type { Laptop } from '../src/laptop-id.js';
import { embedApi } from '../src/embed-api.js';
import { PhoneLinks, type PhoneTunnels } from '../src/phone-links.js';
import { Jobs } from '../src/web-jobs.js';
import type { Remote } from '../src/remote.js';
import { readServers, serversFile, setReachableForPhone } from '../src/servers.js';
import { CLI_SCRIPT, LINUX, MAC, serverHome, tmp } from './helpers.js';

const noRemote = (host: string): Remote => ({ host, run: async () => assert.fail('no ssh here'), upload: async () => undefined, download: async () => undefined });
/** A pid that is no process: past any pid_max. */
const DEAD = 99_999_999;

/** A tunnel that runs until stopped, and tells which laptop opened it. */
function fakeTunnels(): { tunnel: (args: TunnelArgs) => Promise<void>; opened: { host: string; laptop: Laptop }[]; running: number } {
  const t = {
    opened: [] as { host: string; laptop: Laptop }[],
    running: 0,
    tunnel: async ({ remote, laptop, say, stopped }: TunnelArgs): Promise<void> => {
      t.opened.push({ host: remote.host, laptop });
      t.running += 1;
      say(`connected to ${remote.host} as ${laptop.name}`);
      await stopped;
      t.running -= 1;
    },
  };
  return t;
}

function phoneLinks({ home, laptop }: { home: string; laptop: () => Laptop }) {
  const stateDir = path.join(home, '.cchand');
  const fake = fakeTunnels();
  const links = new PhoneLinks({ ctx: { claudeDir: path.join(home, '.claude'), stateDir, home, nowMs: Date.now, cli: { node: process.execPath, script: CLI_SCRIPT } }, laptop, remoteOf: noRemote, log: () => undefined, tunnel: fake.tunnel });
  return { links, fake, stateDir };
}

test('the phone tunnel: on, then off closes it and lets the lock go; another holder is named, and a dead one is taken over', async () => {
  const home = serverHome();
  const { links, fake, stateDir } = phoneLinks({ home, laptop: () => MAC });
  const files = connectFiles({ stateDir, host: 'oracle' });
  await links.sync([{ name: 'oracle', ssh: 'oracle' }]);
  assert.deepEqual(links.state('oracle'), { state: 'on', line: 'connected to oracle as mac' });
  assert.equal(fs.readFileSync(files.lock, 'utf8'), `${process.pid} plugin\n`);
  assert.equal(fs.statSync(files.socket).mode & 0o777, 0o600, "the client's socket is the user's only");

  await links.sync([]);
  assert.equal(fake.running, 0, 'the tunnel is closed');
  assert.deepEqual(links.state('oracle'), { state: 'off' });
  assert.equal(fs.existsSync(files.lock), false);

  fs.writeFileSync(files.lock, `${process.ppid} connect\n`);
  await links.sync([{ name: 'oracle', ssh: 'oracle' }]);
  assert.deepEqual(links.state('oracle'), { state: 'held', by: 'terminal', pid: process.ppid });
  fs.writeFileSync(files.lock, `${process.ppid} plugin\n`);
  await links.sync([{ name: 'oracle', ssh: 'oracle' }]);
  assert.deepEqual(links.state('oracle'), { state: 'held', by: 'window', pid: process.ppid }, 'tried again: it may have let go');
  assert.equal(fake.running, 0);

  fs.writeFileSync(files.lock, `${DEAD} connect\n`);
  await links.sync([{ name: 'oracle', ssh: 'oracle' }]);
  assert.equal(links.state('oracle').state, 'on', "a dead process's lock is taken over");
  await links.stopAll();
  assert.equal(fake.running, 0);
});

test('cchand connect in a terminal refuses while the plugin holds the tunnel, and says so', async () => {
  const home = serverHome();
  const { links, stateDir } = phoneLinks({ home, laptop: () => MAC });
  await links.sync([{ name: 'oracle', ssh: 'oracle' }]);
  try {
    const r = await exec(process.execPath, [CLI_SCRIPT, 'connect', '--to', 'oracle'], { cwd: home, env: { ...process.env, HOME: home } });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`Claudestrator keeps this laptop reachable from the phone through oracle \\(pid ${process.pid}\\)`));
    assert.ok(fs.existsSync(connectFiles({ stateDir, host: 'oracle' }).lock), 'the plugin keeps it');
  } finally {
    await links.stopAll();
  }
});

test('a rename opens the tunnels again, so the servers hear the new name', async () => {
  const home = serverHome();
  let me: Laptop = MAC;
  const { links, fake } = phoneLinks({ home, laptop: () => me });
  await links.sync([{ name: 'oracle', ssh: 'oracle' }, { name: 'droplet', ssh: 'me@droplet' }]);
  me = { ...MAC, name: 'work mac' };
  await links.reconnect();
  assert.deepEqual(fake.opened.map((o) => [o.host, o.laptop.name]), [['oracle', 'mac'], ['me@droplet', 'mac'], ['oracle', 'work mac'], ['me@droplet', 'work mac']]);
  assert.equal(fake.running, 2);
  await links.stopAll();
});

test('the end of the backend closes its phone tunnels and lets their locks go', async () => {
  const home = serverHome();
  const bin = tmp('bin');
  // ssh that fails as an unreachable host does: the tunnel keeps trying until the backend ends.
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\necho "ssh: connect to host oracle port 22: Connection refused" >&2\nexit 255\n', { mode: 0o755 });
  const stateDir = path.join(home, '.cchand');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serversFile(stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle', reachableForPhone: true }]));
  const child = spawn(process.execPath, [CLI_SCRIPT, 'serve', '--embed'], { cwd: home, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}` }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  for (let i = 0; i < 500 && !out.includes('\n'); i++) await new Promise((r) => setTimeout(r, 10));
  const lock = connectFiles({ stateDir, host: 'oracle' }).lock;
  assert.equal(fs.readFileSync(lock, 'utf8'), `${child.pid ?? 0} plugin\n`);
  child.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(fs.existsSync(lock), false);
});

test('setReachableForPhone keeps the rest of the list, and adds a server that was only there for a session away', async () => {
  const stateDir = path.join(tmp('state'), '.cchand');
  await setReachableForPhone({ stateDir, server: { name: 'oracle', ssh: 'oracle', reachableForPhone: false }, on: true });
  await setReachableForPhone({ stateDir, server: { name: 'droplet', ssh: 'me@droplet', reachableForPhone: false }, on: false });
  await setReachableForPhone({ stateDir, server: { name: 'oracle', ssh: 'oracle', reachableForPhone: true }, on: false });
  assert.deepEqual(await readServers({ stateDir }), [
    { name: 'oracle', ssh: 'oracle', reachableForPhone: false },
    { name: 'droplet', ssh: 'me@droplet', reachableForPhone: false },
  ]);
  assert.equal(fs.statSync(serversFile(stateDir)).mode & 0o777, 0o600);
});

test('readClientLog: the last lines, and of each only when, the method, how it ended, which server asked and of which session', async () => {
  const stateDir = tmp('state');
  const lines = Array.from({ length: 60 }, (_, i) => JSON.stringify({ at: `2026-12-14T10:00:${String(i % 60).padStart(2, '0')}Z`, method: i % 2 === 0 ? 'list' : 'get-session', status: 200, reason: 'ok', id: i % 2 === 0 ? 'x' : LINUX.id, server: i % 2 === 0 ? '-oProxyCommand=x' : 'me@oracle', files: 3 }));
  fs.writeFileSync(path.join(stateDir, LOG), `${lines.join('\n')}\nnot json\n`);
  const entries = await readClientLog({ stateDir, max: 50 });
  assert.equal(entries.length, 50);
  assert.deepEqual(entries.at(-1), { at: '2026-12-14T10:00:59Z', method: 'get-session', status: 200, reason: 'ok', server: 'me@oracle', id: LINUX.id });
  assert.deepEqual(entries.at(-2), { at: '2026-12-14T10:00:58Z', method: 'list', status: 200, reason: 'ok' }, 'a host or an id out of form is left out');
  assert.deepEqual(await readClientLog({ stateDir: tmp('none'), max: 50 }), []);
});

test('the page: rename says hello again on every tunnel; the switch writes the list and opens only the servers turned on', async () => {
  const home = serverHome();
  const stateDir = path.join(home, '.cchand');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serversFile(stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle' }, { name: 'droplet', ssh: 'me@droplet', reachableForPhone: true }]));
  const did: string[] = [];
  const phone: PhoneTunnels = {
    state: (name) => (did.some((d) => d.includes(name)) ? { state: 'on', line: 'connected' } : { state: 'off' }),
    sync: async (wanted) => void did.push(`sync ${wanted.map((s) => s.name).join(',')}`),
    reconnect: async () => void did.push('reconnect'),
  };
  let me: Laptop = MAC;
  const { routes } = embedApi({
    claudeDir: path.join(home, '.claude'),
    stateDir,
    home,
    me: () => me,
    rename: async (name) => (me = { ...me, name }),
    phone,
    version: '0.9.0',
    links: { sync: () => undefined, get: () => undefined },
    jobs: new Jobs({ nowMs: Date.now, log: () => undefined }),
    cli: { node: process.execPath, script: CLI_SCRIPT },
    remoteOf: noRemote,
    nowMs: Date.now,
  });
  const ask = (key: string, body: unknown) => {
    const handler = routes[key];
    assert.ok(handler);
    return handler({ query: new URLSearchParams(), body });
  };
  assert.equal((await ask('POST /api/me/name', { name: '\u0007' })).status, 400);
  assert.deepEqual((await ask('POST /api/me/name', { name: 'work mac' })).body, { ok: true, laptop: { ...MAC, name: 'work mac' } });
  assert.deepEqual(did, ['reconnect']);
  const on = await ask('POST /api/servers/phone', { server: 'oracle', on: true });
  assert.equal(on.status, 200);
  assert.deepEqual(did.at(-1), 'sync oracle,droplet');
  await ask('POST /api/servers/phone', { server: 'droplet', on: false });
  assert.deepEqual(did.at(-1), 'sync oracle');
  assert.equal((await ask('POST /api/servers/phone', { server: 'nope', on: true })).status, 400);
});
