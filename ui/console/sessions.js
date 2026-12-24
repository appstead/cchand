// The Sessions page's list: what waits for this laptop, each server's sessions, this laptop's own, and each other
// laptop's, every row with the one thing most likely done with it; the rest is where it opens. A search narrows every
// list; this laptop's can be filtered by state, and its sessions picked to delete.
import { ago, el, short } from '../lib/dom.js';
import { icon } from './icons.js';
import { deletable, deleteDialog } from './manage.js';
import { bringBackDialog, sendDialog, sendOtherDialog, takeDialog } from './moves.js';
import { button, heading, plural } from './parts.js';

/** How many of this laptop's sessions show before "Show all": the servers' stay in sight. */
export const FIRST_SHOWN = 5;
/** And how many of those a search or a filter found. */
const FOUND_SHOWN = 30;

const FILTERS = [
  ['all', 'All of this laptop'],
  ['idle', 'Here'],
  ['away', 'On a server'],
  ['moved', 'Moved on'],
  ['gone', 'Folder gone'],
];

const inFilter = (row, filter) =>
  filter === 'all' || (filter === 'idle' && (row.state === 'idle' || row.state === 'active')) || (filter === 'away' && (row.state === 'away' || row.state === 'waiting')) || (filter === 'moved' && row.state === 'moved') || (filter === 'gone' && row.gone === true);

/** The name a session goes by; one of this laptop's that is away, by the name it has here. */
export const nameOf = (app, row) => row.title ?? app.data?.laptop.find((r) => r.id === row.id)?.title ?? row.project ?? short(row.id);

/** Whether a row holds every word searched for, in its name, project, folder, id, laptop or question. */
export function matches(row, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = [row.title, row.project, row.cwd, row.id, row.question, row.from?.name, row.for?.name ?? row.for, row.host, row.movedTo].filter((v) => typeof v === 'string').join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

/** A state as the list shows it: its mark, its colour, and what it says. */
export function look(app, row) {
  const when = ago(row.updatedAt);
  switch (row.state) {
    case 'waiting':
      return row.host === undefined ? { sign: 'hand', tone: 'you', text: `asks you, ${when}` } : { sign: 'waits', tone: '', text: `waits on ${row.host} for ${row.for}` };
    case 'running':
      return { sign: 'working', tone: 'run', text: `running, ${when}` };
    case 'active':
      return { sign: 'working', tone: 'run', text: 'Claude is writing it' };
    case 'away':
      return { sign: 'upload', tone: '', text: `on ${row.host}` };
    case 'handed':
      return { sign: 'upload', tone: '', text: `on ${row.handedTo ?? 'a server'}` };
    case 'moved':
      return { sign: 'gone', tone: '', text: `moved to ${row.movedTo}` };
    case 'parked':
      return { sign: 'waits', tone: '', text: `waits for ${row.for === undefined ? 'a laptop' : row.for.id === app.data.me.id ? 'this laptop' : row.for.name}` };
    case 'stopped':
      return { sign: 'gone', tone: '', text: `stopped, ${when}` };
    default:
      return { sign: 'paused', tone: '', text: when };
  }
}

function line(app, row, { server = null, action = null, pick = null, opens = true, note }) {
  const l = look(app, row);
  const at = app.at();
  const on = opens && at?.id === row.id && at.server === server;
  const sub = [row.project !== nameOf(app, row) && row.project, note ?? l.text].filter(Boolean).join(' · ');
  const said = [icon(l.sign, 17), el('span', { class: 'grow' }, el('b', {}, nameOf(app, row)), el('small', {}, sub), row.gone ? el('small', { class: 'warn' }, 'its folder is gone') : null)];
  const main = opens ? el('button', { type: 'button', class: `main ${l.tone}`, 'aria-current': on ? 'true' : null, 'data-keep': `open-${server ?? 'here'}-${row.id}`, onclick: () => app.go({ server, id: row.id }) }, said) : el('div', { class: `main ${l.tone}` }, said);
  return el('li', { class: `srow${on ? ' on' : ''}`, 'data-id': row.id, 'data-writing': row.writing === true ? 'yes' : null }, pick, main, action);
}

const group = (attrs, head, rows, empty) => el('section', { class: 'group', ...attrs }, head, rows.length === 0 ? (empty ? el('p', { class: 'muted' }, empty) : null) : el('ul', {}, rows));

const LINK = { connecting: 'connecting…', unreachable: 'Not reachable', not_installed: 'cchand is not installed there', incompatible: 'its cchand does not match this one' };

function serverGroup(app, server) {
  const q = app.ui.query;
  const rows = (server.sessions ?? []).filter((r) => matches({ ...r, title: nameOf(app, r) }, q));
  const ready = server.state === 'ready';
  const count = server.sessions === null ? null : plural(server.sessions.length, 'session');
  const note = ready ? ['connected', count].filter(Boolean).join(', ') : [LINK[server.state] ?? server.state, server.cachedAt && `seen ${ago(server.cachedAt)}`].filter(Boolean).join(', ');
  const empty = server.sessions === null ? (ready ? 'Reading its list…' : 'Its sessions show once it can be reached. They keep running there meanwhile.') : q ? 'No session there matches.' : 'No session runs there. Send one of this laptop’s.';
  const lines = rows.map((row) => line(app, row, { server: server.name, action: row.state === 'parked' ? button('Take here', () => takeDialog(app, row, server.name)) : backButton(app, row, server) }));
  return group({ 'data-server': server.name }, heading(ready || server.state === 'connecting' ? 'server' : 'server-off', server.name, note, { bad: !ready && server.state !== 'connecting' }), lines, empty);
}

/** A session of another laptop goes back to it through the server; that laptop must be connected there. */
export function canGoBack(app, row, server) {
  return row.from?.id === app.data.me.id || server.laptops.some((l) => l.id === row.from?.id && l.connected);
}
function backButton(app, row, server) {
  return button('Bring back', () => bringBackDialog(app, row, { server: server.name }), canGoBack(app, row, server) ? {} : { disabled: true, title: `${row.from?.name ?? 'Its laptop'} is not connected to ${server.name}` });
}

function localAction(app, row) {
  if (row.state === 'idle') return button('Send', () => sendDialog(app, row), { sign: 'upload', ...(row.gone && { title: 'Its folder is gone: its code cannot go' }) });
  if (row.state === 'away' || row.state === 'waiting') return button('Bring back', () => bringBackDialog(app, row));
  return null;
}

function thisLaptop(app) {
  const { ui, data: d } = app;
  const here = new Set(d.laptop.map((r) => r.id));
  for (const id of ui.selected) if (!here.has(id)) ui.selected.delete(id);
  const narrowed = ui.query.trim() !== '' || ui.filter !== 'all' || ui.picking;
  const found = d.laptop.filter((r) => inFilter(r, ui.filter) && matches(r, ui.query));
  const shown = found.slice(0, narrowed && ui.limit === FIRST_SHOWN ? FOUND_SHOWN : ui.limit);
  const pick = (row) => {
    const box = el('input', { type: 'checkbox', 'aria-label': `Pick ${nameOf(app, row)}`, 'data-keep': `pick-${row.id}`, checked: ui.selected.has(row.id), disabled: !deletable(row), title: deletable(row) ? null : 'Claude writes it, or it is on a server' });
    box.addEventListener('change', () => {
      box.checked ? ui.selected.add(row.id) : ui.selected.delete(row.id);
      app.render();
    });
    return box;
  };
  const filter = ui.filter === 'all' ? null : FILTERS.find(([id]) => id === ui.filter)[1];
  const note = [found.length === d.laptop.length ? plural(d.laptop.length, 'session') : `${found.length} of ${d.laptop.length}`, filter].filter(Boolean).join(' · ');
  const empty = d.laptop.length === 0 ? 'No Claude Code session on this laptop yet.' : 'No session of this laptop matches.';
  const section = group({ 'data-group': 'laptop' }, heading('laptop', 'This laptop', note), shown.map((row) => line(app, row, { action: ui.picking ? null : localAction(app, row), pick: ui.picking ? pick(row) : null })), empty);
  if (ui.picking) section.querySelector('h2').after(picker(app, found.filter(deletable)));
  if (found.length > shown.length) section.append(button(`Show all ${found.length}`, () => ((ui.limit = Infinity), app.render()), { look: 'quiet', class: 'more' }));
  return section;
}

/** Picking sessions to delete: every one shown at once, or some. */
function picker(app, pickable) {
  const { ui } = app;
  const picked = app.data.laptop.filter((r) => ui.selected.has(r.id));
  const every = pickable.length > 0 && pickable.every((r) => ui.selected.has(r.id));
  const all = el('input', { type: 'checkbox', 'aria-label': 'Pick every session shown', 'data-keep': 'pick-all', checked: every, disabled: pickable.length === 0 });
  all.indeterminate = !every && pickable.some((r) => ui.selected.has(r.id));
  all.addEventListener('change', () => {
    for (const r of pickable) every ? ui.selected.delete(r.id) : ui.selected.add(r.id);
    app.render();
  });
  return el(
    'div',
    { class: 'picked' },
    el('label', { class: 'check' }, all, `${picked.length} picked`),
    el('span', { class: 'grow' }),
    button('Delete…', () => deleteDialog(app, picked), { look: 'bad', disabled: picked.length === 0 }),
    button('Done', () => ((ui.picking = false), ui.selected.clear(), app.render()), { look: 'quiet' }),
  );
}

/** What goes in the header, and what using it does. */
export function sessionsBar(app) {
  const { ui, data: d } = app;
  const options = [...FILTERS.map(([id, label]) => ({ id, label: `${label} (${d.laptop.filter((r) => inFilter(r, id)).length})`, on: ui.filter === id })), { id: 'pick', label: 'Pick some to delete…', on: ui.picking }];
  const items = [
    { id: 'search', kind: 'search', label: 'Find a session', title: 'Find by name, project, folder or id', icon: 'search', value: ui.query },
    { id: 'show', kind: 'menu', label: '', title: 'Which of this laptop’s sessions show', icon: 'sliders', options },
  ];
  const use = (id, value) => {
    if (id === 'search') ui.query = value;
    else if (value === 'pick') ui.picking = !ui.picking;
    else ui.filter = FILTERS.some(([f]) => f === value) ? value : 'all';
    ui.limit = FIRST_SHOWN;
    app.render();
  };
  return [items, use];
}

export function sessionsList(app) {
  const d = app.data;
  const q = app.ui.query;
  const out = [];
  const waiting = d.waiting.filter((r) => matches(r, q));
  if (waiting.length > 0) {
    const from = (r) => `${r.from ? `from ${r.from.name}, ` : ''}on ${r.server}`;
    out.push(group({ 'data-group': 'waiting' }, heading('hand', 'Waiting for this laptop', plural(waiting.length, 'session')), waiting.map((row) => line(app, row, { opens: false, note: from(row), action: button('Take here', () => takeDialog(app, row, row.server), { look: 'you' }) }))));
  }
  out.push(...d.servers.map((s) => serverGroup(app, s)), thisLaptop(app));
  for (const laptop of d.others) {
    const where = laptop.via.length > 0 ? `connected to ${laptop.via.join(', ')}` : laptop.cachedAt ? `seen ${ago(laptop.cachedAt)}` : 'not connected';
    const why = laptop.via.length === 0 ? { disabled: true, title: `${laptop.name} is not connected to a server now` } : {};
    const rows = laptop.sessions.filter((r) => matches(r, q)).map((row) => line(app, row, { opens: false, action: row.state === 'idle' || row.state === 'active' ? button('Send', () => sendOtherDialog(app, laptop, row), { sign: 'upload', ...why }) : null }));
    out.push(group({ 'data-laptop': laptop.id }, heading('laptop', laptop.name, where), rows, q ? 'No session of it matches.' : 'No session listed.'));
  }
  out.push(button('Add a server', () => app.openPage('servers'), { look: 'quiet', sign: 'plus', class: 'add' }));
  return out;
}
