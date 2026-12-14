// The plugin's page in a DOM of its own (happy-dom), against a fake of this laptop's cchand: what each page shows,
// and what it asks of cchand when the user acts.
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import test from 'node:test';
import * as assert from 'node:assert/strict';

GlobalRegistrator.register({ url: 'http://127.0.0.1:4000/?token=t0ken-abcdefghijklmnop&embed=1&page=sessions' });

type Reply = { status: number; json: any };
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;
interface Console {
  startConsole(args: { root: HTMLElement; call: Call; page: string; openUrl: (url: string) => void; wait?: number; connectingEvery?: number }): { first: Promise<void>; stop: () => void };
}
interface Host {
  takeToken(): { token: string; page: string; embedded: boolean };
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

async function shown(routes: Record<string, (body: any) => object | [number, object]>, { page = 'sessions', hash = '' } = {}) {
  document.body.replaceChildren();
  location.hash = hash;
  const root = document.createElement('div');
  document.body.append(root);
  const f = fake({ ...base, ...routes });
  const opened: string[] = [];
  const c = startConsole({ root, call: f.call, page, openUrl: (u) => opened.push(u), wait: 0, connectingEvery: 10 });
  await c.first;
  return { ...f, root, opened, stop: c.stop };
}

test('the address keeps no token: it is in the session store, and every call sends it as a header', async () => {
  const { token, page, embedded } = host.takeToken();
  assert.deepEqual([token, page, embedded], ['t0ken-abcdefghijklmnop', 'sessions', true]);
  assert.ok(!location.href.includes('t0ken'), location.href);
  assert.equal(sessionStorage.getItem('cchand-token'), token);
  let sent: Headers | null = null;
  const call = host.caller(token, async (_path, init) => ((sent = new Headers(init.headers)), new Response('{"ok":true}')));
  await call('GET', '/api/me');
  assert.equal((sent as Headers | null)?.get('x-cchand-token'), token);
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'bg-app': '#fff', 'text-primary': 'url(x)' } })?.vars['--bg'], '#fff');
  assert.equal(host.themeOf({ type: 'claudestrator:theme', kind: 'light', tokens: { 'text-primary': 'url(https://x)' } })?.vars['--text'], undefined, 'nothing that loads');
});

test('sessions: waiting for this laptop first; a server not reachable says why and when it was last seen; other laptops by where they are', async () => {
  const s = await shown({});
  try {
    const groups = [...s.root.querySelectorAll('section.group h2')].map(text);
    assert.deepEqual(groups.slice(0, 3), ['Waiting for this laptop', 'This laptop (mac)', 'Server oracle']);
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
