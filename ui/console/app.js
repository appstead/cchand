// The plugin's page: Sessions, Servers or Tasks (Claudestrator says which), and a session on a server (`#/session/<s>/<id>`).
// The list is read again every 5 s while the page is seen; a session's pane every 2 s while Claude asks, else 5 s;
// Servers every 2 s while a link is connecting, unless a field of it is being typed in; Tasks every 5 s (cchand reads
// each server's again at most every 15 s).
import { el } from '../lib/dom.js';
import { loadServers, serversPage } from './servers.js';
import { sessionPage } from './session.js';
import { FIRST_SHOWN, sessionsPage } from './sessions.js';
import { loadTasks, tasksPage } from './tasks.js';

const LIST_EVERY = 5000;
const CONNECTING_EVERY = 2000;

/** Whether the user is in one of the page's fields: drawing it again would take away what they type. */
const typing = (doc) => {
  const a = doc.activeElement;
  if (a === null) return false;
  return a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(a.type));
};

function route(hash) {
  const m = /^#\/session\/([^/]+)\/([0-9a-f-]{36})$/.exec(hash);
  return m === null ? null : { server: decodeURIComponent(m[1]), id: m[2] };
}

/** Draws the page into `root` and keeps it fresh; `stop` ends the refreshes. */
export function startConsole({ root, call, page, openUrl, win = window, wait = 1000, listEvery = LIST_EVERY, connectingEvery = CONNECTING_EVERY }) {
  let timer = null;
  let stopped = false;
  const banner = el('div', { class: 'alerts', role: 'status' });
  const main = el('main', { class: 'embed' });
  root.replaceChildren(banner, main);

  const app = {
    call,
    openUrl,
    wait,
    data: null,
    servers: [],
    suggested: [],
    tasks: [],
    /** What the user set on the list, kept across its redraws: the search, the filter, the sessions picked. */
    ui: { query: '', filter: 'all', selected: new Set(), limit: FIRST_SHOWN, laptopOpen: false, logOpen: false },
    go: (hash) => {
      win.location.hash = hash;
    },
    alert: (text) => banner.append(el('p', { class: 'banner' }, text)),
    notice: (node) => banner.append(node),
    reload: () => draw(),
    /** Draws the list again from what it has, as the search or a pick changes it. */
    render: () => paint(page === 'tasks' ? tasksPage(app, app.tasks) : sessionsPage(app)),
  };

  /** Puts nodes in the page, the field being typed in kept as it was: focused, its caret where it stood. */
  function paint(nodes) {
    const active = win.document.activeElement;
    const keep = active?.dataset?.keep;
    const caret = keep && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    main.replaceChildren(...nodes.filter(Boolean));
    if (!keep) return;
    const again = main.querySelector(`[data-keep="${keep}"]`);
    again?.focus();
    if (caret && again?.setSelectionRange) again.setSelectionRange(caret[0], caret[1]);
  }

  const seen = () => win.document.visibilityState !== 'hidden';
  const later = (ms, fn) => {
    clearTimeout(timer);
    if (!stopped && ms !== null) timer = setTimeout(() => void (seen() ? fn() : undefined), ms);
  };

  async function load() {
    const [sessions, servers] = await Promise.all([call('GET', '/api/sessions'), call('GET', '/api/servers')]);
    if (!sessions.json.ok) throw new Error(sessions.json.message);
    app.data = sessions.json;
    app.servers = servers.json.servers ?? [];
    app.suggested = servers.json.suggested ?? [];
  }

  async function draw() {
    if (page === 'tasks') {
      try {
        app.tasks = await loadTasks(app);
      } catch (e) {
        main.replaceChildren(el('p', { class: 'error' }, e.message));
        return later(listEvery, draw);
      }
      paint(tasksPage(app, app.tasks));
      return later(listEvery, draw);
    }
    try {
      await load();
    } catch (e) {
      main.replaceChildren(el('p', { class: 'error' }, e.message));
      return later(listEvery, draw);
    }
    const at = route(win.location.hash);
    if (at !== null) {
      const shown = sessionPage(app, at);
      main.replaceChildren(...shown.nodes.filter(Boolean));
      await shown.refresh();
      const tick = async () => {
        await shown.refresh();
        later(shown.every, tick);
      };
      return later(shown.every, tick);
    }
    if (page === 'servers') {
      const extra = await loadServers(app);
      main.replaceChildren(...serversPage(app, extra));
      // Drawn again only to follow a link coming up: on a timer it would take away what is being typed in its forms.
      const waits = app.servers.some((s) => s.state === 'connecting');
      const again = () => (typing(win.document) ? later(connectingEvery, again) : draw());
      return later(waits ? connectingEvery : null, again);
    }
    // A dialog open stays as it is; the list under it waits.
    if (win.document.querySelector('.backdrop') === null) paint(sessionsPage(app));
    return later(listEvery, draw);
  }

  const onHash = () => void draw();
  // `/` finds a session, as in many lists; not while a field is typed in.
  const onKey = (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || typing(win.document)) return;
    const search = main.querySelector('[data-keep="search"]');
    if (search === null) return;
    e.preventDefault();
    search.focus();
  };
  win.addEventListener('keydown', onKey);
  const onShow = () => void (seen() ? draw() : undefined);
  win.addEventListener('hashchange', onHash);
  win.document.addEventListener('visibilitychange', onShow);
  const first = draw();
  return {
    first,
    app,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      win.removeEventListener('hashchange', onHash);
      win.removeEventListener('keydown', onKey);
      win.document.removeEventListener('visibilitychange', onShow);
    },
  };
}
