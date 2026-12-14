// The Tasks page: Claudestrator's tasks on each server that is one of its machines, as `claudestrator tasks` says
// there, read over ssh. Only shown: a task is answered, returned or deleted in Claudestrator.
import { ago, el } from '../lib/dom.js';

const FILTERS = [
  ['all', 'All'],
  ['open', 'Not done'],
  ['done', 'Done'],
];

const DONE = new Set(['done', 'elsewhere', 'handed', 'failed', 'corrupt']);
const inFilter = (task, filter) => filter === 'all' || (filter === 'done') === DONE.has(task.state);

/** Whether a task holds every word searched for, in its title, id, status or scenario. */
export function taskMatches(task, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = [task.title, task.id, task.status, task.scenario, task.offeredTo].filter((v) => typeof v === 'string').join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** The badge's colour by its state, in the classes the sessions use. */
const BADGE = { running: 'running', waiting: 'waiting', stopped: 'stopped', failed: 'stopped', done: 'active', elsewhere: 'handed', handed: 'handed' };

function row(task) {
  return el(
    'tr',
    { 'data-task': task.id },
    el(
      'td',
      {},
      el('div', { class: 'name' }, task.title),
      el('div', { class: 'muted small' }, el('span', { class: 'mono' }, task.id), task.scenario ? ` · ${task.scenario}` : ''),
      task.offeredTo ? el('div', { class: 'warn small' }, `returned: waits for ${task.offeredTo} to take it`) : null,
    ),
    el('td', {}, el('span', { class: `badge ${BADGE[task.state] ?? ''}` }, task.status || task.state)),
    el('td', { class: 'muted small' }, task.updatedAt ? ago(task.updatedAt) : ''),
  );
}

function section(app, s) {
  const { query, filter } = app.ui;
  const note = s.machine === null ? null : s.machine === s.server ? null : el('span', { class: 'muted small' }, ` · Claudestrator's ${s.machine}`);
  const error = s.error ? el('span', { class: 'warn small' }, ` · ${s.error}`) : null;
  const seen = s.error && s.at ? el('span', { class: 'muted small' }, ` · last read ${ago(s.at)}`) : null;
  const head = el('h2', {}, `Server ${s.server}`, note, error, seen);
  if (s.machine === null) return el('section', { class: 'group', 'data-server': s.server }, head, el('p', { class: 'muted' }, 'Not one of Claudestrator’s machines: add it to ~/.claudestrator/machines.yaml, with its workspace and cli, to see its tasks.'));
  if (s.tasks === null) return el('section', { class: 'group', 'data-server': s.server }, head, el('p', { class: 'muted' }, s.error ? 'Its tasks show once it can be reached.' : 'Reading its tasks…'));
  const shown = s.tasks.filter((t) => inFilter(t, filter) && taskMatches(t, query));
  const count = shown.length !== s.tasks.length ? el('span', { class: 'muted small' }, ` · ${shown.length} of ${s.tasks.length}`) : null;
  if (count !== null) head.append(count);
  const empty = s.tasks.length === 0 ? 'No task there yet.' : 'No task there matches.';
  return el(
    'section',
    { class: 'group', 'data-server': s.server },
    head,
    shown.length === 0 ? el('p', { class: 'muted' }, empty) : el('table', { class: 'sessions tasks' }, el('thead', {}, el('tr', {}, el('th', {}, 'Task'), el('th', {}, 'Status'), el('th', {}, 'Updated'))), el('tbody', {}, shown.map(row))),
  );
}

function toolbar(app, all) {
  const ui = app.ui;
  const search = el('input', { type: 'search', class: 'wide', placeholder: 'Search by title, id, status or scenario  ( / )', value: ui.query, 'data-keep': 'search', 'aria-label': 'Search tasks', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => {
    ui.query = search.value;
    app.render();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || search.value === '') return;
    search.value = ui.query = '';
    app.render();
  });
  const filter = el('select', { 'aria-label': 'Show', 'data-keep': 'filter' }, FILTERS.map(([v, label]) => el('option', { value: v, selected: ui.filter === v }, `${label} (${all.filter((t) => inFilter(t, v)).length})`)));
  filter.addEventListener('change', () => {
    ui.filter = filter.value;
    app.render();
  });
  return el('div', { class: 'toolbar' }, search, filter);
}

export async function loadTasks(app) {
  const r = await app.call('GET', '/api/tasks');
  if (!r.json.ok) throw new Error(r.json.message);
  return r.json.servers ?? [];
}

export function tasksPage(app, servers) {
  const all = servers.flatMap((s) => s.tasks ?? []);
  const out = [el('h1', {}, 'Tasks'), toolbar(app, all)];
  if (servers.length === 0) return [...out, el('p', { class: 'muted' }, 'No server yet: add one under Servers.')];
  return [...out, ...servers.map((s) => section(app, s))];
}
