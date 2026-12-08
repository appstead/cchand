// The bot: one person paired by a code, silence for everyone else, the menu button at the tunnel's address, and the
// Bot API client that keeps the token out of every error.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { httpTelegram, parseUpdate, TelegramError } from '../src/telegram-api.js';
import { TelegramBot } from '../src/telegram-bot.js';
import { claim, newTelegramCode, readTelegramPairing, TELEGRAM_CODE_TRIES, TELEGRAM_CODE_TTL_MS, TELEGRAM_FILE, writeTelegramPairing } from '../src/telegram-pairing.js';
import { BotControl, telegramRoutes } from '../src/web-telegram.js';
import { setBotToken } from '../src/telegram-token.js';
import type { ApiRequest } from '../src/web.js';
import { BOT_ID, FakeTelegram, until } from './fake-telegram.js';
import { tmp } from './helpers.js';

const TOKEN = `${BOT_ID}:AAH3xY_zq-9LmNoPqRsTuVwXyZ0123456789`;
const NOW = Date.UTC(2026, 11, 7, 12);
const OWNER = 501;
const STRANGER = 666;
const from = { userId: OWNER, chatId: OWNER, name: 'Owner' };

test('claim: the right code in time pairs; wrong ones count until the code ends; a late one is gone', () => {
  const { code, state } = newTelegramCode({ botId: BOT_ID, nowMs: NOW });
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(state).includes(code), 'only its hash is kept');
  const wrong = code === '000000' ? '000001' : '000000';
  assert.equal(claim({ state, botId: BOT_ID + 1, code, from, nowMs: NOW }).paired, false, "another bot's code");
  assert.equal(claim({ state, botId: BOT_ID, code, from, nowMs: NOW + TELEGRAM_CODE_TTL_MS }).state.pending, null);
  let s = state;
  for (let i = 0; i < TELEGRAM_CODE_TRIES - 1; i++) s = claim({ state: s, botId: BOT_ID, code: wrong, from, nowMs: NOW }).state;
  assert.ok(claim({ state: s, botId: BOT_ID, code, from, nowMs: NOW }).paired, 'still pairs after fewer wrong tries than the limit');
  s = claim({ state: s, botId: BOT_ID, code: wrong, from, nowMs: NOW }).state;
  assert.equal(s.pending, null);
  const paired = claim({ state, botId: BOT_ID, code, from, nowMs: NOW });
  assert.deepEqual(paired.state.paired, { botId: BOT_ID, ...from, pairedAt: new Date(NOW).toISOString() });
  const { state: again } = newTelegramCode({ botId: BOT_ID, nowMs: NOW });
  assert.equal(claim({ state: { ...again, paired: paired.state.paired }, botId: BOT_ID, code, from: { ...from, userId: STRANGER }, nowMs: NOW }).paired, false, 'no one pairs over the paired person');
});

test('the pairing file is 0600; one that does not parse is no pairing', async () => {
  const stateDir = tmp('tg-pair');
  await writeTelegramPairing({ stateDir, state: newTelegramCode({ botId: BOT_ID, nowMs: NOW }).state });
  assert.equal(fs.statSync(path.join(stateDir, TELEGRAM_FILE)).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(stateDir, TELEGRAM_FILE), '{"paired":{"botId":"x"}');
  assert.deepEqual(await readTelegramPairing(stateDir), { paired: null, pending: null });
});

test('parseUpdate: only a person\'s text in a private chat is a message', () => {
  const m = (over: Record<string, unknown>) => parseUpdate({ update_id: 1, message: { text: 'hi', chat: { id: 5, type: 'private' }, from: { id: 5, first_name: 'A' }, ...over } });
  assert.deepEqual(m({}), { updateId: 1, kind: 'message', userId: 5, chatId: 5, name: 'A', text: 'hi' });
  assert.equal(m({ chat: { id: -1, type: 'group' } })?.kind, 'other');
  assert.equal(m({ from: { id: 5, is_bot: true } })?.kind, 'other');
  assert.equal(m({ text: undefined, sticker: {} })?.kind, 'other');
  assert.equal(parseUpdate({ message: {} }), null);
});

function bot(stateDir: string, api = new FakeTelegram()) {
  const logs: string[] = [];
  const b = new TelegramBot({ api, botId: BOT_ID, stateDir, nowMs: () => NOW, sleep: async () => undefined, log: (l) => void logs.push(l) });
  return { api, b, logs, done: b.run() };
}

const texts = (api: FakeTelegram): string[] => api.sent('sendMessage').map((p) => String(p['text']));

test('bot: a stranger hears nothing; the right /start code pairs and sets the menu button to the Mini App', async () => {
  const stateDir = tmp('tg-bot');
  const { code, state } = newTelegramCode({ botId: BOT_ID, nowMs: NOW });
  await writeTelegramPairing({ stateDir, state });
  const { api, b, done } = bot(stateDir);
  b.setApp('https://quiet-river.trycloudflare.com');
  api.message({ userId: STRANGER, text: 'hello' });
  api.message({ userId: STRANGER, text: `/start ${code}`, chat: 'group' });
  api.message({ userId: STRANGER, text: '/start 12' });
  api.message({ userId: OWNER, text: `/start ${code}` });
  await until(() => texts(api).length === 2);
  await b.idle;
  assert.match(texts(api)[0] ?? '', /wrong or expired/);
  assert.equal(api.sent('sendMessage')[0]?.['chat_id'], STRANGER);
  assert.match(texts(api)[1] ?? '', /^Paired with cchand/);
  assert.deepEqual((await readTelegramPairing(stateDir)).paired?.userId, OWNER);
  assert.deepEqual(api.sent('setChatMenuButton').at(-1), { chat_id: OWNER, menu_button: { type: 'web_app', text: 'cchand', web_app: { url: 'https://quiet-river.trycloudflare.com' } } });
  api.message({ userId: STRANGER, text: `/start ${code}` });
  api.message({ userId: STRANGER, text: '/open' });
  api.message({ userId: OWNER, text: '/open' });
  await until(() => texts(api).length === 3);
  assert.deepEqual(api.sent('sendMessage')[2], { chat_id: OWNER, text: 'cchand, on your phone:', reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: 'https://quiet-river.trycloudflare.com' } }]] } });
  b.setApp(null);
  await b.idle;
  assert.deepEqual(api.sent('setChatMenuButton').at(-1), { chat_id: OWNER, menu_button: { type: 'default' } });
  b.stop();
  assert.equal(await done, 'stopped');
});

test('bot: another poller of the same bot (409) or a token Telegram does not know (401) ends it', async () => {
  for (const [code, end] of [
    [409, 'conflict'],
    [401, 'rejected'],
  ] as const) {
    const api = new FakeTelegram();
    api.fail.set('getUpdates', FakeTelegram.error(code));
    assert.equal(await bot(tmp('tg-bot'), api).done, end);
  }
});

test('bot: a network failure or 429 is waited out, said once, and polling goes on', async () => {
  const api = new FakeTelegram();
  api.fail.set('getUpdates', new Error('Telegram is not reachable (ENOTFOUND)'));
  const { b, logs, done } = bot(tmp('tg-bot'), api);
  await until(() => api.sent('getUpdates').length >= 2);
  assert.deepEqual(logs, ['cchand telegram: Telegram is not reachable (ENOTFOUND); trying again']);
  b.stop();
  assert.equal(await done, 'stopped');
});

test('httpTelegram: the result, Telegram\'s refusal with its code, and no token in any error', async () => {
  const answers: [number, unknown][] = [
    [200, { ok: true, result: [1] }],
    [429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }],
    [502, 'not json'],
  ];
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const api = httpTelegram({ token: TOKEN, fetchFn });
  assert.deepEqual(await api.call('getUpdates', { timeout: 1 }), [1]);
  assert.equal(urls[0], `https://api.telegram.org/bot${TOKEN}/getUpdates`);
  const limited = await api.call('getMe', {}).catch((e: unknown) => e);
  assert.ok(limited instanceof TelegramError && limited.code === 429 && limited.retryAfter === 7);
  const broken = await api.call('getMe', {}).catch((e: unknown) => e);
  assert.ok(broken instanceof TelegramError && broken.code === 502);
  const down = httpTelegram({ token: TOKEN, fetchFn: (async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))) as unknown as typeof fetch });
  const e = (await down.call('getMe', {}).catch((x: unknown) => x)) as Error;
  assert.equal(e.message, 'Telegram is not reachable (ENOTFOUND)');
  for (const err of [limited, broken, e]) assert.ok(!(err as Error).message.includes(TOKEN.split(':')[1] ?? 'x'));
});

const req = (body: unknown = null): ApiRequest => ({ method: 'POST', path: '', query: new URLSearchParams(), body, device: { id: 'd', sha256: 'x', name: 'n', pairedAt: '' }, via: 'browser' });

test('POST /api/telegram/pair: a code and its t.me link for the running bot; none without one', async () => {
  const stateDir = tmp('tg-routes');
  const api = new FakeTelegram();
  const control = new BotControl({ stateDir, nowMs: () => NOW, log: () => undefined, api: () => api, sleep: async () => undefined });
  const routes = telegramRoutes({ stateDir, control, nowMs: () => NOW });
  assert.equal((await routes['POST /api/telegram/pair']?.(req()))?.status, 409);
  await setBotToken({ stateDir, token: TOKEN });
  await control.restart();
  await until(() => control.state().username !== null);
  const r = await routes['POST /api/telegram/pair']?.(req());
  const body = r?.body as { code: string; link: string };
  assert.match(body.code, /^\d{6}$/);
  assert.equal(body.link, `https://t.me/cchand_test_bot?start=${body.code}`);
  const status = (await routes['GET /api/telegram']?.(req()))?.body as { pending: unknown; paired: unknown };
  assert.deepEqual([status.pending, status.paired], [{ expiresAt: new Date(NOW + TELEGRAM_CODE_TTL_MS).toISOString() }, null]);
  api.message({ userId: OWNER, text: `/start ${body.code}` });
  await until(() => api.sent('sendMessage').length === 1);
  await until(() => api.sent('setChatMenuButton').length === 1);
  const after = (await routes['GET /api/telegram']?.(req()))?.body as { paired: { name: string } | null; pending: unknown };
  assert.deepEqual([after.paired?.name, after.pending], ['User501', null]);
  const unpaired = (await routes['POST /api/telegram/unpair']?.(req()))?.body as { paired: unknown };
  assert.equal(unpaired.paired, null);
  control.stop();
});

test('BotControl: a bot Telegram turns away is not running, and Settings say why', async () => {
  const stateDir = tmp('tg-routes');
  await setBotToken({ stateDir, token: TOKEN });
  const api = new FakeTelegram();
  api.fail.set('getMe', FakeTelegram.error(401));
  const control = new BotControl({ stateDir, nowMs: () => NOW, log: () => undefined, api: () => api, sleep: async () => undefined });
  await control.restart();
  await until(() => !control.state().running);
  assert.match(control.state().problem ?? '', /does not know this token/);
});
