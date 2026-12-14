// The web UI's server: pairing, the cookie, and every way a request from elsewhere is refused.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateListen } from '../src/commands.js';
import type { Runner } from '../src/exec.js';
import { cameThroughTunnel, isOwnHost, serveWeb } from '../src/web.js';
import { webRoutes } from '../src/web-api.js';
import { createPairing, deviceOf, DEVICES_FILE, PAIRING_FILE, PAIRING_TRIES, PAIRING_TTL_MS, redeemPairing } from '../src/web-auth.js';
import { serverHome, tmp } from './helpers.js';
import { ownerFiles, prepareOwner, publishOwner, withdrawOwner } from '../src/owner.js';

const NOW = Date.UTC(2026, 11, 7, 12);

test('pairing: the right code, typed in any case and with or without its dash, gives a token once', async () => {
  const stateDir = tmp('web-state');
  const code = await createPairing({ stateDir, nowMs: NOW });
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  const r = await redeemPairing({ stateDir, code: ` ${code.toLowerCase().replace('-', '')} `, name: 'laptop', nowMs: NOW + 1000 });
  assert.ok(r.ok);
  assert.equal((await deviceOf({ stateDir, token: r.token }))?.name, 'laptop');
  assert.deepEqual(await redeemPairing({ stateDir, code, name: 'again', nowMs: NOW + 2000 }), { ok: false, reason: 'no_code' });
});

test('pairing: neither the code nor the token is on disk, and both files are 0600', async () => {
  const stateDir = tmp('web-state');
  const code = await createPairing({ stateDir, nowMs: NOW });
  const pairingText = fs.readFileSync(path.join(stateDir, PAIRING_FILE), 'utf8');
  assert.ok(!pairingText.includes(code.replace('-', '')));
  assert.equal(fs.statSync(path.join(stateDir, PAIRING_FILE)).mode & 0o777, 0o600);
  const r = await redeemPairing({ stateDir, code, name: 'x', nowMs: NOW });
  assert.ok(r.ok);
  assert.ok(!fs.readFileSync(path.join(stateDir, DEVICES_FILE), 'utf8').includes(r.token));
  assert.equal(fs.statSync(path.join(stateDir, DEVICES_FILE)).mode & 0o777, 0o600);
});

test('pairing: wrong guesses use up the code, and then even the right one is refused', async () => {
  const stateDir = tmp('web-state');
  const code = await createPairing({ stateDir, nowMs: NOW });
  for (let i = 0; i < PAIRING_TRIES; i++) assert.deepEqual(await redeemPairing({ stateDir, code: 'AAAA-AAAA', name: 'x', nowMs: NOW }), { ok: false, reason: 'wrong_code' });
  assert.deepEqual(await redeemPairing({ stateDir, code, name: 'x', nowMs: NOW }), { ok: false, reason: 'no_code' });
});

test('pairing: a code past its ten minutes is refused, and a new one replaces the old', async () => {
  const stateDir = tmp('web-state');
  const old = await createPairing({ stateDir, nowMs: NOW });
  assert.deepEqual(await redeemPairing({ stateDir, code: old, name: 'x', nowMs: NOW + PAIRING_TTL_MS }), { ok: false, reason: 'expired' });
  const first = await createPairing({ stateDir, nowMs: NOW });
  const second = await createPairing({ stateDir, nowMs: NOW });
  if (first !== second) assert.deepEqual(await redeemPairing({ stateDir, code: first, name: 'x', nowMs: NOW }), { ok: false, reason: 'wrong_code' });
  assert.ok((await redeemPairing({ stateDir, code: second, name: 'x', nowMs: NOW })).ok);
});

test('deviceOf: a token nobody was given, or not shaped like one, is no device', async () => {
  const stateDir = tmp('web-state');
  assert.equal(await deviceOf({ stateDir, token: 'A'.repeat(43) }), null);
  assert.equal(await deviceOf({ stateDir, token: '../../etc/passwd' }), null);
});

test('isOwnHost: loopback on any port and the listen address pass; any other name does not', () => {
  for (const host of ['localhost:7433', '127.0.0.1:9000', '[::1]:7433', 'LOCALHOST', '100.101.102.103:7433']) assert.ok(isOwnHost({ host, listen: '100.101.102.103' }), host);
  assert.ok(isOwnHost({ host: '[fd7a:115c:a1e0::1]:7433', listen: 'fd7a:115c:a1e0::1' }));
  for (const host of [undefined, '', 'evil.example:7433', 'localhost.evil.example', '127.0.0.1.nip.io', 'localhost:7433/x', 'a b']) assert.ok(!isOwnHost({ host, listen: '127.0.0.1' }), String(host));
});

test('isPrivateListen: loopback and Tailscale addresses only', () => {
  for (const a of ['127.0.0.1', '::1', 'localhost', '100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::5']) assert.ok(isPrivateListen(a), a);
  for (const a of ['0.0.0.0', '::', '100.63.0.1', '100.128.0.1', '10.0.0.1', '192.168.1.2', '8.8.8.8', '100.64.0.256', 'example.com']) assert.ok(!isPrivateListen(a), a);
});

interface Got {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: () => Record<string, unknown>;
}

function request({ port, socketPath, method = 'GET', path: p, headers = {}, body }: { port?: number; socketPath?: string; method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Got> {
  return new Promise((resolve, reject) => {
    const at = socketPath === undefined ? { host: '127.0.0.1', port } : { socketPath };
    const req = http.request({ ...at, method, path: p, headers: { host: `localhost:${port ?? 0}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) as Record<string, unknown> });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function web({ publicHost = () => null }: { publicHost?: () => string | null } = {}): Promise<{ port: number; tunnelPort: number; stateDir: string; close: () => Promise<void> }> {
  const stateDir = tmp('web-state');
  const servers = await serveWeb({ stateDir, listen: '127.0.0.1', port: 0, routes: webRoutes({ home: stateDir, runner: none, claudeRunner: none, cli: { node: '/n', script: '/s' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined }), nowMs: () => NOW, publicHost });
  return { port: (servers.page.address() as AddressInfo).port, tunnelPort: (servers.tunnel.address() as AddressInfo).port, stateDir, close: () => servers.close() };
}

const none: Runner = { run: async () => ({ code: 127, stdout: '', stderr: '' }) };

const change = { 'x-cchand': '1', 'content-type': 'application/json' };

test('web: the page comes with its security headers; a path not on the list is not served', async () => {
  const w = await web();
  try {
    const page = await request({ port: w.port, path: '/' });
    assert.equal(page.status, 200);
    assert.match(page.text, /<script type="module" src="\/app.js">/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'; script-src 'self'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal((await request({ port: w.port, path: '/app.js' })).status, 200);
    for (const p of ['/lib/dom.js', '/lib/bot.js']) assert.equal((await request({ port: w.port, path: p })).status, 200, p);
    for (const p of ['/index.html', '/../package.json', '/%2e%2e/package.json', '/ui/app.js']) assert.equal((await request({ port: w.port, path: p })).status, 404, p);
  } finally {
    await w.close();
  }
});

test('web: pairing sets an HttpOnly, SameSite=Strict cookie that then opens the API', async () => {
  const w = await web();
  try {
    assert.equal((await request({ port: w.port, path: '/api/me' })).status, 401);
    const wrong = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: change, body: JSON.stringify({ code: 'AAAA-AAAA' }) });
    assert.deepEqual([wrong.status, wrong.json()['reason']], [403, 'no_code']);
    const code = await createPairing({ stateDir: w.stateDir, nowMs: NOW });
    const paired = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: change, body: JSON.stringify({ code, name: 'phone' }) });
    assert.equal(paired.status, 200);
    const cookie = String(paired.headers['set-cookie']);
    assert.match(cookie, /^cchand=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\//);
    const me = await request({ port: w.port, path: '/api/me', headers: { cookie: cookie.split(';')[0] ?? '' } });
    assert.equal(me.status, 200);
    assert.deepEqual((me.json()['device'] as Record<string, unknown>)['name'], 'phone');
    assert.equal((await request({ port: w.port, path: '/api/me', headers: { cookie: 'cchand=' + 'B'.repeat(43) } })).status, 401);
  } finally {
    await w.close();
  }
});

test('web: a change without the header, or from another origin, is refused before anything runs', async () => {
  const w = await web();
  try {
    const code = await createPairing({ stateDir: w.stateDir, nowMs: NOW });
    const body = JSON.stringify({ code });
    const bare = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: { 'content-type': 'application/json' }, body });
    assert.deepEqual([bare.status, bare.json()['reason']], [403, 'cross_site']);
    const foreign = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: { ...change, origin: 'http://evil.example' }, body });
    assert.deepEqual([foreign.status, foreign.json()['reason']], [403, 'cross_site']);
    const same = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: { ...change, origin: `http://localhost:${w.port}` }, body });
    assert.equal(same.status, 200, 'the code was not spent by the refused requests');
  } finally {
    await w.close();
  }
});

test('web: a Host that is not this server (DNS rebinding), a large body and bad JSON are refused', async () => {
  const w = await web();
  try {
    const rebound = await request({ port: w.port, path: '/', headers: { host: `evil.example:${w.port}` } });
    assert.deepEqual([rebound.status, rebound.json()['reason']], [421, 'wrong_host']);
    const big = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: change, body: 'x'.repeat(65 * 1024) });
    assert.equal(big.status, 413);
    const bad = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: change, body: '{nope' });
    assert.deepEqual([bad.status, bad.json()['reason']], [400, 'bad_json']);
  } finally {
    await w.close();
  }
});

test('web: all on the tunnel\'s listener is from outside: a loopback Host or no tunnel address is refused, and pairing and a cookie count for nothing', async () => {
  let address: string | null = null;
  const w = await web({ publicHost: () => address });
  try {
    const code = await createPairing({ stateDir: w.stateDir, nowMs: NOW });
    const pair = (port: number, host: string) => request({ port, method: 'POST', path: '/api/pair', headers: { ...change, host }, body: JSON.stringify({ code }) });
    // nginx by default names the loopback as the host and adds no proxy header: here it is still from outside.
    for (const host of [`127.0.0.1:${w.tunnelPort}`, 'localhost', 'abc.trycloudflare.com']) {
      const r = await pair(w.tunnelPort, host);
      assert.deepEqual([r.status, r.json()['reason']], [421, 'wrong_host'], `no tunnel address yet: ${host}`);
    }
    address = 'abc.trycloudflare.com';
    for (const host of [`127.0.0.1:${w.tunnelPort}`, 'localhost', '[::1]']) assert.deepEqual((await pair(w.tunnelPort, host)).json()['reason'], 'wrong_host', host);
    const viaTunnel = await pair(w.tunnelPort, address);
    assert.deepEqual([viaTunnel.status, viaTunnel.json()['reason']], [403, 'local_only']);
    const page = await request({ port: w.tunnelPort, path: '/', headers: { host: address } });
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors https:\/\/web\.telegram\.org$/);
    const paired = await pair(w.port, `localhost:${w.port}`);
    assert.equal(paired.status, 200, 'the code was not spent through the tunnel');
    const cookie = String(paired.headers['set-cookie']).split(';')[0] ?? '';
    assert.equal((await request({ port: w.port, path: '/api/me', headers: { cookie } })).status, 200);
    const me = await request({ port: w.tunnelPort, path: '/api/me', headers: { cookie, host: address } });
    assert.deepEqual([me.status, me.json()['reason']], [401, 'not_signed_in'], 'a browser\'s cookie counts for nothing through the tunnel');
  } finally {
    await w.close();
  }
});

test('cameThroughTunnel: the tunnel\'s Host, or any header a proxy adds, marks a request as from outside', () => {
  assert.ok(cameThroughTunnel({ headers: { host: 'Abc.trycloudflare.com' }, publicHost: 'abc.trycloudflare.com' }));
  for (const h of ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-host']) assert.ok(cameThroughTunnel({ headers: { host: 'localhost:7433', [h]: '1.2.3.4' }, publicHost: null }), h);
  assert.ok(!cameThroughTunnel({ headers: { host: 'localhost:7433' }, publicHost: 'abc.trycloudflare.com' }));
});

test('web: through the tunnel the page is served, but pairing is refused and a paired cookie opens nothing', async () => {
  let host: string | null = 'abc.trycloudflare.com';
  const w = await web({ publicHost: () => host });
  try {
    const code = await createPairing({ stateDir: w.stateDir, nowMs: NOW });
    const outside = { host: 'abc.trycloudflare.com', 'cf-connecting-ip': '203.0.113.9' };
    assert.equal((await request({ port: w.port, path: '/', headers: outside })).status, 200);
    const pairOutside = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: { ...change, ...outside, origin: 'https://abc.trycloudflare.com' }, body: JSON.stringify({ code }) });
    assert.deepEqual([pairOutside.status, pairOutside.json()['reason']], [403, 'local_only']);
    // A proxy that names the loopback as the host is still outside.
    const proxied = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: { ...change, 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ code }) });
    assert.deepEqual([proxied.status, proxied.json()['reason']], [403, 'local_only']);
    const paired = await request({ port: w.port, method: 'POST', path: '/api/pair', headers: change, body: JSON.stringify({ code }) });
    const cookie = String(paired.headers['set-cookie']).split(';')[0] ?? '';
    assert.equal((await request({ port: w.port, path: '/api/me', headers: { cookie } })).status, 200);
    assert.equal((await request({ port: w.port, path: '/api/me', headers: { ...outside, cookie } })).status, 401);
    host = null;
    assert.equal((await request({ port: w.port, path: '/', headers: { host: 'abc.trycloudflare.com' } })).status, 421, 'an old tunnel address is no way in');
  } finally {
    await w.close();
  }
});

test('owner: the socket asks for the token of this serve; pairing and the Mini App are closed there; TCP takes no token', async () => {
  const stateDir = path.join(serverHome(), '.cchand');
  const prepared = await prepareOwner({ stateDir });
  assert.ok(prepared.ok);
  const owner = { socket: prepared.socket, token: prepared.token };
  const servers = await serveWeb({ stateDir, listen: '127.0.0.1', port: 0, routes: webRoutes({ home: stateDir, runner: none, claudeRunner: none, cli: { node: '/n', script: '/s' }, nowMs: () => NOW, log: () => undefined, pause: async () => undefined }), nowMs: () => NOW, owner });
  await publishOwner({ stateDir, owner: { ...owner, api: 1, version: 'test', pid: process.pid } });
  const port = (servers.page.address() as AddressInfo).port;
  const bearer = { authorization: `Bearer ${owner.token}` };
  try {
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(owner.socket).mode & 0o777, 0o600);
    const file = ownerFiles(stateDir).file;
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...owner, api: 1, version: 'test', pid: process.pid });

    const me = await request({ socketPath: owner.socket, path: '/api/me', headers: bearer });
    assert.deepEqual([me.status, me.json()['via'], (me.json()['device'] as Record<string, unknown>)['name']], [200, 'owner', 'owner']);
    assert.equal((await request({ socketPath: owner.socket, method: 'POST', path: '/api/stop', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'x' }) })).status, 404, 'a change needs no page header here');
    for (const headers of [{}, { authorization: `Bearer ${'A'.repeat(43)}` }, { authorization: owner.token }, { cookie: `cchand=${owner.token}` }]) {
      const r = await request({ socketPath: owner.socket, path: '/api/me', headers });
      assert.deepEqual([r.status, r.json()['reason']], [401, 'not_owner'], JSON.stringify(headers));
    }
    for (const p of ['/api/pair', '/api/miniapp/auth']) assert.equal((await request({ socketPath: owner.socket, method: 'POST', path: p, headers: bearer, body: '{}' })).status, 403, p);
    assert.equal((await request({ port, path: '/api/me', headers: bearer })).status, 401, 'the page asks for a paired cookie, the token is nothing there');

    const again = await prepareOwner({ stateDir });
    assert.ok(!again.ok, 'a second serve does not take the socket of one that runs');
  } finally {
    await withdrawOwner({ stateDir });
    await servers.close();
  }
  assert.ok(!fs.existsSync(ownerFiles(stateDir).file));
  assert.ok(!fs.existsSync(owner.socket));
});

test('owner: a socket left by a serve that died is taken over, with a new token', async () => {
  const stateDir = path.join(serverHome(), '.cchand');
  const first = await prepareOwner({ stateDir });
  assert.ok(first.ok);
  fs.writeFileSync(first.socket, '');
  const second = await prepareOwner({ stateDir });
  assert.ok(second.ok);
  assert.ok(!fs.existsSync(second.socket), 'the dead socket is gone');
  assert.notEqual(second.token, first.token);
});

test('cchand serve: owner.json names the socket while it runs, and both go when it stops', async () => {
  const home = serverHome();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
  delete env['CLAUDE_CONFIG_DIR'];
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'serve', '--port', String(port)], { env, stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const file = ownerFiles(path.join(home, '.cchand')).file;
  try {
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
    const owner = JSON.parse(fs.readFileSync(file, 'utf8')) as { socket: string; token: string; pid: number; api: number };
    assert.deepEqual([owner.pid, owner.api], [child.pid, 1]);
    const me = await request({ socketPath: owner.socket, path: '/api/me', headers: { authorization: `Bearer ${owner.token}` } });
    assert.equal(me.status, 200);
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.ok(!fs.existsSync(file));
    assert.ok(!fs.existsSync(owner.socket));
  } finally {
    child.kill('SIGKILL');
  }
});
