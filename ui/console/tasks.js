// The Tasks page: Claudestrator's tasks on each server that is one of its machines, as `claudestrator tasks` says
// there, read over ssh; each can be stopped, resumed, answered, or brought to this laptop, by its command there.
import { ago, el, modal } from '../lib/dom.js';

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

const button = (label, onclick, cls = 'ghost small') => el('button', { type: 'button', class: cls, onclick }, label);

/** Runs an action on a task there; what went wrong shows in `error`, or at the top of the page. */
async function act(app, { server, task, action, error, ...rest }) {
  const r = await app.call('POST', '/api/tasks/act', { server, taskId: task.id, action, ...rest });
  if (!r.json.ok && error === undefined) app.alert(`${task.id}: ${r.json.message}`);
  else if (!r.json.ok) error.textContent = r.json.message;
  return r;
}

/** Asks before bringing a task here: it stops there, and Claudestrator in this editor takes it in. */
export function bringDialog(app, server, task) {
  const error = el('p', { class: 'error', role: 'alert' });
  const go = button('Bring here', async () => {
    go.disabled = true;
    const r = await act(app, { server, task, action: 'bring', error });
    go.disabled = false;
    if (!r.json.ok) return;
    m.close();
    app.alert(`${task.id} is offered to this laptop: Claudestrator here takes it in as soon as it next reads ${server}'s list.`);
    await app.reload();
  }, '');
  const m = modal(
    el('h2', {}, `Bring ${task.id} to this laptop?`),
    el('p', {}, task.title),
    el('p', { class: 'muted small' }, `It stops on ${server} if it runs, and Claudestrator in this editor takes it in, with its branches and history, when it next reads ${server}'s list (every 15 s). One that ran goes on here; until it comes, nothing runs it there.`),
    error,
    el('div', { class: 'row end' }, button('Cancel', () => m.close(), 'ghost'), go),
  );
  return m;
}

/** The question a task waits on there, its options as buttons, and feedback for the planner or agent. */
export function answerDialog(app, server, task) {
  const body = el('div', {}, el('p', { class: 'muted' }, 'Reading the question…'));
  const error = el('p', { class: 'error', role: 'alert' });
  const m = modal(el('h2', {}, `${task.id}: ${task.status || 'its question'}`), el('p', { class: 'muted small' }, task.title), body, error, el('div', { class: 'row end' }, button('Close', () => m.close(), 'ghost')));
  void (async () => {
    const r = await app.call('GET', `/api/tasks/question?server=${encodeURIComponent(server)}&task=${encodeURIComponent(task.id)}`);
    if (!r.json.ok) return void body.replaceChildren(el('p', { class: 'error' }, r.json.message));
    const q = r.json.question;
    if (q === null) return void body.replaceChildren(el('p', { class: 'muted' }, `It waits for no answer now (${r.json.status}).`));
    const feedback = el('textarea', { class: 'wide', rows: '3', placeholder: 'Feedback, if the option takes it: e.g. “Keep the API backwards compatible”', 'aria-label': 'Feedback' });
    const answer = async (option, yes = false) => {
      error.textContent = '';
      const sent = await act(app, { server, task, action: 'answer', option, feedback: feedback.value, yes, error });
      if (sent.json.reason === 'needs_yes') {
        error.replaceChildren(sent.json.message, ' ', button(`${option}: it goes out`, () => void answer(option, true), 'bad small'));
        return;
      }
      if (!sent.json.ok) return;
      m.close();
      await app.reload();
    };
    body.replaceChildren(el('div', { class: 'qtext' }, q.text), feedback, el('div', { class: 'row' }, q.options.map((o) => button(o, () => void answer(o), o === q.options[0] ? 'small' : 'ghost small'))));
  })();
  return m;
}

const OPEN = (task) => !DONE.has(task.state);

function actions(app, server, task) {
  const out = [];
  if (task.state === 'waiting') out.push(button('Answer…', () => answerDialog(app, server, task), 'small'));
  if (task.state === 'running' || task.state === 'waiting') out.push(button('Stop', async () => (await act(app, { server, task, action: 'stop' }), app.reload())));
  if (task.state === 'stopped' && !task.offeredTo) out.push(button('Resume', async () => (await act(app, { server, task, action: 'resume' }), app.reload())));
  if (OPEN(task) && !task.offeredTo) out.push(button('Bring here…', () => bringDialog(app, server, task)));
  return out;
}

function row(app, server, task) {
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
    el('td', { class: 'actions' }, ...actions(app, server, task)),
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
    shown.length === 0 ? el('p', { class: 'muted' }, empty) : el('table', { class: 'sessions tasks' }, el('thead', {}, el('tr', {}, el('th', {}, 'Task'), el('th', {}, 'Status'), el('th', {}, 'Updated'), el('th', {}))), el('tbody', {}, shown.map((t) => row(app, s.server, t)))),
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
