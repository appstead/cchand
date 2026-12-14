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

/** A session's state in words; one that waits names the laptop it waits for. */
const stateLabel = (row) => (row.state === 'parked' && row.for ? `waits for ${row.for.name}` : (STATE_LABEL[row.state] ?? row.state));
const STATE_LABEL = { active: 'active', idle: 'idle', handed: 'handed', running: 'running', waiting: 'waiting for you', stopped: 'stopped', parked: 'waiting for a laptop' };

const store = { status: null, sessions: null, laptops: null, timer: null };

/** A laptop as the last list of sessions saw it; null for one it does not know. */
const laptopOf = (id) => (store.laptops ?? []).find((l) => l.id === id) ?? null;
const isConnected = (laptop) => laptop !== null && laptop !== undefined && laptopOf(laptop.id)?.connected === true;
/** Where a row is, in words: its laptop's name, or the server and the laptop it came from. */
const placeOf = (row) => (row.where === 'server' ? (row.from ? `server · from ${row.from.name}` : 'server') : (row.laptop?.name ?? 'laptop'));
/** The laptop a session here goes back to, in words. */
const backTo = (row) => row.from?.name ?? 'its laptop';
/** Whether a bring-back can reach that laptop now; one without a record goes to the connected laptop that lists it. */
const backOnline = (row) => (row.from ? isConnected(row.from) : (store.laptops ?? []).some((l) => l.connected));

async function refreshStatus() {
  const r = await api('GET', '/api/status');
  if (r.json.ok) store.status = r.json;
  renderStatus();
}

async function refreshSessions() {
  const r = await api('GET', '/api/sessions');
  if (!r.json.ok) return;
  store.sessions = r.json.sessions;
  store.laptops = r.json.laptops;
}

function renderStatus() {
  const box = document.getElementById('status');
  if (box === null) return;
  const s = store.status;
  if (s === null) return box.replaceChildren(el('span', { class: 'muted' }, 'checking…'));
  const login = s.claude.claude === null ? ['bad', 'claude not installed'] : s.claude.login.state === 'signed-in' ? ['ok', 'Claude signed in'] : s.claude.login.state === 'expired' ? ['warn', 'Claude login expired'] : ['warn', 'Claude not signed in'];
  box.replaceChildren(
    el('div', {}, el('span', { class: `dot ${login[0]}` }), login[1]),
    ...(s.laptops.length === 0 ? [el('div', {}, el('span', { class: 'dot off' }), 'no laptop yet')] : s.laptops.map((l) => el('div', {}, el('span', { class: `dot ${l.connected ? 'ok' : 'off'}` }), `${l.name} ${l.connected ? 'connected' : 'not connected'}`))),
  );
}

const NAV = [
  ['#/sessions', 'Sessions'],
  ['#/server', 'Server'],
  ['#/settings', 'Settings'],
];

function layout(active, ...content) {
  document.body.classList.remove('with-main');
  const links = NAV.map(([href, label]) => el('a', { href, class: href === active ? 'on' : null }, label));
  app.replaceChildren(
    el('div', { class: 'shell' }, el('nav', { class: 'side' }, el('div', { class: 'brand' }, 'cchand'), ...links, el('div', { id: 'status', class: 'status' })), el('section', { class: 'content' }, ...content)),
    el('nav', { class: 'tabbar' }, ...NAV.map(([href, label]) => el('a', { href, class: href === active ? 'on' : null }, label))),
  );
  renderStatus();
}

const CONNECT = 'npx cchand connect --to <this server>';

/** One banner for each laptop away, or one saying none has connected yet. */
function offlineBanners() {
  if (store.laptops === null) return [];
  if (store.laptops.length === 0) return [el('div', { class: 'banner' }, 'No laptop has connected yet. On a laptop run ', el('code', {}, CONNECT), '.')];
  return store.laptops
    .filter((l) => !l.connected)
    .map((l) => {
      const listed = l.cachedAt ? `its sessions are as it listed them at ${new Date(l.cachedAt).toLocaleTimeString()}` : 'its sessions are not listed';
      return el('div', { class: 'banner' }, `${l.name} is not connected: ${listed}. On it run `, el('code', {}, CONNECT), '.');
    });
}

let sessionsTab = 'all';

/** The tabs: all, each laptop by its name, the server. A laptop's tab is its id. */
const tabKeys = () => ['all', ...(store.laptops ?? []).map((l) => l.id), 'server'];
const tabLabel = (t) => (t === 'all' ? 'All' : t === 'server' ? 'Server' : (laptopOf(t)?.name ?? t));
function shownRows() {
  if (!tabKeys().includes(sessionsTab)) sessionsTab = 'all';
  return (store.sessions ?? []).filter((r) => sessionsTab === 'all' || (sessionsTab === 'server' ? r.where === 'server' : r.where === 'laptop' && r.laptop?.id === sessionsTab));
}

function actionsFor(row) {
  if (row.where === 'server' && row.state === 'parked') {
    return [el('button', { class: 'ghost', onclick: () => void runHereAgain(row) }, 'Run here again'), el('button', { onclick: () => bringBackDialog(row) }, 'Bring back')];
  }
  if (row.where === 'server') {
    return [el('button', { class: 'ghost', onclick: () => (location.hash = `#/session/${row.id}`) }, 'Open'), el('button', { class: 'ghost', onclick: () => moveDialog(row) }, 'Move to laptop…'), el('button', { onclick: () => bringBackDialog(row) }, 'Bring back')];
  }
  if (row.state === 'handed') return [el('span', { class: 'muted' }, `on ${row.handedTo ?? 'a server'}`)];
  const busy = row.state === 'active';
  return [el('button', { disabled: busy, title: busy ? 'Claude is writing it right now' : null, onclick: () => sendDialog(row) }, 'Send')];
}

function sessionsView() {
  const rows = shownRows();
  const tabs = tabKeys().map((t) => el('button', { class: `tab ${t === sessionsTab ? 'on' : ''}`, onclick: () => ((sessionsTab = t), render()) }, tabLabel(t)));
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
                  el('td', {}, placeOf(r)),
                  el('td', {}, el('span', { class: `badge ${r.state}` }, stateLabel(r))),
                  el('td', { class: 'muted' }, ago(r.updatedAt)),
                  el('td', { class: 'actions' }, actionsFor(r)),
                ),
              ),
            ),
          );
  layout('#/sessions', el('h1', {}, 'Sessions'), ...offlineBanners(), el('div', { class: 'tabs' }, tabs), table);
}

function card(row) {
  const waiting = row.state === 'waiting';
  return el(
    'div',
    { class: `card ${waiting ? 'waiting' : ''}` },
    el('div', { class: 'title' }, row.project ?? short(row.id)),
    el('div', { class: 'muted small' }, `${short(row.id)} · ${row.from ? `from ${row.from.name} · ` : ''}${ago(row.updatedAt)}`),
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
    ['Waiting for a laptop', here.filter((r) => r.state === 'parked'), 'muted'],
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
  if (row?.state === 'parked') return parkedView(row);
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
    el(
      'div',
      { class: 'row' },
      row?.state === 'parked' ? el('button', { class: 'ghost', onclick: () => void runHereAgain(row) }, 'Run here again') : row ? el('button', { class: 'ghost', onclick: () => moveDialog(row) }, 'Move to laptop…') : null,
      row ? el('button', { onclick: () => bringBackDialog(row) }, `Bring back to ${backTo(row)}`) : null,
    ),
  );
  void loadPane();
  paneTimer = setInterval(() => void loadPane(), 3000);
}

/** A session that waits for a laptop: Claude does not run, so there is no pane to show or type into. */
function parkedView(row) {
  layout(
    '#/server',
    el('h1', {}, row.project ?? short(row.id)),
    el('p', { class: 'muted mono' }, row.id),
    el('div', { class: 'card' }, el('div', { class: 'title' }, stateLabel(row)), el('p', {}, `Claude does not run here. On ${row.for?.name ?? 'that laptop'}, take it with `, el('code', {}, takeLine(row)), '.')),
    el('div', { class: 'row' }, el('button', { class: 'ghost', onclick: () => void runHereAgain(row) }, 'Run here again'), el('button', { onclick: () => bringBackDialog(row) }, `Bring back to ${backTo(row)}`)),
  );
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
  const connected = isConnected(row.laptop);
  const m = modal(
    el('h2', {}, `Send ${row.project ?? short(row.id)} from ${row.laptop.name} to the server`),
    el(
      'ul',
      { class: 'checks' },
      check(row.state !== 'active', `Not active on ${row.laptop.name}`, row.state === 'active' ? 'Claude is writing it; wait until it stops.' : null),
      check(connected, `${row.laptop.name} connected`),
      check(ready, 'Server ready: claude installed and signed in', ready ? null : 'Settings → Claude account'),
      check(null, 'Unsaved work goes as a WIP commit; a credential in it stops the send and is named by file and kind'),
    ),
    el('p', { class: 'muted small' }, 'What goes: the transcript; CLAUDE.md, skills, agents, commands and hooks; the repository as a git bundle. Never: ~/.claude.json, credentials, MCP tokens, .env.'),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', onclick: () => m.close() }, 'Cancel'), el('button', { disabled: !(ready && connected && row.state !== 'active'), onclick: () => start('send', row, m) }, 'Send')),
  );
}

// The server refuses a bring-back for two minutes after the transcript's last write (one writer at a time).
const WRITING_HINT = 'It wrote to the session in the last two minutes: bring it back once that settles.';
const WRITING_MOVE_HINT = 'It wrote to the session in the last two minutes: move it once that settles.';

function bringBackDialog(row) {
  const connected = backOnline(row);
  const m = modal(
    el('h2', {}, `Bring ${row.project ?? short(row.id)} back to ${backTo(row)}`),
    el(
      'ul',
      { class: 'checks' },
      check(connected, row.from ? `${row.from.name} connected` : 'A laptop that has it connected'),
      check(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? WRITING_HINT : null),
      check(null, "Claude stops on the server; its work comes as the branch handoff/<id>, your checkout untouched"),
      check(null, 'If the laptop copy was written meanwhile, both are kept: the server copy goes on under a new id'),
    ),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', onclick: () => m.close() }, 'Cancel'), el('button', { disabled: !connected, onclick: () => start('bring-back', row, m) }, 'Bring back')),
  );
}

/** What the laptop a session waits for runs to take it. */
const takeLine = (row) => `cchand take ${row.id} --from <this server>`;

/** Move to laptop: Claude stops here and the session waits on the server; the laptop takes it when it can. */
function moveDialog(row) {
  const laptops = store.laptops ?? [];
  let chosen = laptops.find((l) => l.id !== row.from?.id)?.id ?? laptops[0]?.id ?? null;
  const error = el('p', { class: 'error', role: 'alert' });
  const pick = laptops.map((l) =>
    el(
      'label',
      { class: 'switchrow' },
      el('span', {}, l.connected ? l.name : `${l.name} · offline`),
      el('input', { type: 'radio', name: 'laptop', value: l.id, checked: l.id === chosen, onchange: () => (chosen = l.id) }),
    ),
  );
  const m = modal(
    el('h2', {}, `Move ${row.project ?? short(row.id)} to a laptop`),
    laptops.length === 0 ? el('p', { class: 'muted' }, 'No laptop has connected to this server yet.') : el('div', {}, ...pick),
    el(
      'ul',
      { class: 'checks' },
      check(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? WRITING_MOVE_HINT : null),
      check(null, 'Claude stops here; the session and its work wait on the server', 'The laptop need not be connected: it takes the session when it runs ' + takeLine(row)),
      check(null, 'On that laptop the work comes as the branch handoff/<id> of its own checkout, untouched otherwise'),
    ),
    error,
    el('div', { class: 'row end' }, el('button', { class: 'ghost', onclick: () => m.close() }, 'Cancel'), el('button', { disabled: chosen === null, onclick: () => void park(row, chosen, error, () => m.close()) }, 'Move')),
  );
}

async function park(row, laptop, error, done) {
  const r = await api('POST', '/api/park', { id: row.id, laptop });
  if (!r.json.ok) return void (error.textContent = r.json.message);
  done();
  await reload();
  render();
}

async function runHereAgain(row) {
  const r = await api('POST', '/api/unpark', { id: row.id });
  await reload();
  render();
  if (!r.json.ok) alertLine(r.json.message);
}

/** A refusal with no dialog to show it in: at the top of the page, until the next draw. */
function alertLine(text) {
  app.prepend(el('p', { class: 'error', role: 'alert' }, text));
}

async function start(kind, row, m) {
  const r = await api('POST', kind === 'send' ? '/api/send' : '/api/bring-back', { id: row.id, laptop: row.laptop?.id });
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
  m.box.querySelector('h2').textContent = job.state === 'done' ? (job.kind === 'send' ? 'Sent' : `Back on ${job.result.laptop?.name ?? 'the laptop'}`) : 'Stopped';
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
  ['moved', 'A session handed over, brought back, or moved to another laptop, and conflicts'],
  ['login', 'Claude’s sign-in on the server expired'],
  ['laptop', 'A laptop connected or went away'],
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


// The phone's screens (7-12): the same calls as the desktop, laid out as Telegram shows a Mini App: a bar with the way
// back, one screen at a time, and one main action at the bottom in place of Telegram's own button.
const NARROW = window.matchMedia('(max-width: 700px)');
const phone = () => inTelegram() || NARROW.matches;
NARROW.addEventListener('change', () => render());

function phoneLayout({ title, sub, back, gear = false, action, body }) {
  clearInterval(paneTimer);
  const bar = el(
    'header',
    { class: 'pbar' },
    back ? el('a', { class: 'pback', href: back, 'aria-label': 'Back' }, '‹') : el('span', { class: 'pback' }),
    el('div', { class: 'ptitle' }, el('div', {}, title), sub ? el('div', { class: 'muted small' }, sub) : null),
    gear ? el('a', { class: 'pgear', href: '#/settings', 'aria-label': 'Settings' }, '⚙') : el('span', { class: 'pgear' }),
  );
  const main = action ? el('button', { class: `pmain ${action.tone ?? ''}`, disabled: action.disabled === true, onclick: action.onclick }, action.label) : null;
  document.body.classList.toggle('with-main', main !== null);
  app.replaceChildren(...[el('div', { class: 'phone' }, bar, el('section', { class: 'pbody' }, ...body)), main].filter((n) => n !== null));
}

function phoneBanners() {
  if (store.laptops === null) return [];
  if (store.laptops.length === 0) return [el('div', { class: 'pbanner' }, el('span', { class: 'dot warn' }), 'No laptop yet: run npx cchand connect on one')];
  return store.laptops
    .filter((l) => !l.connected)
    .map((l) => {
      const since = l.cachedAt ? new Date(l.cachedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
      return el('div', { class: 'pbanner' }, el('span', { class: 'dot warn' }), since ? `${l.name} offline since ${since} · its sessions are cached` : `${l.name} not connected: run npx cchand connect on it`);
    });
}

function phoneCard(row) {
  const go = row.where === 'server' ? `#/session/${row.id}` : row.state === 'handed' || !can('POST /api/send') ? null : `#/send/${row.id}/${row.laptop.id}`;
  return el(
    go ? 'a' : 'div',
    { class: `pcard ${row.state === 'waiting' ? 'waiting' : ''}`, href: go },
    el(
      'div',
      { class: 'pcard-main' },
      el('div', { class: 'title' }, row.project ?? short(row.id)),
      el('div', { class: 'muted small' }, `${short(row.id)} · ${placeOf(row)} · ${ago(row.updatedAt)}`),
      row.question ? el('div', { class: 'question' }, row.question) : null,
      el('span', { class: `badge ${row.state}` }, row.state === 'handed' ? `on ${row.handedTo ?? 'a server'}` : stateLabel(row)),
    ),
    go ? el('span', { class: 'chev' }, '›') : null,
  );
}

function phoneSessions() {
  const rows = shownRows();
  const tabs = el('div', { class: 'seg' }, ...tabKeys().map((t) => el('button', { class: t === sessionsTab ? 'on' : '', onclick: () => ((sessionsTab = t), render()) }, tabLabel(t))));
  const list = store.sessions === null ? [el('p', { class: 'muted' }, 'Loading…')] : rows.length === 0 ? [el('p', { class: 'muted' }, 'No sessions here.')] : rows.map(phoneCard);
  const sendable = (store.sessions ?? []).filter((r) => r.where === 'laptop' && r.state === 'idle');
  phoneLayout({
    title: 'cchand',
    sub: store.status ? (store.status.claude.ready ? 'server ready' : 'server: Claude not signed in') : null,
    gear: true,
    body: [tabs, ...phoneBanners(), ...list],
    action: can('POST /api/send') ? { label: 'Send a session…', disabled: sendable.length === 0, onclick: () => (location.hash = '#/send') } : null,
  });
}

function phonePick() {
  const sendable = (store.sessions ?? []).filter((r) => r.where === 'laptop' && r.state === 'idle');
  const groups = (store.laptops ?? []).map((l) => [l, sendable.filter((r) => r.laptop?.id === l.id)]).filter(([, rows]) => rows.length > 0);
  phoneLayout({
    title: 'Send a session',
    sub: 'from a laptop to the server',
    back: '#/sessions',
    body: [
      ...phoneBanners(),
      sendable.length === 0 ? el('p', { class: 'muted' }, 'No session on a laptop can go now: an active one waits until Claude stops writing it.') : null,
      ...groups.flatMap(([l, rows]) => [el('h3', {}, l.connected ? l.name : `${l.name} · offline`), ...rows.map(phoneCard)]),
    ],
  });
}

function phoneCheck(ok, title, detail) {
  const mark = ok === true ? ['ok', '✓'] : ok === false ? ['bad', '✕'] : ['info', 'i'];
  return el('div', { class: 'pcheck' }, el('span', { class: `mark ${mark[0]}` }, mark[1]), el('div', {}, el('div', { class: 'title' }, title), detail ? el('div', { class: 'muted small' }, detail) : null));
}

/** Runs a job on this screen and shows its steps (2b), then how it ended. */
function phoneJob(kind, row) {
  return async () => {
    const box = el('div');
    const r = await api('POST', kind === 'send' ? '/api/send' : '/api/bring-back', { id: row.id, laptop: row.laptop?.id });
    if (!r.json.ok && r.json.job === undefined) return void document.querySelector('.pbody')?.append(el('p', { class: 'error' }, r.json.message));
    phoneLayout({ title: kind === 'send' ? 'Sending' : 'Bringing back', sub: row.project ?? short(row.id), body: [box] });
    await follow(r.json.job, row, { box, close: () => (location.hash = kind === 'send' ? `#/session/${row.id}` : '#/sessions') });
  };
}

function phoneSend(id, laptopId) {
  const row = (store.sessions ?? []).find((r) => r.id === id && r.where === 'laptop' && r.laptop?.id === laptopId);
  if (!row) return phoneLayout({ title: 'Send', back: '#/sessions', body: [el('p', { class: 'muted' }, 'This session is not on that laptop’s list now.')] });
  const ready = store.status?.claude.ready === true;
  const connected = isConnected(row.laptop);
  const idle = row.state === 'idle';
  const name = row.laptop.name;
  const blocker = !connected ? `${name} not connected` : !idle ? 'Claude is writing it' : !ready ? 'Sign in Claude on the server first' : null;
  phoneLayout({
    title: 'Send to the server',
    sub: `${row.project ?? short(row.id)} · from ${name}`,
    back: '#/sessions',
    body: [
      phoneCheck(idle, idle ? 'Session is not active' : 'Claude is writing it', `last write ${ago(row.updatedAt)}`),
      phoneCheck(connected, connected ? `${name} connected` : `${name} not connected`, connected ? null : 'run npx cchand connect on it'),
      phoneCheck(ready, ready ? 'Server ready' : 'Server not ready', ready ? 'Claude signed in' : 'Settings → Manage account'),
      phoneCheck(null, 'Unsaved work and secrets', 'checked as it goes: unsaved work as a WIP commit; a credential stops it, named by file and kind'),
      phoneCheck(null, 'Settings', 'by an allowlist: no credentials, MCP tokens or .env'),
      el('p', { class: 'muted small' }, 'Goes: the transcript, the repository as a git bundle, CLAUDE.md, skills, agents, commands and hooks. You get a message here when it asks something.'),
    ],
    action: { label: blocker ?? 'Send', disabled: blocker !== null, onclick: phoneJob('send', row) },
  });
}

function phoneBringBack(id) {
  const row = (store.sessions ?? []).find((r) => r.id === id && r.where === 'server');
  if (!row) return phoneLayout({ title: 'Bring back', back: '#/sessions', body: [el('p', { class: 'muted' }, 'This session does not run on the server.')] });
  const connected = backOnline(row);
  const changed = el('div', { class: 'pcard static' }, el('div', { class: 'title' }, 'Changed on the server'), el('p', { class: 'muted small' }, 'Loading…'));
  const status = { A: 'A', M: 'M', D: 'D', T: 'M', '?': 'A' };
  void api('GET', `/api/changes?id=${encodeURIComponent(id)}`).then((r) => {
    if (!r.json.ok) return void changed.lastChild.replaceWith(el('p', { class: 'muted small' }, r.json.message));
    const c = r.json.changes;
    if (c === null) return void changed.lastChild.replaceWith(el('p', { class: 'muted small' }, 'cchand has no record of the commit it arrived at, so it cannot say.'));
    if (c.total === 0 && c.commits === 0) return void changed.lastChild.replaceWith(el('p', { class: 'muted small' }, 'Nothing changed on the server.'));
    // replaceChildren, unlike el, would show a null as the text "null".
    changed.replaceChildren(
      ...[
        el('div', { class: 'title' }, 'Changed on the server'),
        el('div', { class: 'muted small' }, `${c.total} files · +${c.added} −${c.removed} · ${c.commits} commits`),
        el('ul', { class: 'files' }, ...c.files.map((f) => el('li', {}, el('span', { class: `fs ${status[f.status]}` }, status[f.status]), el('span', { class: 'mono' }, f.path)))),
        c.total > c.files.length ? el('div', { class: 'muted small' }, `and ${c.total - c.files.length} more`) : null,
      ].filter((n) => n !== null),
    );
  });
  phoneLayout({
    title: 'Bring back',
    sub: row.project ?? short(row.id),
    back: `#/session/${id}`,
    body: [
      changed,
      phoneCheck(connected, `${row.from ? row.from.name : 'A laptop that has it'} ${connected ? 'connected' : 'not connected'}`, connected ? null : 'run npx cchand connect on it'),
      phoneCheck(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? WRITING_HINT : null),
      phoneCheck(null, 'If the laptop copy changed too', 'both are kept: the laptop’s as it is, the server’s goes on as a new session'),
      el('p', { class: 'muted small' }, 'The code comes as the branch handoff/<id>; your checkout is untouched. Your old transcript is kept as a backup.'),
    ],
    action: { label: connected ? `Bring back to ${backTo(row)}` : `${row.from ? row.from.name : 'Its laptop'} not connected`, disabled: !connected || !can('POST /api/bring-back'), onclick: phoneJob('bring-back', row) },
  });
}

function phoneMove(id) {
  const row = (store.sessions ?? []).find((r) => r.id === id && r.where === 'server' && r.state !== 'parked');
  if (!row) return phoneLayout({ title: 'Move to laptop', back: '#/sessions', body: [el('p', { class: 'muted' }, 'This session does not run on the server.')] });
  const error = el('p', { class: 'error', role: 'alert' });
  const laptops = store.laptops ?? [];
  const to = (l) => async () => {
    error.textContent = '';
    await park(row, l.id, error, () => (location.hash = '#/sessions'));
  };
  phoneLayout({
    title: 'Move to laptop',
    sub: row.project ?? short(row.id),
    back: `#/session/${id}`,
    body: [
      phoneCheck(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? WRITING_MOVE_HINT : null),
      phoneCheck(null, 'It waits on the server', `Claude stops here. The laptop takes it with ${takeLine(row)}, connected or not now.`),
      laptops.length === 0 ? el('p', { class: 'muted' }, 'No laptop has connected to this server yet.') : null,
      ...laptops.map((l) => el('button', { class: 'pcard', onclick: to(l) }, el('div', { class: 'pcard-main' }, el('div', { class: 'title' }, l.name), el('div', { class: 'muted small' }, l.connected ? 'connected' : 'offline')), el('span', { class: 'chev' }, '›'))),
      error,
    ],
  });
}

function phoneSession(id) {
  const row = (store.sessions ?? []).find((r) => r.id === id);
  if (row?.state === 'parked') {
    return phoneLayout({
      title: row.project ?? short(id),
      sub: `${short(id)} · server`,
      back: '#/sessions',
      body: [
        el('span', { class: `badge ${row.state}` }, stateLabel(row)),
        el('p', { class: 'muted small' }, `Claude does not run here. On ${row.for?.name ?? 'that laptop'}: `, el('code', {}, takeLine(row))),
        can('POST /api/bring-back') ? el('a', { class: 'link', href: `#/bring-back/${id}` }, `Bring back to ${backTo(row)}`) : null,
      ],
      action: can('POST /api/unpark') ? { label: 'Run here again', onclick: () => void runHereAgain(row) } : null,
    });
  }
  const chat = el('div', { class: 'chat' }, el('p', { class: 'muted' }, 'Loading…'));
  const pane = el('pre', { class: 'pane', hidden: true });
  const input = el('input', { class: 'wide', placeholder: 'Type a reply…', maxlength: '4000', autocomplete: 'off' });
  const error = el('p', { class: 'error', role: 'alert' });
  let terminal = false;
  const waiting = row?.state === 'waiting';
  async function load() {
    if (terminal) {
      const r = await api('GET', `/api/pane?id=${encodeURIComponent(id)}`);
      pane.textContent = r.json.ok ? (r.json.running ? r.json.tail : '(Claude does not run in tmux for this session)') : r.json.message;
      pane.scrollTop = pane.scrollHeight;
      return;
    }
    const r = await api('GET', `/api/transcript?id=${encodeURIComponent(id)}`);
    if (!r.json.ok) return void chat.replaceChildren(el('p', { class: 'muted' }, r.json.message));
    const said = r.json.said;
    chat.replaceChildren(...said.map((m, i) => el('div', { class: `said ${m.who} ${waiting && i === said.length - 1 && m.who === 'claude' ? 'asks' : ''}` }, el('div', { class: 'who' }, m.who === 'you' ? 'You' : 'Claude'), el('div', {}, m.text))));
    if (said.length === 0) chat.append(el('p', { class: 'muted' }, 'Nothing said yet.'));
    chat.scrollTop = chat.scrollHeight;
  }
  const reply = async () => {
    error.textContent = '';
    if (input.value.trim() === '') return void input.focus();
    const r = await api('POST', '/api/reply', { id, text: input.value });
    if (!r.json.ok) return void (error.textContent = r.json.message);
    input.value = '';
    await load();
  };
  let stopArmed = false;
  const stop = el(
    'button',
    {
      class: 'link bad',
      onclick: async () => {
        if (!stopArmed) return void ((stopArmed = true), (stop.textContent = 'Tap again to stop Claude here'));
        const r = await api('POST', '/api/stop', { id });
        if (!r.json.ok) return void (error.textContent = r.json.message);
        await reload();
        render();
      },
    },
    'Stop session',
  );
  phoneLayout({
    title: row?.project ?? short(id),
    sub: `${short(id)} · server · tmux cchand-${short(id)}`,
    back: '#/sessions',
    body: [
      row ? el('span', { class: `badge ${row.state}` }, stateLabel(row)) : null,
      chat,
      pane,
      el('button', { class: 'link', onclick: () => ((terminal = !terminal), (pane.hidden = !terminal), (chat.hidden = terminal), void load()) }, 'Terminal / conversation'),
      el('div', { class: `asks ${waiting ? 'on' : ''}` }, waiting ? el('div', { class: 'who' }, 'Claude asks') : null, row?.question ? el('p', {}, row.question) : null, el('form', { onsubmit: (e) => (e.preventDefault(), void reply()) }, input)),
      error,
      el('hr'),
      row && can('POST /api/park') ? el('a', { class: 'link', href: `#/move/${id}` }, 'Move to laptop…') : null,
      can('POST /api/bring-back') ? el('a', { class: 'link', href: `#/bring-back/${id}` }, `Bring back to ${row ? backTo(row) : 'its laptop'}`) : null,
      el('div', { class: 'muted small' }, 'Stop and send it to its laptop when that is online'),
      can('POST /api/stop') && row?.state !== 'stopped' ? stop : null,
    ],
    action: can('POST /api/reply') ? { label: 'Send reply', onclick: () => void reply() } : null,
  });
  void load();
  paneTimer = setInterval(() => void load(), 3000);
}

function phoneSwitch(t) {
  return el(
    'div',
    { class: 'pcard static' },
    ...NOTICES.map(([key, label]) =>
      el(
        'label',
        { class: 'switchrow' },
        el('span', {}, label),
        el('input', {
          type: 'checkbox',
          class: 'switch',
          checked: t.notify?.[key] === true,
          disabled: !can('POST /api/telegram/notify'),
          onchange: async (e) => {
            const r = await api('POST', '/api/telegram/notify', { notify: { [key]: e.target.checked } });
            if (!r.json.ok) e.target.checked = !e.target.checked;
          },
        }),
      ),
    ),
  );
}

async function phoneSettings() {
  phoneLayout({ title: 'Settings', back: '#/sessions', body: [el('p', { class: 'muted' }, 'Loading…')] });
  const [tg, me] = await Promise.all([api('GET', '/api/telegram'), api('GET', '/api/me')]);
  const s = store.status;
  const login = s?.claude.login;
  const claude = s === null ? 'checking…' : s.claude.claude === null ? 'claude is not installed' : login.state === 'signed-in' ? 'Claude signed in' : login.state === 'expired' ? 'Claude’s login expired' : 'Claude not signed in';
  const t = tg.json.ok ? tg.json : null;
  const body = [
    el('h3', {}, 'Server'),
    el('div', { class: 'pcard static' }, el('div', { class: 'title' }, el('span', { class: `dot ${s?.claude.ready ? 'ok' : 'warn'}` }), 'This server · online'), el('div', { class: 'muted small' }, claude), can('POST /api/claude/login') ? el('a', { class: 'link', href: '#/claude' }, 'Manage account ›') : null),
    el('h3', {}, 'Laptops'),
    ...(s === null || s.laptops.length === 0
      ? [el('div', { class: 'pcard static' }, el('div', { class: 'title' }, el('span', { class: 'dot off' }), 'No laptop yet'), el('div', { class: 'muted small' }, 'Connect one with ', el('code', {}, 'npx cchand connect'), ' on it'))]
      : s.laptops.map((l) => el('div', { class: 'pcard static' }, el('div', { class: 'title' }, el('span', { class: `dot ${l.connected ? 'ok' : 'off'}` }), `${l.name} · ${l.connected ? 'connected' : 'offline'}`)))),
  ];
  if (t?.paired) body.push(el('h3', {}, 'Notify me in this chat'), phoneSwitch(t));
  if (me.json.via === 'telegram') {
    const unpair = el('button', { class: 'link bad', onclick: async () => {
      if (unpair.dataset.armed !== '1') return void ((unpair.dataset.armed = '1'), (unpair.textContent = 'Tap again: this app closes for you until you pair again'));
      await api('POST', '/api/telegram/unpair');
      telegramScreen('Unpaired: the bot answers no one now.');
    } }, 'Unpair ›');
    body.push(el('h3', {}, 'Pairing'), el('div', { class: 'pcard static' }, el('div', { class: 'title' }, `Paired with ${me.json.device?.name ?? 'this Telegram account'}`), el('div', { class: 'muted small' }, 'Only you can open this app.'), can('POST /api/telegram/unpair') ? unpair : null));
  } else {
    const [tunnel] = await Promise.all([api('GET', '/api/tunnel')]);
    body.push(el('h3', {}, 'Telegram'), telegramCard(t ?? { bot: { set: false } }), tunnel.json.ok ? tunnelCard(tunnel.json) : null);
  }
  phoneLayout({ title: 'Settings', back: '#/sessions', body, action: { label: 'Done', onclick: () => (location.hash = '#/sessions') } });
}

function phoneClaude() {
  phoneLayout({ title: 'Claude login', sub: 'on the server', back: '#/settings', body: [claudeCard()] });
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
  document.body.classList.toggle('phone-mode', phone());
  const hash = location.hash || '#/sessions';
  // A send names the laptop too: a session can be on more than one.
  const [, page, id, laptopId] = /^#\/(session|send|bring-back|move)\/([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?$/.exec(hash) ?? [];
  const row = (store.sessions ?? []).find((r) => r.id === id && (laptopId === undefined || r.laptop?.id === laptopId));
  if (phone()) {
    if (page === 'session') return phoneSession(id);
    if (page === 'send') return phoneSend(id, laptopId);
    if (page === 'bring-back') return phoneBringBack(id);
    if (page === 'move') return phoneMove(id);
    if (hash === '#/send') return phonePick();
    if (hash === '#/settings') return void phoneSettings();
    if (hash === '#/claude') return phoneClaude();
    return phoneSessions();
  }
  if (page === 'session') return sessionView(id);
  if (hash === '#/server') return serverView();
  if (hash === '#/settings' || hash === '#/claude') return void settingsView();
  sessionsView();
  // The phone's pages for a send or a bring-back are the desktop's dialogs.
  if (page === 'send' && row?.where === 'laptop') sendDialog(row);
  if (page === 'bring-back' && row?.where === 'server') bringBackDialog(row);
  if (page === 'move' && row?.where === 'server') moveDialog(row);
}

async function reload() {
  await Promise.all([refreshSessions(), refreshStatus()]);
  // Only the lists are drawn again: a page with something typed or a job going is left as it is.
  const lists = ['', '#/sessions', '#/server', '#/send'];
  if (!document.querySelector('.backdrop') && lists.includes(location.hash)) render();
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
