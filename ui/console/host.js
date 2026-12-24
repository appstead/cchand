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
  const embedded = params.get('embed') === '1';
  // `bar`: a Claudestrator that draws the header over the page; `item`: what it was opened at, from Home or the rail.
  return { token, page: PAGES.includes(params.get('page')) ? params.get('page') : 'sessions', item: params.get('item') ?? '', embedded, bar: embedded && params.get('bar') === '1' };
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

/**
 * The header Claudestrator draws over the page: the page says what goes there and what is left to set up, and hears
 * which of it was used. `bar(items, on)` and `setup(setup, on)` are said again only when they change.
 */
export function hostHeader(win = window) {
  const post = (message) => win.parent.postMessage(message, '*');
  const heard = { 'claudestrator:bar-used': () => undefined, 'claudestrator:setup-used': () => undefined };
  const said = {};
  win.addEventListener('message', (e) => {
    if (e.source !== win.parent || e.data === null || typeof e.data !== 'object' || typeof e.data.id !== 'string' || !Object.hasOwn(heard, e.data.type)) return;
    heard[e.data.type](e.data.id, typeof e.data.value === 'string' ? e.data.value : '');
  });
  const say = (what, value) => {
    const text = JSON.stringify(value);
    if (said[what] === text) return;
    said[what] = text;
    post({ type: `claudestrator:${what}`, [what === 'bar' ? 'items' : what]: value });
  };
  return {
    drawsSetup: true,
    bar: (items, on) => ((heard['claudestrator:bar-used'] = on), say('bar', items)),
    setup: (setup, on) => ((heard['claudestrator:setup-used'] = on), say('setup', setup)),
    news: () => post({ type: 'claudestrator:news' }),
    openPage: (page) => post({ type: 'claudestrator:open-page', page }),
  };
}

/** The page's own colours (console.css), by the dashboard's token each takes its value from. */
const TOKENS = {
  '--cc-bg': 'bg-app',
  '--cc-surface': 'bg-surface',
  '--cc-raised': 'bg-raised',
  '--cc-hover': 'bg-hover',
  '--cc-open': 'bg-selected',
  '--cc-line': 'border-default',
  '--cc-line-strong': 'border-strong',
  '--cc-text': 'text-primary',
  '--cc-text-2': 'text-secondary',
  '--cc-text-3': 'text-tertiary',
  '--cc-link': 'text-link',
  '--cc-accent': 'accent-default',
  '--cc-on-accent': 'text-on-accent',
  '--cc-btn': 'button-secondary-bg',
  '--cc-btn-text': 'button-secondary-fg',
  '--cc-btn-hover': 'button-secondary-hover',
  '--cc-menu': 'menu-bg',
  '--cc-focus': 'border-focus',
  '--cc-you': 'you',
  '--cc-on-you': 'you-on',
  '--cc-run': 'hue-run',
  '--cc-ok': 'hue-ok',
  '--cc-warn': 'hue-warn',
  '--cc-bad': 'hue-err',
};
/** A tint of a colour over the ground: what a status is drawn on. */
const TINTS = ['you', 'run', 'ok', 'warn', 'bad'];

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
  const bg = vars['--cc-bg'];
  if (bg) {
    // A Claudestrator from before these tokens: made of the ones it has.
    if (vars['--cc-text-2']) vars['--cc-text-3'] ??= `color-mix(in srgb, ${vars['--cc-text-2']} 80%, ${bg})`;
    if (vars['--cc-warn']) vars['--cc-you'] ??= vars['--cc-warn'];
    vars['--cc-on-you'] ??= bg;
    for (const t of TINTS) if (vars[`--cc-${t}`]) vars[`--cc-${t}-bg`] = `color-mix(in srgb, ${vars[`--cc-${t}`]} 13%, ${bg})`;
  }
  // High contrast tells a card by its edge, not by its ground.
  if (data.kind === 'high-contrast' && vars['--cc-line-strong']) vars['--cc-edge'] = vars['--cc-line-strong'];
  if (data.kind === 'light') vars['--cc-shadow'] = '0 12px 40px rgb(50 40 70 / 18%)';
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
