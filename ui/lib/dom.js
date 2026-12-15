// What every cchand page draws with: the server's page (app.js) and the plugin's (console/).

/** An element with attributes (`on…` are listeners; false, null and undefined are left out) and children. */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

export function ago(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

export const short = (id) => id.slice(0, 8);

/**
 * A section folded under its heading: open as `isOpen()` says, and `onToggle(open)` told when the user opens or folds
 * it, so a page drawn again keeps it as it was.
 */
export function fold({ heading, isOpen, onToggle, attrs = {} }, ...content) {
  const node = el('details', { class: 'fold', ...attrs }, el('summary', {}, heading), ...content);
  node.open = isOpen;
  node.addEventListener('toggle', () => onToggle(node.open));
  return node;
}

export function modal(...content) {
  const box = el('div', { class: 'modal', role: 'dialog' }, ...content);
  const back = el('div', { class: 'backdrop' }, box);
  document.body.append(back);
  return { box, close: () => back.remove() };
}

/** One line of a list of checks: passed, failed, or (null) only told. */
export function check(ok, text, detail) {
  return el('li', { class: ok === true ? 'ok' : ok === false ? 'bad' : 'info' }, el('span', { class: 'dot' }), el('div', {}, text, detail ? el('div', { class: 'muted small' }, detail) : null));
}
