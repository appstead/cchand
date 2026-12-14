// The Sessions page: what waits for this laptop, this laptop's own sessions, each server's, and each other laptop's,
// every row with what can be done with it.
import { ago, el, short } from '../lib/dom.js';
import { bringBackDialog, moveDialog, runHereAgain, sendDialog, sendOtherDialog, takeDialog } from './moves.js';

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

function line({ project, id, state, updatedAt, notes = [], question, actions }) {
  return el(
    'tr',
    { 'data-id': id },
    el('td', {}, el('div', {}, project ?? short(id)), el('div', { class: 'muted small mono' }, short(id)), ...notes.filter(Boolean).map((n) => el('div', { class: 'muted small' }, n)), question ? el('div', { class: 'question' }, question) : null),
    el('td', {}, state),
    el('td', { class: 'muted small' }, ago(updatedAt)),
    el('td', { class: 'actions' }, ...actions),
  );
}

const button = (label, onclick, extra = {}) => el('button', { type: 'button', class: 'ghost small', onclick, ...extra }, label);

function table(rows, empty) {
  if (rows.length === 0) return el('p', { class: 'muted' }, empty);
  return el('table', { class: 'sessions' }, el('thead', {}, el('tr', {}, el('th', {}, 'Project'), el('th', {}, 'State'), el('th', {}, 'Updated'), el('th', {}))), el('tbody', {}, rows));
}

function localActions(app, row) {
  if (row.state === 'idle') return [button('Send…', () => sendDialog(app, row))];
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
  const out = [el('h1', {}, 'Sessions')];
  if (d.waiting.length > 0) {
    out.push(
      el(
        'section',
        { class: 'group waiting' },
        el('h2', { class: 'warn' }, 'Waiting for this laptop'),
        table(
          d.waiting.map((row) => line({ ...row, state: badge('parked', `on ${row.server}`), notes: [fromLine(app, row)], actions: [el('button', { type: 'button', onclick: () => takeDialog(app, row, row.server) }, 'Take here')] })),
          '',
        ),
      ),
    );
  }
  out.push(el('section', { class: 'group' }, el('h2', {}, `This laptop (${d.me.name})`), table(d.laptop.map((row) => line({ ...row, state: localState(row), actions: localActions(app, row) })), 'No Claude Code session on this laptop yet.')));
  for (const server of d.servers) {
    const rows = server.sessions ?? [];
    out.push(el('section', { class: 'group', 'data-server': server.name }, serverHeading(server), server.sessions === null ? el('p', { class: 'muted' }, server.state === 'ready' ? 'Reading its list…' : 'Its list shows once it can be reached.') : table(rows.map((row) => line({ ...row, state: serverState(app, row), notes: [fromLine(app, row)], actions: serverActions(app, row, server) })), 'No session runs there.')));
  }
  for (const laptop of d.others) {
    const where = laptop.via.length > 0 ? `connected via ${laptop.via.join(', ')}` : laptop.cachedAt ? `last seen ${ago(laptop.cachedAt)}` : 'not connected';
    out.push(el('section', { class: 'group', 'data-laptop': laptop.id }, el('h2', {}, laptop.name, el('span', { class: 'muted small' }, ` · ${where}`)), table(laptop.sessions.map((row) => line({ ...row, state: badge(row.state, row.state === 'handed' ? `on ${row.handedTo ?? 'a server'}` : row.state), actions: otherActions(app, laptop, row) })), 'No session listed.')));
  }
  return out;
}
