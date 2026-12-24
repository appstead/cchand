// What is left before the page has anything to show, step by step: drawn by Claudestrator over the page, or here.
import { el } from '../lib/dom.js';
import { button } from './parts.js';
import { icon } from './icons.js';

/** Null: nothing is left. `alone`: the user chose to look at this laptop's own sessions meanwhile. */
export function setupOf({ page, servers, version, alone }) {
  if (page === 'servers' || servers.length > 0 || alone) return null;
  return {
    title: 'Cloud needs one more step',
    text: page === 'tasks' ? 'Add a server, and the tasks Claudestrator runs there show here.' : 'Add a server, and a session of yours can go on there while this laptop is closed.',
    steps: [
      { title: 'cchand is installed', text: `Version ${version}`, state: 'done' },
      { title: 'Add a server', text: 'Any Linux machine you reach with ssh and a key. cchand is installed there if it is missing, after you agree.', state: 'now', action: { id: 'add', label: 'Add a server' } },
      { title: 'Sign Claude in there', text: 'With a sign-in of its own: nothing of this laptop’s goes there.', state: 'later' },
    ],
    actions: page === 'sessions' ? [{ id: 'alone', label: 'Look at this laptop’s sessions', icon: 'laptop' }] : [],
  };
}

const SIGN = { done: 'done', now: 'waits', later: 'waits' };

export const setupScreen = (setup, use) =>
  el(
    'section',
    { class: 'setup' },
    el('h1', {}, setup.title),
    el('p', {}, setup.text),
    el('ol', {}, setup.steps.map((s) => el('li', { class: s.state }, icon(SIGN[s.state], 19), el('div', { class: 'grow' }, el('b', {}, s.title), el('span', {}, s.text)), s.action ? button(s.action.label, () => use(s.action.id), { look: 'primary', big: true }) : null))),
    setup.actions.map((a) => button(a.label, () => use(a.id), { look: 'quiet', sign: a.icon })),
  );
