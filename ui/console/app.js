// The plugin's page: Sessions or Servers (Claudestrator says which), and a session on a server (`#/session/<s>/<id>`).
// The list is read again every 5 s while the page is seen; a session's pane every 2 s while Claude asks, else 5 s.
import { el } from '../lib/dom.js';
import { loadServers, serversPage } from './servers.js';
import { sessionPage } from './session.js';
import { sessionsPage } from './sessions.js';

const LIST_EVERY = 5000;

function route(hash) {
  const m = /^#\/session\/([^/]+)\/([0-9a-f-]{36})$/.exec(hash);
  return m === null ? null : { server: decodeURIComponent(m[1]), id: m[2] };
}

/** Draws the page into `root` and keeps it fresh; `stop` ends the refreshes. */
export function startConsole({ root, call, page, openUrl, win = window, wait = 1000 }) {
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
    go: (hash) => {
      win.location.hash = hash;
    },
    alert: (text) => banner.append(el('p', { class: 'banner' }, text)),
    reload: () => draw(),
  };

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
    try {
      await load();
    } catch (e) {
      main.replaceChildren(el('p', { class: 'error' }, e.message));
      return later(LIST_EVERY, draw);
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
      // Not drawn again on a timer: that would take away what is being typed in its forms.
      return later(null);
    }
    // A dialog open stays as it is; the list under it waits.
    if (win.document.querySelector('.backdrop') === null) main.replaceChildren(...sessionsPage(app));
    return later(LIST_EVERY, draw);
  }

  const onHash = () => void draw();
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
      win.document.removeEventListener('visibilitychange', onShow);
    },
  };
}
