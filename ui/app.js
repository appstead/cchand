// The cchand page. Text from the server goes in with textContent only, never as HTML.

const app = document.getElementById('app');

// In Telegram the page opens with what Telegram signed in its address (#tgWebAppData=…): read once, then the address is
// the page's own again. The session it buys is kept for this tab only, so a reload inside Telegram keeps it.
const tg = {
  initData: new URLSearchParams(location.hash.slice(1)).get('tgWebAppData'),
  token: sessionStorage.getItem('cchand-tg'),
  routes: JSON.parse(sessionStorage.getItem('cchand-tg-routes') ?? 'null'),
};
// A bot's Open button names what it is about: `/?session=<id>`, or `/?open=settings` to sign Claude in again.
const opened = new URLSearchParams(location.search).get('session');
const openAt = /^[0-9a-f-]{36}$/.test(opened ?? '') ? `#/session/${opened}` : new URLSearchParams(location.search).get('open') === 'settings' ? '#/settings' : null;
if (tg.initData || openAt) history.replaceState(null, '', `${location.pathname}${openAt ?? (tg.initData ? '#/sessions' : location.hash)}`);
const inTelegram = () => tg.initData !== null || tg.token !== null;

/** Whether this page may make a call: all of them on the server's page, the phone's list in Telegram. */
const can = (key) => !inTelegram() || (tg.routes ?? []).includes(key);

/** Signs the Mini App in with what Telegram signed; true when it got a session. */
async function signInTelegram() {
  if (!tg.initData) return false;
  const initData = tg.initData;
  tg.initData = '';
  const res = await fetch('/api/miniapp/auth', { method: 'POST', headers: { 'x-cchand': '1', 'content-type': 'application/json' }, body: JSON.stringify({ initData }) });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) return (telegramScreen(json.message ?? 'Telegram could not sign you in'), false);
  [tg.token, tg.routes] = [json.token, json.routes];
  sessionStorage.setItem('cchand-tg', json.token);
  sessionStorage.setItem('cchand-tg-routes', JSON.stringify(json.routes));
  return true;
}

function telegramScreen(message) {
  clearInterval(store.timer);
  sessionStorage.removeItem('cchand-tg');
  tg.token = null;
  app.replaceChildren(el('main', { class: 'narrow' }, el('h1', {}, 'cchand'), el('p', {}, message), el('p', { class: 'muted small' }, 'Close this and open it again from the cchand bot in Telegram.')));
}

/** Builds an element: el('p', {class: 'muted'}, 'text', child). Attributes starting with "on" are listeners. */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

/** A call to the API; a change carries the header the server asks of every change. */
async function api(method, path, body, again = true) {
  const init = { method, headers: {} };
  if (tg.token) init.headers['x-cchand-tg'] = tg.token;
  if (method !== 'GET') {
    init.headers['x-cchand'] = '1';
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, init);
  const json = await res.json().catch(() => ({ ok: false, message: 'the server answered with something that is not JSON' }));
  if (res.status === 401) {
    if (json.reason === 'not_signed_in') {
      if (again && (await signInTelegram())) return api(method, path, body, false);
      if (tg.initData !== '') telegramScreen('This page is not signed in.');
    } else pairingScreen();
    throw new Error('not signed in');
  }
  return { status: res.status, json };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

const short = (id) => id.slice(0, 8);

const STATE_LABEL = { active: 'active', idle: 'idle', handed: 'handed', running: 'running', waiting: 'waiting for you', stopped: 'stopped' };

const store = { status: null, sessions: null, laptop: null, timer: null };

async function refreshStatus() {
  const r = await api('GET', '/api/status');
  if (r.json.ok) store.status = r.json;
  renderStatus();
}

async function refreshSessions() {
  const r = await api('GET', '/api/sessions');
  if (!r.json.ok) return;
  store.sessions = r.json.sessions;
  store.laptop = r.json.laptop;
}

function renderStatus() {
  const box = document.getElementById('status');
  if (box === null) return;
  const s = store.status;
  if (s === null) return box.replaceChildren(el('span', { class: 'muted' }, 'checking…'));
  const login = s.claude.claude === null ? ['bad', 'claude not installed'] : s.claude.login.state === 'signed-in' ? ['ok', 'Claude signed in'] : s.claude.login.state === 'expired' ? ['warn', 'Claude login expired'] : ['warn', 'Claude not signed in'];
  box.replaceChildren(
    el('div', {}, el('span', { class: `dot ${login[0]}` }), login[1]),
    el('div', {}, el('span', { class: `dot ${s.laptop.connected ? 'ok' : 'off'}` }), s.laptop.connected ? 'laptop connected' : 'laptop not connected'),
  );
}

const NAV = [
  ['#/sessions', 'Sessions'],
  ['#/server', 'Server'],
  ['#/settings', 'Settings'],
];

function layout(active, ...content) {
  const links = NAV.map(([href, label]) => el('a', { href, class: href === active ? 'on' : null }, label));
  app.replaceChildren(
    el('div', { class: 'shell' }, el('nav', { class: 'side' }, el('div', { class: 'brand' }, 'cchand'), ...links, el('div', { id: 'status', class: 'status' })), el('section', { class: 'content' }, ...content)),
    el('nav', { class: 'tabbar' }, ...NAV.map(([href, label]) => el('a', { href, class: href === active ? 'on' : null }, label))),
  );
  renderStatus();
}

function offlineBanner() {
  if (store.laptop === null || store.laptop.connected) return null;
  return el('div', { class: 'banner' }, 'The laptop is not connected: only sessions on the server are listed. On the laptop run ', el('code', {}, 'npx cchand connect --to <this server>'), '.');
}

let sessionsTab = 'all';

function actionsFor(row) {
  if (row.where === 'server') {
    return [el('button', { class: 'ghost', onclick: () => (location.hash = `#/session/${row.id}`) }, 'Open'), el('button', { onclick: () => bringBackDialog(row) }, 'Bring back')];
  }
  if (row.state === 'handed') return [el('span', { class: 'muted' }, `on ${row.handedTo ?? 'a server'}`)];
  const busy = row.state === 'active';
  return [el('button', { disabled: busy, title: busy ? 'Claude is writing it right now' : null, onclick: () => sendDialog(row) }, 'Send')];
}

function sessionsView() {
  const rows = (store.sessions ?? []).filter((r) => sessionsTab === 'all' || r.where === sessionsTab);
  const tabs = ['all', 'laptop', 'server'].map((t) =>
    el('button', { class: `tab ${t === sessionsTab ? 'on' : ''}`, onclick: () => ((sessionsTab = t), render()) }, t[0].toUpperCase() + t.slice(1)),
  );
  const table =
    store.sessions === null
      ? el('p', { class: 'muted' }, 'Loading…')
      : rows.length === 0
        ? el('p', { class: 'muted' }, 'No sessions here.')
        : el(
            'table',
            { class: 'sessions' },
            el('thead', {}, el('tr', {}, ...['Session', 'Project', 'Where', 'State', 'Updated', ''].map((h) => el('th', {}, h)))),
            el(
              'tbody',
              {},
              rows.map((r) =>
                el(
                  'tr',
                  {},
                  el('td', {}, el('div', { class: 'mono' }, short(r.id)), r.question ? el('div', { class: 'question' }, r.question) : null),
                  el('td', { title: r.cwd ?? '' }, r.project ?? '—'),
                  el('td', {}, r.where),
                  el('td', {}, el('span', { class: `badge ${r.state}` }, STATE_LABEL[r.state] ?? r.state)),
                  el('td', { class: 'muted' }, ago(r.updatedAt)),
                  el('td', { class: 'actions' }, actionsFor(r)),
                ),
              ),
            ),
          );
  layout('#/sessions', el('h1', {}, 'Sessions'), offlineBanner(), el('div', { class: 'tabs' }, tabs), table);
}

function card(row) {
  const waiting = row.state === 'waiting';
  return el(
    'div',
    { class: `card ${waiting ? 'waiting' : ''}` },
    el('div', { class: 'title' }, row.project ?? short(row.id)),
    el('div', { class: 'muted small' }, `${short(row.id)} · ${ago(row.updatedAt)}`),
    row.question ? el('p', {}, row.question) : null,
    el('div', { class: 'row' }, waiting ? el('button', { onclick: () => (location.hash = `#/session/${row.id}`) }, 'Reply…') : null, el('button', { class: 'ghost', onclick: () => (location.hash = `#/session/${row.id}`) }, 'Open')),
  );
}

function serverView() {
  const here = (store.sessions ?? []).filter((r) => r.where === 'server');
  const groups = [
    ['Waiting for you', here.filter((r) => r.state === 'waiting'), 'warn'],
    ['Running', here.filter((r) => r.state === 'running'), 'ok'],
    ['Idle', here.filter((r) => r.state === 'idle' || r.state === 'stopped'), 'muted'],
  ];
  const body =
    store.sessions === null
      ? [el('p', { class: 'muted' }, 'Loading…')]
      : here.length === 0
        ? [el('p', { class: 'muted' }, 'Nothing runs on the server. Send a session from Sessions.')]
        : groups.filter(([, list]) => list.length > 0).map(([title, list, tone]) => el('div', {}, el('h2', { class: tone }, `${title} · ${list.length}`), list.map(card)));
  layout('#/server', el('h1', {}, 'Server'), ...body);
}

let paneTimer = null;

function sessionView(id) {
  const row = (store.sessions ?? []).find((r) => r.id === id);
  const pane = el('pre', { class: 'pane' }, 'Loading…');
  const input = el('input', { class: 'wide', placeholder: 'Reply to Claude…', maxlength: '4000', autocomplete: 'off' });
  const error = el('p', { class: 'error', role: 'alert' });
  const form = el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await api('POST', '/api/reply', { id, text: input.value });
        if (!r.json.ok) return (error.textContent = r.json.message);
        input.value = '';
        await loadPane();
      },
    },
    input,
    el('button', { type: 'submit' }, 'Send'),
  );
  async function loadPane() {
    const r = await api('GET', `/api/pane?id=${encodeURIComponent(id)}`);
    if (!r.json.ok) return (pane.textContent = r.json.message);
    pane.textContent = r.json.running ? r.json.tail : '(Claude does not run in tmux for this session)';
    pane.scrollTop = pane.scrollHeight;
  }
  layout(
    '#/server',
    el('h1', {}, row?.project ?? short(id)),
    el('p', { class: 'muted mono' }, id),
    row?.question ? el('div', { class: 'card waiting' }, el('div', { class: 'title' }, 'Claude asks'), el('p', {}, row.question)) : null,
    pane,
    form,
    error,
    el('p', { class: 'muted small' }, 'Typed into the session as one line, then Enter. To choose in a menu, join it: ', el('code', {}, `tmux attach -t =cchand-${id}`)),
    el('div', { class: 'row' }, row ? el('button', { onclick: () => bringBackDialog(row) }, 'Bring back to the laptop') : null),
  );
  void loadPane();
  paneTimer = setInterval(() => void loadPane(), 3000);
}

function modal(...content) {
  const box = el('div', { class: 'modal' }, ...content);
  const back = el('div', { class: 'backdrop' }, box);
  document.body.append(back);
  return { box, close: () => back.remove() };
}

function check(ok, text, detail) {
  return el('li', { class: ok === true ? 'ok' : ok === false ? 'bad' : 'info' }, el('span', { class: 'dot' }), el('div', {}, text, detail ? el('div', { class: 'muted small' }, detail) : null));
}

function sendDialog(row) {
  const ready = store.status?.claude.ready === true;
  const connected = store.laptop?.connected === true;
  const m = modal(
    el('h2', {}, `Send ${row.project ?? short(row.id)} to the server`),
    el(
      'ul',
      { class: 'checks' },
      check(row.state !== 'active', 'Not active on the laptop', row.state === 'active' ? 'Claude is writing it; wait until it stops.' : null),
      check(connected, 'Laptop connected'),
      check(ready, 'Server ready: claude installed and signed in', ready ? null : 'Settings → Claude account'),
      check(null, 'Unsaved work goes as a WIP commit; a credential in it stops the send and is named by file and kind'),
    ),
    el('p', { class: 'muted small' }, 'What goes: the transcript; CLAUDE.md, skills, agents, commands and hooks; the repository as a git bundle. Never: ~/.claude.json, credentials, MCP tokens, .env.'),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', onclick: () => m.close() }, 'Cancel'), el('button', { disabled: !(ready && connected && row.state !== 'active'), onclick: () => start('send', row, m) }, 'Send')),
  );
}

function bringBackDialog(row) {
  const connected = store.laptop?.connected === true;
  const m = modal(
    el('h2', {}, `Bring ${row.project ?? short(row.id)} back to the laptop`),
    el(
      'ul',
      { class: 'checks' },
      check(connected, 'Laptop connected'),
      check(row.state !== 'running', 'Claude is not writing it', row.state === 'running' ? 'Let it finish first.' : null),
      check(null, "Claude stops on the server; its work comes as the branch handoff/<id>, your checkout untouched"),
      check(null, 'If the laptop copy was written meanwhile, both are kept: the server copy goes on under a new id'),
    ),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', onclick: () => m.close() }, 'Cancel'), el('button', { disabled: !connected, onclick: () => start('bring-back', row, m) }, 'Bring back')),
  );
}

async function start(kind, row, m) {
  const r = await api('POST', kind === 'send' ? '/api/send' : '/api/bring-back', { id: row.id });
  if (!r.json.ok && r.json.job === undefined) {
    m.box.append(el('p', { class: 'error' }, r.json.message));
    return;
  }
  await follow(r.json.job, row, m);
}

const OUTCOME = {
  created: 'The transcript is on the laptop.',
  updated: "The server's transcript is in place on the laptop; the one it replaced is kept beside it.",
  unchanged: 'The transcript is the same as on the laptop.',
  'here-ahead': 'The laptop copy holds more than the server: it is kept as it is.',
  forked: 'Both copies went on: the laptop copy is as it was, the server copy is a new session.',
};

/** Shows a job's steps as they go (screen 2b), then how it ended. */
async function follow(job, row, m) {
  const list = el('ul', { class: 'steps' });
  const bar = el('div', { class: 'bar' }, el('div'));
  const end = el('div');
  m.box.replaceChildren(el('h2', {}, job.kind === 'send' ? 'Sending…' : 'Bringing back…'), el('p', { class: 'muted' }, `${row.project ?? short(row.id)} · ${short(row.id)}`), list, bar, end);
  for (;;) {
    list.replaceChildren(...job.steps.map((s) => el('li', { class: s.state }, el('span', { class: 'dot' }), el('span', {}, s.label), el('span', { class: 'muted small' }, s.state))));
    const done = job.steps.filter((s) => s.state === 'done').length;
    bar.firstChild.style.width = `${Math.round((done / job.steps.length) * 100)}%`;
    if (job.state !== 'running') break;
    await pause(1000);
    const r = await api('GET', `/api/job?id=${encodeURIComponent(job.id)}`);
    if (!r.json.ok) {
      end.append(el('p', { class: 'error' }, r.json.message));
      break;
    }
    job = r.json.job;
  }
  m.box.querySelector('h2').textContent = job.state === 'done' ? (job.kind === 'send' ? 'Sent' : 'Back on the laptop') : 'Stopped';
  if (job.state === 'failed') {
    end.append(el('p', { class: 'error' }, job.failure.message));
    if (job.failure.findings) end.append(el('ul', { class: 'findings' }, job.failure.findings.map((f) => el('li', {}, el('code', {}, `${f.file}${f.line === null ? '' : `:${f.line}`}`), ` ${f.what}`))));
  } else if (job.kind === 'send') {
    end.append(el('p', {}, 'Claude runs it on the server now. You can close this: reply from the phone when it asks.'), el('p', { class: 'muted small' }, 'Join it there: ', el('code', {}, job.result.attach.join(' '))));
    if (job.result.trust === 'unrecognized') end.append(el('p', { class: 'warn' }, 'Claude shows a screen cchand did not recognize: open the session and answer it.'));
  } else {
    end.append(el('p', {}, OUTCOME[job.result.outcome] ?? job.result.outcome));
    if (job.result.forkId) end.append(el('p', {}, 'Resume the server copy: ', el('code', {}, `claude --resume ${job.result.forkId}`)));
    if (job.result.writtenHereAfterHandoff) end.append(el('p', { class: 'warn' }, 'The laptop copy was written after it was sent: two machines wrote the session.'));
    if (job.result.branch) end.append(el('p', { class: 'muted small' }, "The server's work is on ", el('code', {}, job.result.branch), '. Take it: ', el('code', {}, `git stash push -u && git switch ${job.result.branch}`)));
  }
  end.append(el('div', { class: 'row end' }, el('button', { onclick: () => (m.close(), void reload()) }, 'Close')));
}

function claudeCard() {
  const s = store.status;
  const box = el('div', { class: 'panel' });
  const login = s?.claude.login;
  const state = s === null ? 'checking…' : s.claude.claude === null ? 'claude is not installed on the server' : login.state === 'signed-in' ? `Signed in${login.expiresAt ? ` · until ${new Date(login.expiresAt).toLocaleString()}` : ''}` : login.state === 'expired' ? 'The login expired: sign in again' : 'Not signed in: sending is blocked until it is';
  const steps = el('div');
  const error = el('p', { class: 'error', role: 'alert' });
  const begin = el(
    'button',
    {
      onclick: async () => {
        begin.disabled = true;
        error.textContent = '';
        steps.replaceChildren(el('p', { class: 'muted' }, 'Starting claude auth login on the server…'));
        const r = await api('POST', '/api/claude/login');
        begin.disabled = false;
        if (!r.json.ok) return (steps.replaceChildren(), (error.textContent = r.json.message));
        if (!r.json.url.startsWith('https://claude.ai/')) return (error.textContent = 'the sign-in link is not on claude.ai');
        const code = el('input', { class: 'wide', placeholder: 'Paste the code', autocomplete: 'off', spellcheck: 'false' });
        steps.replaceChildren(
          el('ol', {}, el('li', {}, 'Open ', el('a', { href: r.json.url, target: '_blank', rel: 'noopener noreferrer' }, 'the sign-in page'), ' and approve.'), el('li', {}, 'Copy the code it shows.'), el('li', {}, 'Paste it here.')),
          el(
            'form',
            {
              class: 'reply',
              onsubmit: async (e) => {
                e.preventDefault();
                error.textContent = '';
                const done = await api('POST', '/api/claude/login/code', { code: code.value });
                if (!done.json.ok) return (error.textContent = done.json.message);
                await refreshStatus();
                render();
              },
            },
            code,
            el('button', { type: 'submit' }, 'Sign in'),
          ),
          el('button', { class: 'ghost', onclick: async () => (await api('POST', '/api/claude/login/cancel'), steps.replaceChildren()) }, 'Cancel'),
        );
        code.focus();
      },
    },
    login?.state === 'signed-in' ? 'Sign in again' : 'Sign in',
  );
  box.append(el('h2', {}, 'Claude account on the server'), el('p', {}, state), el('p', { class: 'muted small' }, 'Same as `claude auth login`, in cchand’s own Claude folder on the server.'), begin, steps, error);
  return box;
}

const NOTICES = [
  ['needs-answer', 'Claude needs your answer'],
  ['finished', 'Claude finished'],
  ['moved', 'A session handed over or brought back, and conflicts'],
  ['login', 'Claude’s sign-in on the server expired'],
  ['laptop', 'The laptop connected or went away'],
];

function noticesBox(t) {
  const error = el('p', { class: 'error', role: 'alert' });
  const box = el(
    'fieldset',
    { class: 'notices' },
    el('legend', {}, 'The bot tells you when'),
    ...NOTICES.map(([key, label]) =>
      el(
        'label',
        { class: 'check' },
        el('input', {
          type: 'checkbox',
          checked: t.notify?.[key] === true,
          disabled: !can('POST /api/telegram/notify'),
          onchange: async (e) => {
            error.textContent = '';
            const r = await api('POST', '/api/telegram/notify', { notify: { [key]: e.target.checked } });
            if (!r.json.ok) [error.textContent, e.target.checked] = [r.json.message, !e.target.checked];
          },
        }),
        label,
      ),
    ),
    error,
  );
  return box;
}

function telegramCard(t) {
  const bot = t.bot;
  const box = el('div', { class: 'panel' });
  const error = el('p', { class: 'error', role: 'alert' });
  const token = el('input', { class: 'wide', type: 'password', placeholder: '123456789:AA…', autocomplete: 'off', spellcheck: 'false' });
  const save = el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await api('POST', '/api/telegram/token', { token: token.value });
        token.value = '';
        if (!r.json.ok) return (error.textContent = r.json.message);
        render();
      },
    },
    token,
    el('button', { type: 'submit' }, bot.set ? 'Replace' : 'Save'),
  );
  const state = !bot.set
    ? 'No bot yet.'
    : bot.problem
      ? el('span', { class: 'warn' }, `Bot ${bot.botId}: ${bot.problem}`)
      : bot.running
        ? `Bot ${bot.username ? `@${bot.username}` : bot.botId} is running.`
        : `Bot ${bot.botId}: not running.`;
  const pairing = el('div');
  if (bot.set && bot.running && can('GET /api/telegram')) {
    const who = t.paired ? `Answers ${t.paired.name}, paired ${new Date(t.paired.pairedAt).toLocaleString()}.` : 'Not paired with anyone yet: it answers no one.';
    const pairButton = el(
      'button',
      {
        class: t.paired ? 'ghost' : '',
        onclick: async () => {
          error.textContent = '';
          const r = await api('POST', '/api/telegram/pair');
          if (!r.json.ok) return (error.textContent = r.json.message);
          pairing.replaceChildren(
            el('p', {}, 'On your phone, send the bot ', el('code', {}, `/start ${r.json.code}`), ` within 10 minutes${r.json.link ? ', or open ' : '.'}`, r.json.link ? el('a', { href: r.json.link, target: '_blank', rel: 'noopener noreferrer' }, r.json.link) : ''),
            el('p', { class: 'muted small' }, 'This page does not change by itself: reload it once the bot says it is paired.'),
          );
        },
      },
      t.paired ? 'Pair again' : 'Pair your Telegram',
    );
    pairing.append(
      el('p', {}, who),
      t.paired ? el('p', { class: 'muted small' }, 'Pairing again replaces whom the bot answers.') : '',
      t.paired ? noticesBox(t) : '',
      el('div', { class: 'row' }, can('POST /api/telegram/pair') ? pairButton : '', t.paired ? el('button', { class: 'ghost', onclick: async () => (await api('POST', '/api/telegram/unpair'), render()) }, 'Unpair') : ''),
    );
  }
  box.replaceChildren(
    el('h2', {}, 'Telegram bot'),
    el('p', {}, state),
    pairing,
    inTelegram() ? '' : el('p', { class: 'muted small' }, 'cchand’s own bot, from @BotFather; this page opens in it as a Mini App. The token is kept on the server (0600) and never shown again. From a terminal: ', el('code', {}, 'cchand telegram token'), ', then restart ', el('code', {}, 'cchand serve'), '.'),
    can('POST /api/telegram/token') ? save : '',
    bot.set && can('POST /api/telegram/token/clear') ? el('button', { class: 'ghost', onclick: async () => (await api('POST', '/api/telegram/token/clear'), render()) }, 'Remove') : '',
    error,
  );
  return box;
}

const TUNNEL_NOTES = {
  '': 'Off: the page is reached only over ssh -L or Tailscale, and Telegram cannot open it.',
  cloudflared: 'A Cloudflare quick tunnel: a new trycloudflare.com address at each start. Cloudflare ends the TLS, so it can read what passes.',
  ngrok: 'ngrok, signed in on the server (ngrok config add-authtoken). ngrok ends the TLS, so it can read what passes.',
  ssh: 'Your own server: ssh -R to a port on its loopback, which Caddy or nginx serves at your https address. Only you read what passes.',
};

function tunnelCard(t) {
  const box = el('div', { class: 'panel' });
  const error = el('p', { class: 'error', role: 'alert' });
  const choice = el('select', {}, ...['', 'cloudflared', 'ngrok', 'ssh'].map((v) => el('option', { value: v, selected: (t.settings.tunnel ?? '') === v }, v === '' ? 'Off' : v)));
  const note = el('p', { class: 'muted small' });
  const host = el('input', { class: 'wide', placeholder: 'user@your-server, or a Host of ~/.ssh/config', value: t.settings.server.host, spellcheck: 'false' });
  const url = el('input', { class: 'wide', placeholder: 'https://cchand.example.com', value: t.settings.server.url, spellcheck: 'false' });
  const port = el('input', { type: 'number', min: '1', max: '65535', value: String(t.settings.server.port) });
  const server = el('div', { class: 'fields' }, el('label', {}, 'ssh host', host), el('label', {}, 'Its https address', url), el('label', {}, 'Port on its loopback', port));
  const shown = () => {
    note.textContent = TUNNEL_NOTES[choice.value];
    server.hidden = choice.value !== 'ssh';
  };
  choice.addEventListener('change', shown);
  shown();
  const stateLine = (st) => (st.url !== null ? el('p', {}, 'Address: ', el('code', {}, st.url)) : el('p', { class: st.problem ? 'warn' : 'muted' }, st.problem ?? 'Starting…'));
  let state = t.settings.tunnel === null ? el('p') : stateLine(t.state);
  // A tunnel gets its address a few seconds after it starts; the line follows it while this card is shown.
  const follow = async () => {
    await pause(2000);
    if (!box.isConnected) return;
    const r = await api('GET', '/api/tunnel').catch(() => null);
    if (!r?.json.ok || r.json.settings.tunnel === null || !box.isConnected) return;
    const next = stateLine(r.json.state);
    state.replaceWith(next);
    state = next;
    if (r.json.state.url === null && r.json.state.problem === null) void follow();
  };
  if (t.settings.tunnel !== null && t.state.url === null && t.state.problem === null) void follow();
  const save = el(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await api('POST', '/api/tunnel', { tunnel: choice.value === '' ? null : choice.value, server: { host: host.value.trim(), url: url.value.trim(), port: Number(port.value) } });
        if (!r.json.ok) return (error.textContent = r.json.message);
        render();
      },
    },
    choice,
    server,
    el('button', { type: 'submit' }, 'Save'),
  );
  box.append(el('h2', {}, 'Tunnel for the Mini App'), state, note, save, el('p', { class: 'muted small' }, 'Through it only the Telegram Mini App signs in; pairing and this browser’s cookie work only here.'), error);
  return box;
}

async function settingsView() {
  layout('#/settings', el('h1', {}, 'Settings'), el('p', { class: 'muted' }, 'Loading…'));
  const [tg, me, tunnel] = await Promise.all([api('GET', '/api/telegram'), api('GET', '/api/me'), api('GET', '/api/tunnel')]);
  layout(
    '#/settings',
    el('h1', {}, 'Settings'),
    claudeCard(),
    telegramCard(tg.json.ok ? tg.json : { bot: { set: false } }),
    tunnel.json.ok ? tunnelCard(tunnel.json) : '',
    me.json.via === 'telegram'
      ? el('div', { class: 'panel' }, el('h2', {}, 'This phone'), el('p', { class: 'muted small' }, `Signed in through Telegram as ${me.json.device?.name ?? ''}. The bot’s token, pairing and the tunnel are changed on the server’s page.`))
      : el('div', { class: 'panel' }, el('h2', {}, 'This browser'), el('p', { class: 'muted small' }, `Paired ${me.json.device ? new Date(me.json.device.pairedAt).toLocaleString() : ''}. A new device: run `, el('code', {}, 'cchand pair'), ' on the server.')),
  );
}

function pairingScreen() {
  clearInterval(store.timer);
  const input = el('input', { id: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD-EFGH', maxlength: '16' });
  const error = el('p', { class: 'error', role: 'alert' });
  const button = el('button', { type: 'submit' }, 'Pair');
  const form = el(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        error.textContent = '';
        const r = await api('POST', '/api/pair', { code: input.value, name: navigator.userAgent.slice(0, 80) }).catch(() => null);
        button.disabled = false;
        if (r?.json.ok) return start0();
        error.textContent = r?.json.message ?? 'pairing failed';
      },
    },
    el('label', { for: 'code' }, 'Pairing code'),
    input,
    button,
    error,
  );
  app.replaceChildren(el('main', { class: 'narrow' }, el('h1', {}, 'Pair this browser'), el('p', { class: 'muted' }, 'Enter the code `cchand serve` printed on the server. `cchand pair` prints a new one.'), el('div', { class: 'panel' }, form)));
  input.focus();
}

function render() {
  clearInterval(paneTimer);
  for (const open of document.querySelectorAll('.backdrop')) open.remove();
  const hash = location.hash || '#/sessions';
  const session = /^#\/session\/([0-9a-f-]{36})$/.exec(hash);
  if (session) return sessionView(session[1]);
  if (hash === '#/server') return serverView();
  if (hash === '#/settings') return void settingsView();
  return sessionsView();
}

async function reload() {
  await Promise.all([refreshSessions(), refreshStatus()]);
  if (!document.querySelector('.backdrop') && !location.hash.startsWith('#/settings') && !location.hash.startsWith('#/session/')) render();
}

async function start0() {
  if (inTelegram()) {
    document.body.classList.add('telegram');
    await api('GET', '/api/me');
  } else {
    const r = await fetch('/api/me');
    const reason = r.status === 401 ? (await r.json().catch(() => ({}))).reason : null;
    if (reason === 'not_signed_in') return telegramScreen('This is cchand’s address for Telegram.');
    if (r.status === 401) return pairingScreen();
  }
  await Promise.all([refreshSessions(), refreshStatus()]);
  render();
  clearInterval(store.timer);
  store.timer = setInterval(() => void reload().catch(() => undefined), 5000);
}

window.addEventListener('hashchange', render);
start0().catch((e) => e.message !== 'not signed in' && app.replaceChildren(el('p', { class: 'error' }, `cannot reach the server: ${e.message}`)));
