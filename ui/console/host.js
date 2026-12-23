// The page's edges: this laptop's cchand (its token taken out of the address at once), and Claudestrator around it,
// which shows links, gets the shortcuts the page does not handle, and sends its theme.

const TOKEN_KEY = 'cchand-token';

/** The pages Claudestrator opens it on, as `library.yaml` lists them. */
const PAGES = ['sessions', 'servers', 'tasks'];

/** The token from the address, kept for reloads and taken out of the address bar, history and screenshots. */
export function takeToken(loc = location, store = sessionStorage, hist = history) {
  const params = new URLSearchParams(loc.search);
  const given = params.get('token');
  const token = given ?? store.getItem(TOKEN_KEY) ?? '';
  if (given !== null) {
    store.setItem(TOKEN_KEY, token);
    params.delete('token');
    hist.replaceState(null, '', `${loc.pathname}${params.size > 0 ? `?${params}` : ''}${loc.hash}`);
  }
  return { token, page: PAGES.includes(params.get('page')) ? params.get('page') : 'sessions', embedded: params.get('embed') === '1' };
}

/** A call to this laptop's cchand: `{ status, json }`, a failure as `{ ok: false, message }`. */
export function caller(token, fetchImpl = fetch) {
  return async (method, path, body) => {
    const init = { method, headers: { 'x-cchand-token': token } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchImpl(path, init);
    } catch {
      return { status: 0, json: { ok: false, reason: 'offline', message: 'cchand on this laptop does not answer: reopen the page' } };
    }
    const json = await res.json().catch(() => ({ ok: false, message: `cchand answered ${res.status}` }));
    return { status: res.status, json };
  };
}

/** A key with Ctrl, Cmd or Alt, or a function key. */
const shortcut = (e) => e.ctrlKey || e.metaKey || e.altKey || /^F\d{1,2}$/.test(e.key);

/** Claudestrator around the page: links open through it, and so do the shortcuts the page leaves. */
export function claudestrator(win = window) {
  const post = (message) => win.parent.postMessage(message, '*');
  return {
    ready: () => post({ type: 'claudestrator:ready' }),
    openUrl: (url) => post({ type: 'claudestrator:open-url', url }),
    passShortcuts: () =>
      win.addEventListener('keydown', (e) => {
        if (e.defaultPrevented || !shortcut(e)) return;
        post({ type: 'claudestrator:keydown', key: e.key, code: e.code, keyCode: e.keyCode, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, repeat: e.repeat });
      }),
  };
}

/** cchand's colour, by the dashboard's token it takes its value from. */
const TOKENS = {
  '--bg': 'bg-app',
  '--panel': 'bg-surface',
  '--panel2': 'bg-raised',
  '--line': 'border-default',
  '--text': 'text-primary',
  '--muted': 'text-secondary',
  '--accent': 'text-link',
  '--button': 'accent-default',
  '--on-button': 'text-on-accent',
  '--ok': 'hue-ok',
  '--warn': 'hue-warn',
  '--bad': 'hue-err',
};

/** A colour as CSS may take it from another page: nothing that loads or runs. */
const COLOUR = /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla)\([\d\s.,%/+-]+\)|[a-z]{3,30})$/i;

/** The colours a `claudestrator:theme` message gives, or null for any other message. */
export function themeOf(data) {
  if (data === null || typeof data !== 'object' || data.type !== 'claudestrator:theme' || data.tokens === null || typeof data.tokens !== 'object') return null;
  const vars = {};
  for (const [mine, theirs] of Object.entries(TOKENS)) {
    const v = data.tokens[theirs];
    if (typeof v === 'string' && COLOUR.test(v.trim())) vars[mine] = v.trim();
  }
  return { scheme: data.kind === 'light' ? 'light' : 'dark', vars };
}

export function followTheme(win = window) {
  win.addEventListener('message', (e) => {
    if (e.source !== win.parent) return;
    const theme = themeOf(e.data);
    if (theme === null) return;
    const root = win.document.documentElement.style;
    root.setProperty('color-scheme', theme.scheme);
    for (const [k, v] of Object.entries(theme.vars)) root.setProperty(k, v);
  });
}
