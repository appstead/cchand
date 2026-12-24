// The page's own header, where no Claudestrator draws one over it: its pages, and the same controls it would show.
import { el } from '../lib/dom.js';
import { button, iconButton, menu, paint } from './parts.js';
import { icon } from './icons.js';

const PAGES = [
  ['sessions', 'Sessions'],
  ['servers', 'Servers'],
  ['tasks', 'Tasks'],
];

const control = (item, use) => {
  if (item.kind === 'search') {
    const input = el('input', { type: 'search', placeholder: item.label, 'aria-label': item.title, value: item.value, 'data-keep': 'search', autocomplete: 'off', spellcheck: 'false' });
    input.addEventListener('input', () => use(item.id, input.value));
    input.addEventListener('keydown', (e) => (e.key === 'Escape' && input.value !== '' ? ((input.value = ''), use(item.id, '')) : undefined));
    return el('label', { class: 'search' }, icon('search', 15), input);
  }
  if (item.kind === 'menu') return menu({ sign: item.icon, title: item.title, items: item.options.map((o) => ({ label: o.label, on: o.on, onclick: () => use(item.id, o.id) })) });
  return item.label ? button(item.label, () => use(item.id, ''), { look: item.primary ? 'primary' : 'ghost', sign: item.icon, big: true }) : iconButton(item.icon, item.title, () => use(item.id, ''));
};

/** `tabs`: an older Claudestrator frames the page with its pages of its own; only the controls stay here. */
export function ownHeader({ page, tabs, go = (to) => location.assign(`?page=${to}`) }) {
  const nav = tabs ? el('nav', { class: 'seg' }, PAGES.map(([id, label]) => el('button', { type: 'button', class: id === page ? 'on' : '', 'aria-current': id === page ? 'page' : null, onclick: () => go(id) }, label))) : null;
  const controls = el('div', { class: 'row' });
  return {
    node: el('header', { class: 'topbar' }, tabs ? el('b', { class: 'brand' }, 'cchand') : null, nav, el('span', { class: 'grow' }), controls),
    drawsSetup: false,
    bar: (items, on) => paint(controls, items.map((i) => control(i, on))),
    setup: () => undefined,
    news: () => undefined,
    openPage: go,
  };
}
