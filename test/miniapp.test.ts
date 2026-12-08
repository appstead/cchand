// The Mini App's sign-in: Telegram's signature checked, one sign-in per launch, only the paired person, and through the
// tunnel only the calls the phone may make.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { newTelegramCode, claim, writeTelegramPairing } from '../src/telegram-pairing.js';
import { setBotToken } from '../src/telegram-token.js';
import { PHONE_ROUTES, serveWeb, SESSION_HEADER, type Routes } from '../src/web.js';
import { checkInitData, LAUNCH_MAX_AGE_S, MiniAppSessions, SESSION_IDLE_MS, signInitData } from '../src/web-miniapp.js';
import { BOT_ID } from './fake-telegram.js';
import { tmp } from './helpers.js';

const TOKEN = `${BOT_ID}:AAH3xY_zq-9LmNoPqRsTuVwXyZ0123456789`;
const NOW = Date.UTC(2026, 11, 7, 12);
const OWNER = 501;

/** `initData` as Telegram would sign it for this bot. */
function initData({ userId = OWNER, authDate = NOW / 1000, botToken = TOKEN, extra = {} }: { userId?: number; authDate?: number; botToken?: string; extra?: Record<string, string> } = {}): string {
  const fields = new Map<string, string>([['auth_date', String(authDate)], ['query_id', 'AAH'], ['user', JSON.stringify({ id: userId, first_name: 'Owner' })], ...Object.entries(extra)]);
  fields.set('hash', signInitData({ fields, botToken }));
  return new URLSearchParams([...fields]).toString();
}

test('checkInitData: a fresh signature of this bot names the person; anything changed or old does not', () => {
  const good = initData();
  assert.equal(checkInitData({ initData: good, botToken: TOKEN, nowMs: NOW })?.userId, OWNER);
  assert.equal(checkInitData({ initData: good.replace(`%22id%22%3A${OWNER}`, '%22id%22%3A502'), botToken: TOKEN, nowMs: NOW }), null, 'another user');
  assert.equal(checkInitData({ initData: initData({ botToken: `${BOT_ID}:BBH3xY_zq-9LmNoPqRsTuVwXyZ0123456789` }), botToken: TOKEN, nowMs: NOW }), null, "another bot's");
  assert.equal(checkInitData({ initData: good, botToken: TOKEN, nowMs: NOW + LAUNCH_MAX_AGE_S * 1000 + 1 }), null, 'too old');
  assert.equal(checkInitData({ initData: initData({ authDate: NOW / 1000 + 120 }), botToken: TOKEN, nowMs: NOW }), null, 'from the future');
  assert.equal(checkInitData({ initData: `${good}&user=x`, botToken: TOKEN, nowMs: NOW }), null, 'a field twice');
  for (const bad of ['', 'hash=00', 'x'.repeat(9000)]) assert.equal(checkInitData({ initData: bad, botToken: TOKEN, nowMs: NOW }), null);
});

async function paired(stateDir: string): Promise<void> {
  await setBotToken({ stateDir, token: TOKEN });
  const { code, state } = newTelegramCode({ botId: BOT_ID, nowMs: NOW });
  await writeTelegramPairing({ stateDir, state: claim({ state, botId: BOT_ID, code, from: { userId: OWNER, chatId: OWNER, name: 'Owner' }, nowMs: NOW }).state });
}

test('MiniAppSessions: the paired person signs in once per launch; the session ends with the pairing or when idle', async () => {
  const stateDir = tmp('miniapp');
  let now = NOW;
  const logs: string[] = [];
  const sessions = new MiniAppSessions({ stateDir, nowMs: () => now, log: (l) => void logs.push(l) });
  assert.deepEqual(await sessions.signIn(initData()), { ok: false, reason: 'no_bot', message: 'cchand has no Telegram bot now' });
  await paired(stateDir);
  const stranger = await sessions.signIn(initData({ userId: 666 }));
  assert.equal(!stranger.ok && stranger.reason, 'not_paired');
  assert.match(logs[0] ?? '', /user 666/);
  const launch = initData();
  const r = await sessions.signIn(launch);
  assert.ok(r.ok);
  const again = await sessions.signIn(launch);
  assert.equal(!again.ok && again.reason, 'used_launch');
  assert.equal((await sessions.device(r.token))?.name, 'Owner');
  assert.equal(await sessions.device('A'.repeat(43)), null);
  now += SESSION_IDLE_MS + 1;
  assert.equal(await sessions.device(r.token), null, 'idle too long');
  now = NOW;
  const s = await sessions.signIn(initData({ extra: { start_param: 'x' } }));
  assert.ok(s.ok);
  await writeTelegramPairing({ stateDir, state: { paired: null, pending: null } });
  assert.equal(await sessions.device(s.token), null, 'unpaired');
});

function request({ port, method = 'GET', path, headers = {}, body }: { port: number; method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {} });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('web: through the tunnel the Mini App signs in and gets the phone\'s calls only; the page may be framed by Telegram only', async () => {
  const stateDir = tmp('miniapp-web');
  await paired(stateDir);
  const routes: Routes = {
    'GET /api/me': async ({ device, via }) => ({ status: 200, body: { ok: true, via, name: device.name } }),
    'GET /api/tunnel': async () => ({ status: 200, body: { ok: true } }),
  };
  const miniApp = new MiniAppSessions({ stateDir, nowMs: () => NOW, log: () => undefined });
  const servers = await serveWeb({ stateDir, listen: '127.0.0.1', port: 0, routes, nowMs: () => NOW, publicHost: () => 'abc.trycloudflare.com', miniApp });
  // The tunnel's listener needs no proxy header to count as outside; the page's is where a browser comes.
  const port = (servers.tunnel.address() as AddressInfo).port;
  const page = (servers.page.address() as AddressInfo).port;
  const outside = { host: 'abc.trycloudflare.com' };
  const change = { 'x-cchand': '1', 'content-type': 'application/json', origin: 'https://abc.trycloudflare.com' };
  try {
    assert.match(String((await request({ port, path: '/', headers: outside })).headers['content-security-policy']), /frame-ancestors https:\/\/web\.telegram\.org$/);
    assert.match(String((await request({ port: page, path: '/' })).headers['content-security-policy']), /frame-ancestors 'none'$/);
    assert.equal((await request({ port, path: '/api/me', headers: outside })).json['reason'], 'not_signed_in');
    const refused = await request({ port, method: 'POST', path: '/api/miniapp/auth', headers: { ...outside, ...change }, body: JSON.stringify({ initData: initData({ userId: 666 }) }) });
    assert.deepEqual([refused.status, refused.json['reason']], [403, 'not_paired']);
    const signed = await request({ port, method: 'POST', path: '/api/miniapp/auth', headers: { ...outside, ...change }, body: JSON.stringify({ initData: initData() }) });
    assert.equal(signed.status, 200);
    assert.deepEqual(signed.json['routes'], [...PHONE_ROUTES]);
    const session = { ...outside, [SESSION_HEADER]: String(signed.json['token']) };
    assert.deepEqual((await request({ port, path: '/api/me', headers: session })).json, { ok: true, via: 'telegram', name: 'Owner' });
    const tunnel = await request({ port, path: '/api/tunnel', headers: session });
    assert.deepEqual([tunnel.status, tunnel.json['reason']], [403, 'not_on_phone']);
    for (const key of ['POST /api/telegram/token', 'POST /api/telegram/token/clear', 'POST /api/telegram/pair', 'GET /api/tunnel', 'POST /api/tunnel']) assert.ok(!PHONE_ROUTES.has(key), key);
    const local = await request({ port: page, method: 'POST', path: '/api/miniapp/auth', headers: { 'x-cchand': '1', 'content-type': 'application/json' }, body: JSON.stringify({ initData: initData() }) });
    assert.equal(local.status, 404, 'not off the tunnel');
    assert.equal((await request({ port: page, path: '/api/me', headers: { [SESSION_HEADER]: String(signed.json['token']) } })).json['reason'], 'not_paired', 'off the tunnel only a cookie counts');
  } finally {
    await servers.close();
  }
});
