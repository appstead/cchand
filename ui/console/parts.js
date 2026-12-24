// Pieces the plugin's pages share: buttons, a "…" menu, a group's heading, and a redraw that touches only what changed.
import { el } from '../lib/dom.js';
import { icon } from './icons.js';

/** A button: `look` is primary, ghost (second), quiet (text alone), line (an outline), you (what waits for the user) or bad. */
export const button = (label, onclick, { look = 'ghost', sign, big = false, class: more, ...attrs } = {}) => el('button', { type: 'button', class: [look === 'primary' ? null : look, big ? null : 'small', more].filter(Boolean).join(' '), onclick, ...attrs }, sign ? icon(sign, 15) : null, label);

export const iconButton = (sign, title, onclick, { look = 'quiet', ...attrs } = {}) => el('button', { type: 'button', class: `${look} small icon`, title, 'aria-label': title, onclick, ...attrs }, icon(sign, 16));

let closeOpen = () => undefined;

/**
 * A button that opens a list over the page: `{ label, note, onclick, on, danger, disabled }` each, or null for a line.
 * It hangs on the body, so the page under it may be drawn again while it is open.
 */
export function menu({ sign = 'dots', title, items, ...attrs }) {
  const open = iconButton(sign, title, () => {
    const was = open.getAttribute('aria-expanded') === 'true';
    closeOpen();
    if (!was) show();
  }, { 'aria-haspopup': 'menu', ...attrs });
  function show() {
    const list = el('div', { class: 'menu', role: 'menu' }, items.map((it) => (it === null ? el('hr') : el('button', { type: 'button', role: it.on === undefined ? 'menuitem' : 'menuitemradio', class: it.danger ? 'danger' : '', 'aria-checked': it.on === undefined ? null : String(it.on), disabled: it.disabled === true, onclick: () => (closeOpen(), it.onclick()) }, el('b', {}, it.label), it.note ? el('span', {}, it.note) : null, it.on ? icon('check', 14) : null))));
    const outside = (e) => (list.contains(e.target) || open.contains(e.target) ? undefined : closeOpen());
    const keys = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeOpen();
      open.focus();
    };
    document.body.append(list);
    const at = open.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    list.style.left = `${Math.max(8, Math.min(at.right - box.width, window.innerWidth - box.width - 8))}px`;
    list.style.top = `${at.bottom + box.height + 8 > window.innerHeight && at.top > box.height ? at.top - box.height - 4 : at.bottom + 4}px`;
    open.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', keys, true);
    closeOpen = () => {
      list.remove();
      open.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', keys, true);
      closeOpen = () => undefined;
    };
    list.querySelector('button:not(:disabled)')?.focus();
  }
  return open;
}

/** A group's heading: its icon, its name, and a word on it. */
export const heading = (sign, name, note, { bad = false } = {}) => el('h2', { class: 'group-head' }, icon(sign, 16), el('span', {}, name), note ? el('span', { class: bad ? 'error note' : 'note' }, note) : null);

export const pill = (tone, text, sign) => el('span', { class: `pill ${tone}` }, sign ? icon(sign, 13) : null, text);

/** `n` of a thing: "1 session", "3 sessions". */
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Puts nodes in `root` unless they say what is there already: focus, a scroll and what is being pressed stay as they
 * are. The field being typed in (`data-keep`) keeps its focus and caret when they do change.
 */
export function paint(root, nodes) {
  const next = el('div', {}, nodes.filter(Boolean));
  if (next.innerHTML === root.innerHTML) return;
  const active = document.activeElement;
  const keep = root.contains(active) ? active.dataset.keep : undefined;
  const caret = keep && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
  root.replaceChildren(...next.childNodes);
  if (!keep) return;
  const again = root.querySelector(`[data-keep="${CSS.escape(keep)}"]`);
  again?.focus();
  if (caret && again?.setSelectionRange) again.setSelectionRange(caret[0], caret[1]);
}
