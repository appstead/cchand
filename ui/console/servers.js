// The Servers page: a card for each server this laptop talks to (added, or one a session is on) with its link, the
// laptops connected to it, Claude's sign-in there, its Telegram bot, the way to the phone and the phone's switch;
// beside them this laptop: its name, its checkouts, and what the servers asked of it.
import { telegramCard, tunnelCard } from '../lib/bot.js';
import { ago, check, el, modal } from '../lib/dom.js';
import { icon } from './icons.js';
import { begin } from './moves.js';
import { button, menu, pill } from './parts.js';

const via = (server) => `/api/servers/${encodeURIComponent(server)}`;
/** How many of the servers' requests show before "Show all". */
const LOG_SHOWN = 8;

const LINK = {
  ready: ['ok', 'Connected', 'done'],
  connecting: ['', 'Connecting…', 'waits'],
  unreachable: ['bad', 'Not reachable', 'failed'],
  not_installed: ['warn', 'No cchand there', 'alert'],
  incompatible: ['warn', 'Another version', 'alert'],
};
const WAYS = { cloudflared: 'Cloudflare tunnel', ngrok: 'ngrok tunnel', ssh: 'Your own address' };

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** One thing a server's card tells: what it is, how it is, and the button that changes it. */
const fact = ({ sign, name, said, tone = '', action = null }) => el('li', { 'data-fact': name }, icon(sign, 17), el('b', {}, name), el('span', { class: `grow ${tone}` }, said), action);

function laptopsFact(app, laptops) {
  const said = laptops.map((l) => (l.id === app.data.me.id ? 'This laptop' : l.connected || !l.seenAt ? l.name : `${l.name} (seen ${ago(l.seenAt)})`));
  return fact({ sign: 'laptop', name: 'Laptops', said: said.length === 0 ? 'None connected yet' : said.join(', ') });
}

function claudeFact(app, s, claude) {
  const login = claude.login ?? {};
  const signIn = (label, look) => button(label, () => signInDialog(app, s), { look });
  if (claude.claude === null) return fact({ sign: 'sparkles', name: 'Claude', said: 'Claude Code is not installed there', tone: 'warn' });
  if (login.state === 'signed-in') return fact({ sign: 'sparkles', name: 'Claude', said: login.email ? `Signed in as ${login.email}` : 'Signed in', action: signIn('Sign in again', 'quiet') });
  return fact({ sign: 'sparkles', name: 'Claude', said: login.state === 'expired' ? 'The sign-in expired' : 'Not signed in, so nothing can run there yet', tone: 'warn', action: signIn('Sign in', 'you') });
}

/** Claude's sign-in on the server, as `claude auth login` there: a link to open, then the code it gives. */
export function signInDialog(app, s) {
  const steps = el('div', {}, el('p', { class: 'muted' }, 'Asking the server for the sign-in page…'));
  const error = el('p', { class: 'error', role: 'alert' });
  const m = modal(el('h2', {}, `Sign Claude in on ${s.name}`), el('p', { class: 'muted' }, 'A sign-in of its own, kept there: nothing of this laptop’s goes to the server.'), steps, error, el('div', { class: 'row end' }, button('Close', () => m.close(), { big: true })));
  void (async () => {
    const r = await app.call('POST', `${via(s.name)}/claude/login`);
    const wrong = !r.json.ok ? r.json.message : typeof r.json.url !== 'string' || !r.json.url.startsWith('https://claude.ai/') ? 'the sign-in link is not on claude.ai' : null;
    if (wrong !== null) return void (steps.replaceChildren(), (error.textContent = wrong));
    app.openUrl(r.json.url);
    const code = el('input', { class: 'wide', placeholder: 'Paste the code the page shows', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Code' });
    const enter = async (e) => {
      e.preventDefault();
      error.textContent = '';
      const done = await app.call('POST', `${via(s.name)}/claude/login/code`, { code: code.value });
      if (!done.json.ok) return void (error.textContent = done.json.message);
      m.close();
      await app.reload();
    };
    steps.replaceChildren(el('p', {}, 'The page is open in your browser. Sign in there and copy the code.'), el('form', { class: 'reply', onsubmit: enter }, code, el('button', { type: 'submit' }, 'Sign in')));
    code.focus();
  })();
  return m;
}

/** The server's bot, or its tunnel, as on its own page, through the link. */
export function botDialog(app, s, what) {
  const body = el('div', { class: 'cards' });
  const close = () => {
    m.close();
    void app.reload();
  };
  const m = modal(body, el('div', { class: 'row end' }, button('Close', close, { big: true })));
  const ctx = {
    call: (method, route, sent) => app.call(method, `${via(s.name)}/${route}`, sent),
    can: () => true,
    redraw: () => void draw(),
    link: (url) => el('a', { href: url, rel: 'noopener noreferrer', onclick: (e) => (e.preventDefault(), app.openUrl(url)) }, url),
    phone: false,
  };
  async function draw() {
    const r = await ctx.call('GET', what);
    body.replaceChildren(!r.json.ok ? el('p', { class: 'error' }, r.json.message) : what === 'telegram' ? telegramCard(ctx, r.json) : tunnelCard(ctx, r.json));
  }
  void draw();
  return m;
}

function telegramFact(app, s, t) {
  const { bot, paired } = t;
  const name = bot.username ? `@${bot.username}` : `Bot ${bot.botId}`;
  const said = !bot.set ? 'No bot: Claude’s questions there do not reach your phone' : bot.problem ? `${name}: ${bot.problem}` : `${name}, ${!bot.running ? 'not running' : paired ? `paired with ${paired.name}` : 'not paired with your phone yet'}`;
  return fact({ sign: 'send', name: 'Telegram', said, tone: bot.set && (bot.problem || !bot.running || !paired) ? 'warn' : '', action: button(bot.set ? 'Change' : 'Set up', () => botDialog(app, s, 'telegram'), { look: 'quiet' }) });
}

function wayFact(app, s, t) {
  const kind = t.settings.tunnel;
  const said = kind === null ? 'Off: Telegram cannot open its page' : `${WAYS[kind] ?? kind}, ${t.state.problem ?? (t.state.url === null ? 'starting…' : 'on')}`;
  return fact({ sign: 'way', name: 'Way to the phone', said, tone: t.state?.problem ? 'warn' : '', action: button(kind === null ? 'Set up' : 'Change', () => botDialog(app, s, 'tunnel'), { look: 'quiet' }) });
}

function phoneFact(app, s) {
  const p = s.phone;
  if (p.state === 'held') {
    const by = p.by === 'terminal' ? 'cchand connect runs in a terminal' : p.by === 'window' ? 'another Claudestrator window holds it' : `process ${p.pid} holds it`;
    return fact({ sign: 'phone', name: 'From the phone', said: `Reachable: ${by}` });
  }
  const box = el('input', { type: 'checkbox', class: 'switch', role: 'switch', 'aria-label': `Reachable from the phone through ${s.name}`, checked: s.reachableForPhone });
  box.addEventListener('change', async () => {
    box.disabled = true;
    const r = await app.call('POST', '/api/servers/phone', { server: s.name, on: box.checked });
    if (!r.json.ok) app.alert(r.json.message);
    await app.reload();
  });
  const said = !s.reachableForPhone ? 'This laptop is not reachable' : `Reachable while Claudestrator is open${p.state === 'on' && p.line ? `: ${p.line}` : ''}`;
  return fact({ sign: 'phone', name: 'From the phone', said, action: box });
}

/** Asks before cchand is put on a server, then follows the install. */
export function installDialog(app, s) {
  const update = s.state === 'incompatible';
  const m = modal(
    el('h2', {}, update ? `Update cchand on ${s.name}?` : `Install cchand on ${s.name}?`),
    el('ul', { class: 'checks' }, check(null, `This laptop’s cchand is copied there over ssh ${s.ssh}, and installed with npm for your user there`), check(null, 'It needs Node.js 22 or newer, git and tmux there; they are looked for first'), check(null, 'Nothing runs with sudo: where npm asks for it, you get the command to run')),
    el('div', { class: 'row end' }, button('Cancel', () => m.close(), { big: true }), button(update ? 'Update' : 'Install', () => void begin({ app, m, path: '/api/servers/install', body: { server: s.name, confirmed: true }, row: { title: s.name } }), { look: 'primary', big: true })),
  );
  return m;
}

function more(app, s) {
  const remove = async () => {
    const r = await app.call('POST', '/api/servers/remove', { name: s.name });
    if (r.json.stillListed) app.alert(`${s.name} stays listed: a session of this laptop is on it.`);
    await app.reload();
  };
  const item = s.added ? { label: 'Remove from the list', note: 'Nothing on the server is touched', danger: true, onclick: remove } : { label: 'Remove from the list', note: 'Listed for a session of this laptop on it: bring that back first', disabled: true, onclick: remove };
  return menu({ title: `More for ${s.name}`, items: [item] });
}

function serverCard(app, s, { status, telegram, tunnel }) {
  const [tone, state, sign] = LINK[s.state] ?? ['', s.state, 'alert'];
  const days = status?.upSince ? Math.floor((Date.now() - Date.parse(status.upSince)) / 86_400_000) : 0;
  const about = [`ssh ${s.ssh}`, s.version && `cchand ${s.version}`, days > 0 && `up for ${days === 1 ? 'a day' : `${days} days`}`, s.started && 'cchand serve was started there'].filter(Boolean).join(', ');
  const tryNow = async () => {
    const r = await app.call('POST', '/api/servers/retry', { server: s.name });
    if (!r.json.ok) app.alert(r.json.message);
    await app.reload();
  };
  const fix = s.state === 'not_installed' ? button('Install…', () => installDialog(app, s), { look: 'you' }) : s.state === 'incompatible' ? button('Update it…', () => installDialog(app, s)) : null;
  const down = s.state !== 'ready' && s.state !== 'connecting';
  const what = down && s.error ? fact({ sign: 'alert', name: 'What happened', said: `${s.error.replace(/\.?$/, '.')}${s.retryAt ? ` It tries again at ${clock(s.retryAt)}.` : ''}`, tone: 'error' }) : null;
  return el(
    'section',
    { class: 'card', 'data-server': s.name },
    el('header', {}, icon(down ? 'server-off' : 'server', 22), el('div', { class: 'grow' }, el('h2', {}, s.name), el('small', {}, about)), pill(tone, state, sign), fix, down ? button('Try now', () => void tryNow()) : null, more(app, s)),
    el('ul', { class: 'facts' }, what, status === null ? null : [laptopsFact(app, status.laptops ?? []), claudeFact(app, s, status.claude)], telegram === null ? null : telegramFact(app, s, telegram), tunnel === null ? null : wayFact(app, s, tunnel), phoneFact(app, s)),
  );
}

function addCard(app) {
  const ssh = el('input', { id: 'add-ssh', placeholder: 'user@host, or a name from ~/.ssh/config', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'ssh host' });
  const name = el('input', { placeholder: 'Name, if you like', autocomplete: 'off', 'aria-label': 'Name' });
  const error = el('p', { class: 'error', role: 'alert' });
  const add = async (server) => {
    const r = await app.call('POST', '/api/servers/add', server);
    if (!r.json.ok) return void (error.textContent = r.json.message);
    await app.reload();
  };
  const submit = (e) => {
    e.preventDefault();
    void add({ ssh: ssh.value.trim(), name: name.value.trim() });
  };
  const known = app.suggested.map((m) => el('li', { 'data-suggested': m.name }, icon('server', 17), el('b', {}, m.name), el('span', { class: 'grow' }, `ssh ${m.ssh}, a machine of Claudestrator’s`), button('Add', () => void add({ name: m.name, ssh: m.ssh }))));
  return el(
    'section',
    { class: 'card add-server' },
    el('h3', {}, 'Add a server'),
    el('p', { class: 'muted' }, 'Any machine you reach with ssh. cchand is installed there if it is missing, after you agree.'),
    el('form', { class: 'reply', onsubmit: submit }, el('label', { class: 'field grow' }, icon('prompt', 16), ssh), name, el('button', { type: 'submit', class: 'ghost' }, 'Add')),
    error,
    known.length === 0 ? null : el('ul', { class: 'facts' }, known),
  );
}

function nameForm(app) {
  const input = el('input', { id: 'my-name', value: app.data.me.name, maxlength: '40', autocomplete: 'off' });
  const error = el('p', { class: 'error', role: 'alert' });
  const save = async (e) => {
    e.preventDefault();
    const r = await app.call('POST', '/api/me/name', { name: input.value.trim() });
    if (!r.json.ok) return void (error.textContent = r.json.message);
    await app.reload();
  };
  return [el('h3', {}, el('label', { for: 'my-name' }, 'Name')), el('form', { class: 'reply', onsubmit: save }, input, el('button', { type: 'submit', class: 'ghost' }, 'Rename')), el('p', { class: 'muted small' }, 'The servers and the phone show it.'), error];
}

/** The repository as its origin names it: `acme/api` of `git@github.com:acme/api.git`. */
const repoOf = (remote) => /([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote)?.[1] ?? remote;

export function checkoutDialog(app, c) {
  const dir = el('input', { class: 'wide', value: c.dir, autocomplete: 'off', spellcheck: 'false', 'aria-label': `Checkout of ${c.remote}` });
  const error = el('p', { class: 'error', role: 'alert' });
  const send = async (action, body) => {
    const r = await app.call('POST', `/api/checkouts/${action}`, { remote: c.remote, ...body });
    if (!r.json.ok) return void (error.textContent = r.json.message);
    m.close();
    await app.reload();
  };
  const save = (e) => {
    e.preventDefault();
    void send('choose', { dir: dir.value.trim() });
  };
  const m = modal(
    el('h2', {}, `Where ${repoOf(c.remote)} comes back to`),
    el('p', { class: 'muted small mono' }, c.remote),
    el('form', { onsubmit: save }, dir, error, el('div', { class: 'row end' }, button('Forget it', () => void send('forget', {}), { look: 'bad', big: true, title: 'The next session of it taken here asks again' }), el('span', { class: 'grow' }), button('Cancel', () => m.close(), { big: true }), el('button', { type: 'submit' }, 'Save'))),
  );
  return m;
}

/** What a server asked, in words: `title` is the session's, when the log names one. */
const ASKED = {
  list: () => 'looked at your sessions',
  'get-session': (title) => `read ${title}`,
  'get-code': (title) => `read the code of ${title}`,
  'confirm-handoff': (title) => `took ${title} over`,
  'put-session': (title) => `sent back ${title}`,
  'put-code': (title) => `sent back the code of ${title}`,
};

/** The log newest first, the same asked again and again as one line with its count. */
export function askedLines(app, entries) {
  const out = [];
  for (const e of entries.slice().reverse()) {
    const row = app.data.laptop.find((r) => r.id === e.id);
    const said = (ASKED[e.method] ?? (() => e.method))(row?.title ? `“${row.title}”` : 'a session');
    const who = app.servers.find((s) => s.ssh === e.server || s.name === e.server)?.name ?? e.server ?? 'A server';
    const refused = e.status >= 400 ? `, refused: ${(e.reason ?? String(e.status)).replaceAll('_', ' ')}` : '';
    const text = `${who} ${said}${refused}`;
    const last = out.at(-1);
    if (last?.text === text) last.times += 1;
    else out.push({ at: e.at, text, times: 1, refused: refused !== '' });
  }
  return out;
}

function laptopPane(app, { checkouts, log }) {
  const lines = askedLines(app, log);
  const shown = app.ui.logOpen ? lines : lines.slice(0, LOG_SHOWN);
  const today = new Date().toDateString();
  const when = (at) => (new Date(at).toDateString() === today ? clock(at) : new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' }));
  return el(
    'aside',
    { class: 'laptop' },
    el('h2', {}, 'This laptop'),
    nameForm(app),
    el('h3', {}, 'Where sessions come back to'),
    checkouts.length === 0 ? el('p', { class: 'muted small' }, 'None chosen yet: a session taken here asks for its checkout the first time.') : el('ul', { class: 'checkouts' }, checkouts.map((c) => el('li', { 'data-remote': c.remote }, el('div', { class: 'grow' }, el('b', { title: c.remote }, repoOf(c.remote)), el('small', { class: 'mono' }, c.dir)), button('Change', () => checkoutDialog(app, c), { look: 'quiet' })))),
    el('h3', {}, 'What servers asked of it'),
    lines.length === 0 ? el('p', { class: 'muted small' }, 'Nothing yet.') : el('ul', { class: 'asked' }, shown.map((l) => el('li', {}, el('time', { datetime: l.at, title: new Date(l.at).toLocaleString() }, when(l.at)), el('span', { class: l.refused ? 'warn' : '' }, l.text, l.times > 1 ? ` (${l.times} times)` : '')))),
    lines.length > shown.length ? button(`Show all ${lines.length}`, () => ((app.ui.logOpen = true), void app.reload()), { look: 'quiet' }) : null,
  );
}

/** A reachable server's answer to a GET through its link, or null. */
async function read(app, s, route) {
  if (s.state !== 'ready') return null;
  const r = await app.call('GET', `${via(s.name)}/${route}`);
  return r.json?.ok === true ? r.json : null;
}

/** Loads what the page shows beyond the session list: each reachable server's status, bot and tunnel; the checkouts, the log. */
export async function loadServers(app) {
  const one = async (s) => {
    const [status, telegram, tunnel] = await Promise.all(['status', 'telegram', 'tunnel'].map((route) => read(app, s, route)));
    return { status, telegram, tunnel };
  };
  const [each, checkouts, log] = await Promise.all([Promise.all(app.servers.map(one)), app.call('GET', '/api/checkouts'), app.call('GET', '/api/client-log')]);
  return { each, checkouts: checkouts.json.checkouts ?? [], log: log.json.entries ?? [] };
}

export function serversBar() {
  const add = () => {
    const field = document.getElementById('add-ssh');
    field?.scrollIntoView({ block: 'center' });
    field?.focus();
  };
  return [[{ id: 'add', kind: 'button', label: 'Add a server', title: 'Add a server', icon: 'plus', primary: true }], add];
}

export function serversPage(app, extra) {
  return [el('div', { class: 'cards' }, app.servers.map((s, i) => serverCard(app, s, extra.each[i])), addCard(app)), laptopPane(app, extra)];
}
