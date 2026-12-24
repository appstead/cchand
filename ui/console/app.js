// The plugin's page: Sessions, Servers or Tasks (Claudestrator says which). A session picked is open beside the list
// (`#/session/<server>/<id>`, or `#/here/<id>` for one of this laptop). The list is read again every 5 s while the
// page is seen; an open session every 2 s while Claude asks, else 5 s; Servers every 2 s while a link is connecting,
// unless a field of it is being typed in; Tasks every 5 s (cchand reads each server's again at most every 15 s).
import { el } from '../lib/dom.js';
import { paint } from './parts.js';
import { loadServers, serversBar, serversPage } from './servers.js';
import { hereView, sessionView } from './session.js';
import { FIRST_SHOWN, sessionsBar, sessionsList } from './sessions.js';
import { setupOf, setupScreen } from './setup.js';
import { answerDialog, loadTasks, tasksBar, tasksPage } from './tasks.js';

const LIST_EVERY = 5000;
const CONNECTING_EVERY = 2000;

/** Whether the user is in one of the page's fields: drawing it again would take away what they type. */
const typing = (doc) => {
  const a = doc.activeElement;
  if (a === null) return false;
  return a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(a.type));
};

/** The session the address names: on a server, or (`server: null`) of this laptop. */
function route(hash) {
  const there = /^#\/session\/([^/]+)\/([0-9a-f-]{36})$/.exec(hash);
  if (there !== null) return { server: decodeURIComponent(there[1]), id: there[2] };
  const here = /^#\/here\/([0-9a-f-]{36})$/.exec(hash);
  return here === null ? null : { server: null, id: here[1] };
}
export const hashOf = ({ server, id }) => (server === null ? `#/here/${id}` : `#/session/${encodeURIComponent(server)}/${id}`);

/** Draws the page into `root` and keeps it fresh; `stop` ends the refreshes. */
export function startConsole({ root, call, page, item = '', header, openUrl, win = window, wait = 1000, listEvery = LIST_EVERY, connectingEvery = CONNECTING_EVERY }) {
  const timers = { list: null, open: null };
  let stopped = false;
  /** The session shown beside the list: its address, and its view. */
  let open = { key: '', view: null };
  /** What it was opened at, until it is shown once. */
  let wanted = item;
  const alerts = el('div', { class: 'alerts', role: 'status' });
  const list = el('div', { class: 'list' });
  const detail = el('section', { class: 'detail', 'aria-label': 'Session' });
  const main = el('main', { class: `page-${page}` });
  root.replaceChildren(...[header.node, alerts, main].filter(Boolean));

  const app = {
    page,
    call,
    openUrl,
    wait,
    data: null,
    version: '',
    servers: [],
    suggested: [],
    tasks: [],
    /** What the user set on the page, kept across its redraws. */
    ui: { query: '', filter: 'all', tasks: 'open', picking: false, selected: new Set(), limit: FIRST_SHOWN, alone: false },
    at: () => route(win.location.hash),
    go: (to) => {
      win.location.hash = to === null ? '#/' : hashOf(to);
    },
    openPage: (to) => header.openPage(to),
    alert: (text) => app.notice(el('div', { class: 'banner bad' }, el('span', { class: 'grow' }, text))),
    notice: (node) => {
      const close = el('button', { type: 'button', class: 'quiet small', 'aria-label': 'Dismiss', onclick: () => node.remove() }, '×');
      node.append(close);
      alerts.append(node);
    },
    /** Something was done that Claudestrator's Home and rail show: it asks for the news at once. */
    changed: () => header.news(),
    reload: () => draw(),
    /** Draws the page again from what it has, as the search or a pick changes it. */
    render,
  };

  const seen = () => win.document.visibilityState !== 'hidden';
  const later = (which, ms, fn) => {
    clearTimeout(timers[which]);
    if (!stopped && ms !== null) timers[which] = setTimeout(() => void (seen() ? fn() : undefined), ms);
  };

  /** What the setup's buttons do. */
  function useSetup(id) {
    if (id === 'add') return header.openPage('servers');
    if (id === 'alone') app.ui.alone = true;
    render();
  }

  function render() {
    const setup = setupOf({ page, servers: app.servers, version: app.version, alone: app.ui.alone });
    header.setup(setup, useSetup);
    if (setup !== null) {
      header.bar([], () => undefined);
      return paint(main, header.drawsSetup ? [] : [setupScreen(setup, useSetup)]);
    }
    if (page === 'tasks') {
      header.bar(...tasksBar(app));
      return paint(main, tasksPage(app, app.tasks));
    }
    header.bar(...sessionsBar(app));
    if (list.parentNode !== main) main.replaceChildren(list, detail);
    paint(list, sessionsList(app));
    showOpen();
  }

  /** The session the address names, beside the list; the one shown already is kept, with what is typed in it. */
  function showOpen() {
    const at = app.at();
    const key = at === null ? '' : hashOf(at);
    main.classList.toggle('open', at !== null);
    if (open.key !== key || (open.view === null && detail.childNodes.length === 0)) {
      clearTimeout(timers.open);
      open = { key, view: at === null ? null : at.server === null ? hereView(app, at) : sessionView(app, at) };
      detail.replaceChildren(open.view?.node ?? el('p', { class: 'nothing' }, 'Pick a session to see its conversation, answer it or move it.'));
      open.view?.update();
      void followOpen();
    } else open.view?.update();
  }
  async function followOpen() {
    const { view } = open;
    if (!view?.refresh) return;
    await view.refresh();
    if (open.view === view) later('open', view.every(), followOpen);
  }

  async function load() {
    const [sessions, servers] = await Promise.all([call('GET', '/api/sessions'), call('GET', '/api/servers')]);
    if (!sessions.json.ok) throw new Error(sessions.json.message);
    app.data = sessions.json;
    app.servers = servers.json.servers ?? [];
    app.suggested = servers.json.suggested ?? [];
  }

  async function draw() {
    try {
      if (page === 'tasks') {
        const [tasks, servers] = await Promise.all([loadTasks(app), call('GET', '/api/servers')]);
        app.tasks = tasks;
        app.servers = servers.json.servers ?? [];
      } else await load();
      if (app.version === '' && app.servers.length === 0) app.version = (await call('GET', '/api/me')).json.version ?? '';
    } catch (e) {
      paint(main, [el('p', { class: 'error' }, e.message)]);
      return later('list', listEvery, draw);
    }
    if (page === 'servers') {
      const extra = await loadServers(app);
      header.setup(null, () => undefined);
      header.bar(...serversBar());
      main.replaceChildren(...serversPage(app, extra));
      // Drawn again only to follow a link coming up: on a timer it would take away what is being typed in its forms.
      const waits = app.servers.some((s) => s.state === 'connecting');
      const again = () => (typing(win.document) || win.document.querySelector('.backdrop') !== null ? later('list', connectingEvery, again) : draw());
      return later('list', waits ? connectingEvery : null, again);
    }
    openWanted();
    render();
    return later('list', listEvery, draw);
  }

  /** Opens what Claudestrator opened the page at: `<server>/<session>`, or `<server>/<task>` with its question. */
  function openWanted() {
    const cut = wanted.lastIndexOf('/');
    const at = { server: wanted.slice(0, cut), id: wanted.slice(cut + 1) };
    wanted = '';
    if (cut < 0) return;
    if (page === 'sessions') return void win.history.replaceState(null, '', hashOf(at));
    const task = app.tasks.find((s) => s.server === at.server)?.tasks?.find((t) => t.id === at.id);
    if (task?.state === 'waiting') answerDialog(app, at.server, task);
  }

  const onHash = () => (page === 'sessions' && app.data !== null ? render() : undefined);
  // `/` finds a session or a task, as in many lists; not while a field is typed in.
  const onKey = (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || typing(win.document)) return;
    const search = root.querySelector('[data-keep="search"]');
    if (search === null) return;
    e.preventDefault();
    search.focus();
  };
  const onShow = () => {
    if (!seen()) return;
    void draw();
    void followOpen();
  };
  win.addEventListener('keydown', onKey);
  win.addEventListener('hashchange', onHash);
  win.document.addEventListener('visibilitychange', onShow);
  const first = draw();
  return {
    first,
    app,
    stop: () => {
      stopped = true;
      for (const t of Object.values(timers)) clearTimeout(t);
      win.removeEventListener('hashchange', onHash);
      win.removeEventListener('keydown', onKey);
      win.document.removeEventListener('visibilitychange', onShow);
    },
  };
}
