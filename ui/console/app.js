// The plugin's page: Sessions or Servers (Claudestrator says which), and a session on a server (`#/session/<s>/<id>`).
// The list is read again every 5 s while the page is seen; a session's pane every 2 s while Claude asks, else 5 s;
// Servers every 2 s while a link is connecting, unless a field of it is being typed in.
import { el } from '../lib/dom.js';
import { loadServers, serversPage } from './servers.js';
import { sessionPage } from './session.js';
import { sessionsPage } from './sessions.js';

const LIST_EVERY = 5000;
const CONNECTING_EVERY = 2000;

/** Whether the user is in one of the page's fields: drawing it again would take away what they type. */
const typing = (doc) => doc.activeElement !== null && ['INPUT', 'SELECT', 'TEXTAREA'].includes(doc.activeElement.tagName);

function route(hash) {
  const m = /^#\/session\/([^/]+)\/([0-9a-f-]{36})$/.exec(hash);
  return m === null ? null : { server: decodeURIComponent(m[1]), id: m[2] };
}

/** Draws the page into `root` and keeps it fresh; `stop` ends the refreshes. */
export function startConsole({ root, call, page, openUrl, win = window, wait = 1000, connectingEvery = CONNECTING_EVERY }) {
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
      // Drawn again only to follow a link coming up: on a timer it would take away what is being typed in its forms.
      const waits = app.servers.some((s) => s.state === 'connecting');
      const again = () => (typing(win.document) ? later(connectingEvery, again) : draw());
      return later(waits ? connectingEvery : null, again);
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
