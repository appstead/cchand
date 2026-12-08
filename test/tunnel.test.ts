// The Mini App's tunnel: the address read from each program's output, starting again when it ends, and Settings' calls.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_NOTIFY, DEFAULT_SETTINGS, parseServeSettings, readServeSettings, SETTINGS_FILE, type ServeSettings } from '../src/serve-settings.js';
import { serverTunnel, Tunnel, TUNNELS, type TunnelKind, type TunnelProcess } from '../src/tunnel.js';
import { TunnelControl, tunnelRoutes } from '../src/web-tunnel.js';
import type { ApiRequest } from '../src/web.js';
import { tmp } from './helpers.js';

class FakeProcess implements TunnelProcess {
  #line: ((line: string) => void)[] = [];
  #exit: ((code: number | null) => void)[] = [];
  killed = false;
  constructor(
    readonly command: string,
    readonly args: readonly string[],
  ) {}
  onLine(fn: (line: string) => void): void {
    this.#line.push(fn);
  }
  onExit(fn: (code: number | null) => void): void {
    this.#exit.push(fn);
  }
  kill(): void {
    this.killed = true;
  }
  say(line: string): void {
    for (const fn of this.#line) fn(line);
  }
  end(code: number | null): void {
    for (const fn of this.#exit) fn(code);
  }
}

function harness() {
  const procs: FakeProcess[] = [];
  const urls: (string | null)[] = [];
  return {
    procs,
    urls,
    args: {
      target: '127.0.0.1:7433',
      find: async (c: string) => `/usr/bin/${c}`,
      onUrl: (u: string | null) => void urls.push(u),
      log: () => undefined,
      spawn: (command: string, args: readonly string[]) => {
        const p = new FakeProcess(command, args);
        procs.push(p);
        return p;
      },
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('cloudflared: the address in its box counts; Cloudflare\'s API named in an error does not', async () => {
  const h = harness();
  const t = new Tunnel({ kind: TUNNELS.cloudflared, ...h.args });
  await tick();
  assert.deepEqual([h.procs[0]?.command, h.procs[0]?.args], ['/usr/bin/cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:7433']]);
  h.procs[0]?.say('2026-12-07T12:00:00Z ERR failed to reach https://api.trycloudflare.com/tunnel');
  h.procs[0]?.say('2026-12-07T12:00:01Z INF |  https://api.trycloudflare.com  |');
  assert.equal(t.url, null);
  h.procs[0]?.say('2026-12-07T12:00:02Z INF |  https://quiet-river-12.trycloudflare.com                                  |');
  assert.equal(t.url, 'https://quiet-river-12.trycloudflare.com');
  assert.deepEqual(h.urls, ['https://quiet-river-12.trycloudflare.com']);
  t.dispose();
  assert.ok(h.procs[0]?.killed);
  assert.deepEqual(h.urls, ['https://quiet-river-12.trycloudflare.com', null]);
});

test('ngrok: the address of a started tunnel on ngrok\'s own domain only', () => {
  const url = TUNNELS.ngrok.url;
  assert.equal(url('t=2026-12-07T12:00:00Z lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://127.0.0.1:7433 url=https://ab12-cd.ngrok-free.app'), 'https://ab12-cd.ngrok-free.app');
  assert.equal(url('lvl=info msg="started tunnel" url=https://evil.example/ngrok-free.app'), null);
  assert.equal(url('lvl=info msg="client session established" url=https://ab12.ngrok-free.app'), null);
  assert.equal(TUNNELS.ngrok.error('lvl=eror msg="session closing" err="authentication failed: \\"bad token\\""'), 'authentication failed: "bad token"');
});

test('a tunnel that ends loses its address, says why, and starts again after a pause that grows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  const tunnel = new Tunnel({ kind: TUNNELS.cloudflared, ...h.args, backoffMs: [100, 1000] });
  await tick();
  h.procs[0]?.say('INF |  https://a-b.trycloudflare.com  |');
  h.procs[0]?.say('2026-12-07T12:00:00Z ERR connection lost');
  h.procs[0]?.end(1);
  assert.equal(tunnel.url, null);
  assert.equal(tunnel.problem, 'cloudflared exited with 1: connection lost');
  assert.deepEqual(h.urls, ['https://a-b.trycloudflare.com', null]);
  t.mock.timers.tick(99);
  await tick();
  assert.equal(h.procs.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(h.procs.length, 2);
  h.procs[1]?.end(1);
  t.mock.timers.tick(999);
  await tick();
  assert.equal(h.procs.length, 2, 'the second pause is the longer one');
  t.mock.timers.tick(1);
  await tick();
  assert.equal(h.procs.length, 3);
  tunnel.dispose();
  h.procs[2]?.end(null);
  t.mock.timers.tick(10_000);
  await tick();
  assert.equal(h.procs.length, 3, 'a disposed tunnel stays down');
});

test('a program not on the server: nothing runs, and Settings says how to get it', async () => {
  const h = harness();
  const tunnel = new Tunnel({ kind: TUNNELS.ngrok, ...h.args, find: async () => null });
  await tick();
  assert.equal(h.procs.length, 0);
  assert.match(tunnel.problem ?? '', /ngrok is not installed/);
});

test('your server: ssh -R to its loopback, the address counted once ssh kept running', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kind = serverTunnel({ host: 'me@box', url: 'https://cchand.example.com/', port: 8433 }) as TunnelKind;
  const h = harness();
  const tunnel = new Tunnel({ kind, ...h.args });
  await tick();
  assert.deepEqual(h.procs[0]?.args.slice(-4), ['-R', '127.0.0.1:8433:127.0.0.1:7433', '--', 'me@box']);
  assert.ok(h.procs[0]?.args.includes('BatchMode=yes') && h.procs[0]?.args.includes('ExitOnForwardFailure=yes'));
  t.mock.timers.tick(2999);
  assert.equal(tunnel.url, null);
  t.mock.timers.tick(1);
  assert.equal(tunnel.url, 'https://cchand.example.com');
  tunnel.dispose();
});

test('your server: an ssh refusal within the settle time never gives the address', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kind = serverTunnel({ host: 'box', url: 'https://cchand.example.com', port: 8433 }) as TunnelKind;
  const h = harness();
  const tunnel = new Tunnel({ kind, ...h.args });
  await tick();
  h.procs[0]?.say('Error: remote port forwarding failed for listen port 8433');
  h.procs[0]?.end(255);
  t.mock.timers.tick(3000);
  assert.equal(tunnel.url, null);
  assert.deepEqual(h.urls, []);
  assert.equal(tunnel.problem, 'ssh to box exited with 255: Error: remote port forwarding failed for listen port 8433');
  tunnel.dispose();
});

test('serverTunnel: a host that would be an ssh option, an address with a path, a bad port are refused', () => {
  for (const host of ['-oProxyCommand=sh', 'a b', 'me@', '', 'x;y']) assert.equal(typeof serverTunnel({ host, url: 'https://a.example', port: 1 }), 'string', host);
  for (const url of ['http://a.example', 'https://a.example/x', 'https://a.example?x', 'javascript:x', '']) assert.equal(typeof serverTunnel({ host: 'box', url, port: 1 }), 'string', url);
  for (const port of [0, 65536, 1.5]) assert.equal(typeof serverTunnel({ host: 'box', url: 'https://a.example', port }), 'string', String(port));
});

test('parseServeSettings: a field out of its form keeps the default', () => {
  assert.deepEqual(parseServeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(parseServeSettings({ tunnel: 'bore', server: { host: 1, url: 'https://a.example', port: 70000 }, notify: { laptop: true, finished: 'no' } }), {
    tunnel: null,
    server: { host: '', url: 'https://a.example', port: 8433 },
    notify: { ...DEFAULT_NOTIFY, laptop: true },
  });
});

function control() {
  const applied: ServeSettings[] = [];
  return { applied, control: { apply: (s: ServeSettings) => void applied.push(s), state: () => ({ choice: applied.at(-1)?.tunnel ?? null, url: null, problem: null }) } };
}

const call = (body: unknown): ApiRequest => ({ method: 'POST', path: '/api/tunnel', query: new URLSearchParams(), body, device: { id: 'd', sha256: 'x', name: 'n', pairedAt: '' }, via: 'browser' });

test('POST /api/tunnel: a choice that can run is saved (0600) and started', async () => {
  const stateDir = tmp('tunnel-state');
  const c = control();
  const routes = tunnelRoutes({ stateDir, ...c });
  const r = await routes['POST /api/tunnel']?.(call({ tunnel: 'ssh', server: { host: 'me@box', url: 'https://cchand.example.com', port: 9000 } }));
  assert.equal(r?.status, 200);
  const saved = { tunnel: 'ssh', server: { host: 'me@box', url: 'https://cchand.example.com', port: 9000 }, notify: DEFAULT_NOTIFY };
  assert.deepEqual(c.applied, [saved]);
  assert.deepEqual(await readServeSettings(stateDir), saved);
  assert.equal(fs.statSync(path.join(stateDir, SETTINGS_FILE)).mode & 0o777, 0o600);
  await routes['POST /api/tunnel']?.(call({ tunnel: null }));
  assert.deepEqual(await readServeSettings(stateDir), { ...saved, tunnel: null }, 'turning it off keeps your server filled in');
});

test('POST /api/tunnel: an unknown program or a server not filled in is refused, and nothing is saved or run', async () => {
  const stateDir = tmp('tunnel-state');
  const c = control();
  const routes = tunnelRoutes({ stateDir, ...c });
  const unknown = await routes['POST /api/tunnel']?.(call({ tunnel: '/bin/sh' }));
  assert.equal(unknown?.status, 400);
  const bad = await routes['POST /api/tunnel']?.(call({ tunnel: 'ssh', server: { host: '-oProxyCommand=x', url: 'https://a.example', port: 1 } }));
  assert.deepEqual([bad?.status, (bad?.body as { reason?: string }).reason], [400, 'bad_settings']);
  assert.deepEqual(c.applied, []);
  assert.ok(!fs.existsSync(path.join(stateDir, SETTINGS_FILE)));
});

test('TunnelControl: a new choice ends the tunnel before it; the public host is the address\'s', async () => {
  const h = harness();
  const ctl = new TunnelControl({ target: () => h.args.target, find: h.args.find, log: h.args.log, spawn: h.args.spawn });
  ctl.apply({ ...DEFAULT_SETTINGS, tunnel: 'cloudflared' });
  await tick();
  h.procs[0]?.say('INF |  https://Big-Cat.trycloudflare.com  |');
  assert.equal(ctl.publicHost(), null, 'only a lower-case address matches the box');
  h.procs[0]?.say('INF |  https://big-cat.trycloudflare.com  |');
  assert.equal(ctl.publicHost(), 'big-cat.trycloudflare.com');
  ctl.apply({ ...DEFAULT_SETTINGS, tunnel: 'ssh' });
  assert.ok(h.procs[0]?.killed);
  assert.deepEqual([ctl.publicHost(), ctl.state().problem?.startsWith('fill in')], [null, true]);
  ctl.dispose();
});
