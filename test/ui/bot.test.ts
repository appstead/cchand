// The cards of the server's Telegram bot and of the Mini App's tunnel (`ui/lib/bot.js`), shared by the server's page
// and the plugin's: what they show for each state, and what they ask of the server.
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import test from 'node:test';
import * as assert from 'node:assert/strict';

GlobalRegistrator.register({ url: 'http://127.0.0.1:4000/' });

type Reply = { json: any };
interface Ctx {
  call: (method: string, route: string, body?: unknown) => Promise<Reply>;
  can: (key: string) => boolean;
  redraw: () => void;
  link: (url: string) => Node;
  phone: boolean;
}
interface Bot {
  NOTICES: [string, string][];
  telegramCard(ctx: Ctx, t: unknown): HTMLElement;
  tunnelCard(ctx: Ctx, t: unknown, wait?: number): HTMLElement;
}
const bot = (await import(new URL('../../../ui/lib/bot.js', import.meta.url).href)) as Bot;

const PAIRED = { name: 'Yurii', pairedAt: '2026-12-01T10:00:00.000Z' };
const RUNNING = { bot: { set: true, running: true, botId: '123', username: 'cchand_bot', problem: null } };

/** A server answering by `METHOD route`; what was asked, and how many redraws. */
function server(routes: Record<string, (body: any) => object> = {}, { can = (_key: string): boolean => true, phone = false } = {}) {
  const asked: { key: string; body: unknown }[] = [];
  let redraws = 0;
  const linked: string[] = [];
  const ctx: Ctx = {
    call: async (method, route, body) => {
      const key = `${method} ${route}`;
      asked.push({ key, body });
      const h = routes[key];
      return { json: h === undefined ? { ok: false, message: `no ${key}` } : h(body) };
    },
    can,
    redraw: () => void redraws++,
    link: (url) => (linked.push(url), document.createTextNode(`[${url}]`)),
    phone,
  };
  return { ctx, asked, linked, redraws: () => redraws };
}

const text = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const button = (scope: ParentNode, label: string): HTMLButtonElement | null => [...scope.querySelectorAll('button')].find((b) => text(b) === label) ?? null;
const submit = (form: HTMLFormElement | null | undefined) => form!.dispatchEvent(new Event('submit', { cancelable: true }));
async function until<T>(get: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never: ${what}`);
}
const shown = (node: HTMLElement): HTMLElement => (document.body.replaceChildren(node), node);

test('no bot yet: a token to save, sent once and cleared from the field; a refusal is shown', async () => {
  let refuse = true;
  const s = server({ 'POST telegram/token': () => (refuse ? { ok: false, message: 'that is not a bot token' } : { ok: true }) });
  const card = shown(bot.telegramCard(s.ctx, { bot: { set: false } }));
  assert.match(text(card), /No bot yet\./);
  assert.match(text(card), /cchand telegram token/);
  assert.equal(button(card, 'Remove'), null);
  const token = card.querySelector<HTMLInputElement>('input[type="password"]')!;
  token.value = '123:abc';
  submit(token.form);
  await until(() => text(card.querySelector('.error')) !== '', 'the refusal');
  assert.equal(text(card.querySelector('.error')), 'that is not a bot token');
  assert.equal(token.value, '', 'the token does not stay in the page');
  refuse = false;
  token.value = '123:def';
  submit(token.form);
  await until(() => s.redraws() === 1, 'the redraw');
  assert.deepEqual(s.asked.map((a) => a.body), [{ token: '123:abc' }, { token: '123:def' }]);
});

test('a bot not paired: pairing gives the code to send and the link, through the page own way of opening links', async () => {
  const s = server({ 'POST telegram/pair': () => ({ ok: true, code: 'K7Q2-PX9M', link: 'https://t.me/cchand_bot?start=K7Q2-PX9M' }) });
  const card = shown(bot.telegramCard(s.ctx, RUNNING));
  assert.match(text(card), /Bot @cchand_bot is running\./);
  assert.match(text(card), /Not paired with anyone yet/);
  assert.equal(card.querySelector('fieldset.notices'), null, 'no notices before pairing');
  assert.equal(button(card, 'Unpair'), null);
  button(card, 'Pair your Telegram')!.click();
  await until(() => /\/start K7Q2-PX9M/.test(text(card)), 'the code');
  assert.deepEqual(s.linked, ['https://t.me/cchand_bot?start=K7Q2-PX9M']);
});

test('a bot paired: whom it answers, the notices it sends (a refusal turns the box back), Unpair and Remove', async () => {
  const s = server({
    'POST telegram/notify': (b) => (b.notify.finished === true ? { ok: false, message: 'could not save' } : { ok: true }),
    'POST telegram/unpair': () => ({ ok: true }),
    'POST telegram/token/clear': () => ({ ok: true }),
  });
  const card = shown(bot.telegramCard(s.ctx, { ...RUNNING, paired: PAIRED, notify: { 'needs-answer': true, finished: false } }));
  assert.match(text(card), /Answers Yurii, paired/);
  assert.equal(button(card, 'Pair again')?.className, 'ghost');
  const boxes = [...card.querySelectorAll<HTMLInputElement>('fieldset.notices input')];
  assert.deepEqual(boxes.map((b) => b.dataset['notice']), bot.NOTICES.map(([k]) => k));
  assert.deepEqual(boxes.map((b) => b.checked).slice(0, 2), [true, false]);
  const needs = boxes[0]!;
  needs.checked = false;
  needs.dispatchEvent(new Event('change'));
  const finished = boxes[1]!;
  finished.checked = true;
  finished.dispatchEvent(new Event('change'));
  await until(() => text(card.querySelector('fieldset .error')) === 'could not save', 'the refusal');
  assert.equal(finished.checked, false, 'turned back');
  assert.deepEqual(s.asked.filter((a) => a.key === 'POST telegram/notify').map((a) => a.body), [{ notify: { 'needs-answer': false } }, { notify: { finished: true } }]);
  button(card, 'Unpair')!.click();
  button(card, 'Remove')!.click();
  await until(() => s.redraws() === 2, 'both redraws');
  assert.ok(s.asked.some((a) => a.key === 'POST telegram/unpair') && s.asked.some((a) => a.key === 'POST telegram/token/clear'));
});

test('a bot with a problem says it; in the Mini App the calls it may not make are not offered', () => {
  const s = server({}, { can: (k) => k === 'GET /api/telegram', phone: true });
  const card = shown(bot.telegramCard(s.ctx, { bot: { set: true, running: false, botId: '123', problem: 'the token was revoked' } }));
  assert.match(text(card), /Bot 123: the token was revoked/);
  assert.equal(card.querySelector('input[type="password"]'), null);
  assert.equal(button(card, 'Remove'), null);
  assert.doesNotMatch(text(card), /cchand telegram token/);
  const phone = shown(bot.telegramCard(s.ctx, { ...RUNNING, paired: PAIRED, notify: {} }));
  assert.equal(button(phone, 'Pair again'), null);
  assert.ok([...phone.querySelectorAll<HTMLInputElement>('fieldset.notices input')].every((b) => b.disabled));
});

const TUNNEL = (over: object = {}) => ({ ok: true, settings: { tunnel: null, server: { host: '', url: '', port: 8788 } }, state: { url: null, problem: null }, ...over });

test('the tunnel: off says how the page is reached; ssh shows its fields, and saving sends them trimmed', async () => {
  const s = server({ 'POST tunnel': () => ({ ok: true }) });
  const card = shown(bot.tunnelCard(s.ctx, TUNNEL()));
  const choice = card.querySelector('select')!;
  const fields = card.querySelector<HTMLElement>('.fields')!;
  assert.equal(choice.value, '');
  assert.match(text(card), /Off: the page is reached only over ssh -L or Tailscale/);
  assert.equal(fields.hidden, true);
  choice.value = 'ssh';
  choice.dispatchEvent(new Event('change'));
  assert.equal(fields.hidden, false);
  assert.match(text(card), /Only you read what passes/);
  card.querySelector<HTMLInputElement>('input[aria-label="ssh host"]')!.value = ' me@box ';
  card.querySelector<HTMLInputElement>('input[aria-label="Its https address"]')!.value = 'https://cchand.example.com ';
  card.querySelector<HTMLInputElement>('input[aria-label="Port on its loopback"]')!.value = '9000';
  submit(card.querySelector('form'));
  await until(() => s.redraws() === 1, 'the redraw');
  assert.deepEqual(s.asked[0], { key: 'POST tunnel', body: { tunnel: 'ssh', server: { host: 'me@box', url: 'https://cchand.example.com', port: 9000 } } });
});

test('the tunnel: a refusal is shown; Off is sent as null', async () => {
  const s = server({ 'POST tunnel': (b) => (b.tunnel === null ? { ok: true } : { ok: false, message: 'cloudflared is not installed' }) });
  const card = shown(bot.tunnelCard(s.ctx, TUNNEL({ settings: { tunnel: 'cloudflared', server: { host: '', url: '', port: 8788 } }, state: { url: 'https://a.trycloudflare.com', problem: null } })));
  assert.match(text(card), /Address: https:\/\/a\.trycloudflare\.com/);
  submit(card.querySelector('form'));
  await until(() => text(card.querySelector('.error')) !== '', 'the refusal');
  assert.equal(text(card.querySelector('.error')), 'cloudflared is not installed');
  card.querySelector('select')!.value = '';
  submit(card.querySelector('form'));
  await until(() => s.redraws() === 1, 'the redraw');
  assert.equal((s.asked[1]?.body as { tunnel: unknown }).tunnel, null);
});

test('a tunnel starting: the card follows it until it has its address, and stops once it is taken away', async () => {
  let reads = 0;
  const s = server({ 'GET tunnel': () => (++reads < 3 ? TUNNEL({ settings: { tunnel: 'ngrok', server: { host: '', url: '', port: 8788 } } }) : TUNNEL({ settings: { tunnel: 'ngrok', server: { host: '', url: '', port: 8788 } }, state: { url: 'https://x.ngrok.app', problem: null } })) });
  const card = shown(bot.tunnelCard(s.ctx, TUNNEL({ settings: { tunnel: 'ngrok', server: { host: '', url: '', port: 8788 } } }), 0));
  assert.match(text(card), /Starting…/);
  await until(() => /Address: https:\/\/x\.ngrok\.app/.test(text(card)), 'the address');
  assert.equal(reads, 3);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, 3, 'no more reads once it has the address');

  let later = 0;
  const gone = server({ 'GET tunnel': () => (later++, TUNNEL({ settings: { tunnel: 'ngrok', server: { host: '', url: '', port: 8788 } } })) });
  const removed = bot.tunnelCard(gone.ctx, TUNNEL({ settings: { tunnel: 'ngrok', server: { host: '', url: '', port: 8788 } } }), 0);
  document.body.replaceChildren();
  assert.ok(!removed.isConnected);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(later, 0, 'a card not shown does not ask');
});
