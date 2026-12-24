// The Tasks page: Claudestrator's tasks on each server that is one of its machines, as `claudestrator tasks` says
// there, read over ssh; each can be stopped, resumed, answered, or brought to this laptop, by its command there.
import { ago, el, modal } from '../lib/dom.js';
import { icon } from './icons.js';
import { button, heading, menu, plural } from './parts.js';

const FILTERS = [
  ['open', 'Not done'],
  ['done', 'Done'],
  ['all', 'All'],
];

const DONE = new Set(['done', 'elsewhere', 'handed', 'failed', 'corrupt']);
const inFilter = (task, filter) => filter === 'all' || (filter === 'done') === DONE.has(task.state);

/** Whether a task holds every word searched for, in its title, id, status, scenario, issue or repositories. */
export function taskMatches(task, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = [task.title, task.id, task.status, task.scenario, task.offeredTo, task.issue, ...(task.repos ?? [])].filter((v) => typeof v === 'string').join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** A task's mark and the colour of its words, by its state. */
const LOOK = { running: ['working', 'run'], waiting: ['hand', 'you'], stopped: ['paused', ''], failed: ['failed', 'bad'], corrupt: ['failed', 'bad'], done: ['done', 'ok'] };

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
    app.changed();
    app.notice(el('div', { class: 'banner' }, el('span', { class: 'grow' }, `“${task.title}” is on its way here: Claudestrator takes it in as soon as it next reads ${server}'s list.`)));
    await app.reload();
  }, { look: 'primary', big: true });
  const m = modal(
    el('h2', {}, 'Bring this task here?'),
    el('p', {}, task.title),
    el('p', { class: 'muted small' }, `It stops on ${server} if it runs, and Claudestrator in this editor takes it in, with its branches and history, when it next reads ${server}'s list (every 15 s). One that ran goes on here; until it comes, nothing runs it there.`),
    error,
    el('div', { class: 'row end' }, button('Cancel', () => m.close(), { big: true }), go),
  );
  return m;
}

/** The question a task waits on there, its options as buttons, and feedback for the planner or agent. */
export function answerDialog(app, server, task) {
  const body = el('div', {}, el('p', { class: 'muted' }, 'Reading the question…'));
  const error = el('p', { class: 'error', role: 'alert' });
  const m = modal(el('h2', {}, task.title), el('p', { class: 'muted small' }, `${task.status || 'Waits for you'} · on ${server} · `, el('span', { class: 'mono' }, task.id)), body, error, el('div', { class: 'row end' }, button('Close', () => m.close(), { big: true })));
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
        error.replaceChildren(sent.json.message, ' ', button(`${option}: it goes out`, () => void answer(option, true), { look: 'bad' }));
        return;
      }
      if (!sent.json.ok) return;
      m.close();
      app.changed();
      await app.reload();
    };
    body.replaceChildren(el('div', { class: 'qtext' }, q.text), feedback, el('div', { class: 'row' }, q.options.map((o) => button(o, () => void answer(o), { look: o === q.options[0] ? 'you' : 'ghost' }))));
  })();
  return m;
}

function actions(app, server, task) {
  if (DONE.has(task.state) || task.offeredTo) return [];
  const does = (action) => async () => {
    await act(app, { server, task, action });
    app.changed();
    await app.reload();
  };
  const out = [];
  if (task.state === 'waiting') out.push(button('Answer', () => answerDialog(app, server, task), { look: 'you' }));
  if (task.state === 'running') out.push(button('Stop', does('stop')));
  if (task.state === 'stopped') out.push(button('Resume', does('resume')));
  const more = [task.state === 'waiting' ? { label: 'Stop', note: 'Its question stays; Resume goes on with it', onclick: does('stop') } : null].filter(Boolean);
  out.push(button('Bring here', () => bringDialog(app, server, task), { look: 'quiet' }));
  if (more.length > 0) out.push(menu({ title: 'More', items: more }));
  return out;
}

/** The steps as marks: what one agent does in several repositories at once is one place of the way. */
export function lanes(steps) {
  const out = [];
  for (const s of steps) {
    const last = out.at(-1);
    if (s.repo && last?.[0].agent === s.agent && last.every((l) => l.repo && l.repo !== s.repo)) last.push(s);
    else out.push([s]);
  }
  return out;
}

/** A place's colour: what most needs a look among its steps. */
const TONE = [['waiting', 'you'], ['failed', 'bad'], ['running', 'run'], ['next', ''], ['pending', ''], ['done', 'ok'], ['skipped', 'ok']];
const toneOf = (lane) => TONE.find(([status]) => lane.some((s) => s.status === status))?.[1] ?? '';

function way(task) {
  const tones = lanes(task.steps ?? []).map(toneOf);
  const done = tones.filter((t) => t === 'ok').length;
  return tones.length === 0 ? null : el('span', { class: 'way', role: 'img', 'aria-label': `${done} of ${plural(tones.length, 'step')} done` }, tones.map((t) => el('i', { class: t })));
}

function row(app, server, task) {
  const [sign, tone] = task.offeredTo ? ['waits', ''] : (LOOK[task.state] ?? ['gone', '']);
  const what = [task.scenario, task.repos?.length > 0 && `in ${task.repos.join(', ')}`].filter(Boolean).join(' ');
  const said = task.offeredTo ? `On its way to ${task.offeredTo}` : task.state === 'stopped' && task.status === '' ? 'Paused' : task.status || task.state;
  return el(
    'li',
    { class: 'trow', 'data-task': task.id },
    el('span', { class: `mark ${tone}` }, icon(sign, 18)),
    el('span', { class: 'what' }, el('b', { title: task.id }, task.title), el('small', {}, [what, task.issue].filter(Boolean).join(', ') || task.id)),
    el('span', { class: 'going' }, way(task)),
    el('span', { class: `state ${tone}` }, said),
    el('span', { class: 'when' }, task.updatedAt ? ago(task.updatedAt) : ''),
    el('span', { class: 'row end' }, actions(app, server, task)),
  );
}

function section(app, s) {
  const shown = (s.tasks ?? []).filter((t) => inFilter(t, app.ui.tasks) && taskMatches(t, app.ui.query));
  const other = s.machine === null || s.machine === s.server ? null : `Claudestrator's ${s.machine}`;
  const note = s.error ? ['Not reachable', s.at && `last read ${ago(s.at)}`] : [s.tasks === null ? null : shown.length === s.tasks.length ? plural(shown.length, 'task') : `${shown.length} of ${plural(s.tasks.length, 'task')}`, other];
  const empty =
    s.machine === null
      ? 'Not one of Claudestrator’s machines: add it in Claudestrator under Setup, Machines, to see its tasks.'
      : s.tasks === null
        ? s.error
          ? 'Its tasks show once it can be reached. They keep running there meanwhile.'
          : 'Reading its tasks…'
        : s.tasks.length === 0
          ? 'No task there yet.'
          : 'No task there matches.';
  return el(
    'section',
    { class: 'group', 'data-server': s.server },
    heading(s.error ? 'server-off' : 'server', s.server, note.filter(Boolean).join(', '), { bad: Boolean(s.error) }),
    shown.length === 0 ? el('p', { class: 'muted' }, empty) : el('ul', { class: 'tasks' }, shown.map((t) => row(app, s.server, t))),
    s.error ? el('p', { class: 'muted small' }, s.error) : null,
  );
}

export async function loadTasks(app) {
  const r = await app.call('GET', '/api/tasks');
  if (!r.json.ok) throw new Error(r.json.message);
  return r.json.servers ?? [];
}

export function tasksBar(app) {
  const search = { id: 'search', kind: 'search', label: 'Find a task', title: 'Find by title, issue, repository or status', icon: 'search', value: app.ui.query };
  return [[search], (_id, value) => ((app.ui.query = value), app.render())];
}

export function tasksPage(app, servers) {
  if (servers.length === 0) return [el('p', { class: 'muted' }, 'No server yet: add one under Servers.')];
  const all = servers.flatMap((s) => s.tasks ?? []);
  const pick = (id) => () => ((app.ui.tasks = id), app.render());
  const segments = FILTERS.map(([id, label]) => el('button', { type: 'button', class: app.ui.tasks === id ? 'on' : '', 'aria-pressed': String(app.ui.tasks === id), 'data-keep': `show-${id}`, onclick: pick(id) }, label, id === 'all' ? null : el('span', { class: 'count' }, String(all.filter((t) => inFilter(t, id)).length))));
  return [el('div', { class: 'over' }, el('div', { class: 'seg' }, segments), el('span', { class: 'muted' }, 'Tasks that Claudestrator runs on your servers')), ...servers.map((s) => section(app, s))];
}
