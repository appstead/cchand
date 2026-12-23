// The plugin's page in a DOM of its own (happy-dom), against a fake of this laptop's cchand: what each page shows,
// and what it asks of cchand when the user acts.
import { readFile } from 'node:fs/promises';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import test from 'node:test';
import * as assert from 'node:assert/strict';

GlobalRegistrator.register({ url: 'http://127.0.0.1:4000/?token=t0ken-abcdefghijklmnop&embed=1&page=sessions' });

type Reply = { status: number; json: any };
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;
interface Console {
  startConsole(args: { root: HTMLElement; call: Call; page: string; openUrl: (url: string) => void; wait?: number; listEvery?: number; connectingEvery?: number }): { first: Promise<void>; stop: () => void };
}
interface Host {
  takeToken(loc?: { search: string; pathname: string; hash: string }): { token: string; page: string; embedded: boolean };
  caller(token: string, fetchImpl: (path: string, init: RequestInit) => Promise<Response>): Call;
  themeOf(data: unknown): { scheme: string; vars: Record<string, string> } | null;
}
const UI = new URL('../../../ui/', import.meta.url);
const { startConsole } = (await import(new URL('console/app.js', UI).href)) as Console;
const host = (await import(new URL('console/host.js', UI).href)) as Host;

const ME = { id: '3f1c9a52-7d4e-4b8a-9c61-0a2b3c4d5e6f', name: 'mac' };
const PAD = { id: '8e2d4f60-1a3b-4c5d-8e9f-a0b1c2d3e4f5', name: 'thinkpad' };
const AT = new Date(Date.now() - 5 * 60_000).toISOString();
const ids = { idle: 'a0000000-0000-4000-8000-000000000001', away: 'a0000000-0000-4000-8000-000000000002', run: 'a0000000-0000-4000-8000-000000000003', wait: 'a0000000-0000-4000-8000-000000000004', theirs: 'a0000000-0000-4000-8000-000000000005' };
const row = (id: string, over: object = {}) => ({ id, project: 'api', cwd: '/w/api', updatedAt: AT, ...over });

function list(over: object = {}) {
  return {
    ok: true,
    me: ME,
    laptop: [row(ids.idle, { state: 'idle' }), row(ids.away, { state: 'away', host: 'oracle' })],
    waiting: [row(ids.wait, { where: 'server', state: 'parked', for: ME, from: PAD, server: 'oracle' })],
    others: [
      { ...PAD, via: ['oracle', 'droplet'], sessions: [row(ids.theirs, { where: 'laptop', state: 'idle', laptop: PAD })] },
      { id: 'c0000000-0000-4000-8000-000000000009', name: 'pixelbook', via: [], cachedAt: AT, sessions: [] },
    ],
    servers: [
      { name: 'oracle', state: 'ready', sessions: [row(ids.run, { where: 'server', state: 'waiting', from: ME, question: 'Run the migration?' })], laptops: [{ ...ME, connected: true }, { ...PAD, connected: true }] },
      { name: 'gone', state: 'unreachable', error: 'ssh: connect to host gone port 22: Connection refused', cachedAt: AT, sessions: [], laptops: [] },
    ],
    ...over,
  };
}

const SERVERS = { ok: true, servers: [{ name: 'oracle', ssh: 'me@oracle', reachableForPhone: false, added: true, state: 'ready', version: '0.9.0', started: false, phone: { state: 'off' } }, { name: 'gone', ssh: 'gone', reachableForPhone: true, added: true, state: 'unreachable', error: 'ssh: Connection refused', phone: { state: 'held', by: 'terminal', pid: 42 } }], suggested: [{ name: 'box', ssh: 'claudestrator-box' }] };

/** cchand on this laptop, as the page sees it: replies by `METHOD /path` (with its query), and what was asked. */
function fake(routes: Record<string, (body: any) => object | [number, object]>) {
  const asked: { key: string; body: unknown }[] = [];
  const call: Call = async (method, path, body) => {
    const key = `${method} ${path}`;
    asked.push({ key, body });
    const handler = routes[key] ?? routes[`${method} ${path.split('?')[0]}`];
    if (handler === undefined) return { status: 404, json: { ok: false, message: `no ${key}` } };
    const r = handler(body);
    return Array.isArray(r) ? { status: r[0], json: r[1] } : { status: 200, json: r };
  };
  return { call, asked };
}

const base = { 'GET /api/sessions': () => list(), 'GET /api/servers': () => SERVERS };

async function until<T>(get: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never: ${what}`);
}

const text = (node: Element | null | undefined): string => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const buttonIn = (scope: ParentNode, label: string | RegExp): HTMLButtonElement | null =>
  [...scope.querySelectorAll('button')].find((b) => (typeof label === 'string' ? text(b) === label : label.test(text(b)))) ?? null;
const rowOf = (id: string): HTMLElement | null => document.querySelector(`tr[data-id="${id}"]`);
const dialog = (): HTMLElement | null => document.querySelector('.modal');

async function shown(routes: Record<string, (body: any) => object | [number, object]>, { page = 'sessions', hash = '', listEvery = 60_000 } = {}) {
  document.body.replaceChildren();
  location.hash = hash;
  const root = document.createElement('div');
  document.body.append(root);
  const f = fake({ ...base, ...routes });
  const opened: string[] = [];
  const c = startConsole({ root, call: f.call, page, openUrl: (u) => opened.push(u), wait: 0, listEvery, connectingEvery: 10 });
  await c.first;
  return { ...f, root, opened, stop: c.stop };
}

test('the address keeps no token: it is in the session store, and every call sends it as a header', async () => {
  const { token, page, embedded } = host.takeToken();
  assert.deepEqual([token, page, embedded], ['t0ken-abcdefghijklmnop', 'sessions', true]);
  assert.ok(!location.href.includes('t0ken'), location.href);
  assert.equal(sessionStorage.getItem('cchand-token'), token);
  const pageOf = (search: string) => host.takeToken({ search, pathname: '/', hash: '' }).page;
  assert.deepEqual(['?page=servers', '?page=tasks', '?page=other', ''].map(pageOf), ['servers', 'tasks', 'sessions', 'sessions'], 'the pages library.yaml lists');
  let sent: Headers | null = null;
  const call = host.caller(token, async (_path, init) => ((sent = new Headers(init.headers)), new Response('{"ok":true}')));
  await call('GET', '/api/me');
  assert.equal((sent as Headers | null)?.get('x-cchand-token'), token);
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'bg-app': '#fff', 'text-primary': 'url(x)' } })?.vars['--bg'], '#fff');
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'text-primary': 'url(https://x)' } })?.vars['--text'], undefined, 'nothing that loads');
});

test("a button's text goes with its ground: both come from the dashboard's theme, and no rule has a colour of its own", async () => {
  const vars = host.themeOf({ type: 'claudestrator:theme', kind: 'dark', tokens: { 'accent-default': '#f1f1f3', 'text-on-accent': '#1a1a1c', 'text-link': '#8fa8ff' } })?.vars;
  assert.deepEqual(vars, { '--accent': '#8fa8ff', '--button': '#f1f1f3', '--on-button': '#1a1a1c' });
  const css = await readFile(new URL('style.css', UI), 'utf8');
  const rules = css.slice(css.indexOf('}') + 1);
  assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], 'a fixed colour is unreadable in one theme or another');
  assert.match(rules, /\nbutton \{[^}]*background: var\(--button\); color: var\(--on-button\)/);
});

test('sessions: waiting for this laptop first; a server not reachable says why and when it was last seen; other laptops by where they are', async () => {
  const s = await shown({});
  try {
    const groups = [...s.root.querySelectorAll('section.group > h2, details.fold > summary > h2')].map(text);
    assert.deepEqual(groups.slice(0, 3), ['Waiting for this laptop', 'This laptop (mac) · 2', 'Server oracle']);
    const mine = s.root.querySelector<HTMLDetailsElement>('details[data-group="laptop"]')!;
    assert.equal(mine.open, false, "this laptop's own list is folded at first");
    mine.open = true;
    mine.dispatchEvent(new Event('toggle'));
    type(searchBox(s.root), 'api');
    type(searchBox(s.root), '');
    assert.equal(s.root.querySelector<HTMLDetailsElement>('details[data-group="laptop"]')!.open, true, 'opened, it stays open as the page is drawn again');
    assert.match(text(s.root.querySelector('[data-server="gone"] h2')), /unreachable: ssh: connect to host gone port 22: Connection refused · last seen 5 min ago/);
    assert.match(text(s.root.querySelector(`[data-laptop="${PAD.id}"] h2`)), /thinkpad · connected via oracle, droplet/);
    assert.match(text(s.root.querySelector('[data-laptop="c0000000-0000-4000-8000-000000000009"] h2')), /pixelbook · last seen 5 min ago/);
    assert.match(text(rowOf(ids.run)), /from this laptop.*Run the migration\?/);
    assert.match(text(rowOf(ids.away)), /on oracle/);
  } finally {
    s.stop();
  }
});

test('Send: a credential in the work keeps Send off and names the file and kind; once clean, the job shows its steps to the end', async () => {
  let clean = false;
  let polled = 0;
  const steps = (state: string) => [{ key: 'check', label: 'Checking the session and the server', state }, { key: 'upload', label: 'Copying them to the server', state: state === 'done' ? 'done' : 'waiting' }];
  const s = await shown({
    'POST /api/send/check': () => ({ ok: true, blocked: !clean, checks: [{ key: 'active', ok: true, label: 'Claude is not writing it' }, clean ? { key: 'code_secrets', ok: true, label: 'No credential in the unsaved work' } : { key: 'code_secrets', ok: false, label: 'Credentials in the unsaved work', findings: [{ file: 'pkg/deploy.sh', line: 3, what: 'an AWS access key' }] }] }),
    'POST /api/send': () => [202, { ok: true, job: { id: 'j1', kind: 'send', state: 'running', steps: steps('running') } }],
    'GET /api/job': () => (polled++ === 0 ? { ok: true, job: { id: 'j1', kind: 'send', state: 'running', steps: steps('running') } } : { ok: true, job: { id: 'j1', kind: 'send', state: 'done', steps: steps('done'), result: { server: 'oracle', attach: ['ssh', 'me@oracle', '-t', 'tmux', 'attach', '-t', `=cchand-${ids.idle}`] } } }),
  });
  try {
    buttonIn(rowOf(ids.idle)!, 'Send…')!.click();
    const m = await until(() => dialog(), 'the dialog');
    await until(() => m.querySelector('.findings'), 'the findings');
    assert.match(text(m.querySelector('.findings')), /pkg\/deploy\.sh:3 an AWS access key/);
    assert.equal(buttonIn(m, 'Send')!.disabled, true);
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/send/check')?.body, { id: ids.idle, server: 'oracle' });

    clean = true;
    const select = m.querySelector('select')!;
    assert.deepEqual([...select.options].map((o) => o.textContent), ['Server oracle', 'thinkpad (waits on oracle)', 'Server gone']);
    select.value = select.options[1]!.value;
    select.dispatchEvent(new Event('change'));
    await until(() => !buttonIn(m, 'Send')!.disabled, 'Send on');
    assert.deepEqual(s.asked.filter((a) => a.key === 'POST /api/send/check').at(-1)?.body, { id: ids.idle, server: 'oracle', for: PAD.id });
    buttonIn(m, 'Send')!.click();
    await until(() => text(m.querySelector('h2')) === 'Sent', 'sent');
    assert.deepEqual([...m.querySelectorAll('ul.steps li')].map((li) => li.className), ['done', 'done']);
    assert.match(text(m.querySelector('.copy code')), /ssh me@oracle -t tmux attach -t =cchand-a0000000/);
  } finally {
    s.stop();
  }
});

test('Bring back: what came, the branch to switch to and the session to resume, as commands to copy', async () => {
  const s = await shown({
    'POST /api/bring-back': () => [202, { ok: true, job: { id: 'j2', kind: 'bring-back', state: 'running', steps: [{ key: 'release', label: 'Stopping Claude', state: 'running' }] } }],
    'GET /api/job': () => ({ ok: true, job: { id: 'j2', kind: 'bring-back', state: 'done', steps: [{ key: 'release', label: 'Stopping Claude', state: 'done' }], result: { outcome: { kind: 'updated' }, branch: `handoff/${ids.away}`, writtenHereAfterHandoff: false } } }),
  });
  try {
    buttonIn(rowOf(ids.away)!, 'Bring back')!.click();
    const m = await until(() => dialog(), 'the dialog');
    buttonIn(m, 'Bring back')!.click();
    await until(() => text(m.querySelector('h2')) === 'Back', 'back');
    assert.deepEqual([...m.querySelectorAll('.copy code')].map(text), [`git stash push -u && git switch handoff/${ids.away}`, `claude --resume ${ids.away}`]);
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/bring-back')?.body, { id: ids.away });
  } finally {
    s.stop();
  }
});

test('Take here: with no checkout found it asks for one, offering what it found, and takes it into the one given', async () => {
  let tries = 0;
  const s = await shown({
    'POST /api/take': () => [202, { ok: true, job: { id: `t${++tries}`, kind: 'take', state: 'running', steps: [{ key: 'find', label: 'Finding the checkout', state: 'running' }] } }],
    'GET /api/job': () =>
      tries === 1
        ? { ok: true, job: { id: 't1', kind: 'take', state: 'failed', steps: [{ key: 'find', label: 'Finding the checkout', state: 'failed' }], failure: { reason: 'need_checkout', message: 'two checkouts of api here: name one', candidates: ['/w/api', '/w/api-2'] } } }
        : { ok: true, job: { id: 't2', kind: 'take', state: 'done', steps: [{ key: 'find', label: 'Finding the checkout', state: 'done' }], result: { outcome: { kind: 'created' }, checkout: '/w/api-2', cwd: '/w/api-2', branch: `handoff/${ids.wait}` } } },
  });
  try {
    buttonIn(rowOf(ids.wait)!, 'Take here')!.click();
    const m = await until(() => dialog(), 'the dialog');
    buttonIn(m, 'Take here')!.click();
    const input = await until(() => m.querySelector<HTMLInputElement>('.fields:not([hidden]) input'), 'the path field');
    assert.equal(input.value, '/w/api');
    assert.match(text(m.querySelector('.error')), /two checkouts of api here/);
    input.value = '/w/api-2';
    buttonIn(m, 'Take here')!.click();
    await until(() => text(m.querySelector('h2')) === 'Taken', 'taken');
    assert.deepEqual(s.asked.filter((a) => a.key === 'POST /api/take').map((a) => a.body), [{ id: ids.wait, server: 'oracle' }, { id: ids.wait, server: 'oracle', into: '/w/api-2' }]);
    assert.match(text(m), /cd \/w\/api-2 && git stash push -u && git switch handoff\//);
  } finally {
    s.stop();
  }
});

test('Move to laptop asks the server, through its link, to park it for the laptop chosen', async () => {
  const s = await shown({ 'POST /api/servers/oracle/park': () => ({ ok: true, for: PAD }) });
  try {
    buttonIn(rowOf(ids.run)!, 'Move to laptop…')!.click();
    const m = await until(() => dialog(), 'the dialog');
    const select = m.querySelector('select')!;
    assert.deepEqual([...select.options].map((o) => o.textContent), ['mac (this laptop)', 'thinkpad']);
    select.value = PAD.id;
    buttonIn(m, 'Move')!.click();
    await until(() => dialog() === null, 'closed');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/park')?.body, { id: ids.run, laptop: PAD.id });
  } finally {
    s.stop();
  }
});

test("another laptop's session is sent through the server it is connected to", async () => {
  const s = await shown({ 'POST /api/servers/oracle/send': () => [202, { ok: true, job: { id: 's1', kind: 'send', state: 'done', steps: [], result: {} } }] });
  try {
    buttonIn(rowOf(ids.theirs)!, 'Send…')!.click();
    const m = await until(() => dialog(), 'the dialog');
    assert.match(text(m.querySelector('h2')), /from thinkpad to oracle/);
    buttonIn(m, 'Send')!.click();
    await until(() => text(m.querySelector('h2')) === 'Sent', 'sent');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/send')?.body, { id: ids.theirs, laptop: PAD.id });
  } finally {
    s.stop();
  }
});

test('a session on a server: its transcript and pane, a reply typed into it, and the command to join it', async () => {
  const s = await shown(
    {
      'GET /api/servers/oracle/transcript': () => ({ ok: true, said: [{ who: 'claude', text: 'Run the migration?', at: null }] }),
      'GET /api/servers/oracle/pane': () => ({ ok: true, running: true, tail: '❯ 1. Yes  2. No' }),
      'POST /api/servers/oracle/reply': () => ({ ok: true }),
    },
    { hash: `#/session/oracle/${ids.run}` },
  );
  try {
    await until(() => text(s.root.querySelector('pre.pane')).includes('1. Yes'), 'the pane');
    assert.match(text(s.root.querySelector('.chat .said.claude')), /Run the migration\?/);
    assert.match(text(s.root.querySelector('.copy code')), new RegExp(`ssh me@oracle -t tmux attach-session -t =cchand-${ids.run}`));
    const input = s.root.querySelector<HTMLInputElement>('form.reply input')!;
    input.value = 'yes, run it';
    s.root.querySelector('form.reply')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/reply'), 'the reply');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/reply')?.body, { id: ids.run, text: 'yes, run it' });
  } finally {
    s.stop();
  }
});

test('servers: the bot and the tunnel of each reachable server, folded, through its link; links open through Claudestrator', async () => {
  const tunnel = { ok: true, settings: { tunnel: 'cloudflared', server: { host: '', url: '', port: 8788 } }, state: { url: 'https://a.trycloudflare.com', problem: null } };
  const s = await shown(
    {
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in' } }, laptops: [] }),
      'GET /api/servers/oracle/telegram': () => ({ ok: true, bot: { set: true, running: true, botId: '123', username: 'cchand_bot', problem: null }, paired: null }),
      'GET /api/servers/oracle/tunnel': () => tunnel,
      'POST /api/servers/oracle/telegram/pair': () => ({ ok: true, code: 'K7Q2-PX9M', link: 'https://t.me/cchand_bot?start=K7Q2-PX9M' }),
      'POST /api/servers/oracle/telegram/token': () => ({ ok: true }),
      'POST /api/servers/oracle/tunnel': () => ({ ok: true }),
      'GET /api/checkouts': () => ({ ok: true, checkouts: [] }),
      'GET /api/client-log': () => ({ ok: true, entries: [] }),
    },
    { page: 'servers' },
  );
  try {
    assert.ok(!s.asked.some((a) => a.key.startsWith('GET /api/servers/gone/')), 'a server not reachable is not asked');
    assert.equal(s.root.querySelector('[data-bot="gone"]'), null);
    // The hash set as the page opens draws it once more: what is clicked is what is drawn after.
    await new Promise((r) => setTimeout(r, 50));
    const box = s.root.querySelector<HTMLDetailsElement>('details[data-bot="oracle"]')!;
    assert.equal(box.open, false);
    assert.equal(text(box.querySelector('summary')), 'Telegram: not paired · tunnel cloudflared');
    box.open = true;
    box.dispatchEvent(new Event('toggle'));
    buttonIn(box, 'Pair your Telegram')!.click();
    const link = await until(() => box.querySelector<HTMLAnchorElement>('a[href^="https://t.me/"]'), 'the link');
    link.click();
    assert.deepEqual(s.opened, ['https://t.me/cchand_bot?start=K7Q2-PX9M']);
    assert.equal(location.href.includes('t.me'), false, 'the page itself does not go there');
    const reads = () => s.asked.filter((a) => a.key === 'GET /api/servers/oracle/telegram').length;
    const before = reads();
    const token = box.querySelector<HTMLInputElement>('input[type="password"]')!;
    token.value = '123:abc';
    token.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/telegram/token'), 'the token');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/telegram/token')?.body, { token: '123:abc' });
    await until(() => reads() > before, 'the page read again');
    const again = await until(() => (s.root.querySelector<HTMLDetailsElement>('details[data-bot="oracle"]') !== box ? s.root.querySelector<HTMLDetailsElement>('details[data-bot="oracle"]') : null), 'the box again');
    assert.equal(again.open, true, 'still unfolded after the redraw');
    const tunnelForm = again.querySelector<HTMLFormElement>('[data-card="tunnel"] form')!;
    tunnelForm.querySelector('select')!.value = '';
    tunnelForm.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/tunnel'), 'the tunnel');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/tunnel')?.body, { tunnel: null, server: { host: '', url: '', port: 8788 } });
  } finally {
    s.stop();
  }
});

test('servers: a server whose cchand answers neither bot nor tunnel shows no box for them', async () => {
  const s = await shown(
    {
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in' } }, laptops: [] }),
      'GET /api/checkouts': () => ({ ok: true, checkouts: [] }),
      'GET /api/client-log': () => ({ ok: true, entries: [] }),
    },
    { page: 'servers' },
  );
  try {
    assert.ok(s.asked.some((a) => a.key === 'GET /api/servers/oracle/telegram'));
    assert.equal(s.root.querySelector('details.bot'), null);
    assert.match(text(s.root.querySelector('[data-server="oracle"]')), /Claude: signed in/);
  } finally {
    s.stop();
  }
});

test('servers: a link coming up is followed until it is ready, but not while a field is typed in; a ready page stays as it is', async () => {
  let state = 'connecting';
  const servers = () => ({ ok: true, servers: [{ ...SERVERS.servers[0], state }], suggested: [] });
  const s = await shown(
    {
      'GET /api/servers': servers,
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in' } }, laptops: [] }),
      'GET /api/checkouts': () => ({ ok: true, checkouts: [] }),
      'GET /api/client-log': () => ({ ok: true, entries: [] }),
    },
    { page: 'servers' },
  );
  try {
    const reads = () => s.asked.filter((a) => a.key === 'GET /api/servers').length;
    await until(() => reads() >= 3, 'read again while connecting');
    const name = s.root.querySelector<HTMLInputElement>('input[aria-label="ssh host"]')!;
    name.focus();
    name.value = 'me@new';
    const typed = reads();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(reads(), typed, 'not while typing');
    assert.equal(s.root.querySelector<HTMLInputElement>('input[aria-label="ssh host"]')?.value, 'me@new');
    name.blur();
    state = 'ready';
    await until(() => /connected · cchand/.test(text(s.root.querySelector('[data-server="oracle"]'))), 'ready');
    const settled = reads();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(reads(), settled, 'a ready page is not drawn again');
  } finally {
    s.stop();
  }
});

test('servers: link state, the phone switch (and who holds it), a hint from Claudestrator to add, the rename', async () => {
  const s = await shown(
    {
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in' } }, laptops: [{ ...ME, connected: true }, { ...PAD, connected: false }] }),
      'GET /api/checkouts': () => ({ ok: true, checkouts: [{ remote: 'git@github.com:a/api.git', dir: '/w/api' }] }),
      'GET /api/client-log': () => ({ ok: true, entries: [{ at: AT, method: 'list', status: 200, reason: 'ok' }] }),
      'POST /api/servers/phone': () => ({ ok: true }),
      'POST /api/servers/add': () => ({ ok: true }),
      'POST /api/me/name': () => ({ ok: true }),
    },
    { page: 'servers' },
  );
  try {
    const oracle = s.root.querySelector('[data-server="oracle"]')!;
    assert.match(text(oracle), /connected · cchand 0\.9\.0/);
    assert.match(text(oracle), /Laptops: mac \(this one\), thinkpad \(not connected\)/);
    assert.match(text(oracle), /Claude: signed in/);
    assert.match(text(s.root.querySelector('[data-server="gone"]')), /not reachable.*ssh: Connection refused.*cchand connect is running in a terminal/);
    const toggle = oracle.querySelector<HTMLInputElement>('input.switch')!;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/phone'), 'the switch');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/phone')?.body, { server: 'oracle', on: true });
    buttonIn(s.root.querySelector('[data-suggested="box"]')!, 'Add')!.click();
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/add'), 'the add');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/add')?.body, { name: 'box', ssh: 'claudestrator-box' });
    assert.match(text(s.root), /git@github\.com:a\/api\.git/);
    assert.match(text(s.root.querySelector('table.log')), /5 min ago\s*list\s*200/);
    assert.equal(s.root.querySelector<HTMLDetailsElement>('details[data-group="log"]')!.open, false, 'what the servers asked is folded at first');
    assert.match(text(s.root.querySelector('details[data-group="log"] summary')), /What the servers asked of this laptop · 1/);
    const name = s.root.querySelector<HTMLInputElement>('input[aria-label="This laptop\'s name"]')!;
    assert.equal(name.value, 'mac');
    name.value = 'work mac';
    name.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/me/name'), 'the rename');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/me/name')?.body, { name: 'work mac' });
  } finally {
    s.stop();
  }
});

/** This laptop's sessions, as many as asked: named, some in other states, one whose folder is gone. */
function many(n: number) {
  const id = (i: number) => `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const laptop: Record<string, unknown>[] = Array.from({ length: n }, (_, i) => row(id(i), { state: 'idle', title: `Task number ${i}`, project: i % 2 === 0 ? 'api' : 'web', cwd: i % 2 === 0 ? '/w/api' : '/w/web' }));
  laptop[1] = { ...laptop[1]!, state: 'active' };
  laptop[2] = { ...laptop[2]!, state: 'away', host: 'oracle' };
  laptop[3] = { ...laptop[3]!, gone: true, cwd: '/cache/worktrees/rgs-508', title: 'Bets limit' };
  laptop[4] = { ...laptop[4]!, state: 'moved', movedTo: 'thinkpad' };
  return { id, laptop };
}
const laptopRows = (root: HTMLElement): string[] => [...root.querySelectorAll('[data-group="laptop"] tr[data-id]')].map((tr) => tr.getAttribute('data-id') ?? '');
const searchBox = (root: HTMLElement): HTMLInputElement => root.querySelector<HTMLInputElement>('input[data-keep="search"]')!;
function type(input: HTMLInputElement, value: string): void {
  input.focus();
  input.value = value;
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event('input'));
}

test('sessions: each row goes by its name; a search narrows every list by name, project, folder or id; the filter by state; the first 30, then all', async () => {
  const { id, laptop } = many(40);
  const s = await shown({ 'GET /api/sessions': () => list({ laptop }) });
  try {
    assert.equal(laptopRows(s.root).length, 30);
    assert.match(text(rowOf(id(0))), /^Task number 0api · b0000000/);
    buttonIn(s.root, 'Show all 40')!.click();
    assert.equal(laptopRows(s.root).length, 40);
    type(searchBox(s.root), 'number 1');
    assert.deepEqual(laptopRows(s.root), [1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 31].map(id), 'every word, anywhere: the name or the id');
    type(searchBox(s.root), 'WEB number 1');
    assert.deepEqual(laptopRows(s.root), [1, 11, 13, 15, 17, 19, 21, 31].map(id));
    assert.match(text(s.root.querySelector('[data-group="laptop"] h2')), /· 8 of 40/);
    assert.equal(s.root.querySelector<HTMLDetailsElement>('[data-group="laptop"]')!.open, true, 'a search opens it');
    type(searchBox(s.root), 'worktrees/rgs');
    assert.deepEqual(laptopRows(s.root), [id(3)]);
    assert.match(text(rowOf(id(3))), /Bets limit.*its folder is gone/);
    type(searchBox(s.root), 'migration');
    assert.deepEqual(laptopRows(s.root), []);
    assert.ok(rowOf(ids.run), "a server's session matches by its question");
    assert.equal(rowOf(ids.theirs), null);
    assert.match(text(s.root), /No session of this laptop matches/);
    searchBox(s.root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(laptopRows(s.root).length, 30, 'Escape clears it');
    const filter = s.root.querySelector<HTMLSelectElement>('select[data-keep="filter"]')!;
    assert.deepEqual([...filter.options].map((o) => o.textContent), ['All (40)', 'Here (38)', 'On a server (1)', 'Moved on (1)', 'Folder gone (1)']);
    for (const [v, want] of [['gone', [id(3)]], ['away', [id(2)]], ['moved', [id(4)]]] as const) {
      const f = s.root.querySelector<HTMLSelectElement>('select[data-keep="filter"]')!;
      f.value = v;
      f.dispatchEvent(new Event('change'));
      assert.deepEqual(laptopRows(s.root), want, v);
    }
  } finally {
    s.stop();
  }
});

test('sessions: the list read again every few seconds keeps the search typed in, its focus and caret, the filter and the picks', async () => {
  const { id, laptop } = many(8);
  const s = await shown({ 'GET /api/sessions': () => list({ laptop }) }, { listEvery: 15 });
  try {
    const reads = () => s.asked.filter((a) => a.key === 'GET /api/sessions').length;
    s.root.querySelector<HTMLInputElement>(`tr[data-id="${id(5)}"] .pick input`)!.click();
    type(searchBox(s.root), 'task');
    searchBox(s.root).setSelectionRange(2, 2);
    const before = reads();
    await until(() => reads() >= before + 2, 'read again');
    await new Promise((r) => setTimeout(r, 5));
    const box = searchBox(s.root);
    assert.equal(document.activeElement, box);
    assert.deepEqual([box.value, box.selectionStart], ['task', 2]);
    assert.ok(s.root.querySelector<HTMLInputElement>(`tr[data-id="${id(5)}"] .pick input`)!.checked);
    assert.match(text(s.root.querySelector('.picked')), /1 picked/);
  } finally {
    s.stop();
  }
});

test('sessions: pick one, some or every one shown (not one Claude writes or one away), delete them after asking, then Undo puts them back', async () => {
  const { id, laptop } = many(8);
  let rows = laptop;
  const s = await shown({
    'GET /api/sessions': () => list({ laptop: rows }),
    'POST /api/sessions/delete': (body: { ids: string[] }) => {
      rows = rows.filter((r) => !body.ids.slice(1).includes(r['id'] as string));
      return { ok: true, trashed: body.ids.slice(1), refused: [{ id: body.ids[0], reason: 'busy', message: `${body.ids[0]} is being sent or brought back` }] };
    },
    'POST /api/sessions/restore': (body: { ids: string[] }) => ((rows = laptop), { ok: true, restored: body.ids, refused: [] }),
  });
  try {
    const box = (i: number) => s.root.querySelector<HTMLInputElement>(`tr[data-id="${id(i)}"] .pick input`)!;
    assert.deepEqual([box(1).disabled, box(2).disabled, box(4).disabled, box(0).disabled], [true, true, false, false]);
    type(searchBox(s.root), 'api');
    const all = s.root.querySelector<HTMLInputElement>('th.pick input')!;
    all.click();
    assert.match(text(s.root.querySelector('.picked')), /^3 picked/, 'the api ones that can go: 0, 4, 6');
    box(0).click();
    assert.ok(s.root.querySelector<HTMLInputElement>('th.pick input')!.indeterminate);
    box(0).click();
    buttonIn(s.root.querySelector('.picked')!, 'Delete…')!.click();
    assert.match(text(dialog()), /Delete 3 sessions\?.*Task number 0.*Task number 4.*Task number 6.*30 days in cchand’s trash/);
    buttonIn(dialog()!, 'Cancel')!.click();
    assert.equal(s.asked.filter((a) => a.key === 'POST /api/sessions/delete').length, 0, 'nothing deleted without a yes');
    buttonIn(s.root.querySelector('.picked')!, 'Delete…')!.click();
    buttonIn(dialog()!, 'Delete 3')!.click();
    await until(() => s.root.querySelector('.banner.notice'), 'deleted notice');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/sessions/delete')?.body, { ids: [id(0), id(4), id(6)] });
    assert.match(text(s.root.querySelector('.banner.notice')), /Deleted 2 sessions\.Undo×.*is being sent or brought back/);
    assert.doesNotMatch(text(s.root.querySelector('.banner.notice')), /null/);
    await until(() => rowOf(id(4)) === null, 'the list read again');
    assert.match(text(s.root.querySelector('.picked')), /^1 picked/, 'the one refused stays picked');
    buttonIn(s.root.querySelector('.banner.notice')!, 'Undo')!.click();
    await until(() => /Put back 2 sessions/.test(text(s.root.querySelector('.banner.notice'))), 'put back');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/sessions/restore')?.body, { ids: [id(4), id(6)] });
    await until(() => rowOf(id(4)), 'back in the list');
  } finally {
    s.stop();
  }
});

test('sessions: a name opens its details, with the command that resumes it; one whose folder is gone says so and makes it again first', async () => {
  const { id, laptop } = many(6);
  laptop[0] = { ...laptop[0]!, cwd: "/w/it's api" };
  const s = await shown({ 'GET /api/sessions': () => list({ laptop }) });
  try {
    buttonIn(rowOf(id(0))!, 'Task number 0')!.click();
    assert.match(text(dialog()), /Task number 0ProjectapiFolder\/w\/it's apiIdb0000000-0000-4000-8000-000000000000Updated/);
    assert.equal(text(dialog()?.querySelector('.copy code')), `cd '/w/it'\\''s api' && claude --resume ${id(0)}`);
    buttonIn(dialog()!, 'Delete…')!.click();
    assert.match(text(dialog()), /Delete this session\?.*Task number 0/);
    buttonIn(dialog()!, 'Cancel')!.click();
    buttonIn(rowOf(id(3))!, 'Bets limit')!.click();
    assert.match(text(dialog()), /Its folder is gone/);
    assert.equal(text(dialog()?.querySelector('.copy code')), `mkdir -p '/cache/worktrees/rgs-508' && cd '/cache/worktrees/rgs-508' && claude --resume ${id(3)}`);
    buttonIn(dialog()!, 'Close')!.click();
    buttonIn(rowOf(id(1))!, 'Task number 1')!.click();
    assert.equal(buttonIn(dialog()!, 'Delete…'), null, 'not one Claude writes');
    buttonIn(dialog()!, 'Close')!.click();
  } finally {
    s.stop();
  }
});

test('sessions: / goes to the search, but not while another field is typed in', async () => {
  const s = await shown({});
  try {
    document.body.focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
    assert.equal(document.activeElement, searchBox(s.root));
    const other = document.createElement('input');
    document.body.append(other);
    other.focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
    assert.equal(document.activeElement, other);
  } finally {
    s.stop();
  }
});

test("tasks: Claudestrator's tasks of each server, a returned one says for whom; the search and the filter narrow them; a server that is no machine, or not reachable, says so", async () => {
  const task = (id: string, over: object = {}) => ({ id, title: `Task ${id}`, status: 'Plan approval', state: 'waiting', scenario: 'deliver', updatedAt: AT, offeredTo: null, ...over });
  const tasks = {
    ok: true,
    servers: [
      { server: 'oracle', machine: 'oracle', tasks: [task('CP-1487', { title: 'Bet amount buttons' }), task('T-2', { status: 'Stopped', state: 'stopped', offeredTo: 'mac' }), task('T-3', { status: 'Done', state: 'done' })] },
      { server: 'gone', machine: 'droplet', tasks: [task('T-9')], error: 'ssh: Connection refused', at: AT },
      { server: 'box', machine: null, tasks: null },
    ],
  };
  const s = await shown({ 'GET /api/tasks': () => tasks }, { page: 'tasks' });
  try {
    assert.equal(text(s.root.querySelector('h1')), 'Tasks');
    assert.deepEqual([...s.root.querySelectorAll('[data-server="oracle"] tr[data-task]')].map((r) => r.getAttribute('data-task')), ['CP-1487', 'T-2', 'T-3']);
    assert.match(text(s.root.querySelector('tr[data-task="CP-1487"]')), /Bet amount buttons ?CP-1487 · deliver ?Plan approval ?5 min ago/);
    assert.match(text(s.root.querySelector('tr[data-task="T-2"]')), /returned: waits for mac to take it/);
    assert.match(text(s.root.querySelector('[data-server="gone"] h2')), /Server gone · Claudestrator's droplet · ssh: Connection refused · last read 5 min ago/);
    assert.ok(s.root.querySelector('[data-server="gone"] tr[data-task="T-9"]'), 'the last list read stays');
    assert.match(text(s.root.querySelector('[data-server="box"]')), /Not one of Claudestrator’s machines: add it to ~\/.claudestrator\/machines.yaml/);
    assert.equal(s.asked.filter((a) => a.key === 'GET /api/sessions').length, 0, 'the sessions are not read for it');

    const search = s.root.querySelector<HTMLInputElement>('[data-keep="search"]')!;
    search.value = 'bet';
    search.dispatchEvent(new Event('input'));
    assert.deepEqual([...s.root.querySelectorAll('tr[data-task]')].map((r) => r.getAttribute('data-task')), ['CP-1487']);
    assert.match(text(s.root.querySelector('[data-server="oracle"] h2')), /1 of 3/);
    search.value = '';
    search.dispatchEvent(new Event('input'));
    const filter = s.root.querySelector<HTMLSelectElement>('[data-keep="filter"]')!;
    assert.deepEqual([...filter.options].map((o) => o.textContent), ['All (4)', 'Not done (3)', 'Done (1)']);
    filter.value = 'done';
    filter.dispatchEvent(new Event('change'));
    assert.deepEqual([...s.root.querySelectorAll('tr[data-task]')].map((r) => r.getAttribute('data-task')), ['T-3']);
    assert.match(text(s.root.querySelector('[data-server="gone"]')), /No task there matches/);
  } finally {
    s.stop();
  }
});

test('tasks: each task has what can be done to it there; Bring here asks first; an answer that goes out asks again, then is sent with yes', async () => {
  const task = (id: string, over: object = {}) => ({ id, title: `Task ${id}`, status: 'Running', state: 'running', scenario: 'deliver', updatedAt: AT, offeredTo: null, ...over });
  const tasks = { ok: true, servers: [{ server: 'oracle', machine: 'oracle', tasks: [task('CP-1384'), task('T-W', { status: 'Confirm push', state: 'waiting' }), task('T-S', { status: 'Stopped', state: 'stopped' }), task('T-O', { status: 'Stopped', state: 'stopped', offeredTo: 'mac' }), task('T-D', { status: 'Done', state: 'done' })] }] };
  const s = await shown(
    {
      'GET /api/tasks': () => tasks,
      'POST /api/tasks/act': (b) => (b.action === 'answer' && b.yes !== true ? [409, { ok: false, reason: 'needs_yes', message: 'confirm pushes 1 branch' }] : { ok: true, value: {} }),
      'GET /api/tasks/question': () => ({ ok: true, status: 'Confirm push', question: { id: 'confirm-push', options: ['confirm', 'stop'], text: 'Push feat/x to origin?' } }),
    },
    { page: 'tasks' },
  );
  const buttonsOf = (id: string) => [...s.root.querySelectorAll(`tr[data-task="${id}"] td.actions button`)].map(text);
  try {
    assert.deepEqual(['CP-1384', 'T-W', 'T-S', 'T-O', 'T-D'].map(buttonsOf), [['Stop', 'Bring here…'], ['Answer…', 'Stop', 'Bring here…'], ['Resume', 'Bring here…'], [], []]);
    const acts = () => s.asked.filter((a) => a.key === 'POST /api/tasks/act').map((a) => a.body);

    buttonIn(s.root.querySelector('tr[data-task="CP-1384"]')!, 'Stop')!.click();
    await until(() => acts().length === 1, 'stop sent');
    assert.deepEqual(acts()[0], { server: 'oracle', taskId: 'CP-1384', action: 'stop' });

    buttonIn(s.root.querySelector('tr[data-task="CP-1384"]')!, 'Bring here…')!.click();
    assert.match(text(dialog()), /Bring CP-1384 to this laptop\? ?.*It stops on oracle if it runs/);
    assert.equal(acts().length, 1, 'nothing before the yes');
    buttonIn(dialog()!, 'Bring here')!.click();
    await until(() => dialog() === null, 'the dialog to close');
    assert.deepEqual(acts()[1], { server: 'oracle', taskId: 'CP-1384', action: 'bring' });
    assert.match(text(document.querySelector('.alerts')), /CP-1384 is offered to this laptop/);

    buttonIn(s.root.querySelector('tr[data-task="T-W"]')!, 'Answer…')!.click();
    await until(() => dialog()?.querySelector('.qtext'), 'the question');
    assert.equal(text(dialog()!.querySelector('.qtext')), 'Push feat/x to origin?');
    dialog()!.querySelector('textarea')!.value = 'go';
    buttonIn(dialog()!, 'confirm')!.click();
    await until(() => buttonIn(dialog()!, 'confirm: it goes out'), 'the second yes');
    assert.match(text(dialog()!.querySelector('.error')), /confirm pushes 1 branch/);
    buttonIn(dialog()!, 'confirm: it goes out')!.click();
    await until(() => dialog() === null, 'the dialog to close');
    assert.deepEqual(acts().slice(2), [
      { server: 'oracle', taskId: 'T-W', action: 'answer', option: 'confirm', feedback: 'go', yes: false },
      { server: 'oracle', taskId: 'T-W', action: 'answer', option: 'confirm', feedback: 'go', yes: true },
    ]);
  } finally {
    s.stop();
    document.querySelectorAll('.backdrop').forEach((b) => b.remove());
  }
});
