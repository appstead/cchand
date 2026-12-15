// The Sessions page: what waits for this laptop, this laptop's own sessions, each server's, and each other laptop's,
// every row with what can be done with it. A search narrows every list; this laptop's can be filtered by state, and its
// sessions picked to delete.
import { ago, el, fold, short } from '../lib/dom.js';
import { deletable, deleteDialog, detailsDialog } from './manage.js';
import { bringBackDialog, moveDialog, runHereAgain, sendDialog, sendOtherDialog, takeDialog } from './moves.js';

/** How many of this laptop's sessions show before "Show all". */
export const FIRST_SHOWN = 30;

const FILTERS = [
  ['all', 'All'],
  ['idle', 'Here'],
  ['away', 'On a server'],
  ['moved', 'Moved on'],
  ['gone', 'Folder gone'],
];

const inFilter = (row, filter) =>
  filter === 'all' || (filter === 'idle' && (row.state === 'idle' || row.state === 'active')) || (filter === 'away' && (row.state === 'away' || row.state === 'waiting')) || (filter === 'moved' && row.state === 'moved') || (filter === 'gone' && row.gone === true);

/** Whether a row holds every word searched for, in its name, project, folder, id, laptop or question. */
export function matches(row, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = [row.title, row.project, row.cwd, row.id, row.question, row.from?.name, row.for?.name ?? row.for, row.host, row.movedTo].filter((v) => typeof v === 'string').join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

const LOCAL_STATE = { active: 'Claude is writing it', idle: 'idle' };
const SERVER_STATE = { running: 'running', waiting: 'asks you', idle: 'idle', stopped: 'stopped' };

const badge = (cls, text) => el('span', { class: `badge ${cls}` }, text);

function localState(row) {
  if (row.state === 'away') return badge('handed', `on ${row.host}`);
  if (row.state === 'waiting') return badge('parked', `waiting for ${row.for} on ${row.host}`);
  if (row.state === 'moved') return badge('stopped', `moved to ${row.movedTo}`);
  return badge(row.state, LOCAL_STATE[row.state] ?? row.state);
}

function serverState(app, row) {
  if (row.state === 'parked') return badge('parked', row.for ? (row.for.id === app.data.me.id ? 'waits for this laptop' : `waits for ${row.for.name}`) : 'waits for a laptop');
  return badge(row.state, SERVER_STATE[row.state] ?? row.state);
}

const fromLine = (app, row) => (row.from === undefined ? null : row.from === null ? 'from a laptop not known' : row.from.id === app.data.me.id ? 'from this laptop' : `from ${row.from.name}`);

function line({ project, id, title, state, updatedAt, notes = [], question, actions, pick, open, warn }) {
  const name = title ?? project ?? short(id);
  return el(
    'tr',
    { 'data-id': id },
    pick === undefined ? null : el('td', { class: 'pick' }, pick),
    el(
      'td',
      {},
      el('div', { class: 'name' }, open ? el('button', { type: 'button', class: 'link', title: 'Details', onclick: open }, name) : name),
      el('div', { class: 'muted small' }, title && project ? `${project} · ` : '', el('span', { class: 'mono' }, short(id))),
      warn ? el('div', { class: 'warn small' }, warn) : null,
      ...notes.filter(Boolean).map((n) => el('div', { class: 'muted small' }, n)),
      question ? el('div', { class: 'question' }, question) : null,
    ),
    el('td', {}, state),
    el('td', { class: 'muted small' }, ago(updatedAt)),
    el('td', { class: 'actions' }, ...actions),
  );
}

const button = (label, onclick, extra = {}) => el('button', { type: 'button', class: 'ghost small', onclick, ...extra }, label);

function table(rows, empty, pickAll) {
  if (rows.length === 0) return el('p', { class: 'muted' }, empty);
  return el('table', { class: 'sessions' }, el('thead', {}, el('tr', {}, pickAll === undefined ? null : el('th', { class: 'pick' }, pickAll), el('th', {}, 'Session'), el('th', {}, 'State'), el('th', {}, 'Updated'), el('th', {}))), el('tbody', {}, rows));
}

/** The search, this laptop's filter, and what is picked: kept by the page across its redraws. */
function toolbar(app, counts) {
  const ui = app.ui;
  const search = el('input', { type: 'search', class: 'wide', placeholder: 'Search by name, project, folder or id  ( / )', value: ui.query, 'data-keep': 'search', 'aria-label': 'Search sessions', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => {
    ui.query = search.value;
    ui.limit = FIRST_SHOWN;
    app.render();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || search.value === '') return;
    search.value = ui.query = '';
    app.render();
  });
  const filter = el('select', { 'aria-label': 'Show', 'data-keep': 'filter' }, FILTERS.map(([v, label]) => el('option', { value: v, selected: ui.filter === v }, `${label}${counts[v] === undefined ? '' : ` (${counts[v]})`}`)));
  filter.addEventListener('change', () => {
    ui.filter = filter.value;
    ui.limit = FIRST_SHOWN;
    app.render();
  });
  return el('div', { class: 'toolbar' }, search, filter);
}

function thisLaptop(app, d) {
  const ui = app.ui;
  const here = new Set(d.laptop.map((r) => r.id));
  for (const id of ui.selected) if (!here.has(id)) ui.selected.delete(id);
  const found = d.laptop.filter((r) => inFilter(r, ui.filter) && matches(r, ui.query));
  const shown = found.slice(0, ui.limit);
  const pickable = found.filter(deletable);
  const picked = d.laptop.filter((r) => ui.selected.has(r.id));
  const all = el('input', { type: 'checkbox', 'aria-label': 'Pick every session shown', disabled: pickable.length === 0 });
  all.checked = pickable.length > 0 && pickable.every((r) => ui.selected.has(r.id));
  all.indeterminate = !all.checked && pickable.some((r) => ui.selected.has(r.id));
  all.addEventListener('change', () => {
    for (const r of pickable) all.checked ? ui.selected.add(r.id) : ui.selected.delete(r.id);
    app.render();
  });
  const pick = (row) => {
    const box = el('input', { type: 'checkbox', 'aria-label': `Pick ${row.title ?? row.project ?? short(row.id)}`, disabled: !deletable(row), title: deletable(row) ? '' : 'Claude writes it, or it is on a server' });
    box.checked = ui.selected.has(row.id);
    box.addEventListener('change', () => {
      box.checked ? ui.selected.add(row.id) : ui.selected.delete(row.id);
      app.render();
    });
    return box;
  };
  const bar = picked.length === 0 ? null : el('div', { class: 'picked' }, el('span', {}, `${picked.length} picked`), el('button', { type: 'button', class: 'bad small', onclick: () => deleteDialog(app, picked) }, 'Delete…'), el('button', { type: 'button', class: 'ghost small', onclick: () => (ui.selected.clear(), app.render()) }, 'Clear'));
  const rows = shown.map((row) => line({ ...row, state: localState(row), actions: localActions(app, row), pick: pick(row), open: () => detailsDialog(app, row), warn: row.gone ? 'its folder is gone' : null }));
  const empty = d.laptop.length === 0 ? 'No Claude Code session on this laptop yet.' : 'No session of this laptop matches.';
  const more = found.length > shown.length ? el('button', { type: 'button', class: 'ghost small more', onclick: () => ((ui.limit = Infinity), app.render()) }, `Show all ${found.length}`) : null;
  const heading = el('h2', {}, `This laptop (${d.me.name})`, el('span', { class: 'muted small' }, found.length !== d.laptop.length ? ` · ${found.length} of ${d.laptop.length}` : ` · ${d.laptop.length}`));
  // Folded at first: a long list of its own sessions would push the servers' out of sight. A search opens it.
  const narrowed = ui.query.trim() !== '' || ui.filter !== 'all';
  return fold({ heading, isOpen: ui.laptopOpen || narrowed, onToggle: (open) => void (narrowed ? undefined : (ui.laptopOpen = open)), attrs: { 'data-group': 'laptop' } }, bar, table(rows, empty, all), more);
}

function localActions(app, row) {
  if (row.state === 'idle') return [button('Send…', () => sendDialog(app, row), row.gone ? { title: 'Its folder is gone: its code cannot go' } : {})];
  if (row.state === 'away' || row.state === 'waiting') return [button('Bring back', () => bringBackDialog(app, row))];
  if (row.state === 'moved') return [button('Send a copy…', () => sendDialog(app, row, { fork: true }))];
  return [];
}

function serverActions(app, row, server) {
  const out = [button('Open', () => app.go(`#/session/${encodeURIComponent(server.name)}/${row.id}`))];
  if (row.state === 'parked') {
    out.push(button('Take here…', () => takeDialog(app, row, server.name)), button('Run here again', () => void runHereAgain(app, row, server.name)));
  } else out.push(button('Move to laptop…', () => moveDialog(app, row, server.name)));
  // A session of another laptop goes back to it through the server; that laptop must be connected there.
  const mine = row.from?.id === app.data.me.id;
  const back = mine || server.laptops.some((l) => l.id === row.from?.id && l.connected);
  out.push(button('Bring back', () => bringBackDialog(app, row, { server: server.name }), back ? {} : { disabled: true, title: `${row.from?.name ?? 'Its laptop'} is not connected to ${server.name}` }));
  return out;
}

function serverHeading(server) {
  const state = server.state === 'ready' ? null : el('span', { class: 'warn small' }, ` · ${server.state.replace('_', ' ')}${server.error ? `: ${server.error}` : ''}`);
  const seen = server.cachedAt ? el('span', { class: 'muted small' }, ` · last seen ${ago(server.cachedAt)}`) : null;
  return el('h2', {}, `Server ${server.name}`, state, seen);
}

function otherActions(app, laptop, row) {
  if (row.state !== 'idle' && row.state !== 'active') return [];
  const why = laptop.via.length === 0 ? `${laptop.name} is not connected to a server now` : null;
  return [button('Send…', () => sendOtherDialog(app, laptop, row), why === null ? {} : { disabled: true, title: why })];
}

export function sessionsPage(app) {
  const d = app.data;
  const q = app.ui.query;
  const counts = { all: d.laptop.length, ...Object.fromEntries(FILTERS.slice(1).map(([v]) => [v, d.laptop.filter((r) => inFilter(r, v)).length])) };
  const out = [el('h1', {}, 'Sessions'), toolbar(app, counts)];
  const waiting = d.waiting.filter((r) => matches(r, q));
  if (waiting.length > 0) {
    out.push(
      el(
        'section',
        { class: 'group waiting' },
        el('h2', { class: 'warn' }, 'Waiting for this laptop'),
        table(
          waiting.map((row) => line({ ...row, state: badge('parked', `on ${row.server}`), notes: [fromLine(app, row)], actions: [el('button', { type: 'button', onclick: () => takeDialog(app, row, row.server) }, 'Take here')] })),
          '',
        ),
      ),
    );
  }
  out.push(thisLaptop(app, d));
  for (const server of d.servers) {
    const rows = (server.sessions ?? []).filter((r) => matches(r, q));
    out.push(el('section', { class: 'group', 'data-server': server.name }, serverHeading(server), server.sessions === null ? el('p', { class: 'muted' }, server.state === 'ready' ? 'Reading its list…' : 'Its list shows once it can be reached.') : table(rows.map((row) => line({ ...row, state: serverState(app, row), notes: [fromLine(app, row)], actions: serverActions(app, row, server) })), q ? 'No session there matches.' : 'No session runs there.')));
  }
  for (const laptop of d.others) {
    const where = laptop.via.length > 0 ? `connected via ${laptop.via.join(', ')}` : laptop.cachedAt ? `last seen ${ago(laptop.cachedAt)}` : 'not connected';
    out.push(el('section', { class: 'group', 'data-laptop': laptop.id }, el('h2', {}, laptop.name, el('span', { class: 'muted small' }, ` · ${where}`)), table(laptop.sessions.filter((r) => matches(r, q)).map((row) => line({ ...row, state: badge(row.state, row.state === 'handed' ? `on ${row.handedTo ?? 'a server'}` : row.state), actions: otherActions(app, laptop, row) })), q ? 'No session of it matches.' : 'No session listed.')));
  }
  return out;
}
