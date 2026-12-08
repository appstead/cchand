// The Telegram bot's token on the server: stored 0600, never shown again, never taken from the command line.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { telegram, type Io } from '../src/commands.js';
import { botStatus, clearBotToken, ENV_FILE, setBotToken } from '../src/telegram-token.js';
import { BotControl, telegramRoutes } from '../src/web-telegram.js';
import { FakeTelegram } from './fake-telegram.js';
import type { Device } from '../src/web-auth.js';
import { tmp } from './helpers.js';

const TOKEN = '7012345678:AAH3xY_zq-9LmNoPqRsTuVwXyZ0123456789';
const OTHER = '7099999999:BBH3xY_zq-9LmNoPqRsTuVwXyZ0123456789';

test('setBotToken: stored in a 0600 file beside the other lines, in place of the one before; only the bot id is read back', async () => {
  const stateDir = tmp('tg');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, ENV_FILE), 'OTHER_SETTING=1\n');
  assert.deepEqual(await setBotToken({ stateDir, token: ` ${OTHER}\n` }), { ok: true, botId: '7099999999' });
  assert.deepEqual(await setBotToken({ stateDir, token: TOKEN }), { ok: true, botId: '7012345678' });
  const file = path.join(stateDir, ENV_FILE);
  assert.equal(fs.readFileSync(file, 'utf8'), `OTHER_SETTING=1\nCCHAND_TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await botStatus(stateDir), { set: true, botId: '7012345678' });
  await clearBotToken(stateDir);
  assert.equal(fs.readFileSync(file, 'utf8'), 'OTHER_SETTING=1\n');
  assert.deepEqual(await botStatus(stateDir), { set: false });
});

test('setBotToken: what is not a bot token is refused and nothing is written', async () => {
  const stateDir = tmp('tg');
  for (const token of ['', 'abc', '123:short', `${TOKEN}\nEVIL=1`, `${TOKEN} x`, 'x7012345678:AAH3xY_zq-9LmNoPqRsTuVwXyZ0123456789']) {
    const r = await setBotToken({ stateDir, token });
    assert.deepEqual([r.ok, !r.ok && r.reason], [false, 'bad_token'], JSON.stringify(token));
  }
  assert.ok(!fs.existsSync(path.join(stateDir, ENV_FILE)));
});

function fakeIo({ home, typed }: { home: string; typed: string | null }): Io & { said: string[] } {
  const said: string[] = [];
  return { said, out: (t) => said.push(t), err: (t) => said.push(t), cwd: home, env: {}, home, cli: { node: '/n', script: '/s' }, readSecret: async () => typed };
}

test('cchand telegram: the token is read, not taken as an argument; status and --clear say only the bot id', async () => {
  const home = tmp('tg-home');
  const io = fakeIo({ home, typed: TOKEN });
  assert.equal(await telegram(['token', TOKEN], io), 2, 'a token on the command line is refused');
  assert.equal(await telegram(['token'], io), 0);
  assert.equal(await telegram([], io), 0);
  assert.equal(await telegram(['token', '--clear'], io), 0);
  assert.ok(io.said.every((line) => !line.includes(TOKEN.split(':')[1] ?? 'x')), 'the secret part is never printed');
  assert.deepEqual(await botStatus(path.join(home, '.cchand')), { set: false });
  assert.equal(await telegram(['token'], fakeIo({ home, typed: null })), 1);
});

test('cchand telegram token reads the token from piped input', () => {
  const home = tmp('tg-home');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'telegram', 'token'], { encoding: 'utf8', input: `${TOKEN}\n`, env: { ...process.env, HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /bot 7012345678/);
  assert.ok(fs.readFileSync(path.join(home, '.cchand', ENV_FILE), 'utf8').includes(TOKEN));
});

test('the page stores and removes the token, and never gets it back; storing one starts its bot', async () => {
  const home = tmp('tg-home');
  const stateDir = path.join(home, '.cchand');
  const tokens: string[] = [];
  const control = new BotControl({ stateDir, nowMs: () => 0, log: () => undefined, api: (t) => (tokens.push(t), new FakeTelegram()), sleep: async () => undefined });
  const routes = telegramRoutes({ stateDir, control, nowMs: () => 0 });
  const device: Device = { id: 'd', sha256: '0'.repeat(64), name: 't', pairedAt: '' };
  const call = async (key: string, body: unknown = null) => {
    const route = routes[key];
    assert.ok(route);
    return route({ method: 'POST', path: '', query: new URLSearchParams(), body, device, via: 'browser' });
  };
  assert.equal((await call('POST /api/telegram/token', { token: 'nope' })).status, 400);
  const stored = await call('POST /api/telegram/token', { token: TOKEN });
  assert.deepEqual(tokens, [TOKEN]);
  const status = await call('GET /api/telegram');
  const bot = (stored.body as { bot: Record<string, unknown> }).bot;
  assert.deepEqual([bot['set'], bot['botId'], bot['running'], bot['problem']], [true, '7012345678', true, null]);
  assert.ok(!JSON.stringify(status.body).includes(TOKEN.split(':')[1] ?? 'x'));
  const cleared = await call('POST /api/telegram/token/clear');
  assert.deepEqual((cleared.body as { bot: unknown }).bot, { set: false, running: false, username: null, problem: null });
});
