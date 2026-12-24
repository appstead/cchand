// The plugin's page in a DOM of its own (happy-dom), against a fake of this laptop's cchand: what each page shows,
// and what it asks of cchand when the user acts.
import { readFile } from 'node:fs/promises';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import test from 'node:test';
import * as assert from 'node:assert/strict';

GlobalRegistrator.register({ url: 'http://127.0.0.1:4000/?token=t0ken-abcdefghijklmnop&embed=1&page=sessions' });

type Reply = { status: number; json: any };
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;
type BarItem = { id: string; kind: string; label: string; title: string; value?: string; options?: { id: string; label: string; on: boolean }[] };
interface Header {
  node?: HTMLElement;
  drawsSetup: boolean;
  bar(items: BarItem[], on: (id: string, value: string) => void): void;
  setup(setup: any, on: (id: string) => void): void;
  news(): void;
  openPage(page: string): void;
}
interface Console {
  startConsole(args: { root: HTMLElement; call: Call; page: string; item?: string; header: Header; openUrl: (url: string) => void; wait?: number; listEvery?: number; connectingEvery?: number }): { first: Promise<void>; stop: () => void };
}
interface Host {
  takeToken(loc?: { search: string; pathname: string; hash: string }): { token: string; page: string; item: string; embedded: boolean; bar: boolean };
  hostHeader(win: object): Header;
  caller(token: string, fetchImpl: (path: string, init: RequestInit) => Promise<Response>): Call;
  themeOf(data: unknown): { scheme: string; vars: Record<string, string> } | null;
}
const UI = new URL('../../../ui/', import.meta.url);
const { startConsole } = (await import(new URL('console/app.js', UI).href)) as Console;
const { ownHeader } = (await import(new URL('console/header.js', UI).href)) as { ownHeader(args: { page: string; tabs: boolean; go?: (page: string) => void }): Header };
const { lanes } = (await import(new URL('console/tasks.js', UI).href)) as { lanes(steps: object[]): object[][] };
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
const rowOf = (id: string): HTMLElement | null => document.querySelector(`li[data-id="${id}"]`);
const dialog = (): HTMLElement | null => document.querySelector('.modal');
/** Opens the "…" named and gives its items. */
function menuOf(scope: ParentNode, title = 'More'): HTMLButtonElement[] {
  scope.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click();
  return [...document.querySelectorAll<HTMLButtonElement>('.menu button')];
}
const pick = (items: HTMLButtonElement[], label: string): void => items.find((b) => text(b.querySelector('b')) === label)!.click();

async function shown(routes: Record<string, (body: any) => object | [number, object]>, { page = 'sessions', item = '', hash = '', listEvery = 60_000 } = {}) {
  document.body.replaceChildren();
  history.replaceState(null, '', hash || '#/');
  const root = document.createElement('div');
  document.body.append(root);
  const f = fake({ ...base, ...routes });
  const opened: string[] = [];
  const told = { news: 0, went: [] as string[] };
  const header = { ...ownHeader({ page, tabs: true, go: (p) => told.went.push(p) }), news: () => void told.news++ };
  const c = startConsole({ root, call: f.call, page, item, header, openUrl: (u) => opened.push(u), wait: 0, listEvery, connectingEvery: 10 });
  await c.first;
  return { ...f, root, opened, told, stop: c.stop };
}

test('the address keeps no token: it is in the session store, and every call sends it as a header', async () => {
  const { token, page, item, embedded, bar } = host.takeToken();
  assert.deepEqual([token, page, item, embedded, bar], ['t0ken-abcdefghijklmnop', 'sessions', '', true, false]);
  assert.equal(host.takeToken({ search: '?embed=1&bar=1&item=oracle/x', pathname: '/', hash: '' }).item, 'oracle/x');
  assert.equal(host.takeToken({ search: '?bar=1', pathname: '/', hash: '' }).bar, false, 'only inside Claudestrator');
  assert.ok(!location.href.includes('t0ken'), location.href);
  assert.equal(sessionStorage.getItem('cchand-token'), token);
  const pageOf = (search: string) => host.takeToken({ search, pathname: '/', hash: '' }).page;
  assert.deepEqual(['?page=servers', '?page=tasks', '?page=other', ''].map(pageOf), ['servers', 'tasks', 'sessions', 'sessions'], 'the pages library.yaml lists');
  let sent: Headers | null = null;
  const call = host.caller(token, async (_path, init) => ((sent = new Headers(init.headers)), new Response('{"ok":true}')));
  await call('GET', '/api/me');
  assert.equal((sent as Headers | null)?.get('x-cchand-token'), token);
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'bg-app': '#fff', 'text-primary': 'url(x)' } })?.vars['--cc-bg'], '#fff');
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'text-primary': 'url(https://x)' } })?.vars['--cc-text'], undefined, 'nothing that loads');
});

test("the page's colours come from the dashboard's theme, a status with its ground; an older dashboard's from what it has; no rule has a colour of its own", async () => {
  const theme = (kind: string, tokens: object) => host.themeOf({ type: 'claudestrator:theme', kind, tokens })?.vars ?? {};
  assert.deepEqual(theme('dark', { 'accent-default': '#f1f1f3', 'text-on-accent': '#1a1a1c', 'text-link': '#8fa8ff' }), { '--cc-accent': '#f1f1f3', '--cc-on-accent': '#1a1a1c', '--cc-link': '#8fa8ff' });
  assert.equal(theme('dark', { 'bg-app': '#111', you: '#f80' })['--cc-you-bg'], 'color-mix(in srgb, #f80 13%, #111)');
  assert.equal(theme('dark', { 'bg-app': '#111', 'hue-warn': '#fc0' })['--cc-you'], '#fc0');
  assert.equal(theme('high-contrast', { 'border-strong': '#fff' })['--cc-edge'], '#fff');
  for (const [file, from] of [['style.css', '}'], ['console.css', '\n* {']] as const) {
    const css = await readFile(new URL(file, UI), 'utf8');
    const rules = css.slice(css.indexOf(from) + 1);
    assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], `${file}: a fixed colour is unreadable in one theme or another`);
  }
});

test('inside Claudestrator the header is its own: told what goes there, once until it changes, and what of it was used', () => {
  const posted: any[] = [];
  let hear: (e: object) => void = () => undefined;
  const parent = { postMessage: (m: unknown) => void posted.push(m) };
  const h = host.hostHeader({ parent, addEventListener: (_: string, fn: typeof hear) => (hear = fn) });
  const used: string[][] = [];
  const items = [{ id: 'search', kind: 'search', label: 'Find', title: 'Find', value: '' }];
  h.bar(items, (id, value) => used.push([id, value]));
  h.bar([...items], (id, value) => used.push([id, value]));
  h.setup(null, (id) => used.push([id]));
  h.openPage('servers');
  assert.deepEqual(posted, [{ type: 'claudestrator:bar', items }, { type: 'claudestrator:setup', setup: null }, { type: 'claudestrator:open-page', page: 'servers' }]);
  hear({ source: parent, data: { type: 'claudestrator:bar-used', id: 'search', value: 'x' } });
  hear({ source: {}, data: { type: 'claudestrator:bar-used', id: 'search', value: 'other window' } });
  hear({ source: parent, data: { type: 'claudestrator:setup-used', id: 'add' } });
  hear({ source: parent, data: { type: 'constructor', id: 'x' } });
  assert.deepEqual(used, [['search', 'x'], ['add']]);
});

test('no server yet: the steps to one; this laptop\'s sessions can be looked at meanwhile', async () => {
  const s = await shown({ 'GET /api/sessions': () => list({ servers: [], waiting: [], others: [] }), 'GET /api/servers': () => ({ ok: true, servers: [], suggested: [] }), 'GET /api/me': () => ({ ok: true, laptop: ME, version: '0.9.0' }) });
  try {
    assert.match(text(s.root.querySelector('.setup')), /Cloud needs one more step.*cchand is installedVersion 0\.9\.0.*Add a server.*Sign Claude in there/);
    buttonIn(s.root.querySelector('.setup')!, 'Add a server')!.click();
    assert.deepEqual(s.told.went, ['servers']);
    buttonIn(s.root, 'Look at this laptop’s sessions')!.click();
    assert.equal(s.root.querySelector('.setup'), null);
    assert.ok(rowOf(ids.idle));
  } finally {
    s.stop();
  }
});

test('sessions: waiting for this laptop first, each server, this laptop, the others by where they are; a server not reachable says so', async () => {
  const s = await shown({});
  try {
    assert.deepEqual([...s.root.querySelectorAll('section.group > h2')].map(text), ['Waiting for this laptop1 session', 'oracleconnected, 1 session', 'goneNot reachable, seen 5 min ago', 'This laptop2 sessions', 'thinkpadconnected to oracle, droplet', 'pixelbookseen 5 min ago']);
    assert.match(text(rowOf(ids.run)), /asks you, 5 min ago.*Bring back/);
    assert.match(text(rowOf(ids.away)), /on oracle/);
    assert.match(text(s.root.querySelector('.detail')), /Pick a session/);
    buttonIn(s.root, 'Add a server')!.click();
    assert.deepEqual(s.told.went, ['servers']);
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
    buttonIn(rowOf(ids.idle)!, 'Send')!.click();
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

test('Move to a laptop asks the server, through its link, to park it for the laptop chosen', async () => {
  const s = await shown({ 'POST /api/servers/oracle/park': () => ({ ok: true, for: PAD }) }, { hash: `#/session/oracle/${ids.run}` });
  try {
    pick(menuOf(s.root.querySelector('.detail')!), 'Move to a laptop…');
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
    buttonIn(rowOf(ids.theirs)!, 'Send')!.click();
    const m = await until(() => dialog(), 'the dialog');
    assert.match(text(m.querySelector('h2')), /from thinkpad to oracle/);
    buttonIn(m, 'Send')!.click();
    await until(() => text(m.querySelector('h2')) === 'Sent', 'sent');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/send')?.body, { id: ids.theirs, laptop: PAD.id });
  } finally {
    s.stop();
  }
});

test('a session on a server: its talk with what Claude did, a reply typed into it, its terminal, the command to join it, stopping it', async () => {
  const s = await shown(
    {
      'GET /api/servers/oracle/transcript': () => ({ ok: true, said: [{ who: 'you', text: 'Go', at: null }, { who: 'claude', step: { kind: 'file', what: 'a.js', ok: true, added: 3, removed: 1 }, at: null }, { who: 'claude', step: { kind: 'run', what: 'npm test', ok: false }, at: null }, { who: 'claude', text: 'Run the migration?', at: null }] }),
      'GET /api/servers/oracle/pane': () => ({ ok: true, running: true, tail: '> _', menu: null }),
      'POST /api/servers/oracle/reply': () => ({ ok: true }),
      'POST /api/servers/oracle/stop': () => ({ ok: true }),
    },
    { item: `oracle/${ids.run}` },
  );
  try {
    assert.equal(location.hash, `#/session/oracle/${ids.run}`, 'opened at what Home named');
    const detail = s.root.querySelector('.detail')!;
    await until(() => detail.querySelector('.said.claude'), 'the talk');
    assert.ok(s.asked.some((a) => a.key.endsWith(`transcript?id=${ids.run}&steps=1`)));
    assert.deepEqual([...detail.querySelectorAll('.did')].map(text), ['a.js+3 −1', 'npm testfailed']);
    assert.match(text(detail.querySelector('.head')), /oraclesent from this laptopasks you/);
    assert.equal(text(detail.querySelector('.asks')), 'Run the migration?');
    const input = detail.querySelector<HTMLInputElement>('form input')!;
    input.value = 'yes, run it';
    detail.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/reply'), 'the reply');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/reply')?.body, { id: ids.run, text: 'yes, run it' });
    assert.equal(s.told.news, 1, 'Home is told at once');
    pick(menuOf(detail), 'Show its terminal');
    assert.equal(detail.querySelector<HTMLElement>('pre.pane')!.hidden, false);
    assert.equal(text(detail.querySelector('pre.pane')), '> _');
    buttonIn(detail, 'Open in terminal')!.click();
    assert.equal(text(dialog()!.querySelector('.copy code')), `ssh me@oracle -t tmux attach-session -t =cchand-${ids.run}`);
    buttonIn(dialog()!, 'Close')!.click();
    pick(menuOf(detail), 'Stop it');
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/stop'), 'the stop');
  } finally {
    s.stop();
  }
});

test('a menu Claude waits at: what it is about and its answers as buttons; text cannot be typed into it, nor into one not read here', async () => {
  let pane: object = { menu: { question: 'Do you want to proceed?', about: 'Bash command\nrm -r build', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] }, atMenu: true };
  const s = await shown(
    {
      'GET /api/servers/oracle/transcript': () => ({ ok: true, said: [] }),
      'GET /api/servers/oracle/pane': () => ({ ok: true, running: true, tail: '', ...pane }),
      'POST /api/servers/oracle/choose': () => ((pane = { menu: null, atMenu: true }), { ok: true }),
    },
    { hash: `#/session/oracle/${ids.run}` },
  );
  try {
    const asks = await until(() => (buttonIn(s.root, 'No') ? s.root.querySelector('.asks') : null), 'the answers');
    assert.equal(asks.querySelector('pre')!.textContent, 'Bash command\nrm -r build');
    const input = s.root.querySelector<HTMLInputElement>('.composer input')!;
    assert.equal(input.disabled, true);
    buttonIn(s.root, 'No')!.click();
    await until(() => /answer it in a terminal/.test(input.placeholder), 'the next one, not read here');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/choose')?.body, { id: ids.run, n: 2, label: 'No' });
    assert.equal(input.disabled, true);
  } finally {
    s.stop();
  }
});

const QUIET = { 'GET /api/checkouts': () => ({ ok: true, checkouts: [] }), 'GET /api/client-log': () => ({ ok: true, entries: [] }) };
const SIGNED_IN = { 'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in' } }, laptops: [] }) };
const fact = (scope: ParentNode, name: string): HTMLElement | null => scope.querySelector(`li[data-fact="${name}"]`);
const oracleCard = (root: HTMLElement): HTMLElement => root.querySelector('[data-server="oracle"]')!;

test('servers: the bot and the way to the phone of each reachable server, changed through its link; links open through Claudestrator', async () => {
  const tunnel = { ok: true, settings: { tunnel: 'cloudflared', server: { host: '', url: '', port: 8788 } }, state: { url: 'https://a.trycloudflare.com', problem: null } };
  const s = await shown(
    {
      ...QUIET,
      ...SIGNED_IN,
      'GET /api/servers/oracle/telegram': () => ({ ok: true, bot: { set: true, running: true, botId: '123', username: 'cchand_bot', problem: null }, paired: null }),
      'GET /api/servers/oracle/tunnel': () => tunnel,
      'POST /api/servers/oracle/telegram/pair': () => ({ ok: true, code: 'K7Q2-PX9M', link: 'https://t.me/cchand_bot?start=K7Q2-PX9M' }),
      'POST /api/servers/oracle/telegram/token': () => ({ ok: true }),
      'POST /api/servers/oracle/tunnel': () => ({ ok: true }),
    },
    { page: 'servers' },
  );
  try {
    assert.ok(!s.asked.some((a) => a.key.startsWith('GET /api/servers/gone/')), 'a server not reachable is not asked');
    assert.equal(fact(s.root.querySelector('[data-server="gone"]')!, 'Telegram'), null);
    assert.equal(text(fact(oracleCard(s.root), 'Telegram')), 'Telegram@cchand_bot, not paired with your phone yetChange');
    assert.equal(text(fact(oracleCard(s.root), 'Way to the phone')), 'Way to the phoneCloudflare tunnel, onChange');
    buttonIn(fact(oracleCard(s.root), 'Telegram')!, 'Change')!.click();
    (await until(() => buttonIn(dialog()!, 'Pair your Telegram'), 'the bot')).click();
    (await until(() => dialog()!.querySelector<HTMLAnchorElement>('a[href^="https://t.me/"]'), 'the link')).click();
    assert.deepEqual(s.opened, ['https://t.me/cchand_bot?start=K7Q2-PX9M']);
    assert.equal(location.href.includes('t.me'), false, 'the page itself does not go there');
    const token = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!;
    token.value = '123:abc';
    token.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => dialog()!.querySelector('input[type="password"]') !== token && dialog()!.querySelector('input[type="password"]'), 'the bot read again');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/telegram/token')?.body, { token: '123:abc' });
    buttonIn(dialog()!, 'Close')!.click();
    buttonIn(fact(oracleCard(s.root), 'Way to the phone')!, 'Change')!.click();
    const form = await until(() => dialog()!.querySelector<HTMLFormElement>('[data-card="tunnel"] form'), 'the tunnel');
    form.querySelector('select')!.value = '';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/oracle/tunnel'), 'the tunnel saved');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/tunnel')?.body, { tunnel: null, server: { host: '', url: '', port: 8788 } });
  } finally {
    s.stop();
  }
});

test('servers: one whose cchand answers neither bot nor tunnel shows no line for them', async () => {
  const s = await shown({ ...QUIET, ...SIGNED_IN }, { page: 'servers' });
  try {
    assert.ok(s.asked.some((a) => a.key === 'GET /api/servers/oracle/telegram'));
    assert.deepEqual([...oracleCard(s.root).querySelectorAll('[data-fact]')].map((n) => n.getAttribute('data-fact')), ['Laptops', 'Claude', 'From the phone']);
  } finally {
    s.stop();
  }
});

test('servers: Claude signs in there with a sign-in of its own: the page on claude.ai, then the code; a link elsewhere is not opened', async () => {
  let url = 'https://evil.example/oauth';
  const s = await shown(
    {
      ...QUIET,
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: false, login: { state: 'signed-out' } }, laptops: [] }),
      'POST /api/servers/oracle/claude/login': () => ({ ok: true, url }),
      'POST /api/servers/oracle/claude/login/code': () => ({ ok: true }),
    },
    { page: 'servers' },
  );
  try {
    const signIn = () => buttonIn(fact(oracleCard(s.root), 'Claude')!, 'Sign in')!.click();
    signIn();
    await until(() => /not on claude\.ai/.test(text(dialog())), 'refused');
    assert.deepEqual(s.opened, []);
    buttonIn(dialog()!, 'Close')!.click();
    url = 'https://claude.ai/oauth/x';
    signIn();
    const code = await until(() => dialog()!.querySelector<HTMLInputElement>('input[aria-label="Code"]'), 'the code');
    assert.deepEqual(s.opened, [url]);
    code.value = 'abc#1';
    code.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => dialog() === null, 'signed in');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/oracle/claude/login/code')?.body, { code: 'abc#1' });
  } finally {
    s.stop();
  }
});

test('servers: one without cchand offers to install it, and asks first; one not reachable is tried again at once', async () => {
  const servers = [{ ...SERVERS.servers[0], name: 'box', state: 'not_installed', error: 'cchand is not installed on box' }, { ...SERVERS.servers[1], retryAt: new Date().toISOString() }];
  const s = await shown(
    {
      ...QUIET,
      'GET /api/servers': () => ({ ok: true, servers, suggested: [] }),
      'POST /api/servers/retry': () => ({ ok: true }),
      'POST /api/servers/install': () => [202, { ok: true, job: { id: 'i1', kind: 'install', session: null, state: 'done', steps: [{ key: 'look', label: 'Looking', state: 'done' }], result: {} } }],
    },
    { page: 'servers' },
  );
  try {
    assert.match(text(fact(s.root.querySelector('[data-server="gone"]')!, 'What happened')), /ssh: Connection refused\. It tries again at \d\d:\d\d\./);
    buttonIn(s.root.querySelector('[data-server="box"]')!, 'Install…')!.click();
    assert.match(text(dialog()), /Install cchand on box\?.*Nothing runs with sudo/);
    assert.ok(!s.asked.some((a) => a.key === 'POST /api/servers/install'), 'nothing before the yes');
    buttonIn(dialog()!, 'Install')!.click();
    await until(() => text(dialog()!.querySelector('h2')) === 'Installed', 'installed');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/install')?.body, { server: 'box', confirmed: true });
    buttonIn(dialog()!, 'Close')!.click();
    buttonIn(s.root.querySelector('[data-server="gone"]')!, 'Try now')!.click();
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/retry'), 'tried');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/retry')?.body, { server: 'gone' });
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
    await until(() => /Connected/.test(text(s.root.querySelector('[data-server="oracle"]'))), 'ready');
    const settled = reads();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(reads(), settled, 'a ready page is not drawn again');
  } finally {
    s.stop();
  }
});

test('servers: the card of each, the phone switch (and who holds it), a machine of Claudestrator to add, one removed', async () => {
  const s = await shown(
    {
      ...QUIET,
      'GET /api/servers/oracle/status': () => ({ ok: true, claude: { claude: '2.1', ready: true, login: { state: 'signed-in', email: 'you@example.com' } }, laptops: [{ ...ME, connected: true, seenAt: AT }, { ...PAD, connected: false, seenAt: AT }], upSince: new Date(Date.now() - 12.5 * 86_400_000).toISOString() }),
      'POST /api/servers/phone': () => ({ ok: true }),
      'POST /api/servers/add': () => ({ ok: true }),
      'POST /api/servers/remove': () => ({ ok: true, stillListed: true }),
    },
    { page: 'servers' },
  );
  try {
    assert.match(text(oracleCard(s.root).querySelector('header')), /^oraclessh me@oracle, cchand 0\.9\.0, up for 12 daysConnected/);
    assert.equal(text(fact(oracleCard(s.root), 'Laptops')), 'LaptopsThis laptop, thinkpad (seen 5 min ago)');
    assert.equal(text(fact(oracleCard(s.root), 'Claude')), 'ClaudeSigned in as you@example.comSign in again');
    assert.match(text(s.root.querySelector('[data-server="gone"]')), /Not reachable.*Reachable: cchand connect runs in a terminal/);
    const toggle = oracleCard(s.root).querySelector<HTMLInputElement>('input.switch')!;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/phone'), 'the switch');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/phone')?.body, { server: 'oracle', on: true });
    buttonIn(s.root.querySelector('[data-suggested="box"]')!, 'Add')!.click();
    await until(() => s.asked.some((a) => a.key === 'POST /api/servers/add'), 'the add');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/servers/add')?.body, { name: 'box', ssh: 'claudestrator-box' });
    pick(menuOf(oracleCard(s.root), 'More for oracle'), 'Remove from the list');
    await until(() => /oracle stays listed/.test(text(document.querySelector('.alerts'))), 'why it stays');
    buttonIn(s.root.querySelector('header.topbar')!, 'Add a server')!.click();
    assert.equal(document.activeElement?.id, 'add-ssh');
  } finally {
    s.stop();
  }
});

test('servers: this laptop beside them: its name, where each repository comes back to, and what the servers asked, in words', async () => {
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const s = await shown(
    {
      ...SIGNED_IN,
      'GET /api/sessions': () => list({ laptop: [row(ids.idle, { state: 'idle', title: 'Guest checkout' })] }),
      'GET /api/checkouts': () => ({ ok: true, checkouts: [{ remote: 'git@github.com:acme/api.git', dir: '/w/api' }] }),
      'GET /api/client-log': () => ({
        ok: true,
        entries: [
          { at: at(9), method: 'put-session', status: 200, server: 'me@oracle', id: ids.idle },
          { at: at(8), method: 'get-code', status: 409, reason: 'dirty_tree', server: 'me@oracle' },
          { at: at(2), method: 'list', status: 200, server: 'me@oracle' },
          { at: at(1), method: 'list', status: 200, server: 'me@oracle' },
        ],
      }),
      'POST /api/me/name': () => ({ ok: true }),
      'POST /api/checkouts/choose': () => [400, { ok: false, message: 'the origin of /w/x is another' }],
      'POST /api/checkouts/forget': () => ({ ok: true }),
    },
    { page: 'servers' },
  );
  try {
    assert.deepEqual([...s.root.querySelectorAll('.asked li span')].map(text), ['oracle looked at your sessions (2 times)', 'oracle read the code of a session, refused: dirty tree', 'oracle sent back “Guest checkout”']);
    const name = s.root.querySelector<HTMLInputElement>('#my-name')!;
    assert.equal(name.value, 'mac');
    name.value = 'work mac';
    name.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => s.asked.some((a) => a.key === 'POST /api/me/name'), 'the rename');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/me/name')?.body, { name: 'work mac' });
    const checkout = s.root.querySelector('[data-remote]')!;
    assert.equal(text(checkout), 'acme/api/w/apiChange');
    buttonIn(checkout, 'Change')!.click();
    const dir = dialog()!.querySelector('input')!;
    dir.value = '/w/x';
    dir.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await until(() => /is another/.test(text(dialog())), 'why not');
    buttonIn(dialog()!, 'Forget it')!.click();
    await until(() => dialog() === null, 'forgotten');
    assert.deepEqual(s.asked.filter((a) => a.key.startsWith('POST /api/checkouts/')).map((a) => a.body), [{ remote: 'git@github.com:acme/api.git', dir: '/w/x' }, { remote: 'git@github.com:acme/api.git' }]);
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
  laptop[3] = { ...laptop[3]!, gone: true, cwd: '/cache/worktrees/shop-58', title: 'Cart limit' };
  laptop[4] = { ...laptop[4]!, state: 'moved', movedTo: 'thinkpad' };
  return { id, laptop };
}
const laptopRows = (root: HTMLElement): string[] => [...root.querySelectorAll('[data-group="laptop"] li[data-id]')].map((li) => li.getAttribute('data-id') ?? '');
const searchBox = (root: HTMLElement): HTMLInputElement => root.querySelector<HTMLInputElement>('input[data-keep="search"]')!;
function type(input: HTMLInputElement, value: string): void {
  input.focus();
  input.value = value;
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new Event('input'));
}

/** The menu in the header, by what its items say. */
const showMenu = (root: HTMLElement): HTMLButtonElement[] => menuOf(root, 'Which of this laptop’s sessions show');

test('sessions: each row goes by its name; a search narrows every list by name, project, folder or id; the menu by state; a few first, then all', async () => {
  const { id, laptop } = many(40);
  const s = await shown({ 'GET /api/sessions': () => list({ laptop }) });
  try {
    assert.equal(laptopRows(s.root).length, 5, 'the servers stay in sight');
    assert.match(text(rowOf(id(0))), /^Task number 0api · 5 min ago/);
    buttonIn(s.root, 'Show all 40')!.click();
    assert.equal(laptopRows(s.root).length, 40);
    type(searchBox(s.root), 'number 1');
    assert.deepEqual(laptopRows(s.root), [1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 31].map(id), 'every word, anywhere: the name or the id');
    type(searchBox(s.root), 'WEB number 1');
    assert.deepEqual(laptopRows(s.root), [1, 11, 13, 15, 17, 19, 21, 31].map(id));
    assert.match(text(s.root.querySelector('[data-group="laptop"] h2')), /8 of 40/);
    type(searchBox(s.root), 'worktrees/shop');
    assert.deepEqual(laptopRows(s.root), [id(3)]);
    assert.match(text(rowOf(id(3))), /Cart limit.*its folder is gone/);
    type(searchBox(s.root), 'migration');
    assert.deepEqual(laptopRows(s.root), []);
    assert.ok(rowOf(ids.run), "a server's session matches by its question");
    assert.equal(rowOf(ids.theirs), null);
    assert.match(text(s.root), /No session of this laptop matches/);
    searchBox(s.root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(laptopRows(s.root).length, 5, 'Escape clears it');
    const items = showMenu(s.root);
    assert.deepEqual(items.map(text), ['All of this laptop (40)', 'Here (38)', 'On a server (1)', 'Moved on (1)', 'Folder gone (1)', 'Pick some to delete…']);
    pick(items, 'Folder gone (1)');
    assert.deepEqual(laptopRows(s.root), [id(3)]);
    pick(showMenu(s.root), 'On a server (1)');
    assert.deepEqual(laptopRows(s.root), [id(2)]);
    pick(showMenu(s.root), 'Moved on (1)');
    assert.deepEqual(laptopRows(s.root), [id(4)]);
  } finally {
    s.stop();
  }
});

test('sessions: the list read again every few seconds keeps the search typed in, its focus and caret, the picks, and a reply being typed', async () => {
  const { id, laptop } = many(8);
  let n = 0;
  const s = await shown({ 'GET /api/sessions': () => list({ laptop: [...laptop, row(`c0000000-0000-4000-8000-00000000000${n++ % 9}`, { state: 'idle', title: 'task' })] }) }, { listEvery: 15, hash: `#/session/oracle/${ids.run}` });
  try {
    const reads = () => s.asked.filter((a) => a.key === 'GET /api/sessions').length;
    const again = async () => {
      const before = reads();
      await until(() => reads() >= before + 2, 'read again');
      await new Promise((r) => setTimeout(r, 5));
    };
    pick(showMenu(s.root), 'Pick some to delete…');
    s.root.querySelector<HTMLInputElement>(`li[data-id="${id(5)}"] input`)!.click();
    type(searchBox(s.root), 'task');
    searchBox(s.root).setSelectionRange(2, 2);
    await again();
    const box = searchBox(s.root);
    assert.equal(document.activeElement, box);
    assert.deepEqual([box.value, box.selectionStart], ['task', 2]);
    assert.ok(s.root.querySelector<HTMLInputElement>(`li[data-id="${id(5)}"] input`)!.checked);
    assert.match(text(s.root.querySelector('.picked')), /1 picked/);
    const reply = s.root.querySelector<HTMLInputElement>('.composer input')!;
    reply.value = 'half a tho';
    await again();
    assert.equal(s.root.querySelector<HTMLInputElement>('.composer input')!.value, 'half a tho');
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
  const picked = () => s.root.querySelector<HTMLElement>('.picked')!;
  const banner = () => s.root.querySelector('.alerts .banner');
  try {
    pick(showMenu(s.root), 'Pick some to delete…');
    const box = (i: number) => s.root.querySelector<HTMLInputElement>(`li[data-id="${id(i)}"] input`)!;
    assert.deepEqual([box(1).disabled, box(2).disabled, box(4).disabled, box(0).disabled], [true, true, false, false]);
    type(searchBox(s.root), 'api');
    picked().querySelector('input')!.click();
    assert.match(text(picked()), /^3 picked/, 'the api ones that can go: 0, 4, 6');
    box(0).click();
    assert.match(text(picked()), /^2 picked/);
    assert.ok(picked().querySelector('input')!.indeterminate);
    box(0).click();
    buttonIn(picked(), 'Delete…')!.click();
    assert.match(text(dialog()), /Delete 3 sessions\?.*Task number 0.*Task number 4.*Task number 6.*30 days in cchand’s trash/);
    buttonIn(dialog()!, 'Cancel')!.click();
    assert.equal(s.asked.filter((a) => a.key === 'POST /api/sessions/delete').length, 0, 'nothing deleted without a yes');
    buttonIn(picked(), 'Delete…')!.click();
    buttonIn(dialog()!, 'Delete 3')!.click();
    await until(banner, 'deleted notice');
    assert.deepEqual(new Set((s.asked.find((a) => a.key === 'POST /api/sessions/delete')?.body as { ids: string[] }).ids), new Set([id(0), id(4), id(6)]));
    assert.match(text(banner()), /Deleted 2 sessions\..*is being sent or brought backUndo×/);
    await until(() => rowOf(id(4)) === null, 'the list read again');
    assert.match(text(picked()), /^1 picked/, 'the one refused stays picked');
    buttonIn(banner()!, 'Undo')!.click();
    await until(() => /Put back 2 sessions/.test(text(banner())), 'put back');
    assert.deepEqual(s.asked.find((a) => a.key === 'POST /api/sessions/restore')?.body, { ids: [id(4), id(6)] });
    await until(() => rowOf(id(4)), 'back in the list');
    buttonIn(picked(), 'Done')!.click();
    assert.equal(s.root.querySelector('.picked'), null);
  } finally {
    s.stop();
  }
});

test('sessions: one of this laptop opens beside the list, with the command that resumes it; one whose folder is gone makes it again first', async () => {
  const { id, laptop } = many(6);
  laptop[0] = { ...laptop[0]!, cwd: "/w/it's api" };
  const s = await shown({ 'GET /api/sessions': () => list({ laptop }) });
  const detail = s.root.querySelector('.detail')!;
  const open = async (i: number) => {
    rowOf(id(i))!.querySelector<HTMLButtonElement>('.main')!.click();
    await until(() => text(detail).includes(id(i)), `session ${i}`);
  };
  try {
    await open(0);
    assert.equal(rowOf(id(0))!.querySelector('.main')!.getAttribute('aria-current'), 'true');
    assert.match(text(detail), /Task number 0.*Folder\/w\/it's apiIdb0000000-0000-4000-8000-000000000000Updated/);
    assert.equal(text(detail.querySelector('.copy code')), `cd '/w/it'\\''s api' && claude --resume ${id(0)}`);
    pick(menuOf(detail), 'Delete…');
    assert.match(text(dialog()), /Delete this session\?.*Task number 0/);
    buttonIn(dialog()!, 'Cancel')!.click();
    await open(3);
    assert.match(text(detail), /Its folder is gone/);
    assert.equal(text(detail.querySelector('.copy code')), `mkdir -p '/cache/worktrees/shop-58' && cd '/cache/worktrees/shop-58' && claude --resume ${id(3)}`);
    await open(1);
    assert.equal(detail.querySelector('button[title="More"]'), null, 'one Claude writes is not deleted');
    await open(4);
    buttonIn(detail, 'Send a copy…')!.click();
    assert.match(text(dialog()), /Send a copy of Task number 4/);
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
      { server: 'oracle', machine: 'oracle', tasks: [task('SHOP-87', { title: 'Cart amount buttons', issue: 'SHOP-7', repos: ['api', 'web'], steps: [{ kind: 'agent', status: 'done', agent: 'planner', repo: '' }, { kind: 'human', status: 'waiting', agent: '', repo: '' }, { kind: 'agent', status: 'pending', agent: 'dev', repo: 'api' }, { kind: 'agent', status: 'pending', agent: 'dev', repo: 'web' }] }), task('T-2', { status: 'Stopped', state: 'stopped', offeredTo: 'mac' }), task('T-3', { status: 'Done', state: 'done' })] },
      { server: 'gone', machine: 'droplet', tasks: [task('T-9')], error: 'ssh: Connection refused', at: AT },
      { server: 'box', machine: null, tasks: null },
    ],
  };
  const s = await shown({ 'GET /api/tasks': () => tasks }, { page: 'tasks' });
  try {
    const taskRows = (scope = '') => [...s.root.querySelectorAll(`${scope} [data-task]`)].map((r) => r.getAttribute('data-task'));
    const show = (label: RegExp) => buttonIn(s.root.querySelector('.over')!, label)!;
    assert.deepEqual(taskRows('[data-server="oracle"]'), ['SHOP-87', 'T-2'], 'the ones not done at first');
    const first = s.root.querySelector('[data-task="SHOP-87"]')!;
    assert.match(text(first), /Cart amount buttonsdeliver in api, web, SHOP-7Plan approval5 min ago/);
    assert.deepEqual([...first.querySelectorAll('.way i')].map((i) => i.className), ['ok', 'you', ''], 'one agent in two repositories is one place');
    assert.match(text(s.root.querySelector('[data-task="T-2"]')), /On its way to mac/);
    assert.match(text(s.root.querySelector('[data-server="gone"]')), /^goneNot reachable, last read 5 min ago.*ssh: Connection refused$/);
    assert.ok(s.root.querySelector('[data-server="gone"] [data-task="T-9"]'), 'the last list read stays');
    assert.match(text(s.root.querySelector('[data-server="box"]')), /Not one of Claudestrator’s machines: add it in Claudestrator under Setup, Machines/);
    assert.equal(s.asked.filter((a) => a.key === 'GET /api/sessions').length, 0, 'the sessions are not read for it');

    type(searchBox(s.root), 'cart');
    assert.deepEqual(taskRows(), ['SHOP-87']);
    assert.match(text(s.root.querySelector('[data-server="oracle"] h2')), /1 of 3/);
    type(searchBox(s.root), 'web shop-7');
    assert.deepEqual(taskRows(), ['SHOP-87']);
    type(searchBox(s.root), '');
    assert.deepEqual([...s.root.querySelectorAll('.over button')].map(text), ['Not done3', 'Done1', 'All']);
    show(/^Done/).click();
    assert.deepEqual(taskRows(), ['T-3']);
    assert.match(text(s.root.querySelector('[data-server="gone"]')), /No task there matches/);
    show(/^All/).click();
    assert.equal(taskRows().length, 4);
  } finally {
    s.stop();
  }
});

test('tasks: each task has what can be done to it there; Bring here asks first; an answer that goes out asks again, then is sent with yes', async () => {
  const task = (id: string, over: object = {}) => ({ id, title: `Task ${id}`, status: 'Running', state: 'running', scenario: 'deliver', updatedAt: AT, offeredTo: null, ...over });
  const tasks = { ok: true, servers: [{ server: 'oracle', machine: 'oracle', tasks: [task('SHOP-84'), task('T-W', { status: 'Confirm push', state: 'waiting' }), task('T-S', { status: 'Stopped', state: 'stopped' }), task('T-O', { status: 'Stopped', state: 'stopped', offeredTo: 'mac' }), task('T-D', { status: 'Done', state: 'done' })] }] };
  const s = await shown(
    {
      'GET /api/tasks': () => tasks,
      'POST /api/tasks/act': (b) => (b.action === 'answer' && b.yes !== true ? [409, { ok: false, reason: 'needs_yes', message: 'confirm pushes 1 branch' }] : { ok: true, value: {} }),
      'GET /api/tasks/question': () => ({ ok: true, status: 'Confirm push', question: { id: 'confirm-push', options: ['confirm', 'stop'], text: 'Push feat/x to origin?' } }),
    },
    { page: 'tasks' },
  );
  const buttonsOf = (id: string) => [...s.root.querySelectorAll(`[data-task="${id}"] button`)].map((b) => text(b) || b.getAttribute('title'));
  try {
    buttonIn(s.root.querySelector('.over')!, /^All/)!.click();
    assert.deepEqual(['SHOP-84', 'T-W', 'T-S', 'T-O', 'T-D'].map(buttonsOf), [['Stop', 'Bring here'], ['Answer', 'Bring here', 'More'], ['Resume', 'Bring here'], [], []]);
    const acts = () => s.asked.filter((a) => a.key === 'POST /api/tasks/act').map((a) => a.body);

    buttonIn(s.root.querySelector('[data-task="SHOP-84"]')!, 'Stop')!.click();
    await until(() => acts().length === 1, 'stop sent');
    assert.deepEqual(acts()[0], { server: 'oracle', taskId: 'SHOP-84', action: 'stop' });

    buttonIn(s.root.querySelector('[data-task="SHOP-84"]')!, 'Bring here')!.click();
    assert.match(text(dialog()), /Bring this task here\?.*It stops on oracle if it runs/);
    assert.equal(acts().length, 1, 'nothing before the yes');
    buttonIn(dialog()!, 'Bring here')!.click();
    await until(() => dialog() === null, 'the dialog to close');
    assert.deepEqual(acts()[1], { server: 'oracle', taskId: 'SHOP-84', action: 'bring' });
    assert.match(text(document.querySelector('.alerts')), /“Task SHOP-84” is on its way here/);

    buttonIn(s.root.querySelector('[data-task="T-W"]')!, 'Answer')!.click();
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

test('tasks: opened at one that waits, its question is there at once; Stop is under "…"', async () => {
  const waits = { id: 'T-W', title: 'Split the orders', status: 'The plan waits', state: 'waiting', scenario: null, updatedAt: AT, offeredTo: null };
  const s = await shown({ 'GET /api/tasks': () => ({ ok: true, servers: [{ server: 'oracle', machine: 'oracle', tasks: [waits] }] }), 'GET /api/tasks/question': () => ({ ok: true, status: 'x', question: { text: 'The plan', options: ['approve'] } }), 'POST /api/tasks/act': () => ({ ok: true, value: {} }) }, { page: 'tasks', item: 'oracle/T-W' });
  try {
    await until(() => text(dialog()?.querySelector('.qtext')) === 'The plan', 'the question');
    buttonIn(dialog()!, 'Close')!.click();
    pick(menuOf(s.root.querySelector('[data-task="T-W"]')!), 'Stop');
    await until(() => s.asked.some((a) => a.key === 'POST /api/tasks/act'), 'stopped');
    await until(() => s.told.news === 1, 'Home told');
    assert.deepEqual(lanes([{ kind: 'agent', agent: 'dev', repo: 'api', status: 'done' }, { kind: 'agent', agent: 'dev', repo: 'api', status: 'done' }]).length, 2, 'the same repository again is a place of its own');
  } finally {
    s.stop();
    document.querySelectorAll('.backdrop').forEach((b) => b.remove());
  }
});
