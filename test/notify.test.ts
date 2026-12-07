// What the bot tells: each new event once, in order, if its kind is on; nothing from before `serve` started.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { appendEvent, eventsFile, eventsSince, type SessionEvent } from '../src/events.js';
import { Notifier, noticeOf, type Notice } from '../src/notify.js';
import { releaseCommand, type Io } from '../src/commands.js';
import { DEFAULT_NOTIFY, readServeSettings, type NoticeKind } from '../src/serve-settings.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { TelegramBot } from '../src/telegram-bot.js';
import { claim, newTelegramCode, writeTelegramPairing } from '../src/telegram-pairing.js';
import { setBotToken } from '../src/telegram-token.js';
import { BotControl, telegramRoutes } from '../src/web-telegram.js';
import type { ApiRequest } from '../src/web.js';
import { BOT_ID, FakeTelegram } from './fake-telegram.js';
import { tmp } from './helpers.js';

const A = parseSessionId('11111111-1111-4111-8111-111111111111') as SessionId;
const B = parseSessionId('22222222-2222-4222-8222-222222222222') as SessionId;
const at = '2026-12-07T12:00:00.000Z';
const ev = (session: SessionId, kind: SessionEvent['kind'], extra: Partial<SessionEvent> = {}): SessionEvent => ({ at, session, kind, ...extra });

test('eventsSince: what came after the offset, whole lines only; a replaced file is read from its start', async () => {
  const stateDir = tmp('events');
  assert.deepEqual(await eventsSince({ stateDir, offset: 0 }), { events: [], offset: 0 });
  await appendEvent({ stateDir, event: ev(A, 'handed', { project: 'shop' }) });
  const first = await eventsSince({ stateDir, offset: 0 });
  assert.deepEqual(first.events, [ev(A, 'handed', { project: 'shop' })]);
  fs.appendFileSync(eventsFile(stateDir), `${JSON.stringify(ev(B, 'stopped'))}\n{"at":"${at}","session":"${A}","kind":"needs-`);
  const second = await eventsSince({ stateDir, offset: first.offset });
  assert.deepEqual(second.events, [ev(B, 'stopped')], 'the line still being written waits');
  fs.appendFileSync(eventsFile(stateDir), 'answer","project":"../x"}\n{"kind":"rm -rf"}\n');
  assert.deepEqual((await eventsSince({ stateDir, offset: second.offset })).events, [ev(A, 'needs-answer')], 'a bad project name is dropped, an unknown kind skipped');
  fs.writeFileSync(eventsFile(stateDir), `${JSON.stringify(ev(B, 'returned'))}\n`);
  assert.deepEqual((await eventsSince({ stateDir, offset: second.offset })).events, [ev(B, 'returned')]);
});

test('noticeOf: the project names the session, its short id when there is none', () => {
  assert.equal(noticeOf({ event: ev(A, 'needs-answer', { message: 'Allow Bash?' }), project: 'shop' }).text, '❓ Needs your answer · shop\nAllow Bash?');
  assert.equal(noticeOf({ event: ev(A, 'stopped'), project: null }).text, '✅ Claude finished · session 11111111');
  assert.deepEqual(noticeOf({ event: ev(A, 'returned', { project: 'shop' }), project: 'other' }), { kind: 'moved', text: '⬅️ Back on the laptop · shop' });
});

function notifier(stateDir: string, off: NoticeKind[] = []) {
  const sent: Notice[] = [];
  const logs: string[] = [];
  let failNext = false;
  const n = new Notifier({
    stateDir,
    projectOf: async (id) => (id === A ? 'shop' : null),
    enabled: async (kind) => !off.includes(kind),
    send: async (notice) => {
      if (failNext) {
        failNext = false;
        throw new Error('Telegram is not reachable');
      }
      sent.push(notice);
    },
    log: (l) => void logs.push(l),
    pollMs: 60_000,
  });
  return { n, sent, logs, failOnce: () => void (failNext = true) };
}

test('Notifier: only what came after it started, in order, each kind as Settings say', async () => {
  const stateDir = tmp('notify');
  await appendEvent({ stateDir, event: ev(A, 'stopped') });
  const { n, sent } = notifier(stateDir, ['moved']);
  await n.start();
  await n.poll();
  assert.equal(sent.length, 0, 'nothing from before');
  await appendEvent({ stateDir, event: ev(A, 'needs-answer', { message: 'Allow Bash?' }) });
  await appendEvent({ stateDir, event: ev(B, 'handed') });
  await appendEvent({ stateDir, event: ev(B, 'stopped') });
  await n.poll();
  assert.deepEqual(sent.map((x) => x.text), ['❓ Needs your answer · shop\nAllow Bash?', '✅ Claude finished · session 22222222']);
  await n.poll();
  assert.equal(sent.length, 2, 'each told once');
  n.stop();
});

test('Notifier: Claude Code\'s "waiting for your input" after a told end is not told again; a send that fails is logged', async () => {
  const stateDir = tmp('notify');
  const { n, sent, logs, failOnce } = notifier(stateDir);
  await n.start();
  await appendEvent({ stateDir, event: ev(A, 'stopped') });
  await appendEvent({ stateDir, event: ev(A, 'needs-answer', { message: 'Claude is waiting for your input' }) });
  await appendEvent({ stateDir, event: ev(A, 'needs-answer', { message: 'Claude needs your permission to use Bash' }) });
  await n.poll();
  assert.deepEqual(sent.map((x) => x.kind), ['finished', 'needs-answer']);
  failOnce();
  await appendEvent({ stateDir, event: ev(B, 'needs-answer') });
  await appendEvent({ stateDir, event: ev(B, 'conflict') });
  await n.poll();
  assert.deepEqual(sent.map((x) => x.kind), ['finished', 'needs-answer', 'moved']);
  assert.match(logs[0] ?? '', /telling needs-answer of 2222.*not reachable/);
  n.stop();
});

const TOKEN = `${BOT_ID}:AAH3xY_zq-9LmNoPqRsTuVwXyZ0123456789`;

async function pairedBot(stateDir: string) {
  const { code, state } = newTelegramCode({ botId: BOT_ID, nowMs: 0 });
  await writeTelegramPairing({ stateDir, state: claim({ state, botId: BOT_ID, code, from: { userId: 501, chatId: 501, name: 'Owner' }, nowMs: 0 }).state });
}

test('bot.notify: to the paired chat, with an Open button to the session while the Mini App is reachable', async () => {
  const stateDir = tmp('notify-bot');
  const api = new FakeTelegram();
  const bot = new TelegramBot({ api, botId: BOT_ID, stateDir, nowMs: () => 0, sleep: async () => undefined, log: () => undefined });
  await bot.notify({ text: 'x' });
  assert.equal(api.sent('sendMessage').length, 0, 'no one paired, nothing sent');
  await pairedBot(stateDir);
  await bot.notify({ text: 'no app' });
  bot.setApp('https://a-b.trycloudflare.com');
  await bot.idle;
  await bot.notify({ text: '❓', session: A });
  assert.deepEqual(api.sent('sendMessage'), [
    { chat_id: 501, text: 'no app' },
    { chat_id: 501, text: '❓', reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url: `https://a-b.trycloudflare.com/?session=${A}` } }]] } },
  ]);
});

const req = (body: unknown = null): ApiRequest => ({ method: 'POST', path: '', query: new URLSearchParams(), body, device: { id: 'd', sha256: 'x', name: 'n', pairedAt: '' }, via: 'browser' });

test('POST /api/telegram/notify: a toggle is saved beside the other settings; what is not one is refused', async () => {
  const stateDir = tmp('notify-routes');
  await setBotToken({ stateDir, token: TOKEN });
  const control = new BotControl({ stateDir, nowMs: () => 0, log: () => undefined, api: () => new FakeTelegram(), sleep: async () => undefined });
  const routes = telegramRoutes({ stateDir, control, nowMs: () => 0 });
  assert.equal((await routes['POST /api/telegram/notify']?.(req({ notify: 'all' })))?.status, 400);
  const r = await routes['POST /api/telegram/notify']?.(req({ notify: { laptop: true, finished: false, evil: true } }));
  assert.deepEqual((r?.body as { notify: unknown }).notify, { ...DEFAULT_NOTIFY, laptop: true, finished: false });
  const saved = await readServeSettings(stateDir);
  assert.deepEqual([saved.notify, saved.tunnel], [{ ...DEFAULT_NOTIFY, laptop: true, finished: false }, null]);
});

test('cchand release --done, the end of a pull from the laptop, is told as back on the laptop', async () => {
  const home = tmp('notify-cli');
  const said: string[] = [];
  const io: Io = { out: (t) => void said.push(t), err: (t) => void said.push(t), cwd: home, env: {}, home, cli: { node: '/n', script: '/s' }, readSecret: async () => null };
  assert.equal(await releaseCommand([A, '--done'], io), 0, said.join(''));
  const { events } = await eventsSince({ stateDir: `${home}/.cchand`, offset: 0 });
  assert.deepEqual(events.map((e) => [e.session, e.kind]), [[A, 'returned']]);
});
