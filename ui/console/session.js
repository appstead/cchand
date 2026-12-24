// A session beside the list. One on a server: its conversation with what Claude did, what Claude asks with its answers
// as buttons, a reply typed into it, and the moves. One of this laptop: what it is, and what can be done with it.
import { ago, el, modal, short } from '../lib/dom.js';
import { icon } from './icons.js';
import { deletable, deleteDialog, resumeCommand } from './manage.js';
import { bringBackDialog, copyLine, moveDialog, runHereAgain, sendDialog, takeDialog } from './moves.js';
import { button, menu, paint } from './parts.js';
import { canGoBack, look, nameOf } from './sessions.js';

const via = (server) => `/api/servers/${encodeURIComponent(server)}`;
const backLink = () => el('a', { href: '#/', class: 'back' }, icon('back', 15), 'Sessions');

const head = ({ title, facts, actions }) => [backLink(), el('div', { class: 'grow' }, el('h1', {}, title), el('p', { class: 'facts' }, facts.filter(Boolean).map((f) => el('span', {}, f)))), el('div', { class: 'row' }, actions)];

/** A session of this laptop. */
export function hereView(app, { id }) {
  const node = el('div', { class: 'here' });
  const update = () => {
    const row = app.data.laptop.find((r) => r.id === id);
    if (row === undefined) return paint(node, [backLink(), el('h1', {}, short(id)), el('p', { class: 'muted' }, 'No such session on this laptop now.')]);
    const l = look(app, row);
    const away = row.state === 'away' || row.state === 'waiting';
    const actions = [
      row.state === 'idle' ? button('Send…', () => sendDialog(app, row), { look: 'primary', sign: 'upload', big: true }) : null,
      row.state === 'moved' ? button('Send a copy…', () => sendDialog(app, row, { fork: true }), { big: true }) : null,
      away ? button('Bring back', () => bringBackDialog(app, row), { big: true }) : null,
      away && row.state === 'away' && app.data.servers.some((s) => s.sessions?.some((r) => r.id === id)) ? button('Open it there', () => app.go({ server: app.data.servers.find((s) => s.sessions?.some((r) => r.id === id)).name, id }), { look: 'quiet', big: true }) : null,
      deletable(row) ? menu({ title: 'More', items: [{ label: 'Delete…', note: 'It waits 30 days in cchand’s trash', danger: true, onclick: () => deleteDialog(app, [row]) }] }) : null,
    ];
    const known = [
      ['Folder', row.cwd ?? 'not recorded'],
      ['Id', row.id],
      ['Updated', `${ago(row.updatedAt)}, ${new Date(row.updatedAt).toLocaleString()}`],
    ];
    paint(node, [
      el('header', { class: 'head' }, head({ title: nameOf(app, row), facts: ['This laptop', row.project, row.state === 'idle' ? null : l.text], actions })),
      el('dl', { class: 'known' }, known.flatMap(([k, v]) => [el('dt', {}, k), el('dd', { class: k === 'Updated' ? '' : 'mono' }, v)])),
      row.gone ? el('p', { class: 'warn' }, 'Its folder is gone (a worktree removed, or the folder moved): its code cannot be sent. Claude resumes it in that folder made again, empty; or delete it.') : null,
      away ? el('p', { class: 'muted' }, `It goes on ${row.state === 'away' ? `on ${row.host}` : `once ${row.for} takes it from ${row.host}`}. Opened here meanwhile, it would be written by two.`) : el('p', { class: 'muted' }, 'Go on with it in a terminal:'),
      away ? null : copyLine(resumeCommand(row)),
    ]);
  };
  return { node, update };
}

const RESULT = { true: 'done', false: 'failed' };

function said(m) {
  if (m.step === undefined) return el('div', { class: `said ${m.who}` }, m.text);
  const { kind, what, ok, added, removed } = m.step;
  const changed = added === undefined ? null : [added > 0 || removed === 0 ? el('span', { class: 'ok' }, `+${added}`) : null, removed > 0 ? el('span', { class: 'error' }, ` −${removed}`) : null];
  const how = changed ?? el('span', { class: ok === false ? 'error' : ok ? 'ok' : 'muted' }, ok === null ? '…' : RESULT[ok]);
  return el('div', { class: 'did' }, icon(kind === 'file' ? 'file' : 'terminal', 15), el('span', { class: 'mono grow' }, what), el('span', { class: 'mono' }, how));
}

/** A session on a server. `refresh` reads it, every 2 s while Claude asks, else every 5. */
export function sessionView(app, { server, id }) {
  const top = el('header', { class: 'head' });
  const chat = el('div', { class: 'chat', 'aria-label': 'Conversation' });
  const pane = el('pre', { class: 'pane', 'aria-label': 'Its terminal', hidden: true });
  const asks = el('div', { class: 'asks-wrap' });
  const error = el('p', { class: 'error', role: 'alert' });
  const input = el('input', { placeholder: 'Answer, or tell it something else', maxlength: '4000', autocomplete: 'off', 'aria-label': 'Reply' });
  const post = el('button', { type: 'submit', class: 'icon', title: 'Send', 'aria-label': 'Send' }, icon('up', 17));
  const node = el('div', { class: 'talk' }, top, chat, pane);
  /** The pane as last read: its menu when Claude waits at one. */
  let seen = null;

  const find = () => {
    const s = app.data.servers.find((x) => x.name === server);
    return { s, row: s?.sessions?.find((r) => r.id === id) };
  };
  const ssh = () => app.servers.find((x) => x.name === server)?.ssh ?? server;
  const joinCommand = () => `ssh ${ssh()} -t tmux attach-session -t =cchand-${id}`;
  const act = async (path, body) => {
    error.textContent = '';
    const r = await app.call('POST', `${via(server)}/${path}`, { id, ...body });
    if (!r.json.ok) error.textContent = r.status === 404 && path === 'choose' ? `cchand on ${server} is older and cannot pick an answer: update it there, or join the session in a terminal.` : r.json.message;
    app.changed();
    return r.json.ok === true;
  };

  const form = el('form', {
    class: 'composer',
    onsubmit: async (e) => {
      e.preventDefault();
      if (input.value.trim() === '' || !(await act('reply', { text: input.value }))) return;
      input.value = '';
      await refresh();
    },
  }, input, post);

  function joinDialog() {
    const m = modal(el('h2', {}, 'Open it in a terminal'), el('p', { class: 'muted' }, `Joins the session on ${server}. Ctrl-b, then d leaves it running.`), copyLine(joinCommand()), el('div', { class: 'row end' }, button('Close', () => m.close(), { big: true })));
  }

  function update() {
    const { s, row } = find();
    if (row === undefined) return paint(top, head({ title: short(id), facts: [`No such session on ${server} now`], actions: [] }));
    const parked = row.state === 'parked';
    const away = canGoBack(app, row, s) ? null : `${row.from?.name ?? 'Its laptop'} is not connected to ${server}`;
    const more = [
      parked ? { label: 'Run here again', note: `Claude goes on with it on ${server}`, onclick: () => void runHereAgain(app, row, server) } : { label: 'Bring back…', note: away ?? 'Its conversation and its work, on a branch of their own', disabled: away !== null, onclick: () => bringBackDialog(app, row, { server }) },
      parked ? null : { label: 'Move to a laptop…', note: 'It waits here until that laptop takes it', onclick: () => moveDialog(app, row, server) },
      parked ? null : { label: pane.hidden ? 'Show its terminal' : 'Show the conversation', onclick: () => ((pane.hidden = !pane.hidden), (chat.hidden = !pane.hidden), update(), drawPane()) },
      parked || row.state === 'stopped' ? null : { label: 'Stop it', note: 'Claude ends there; the session and its work stay', danger: true, onclick: async () => (await act('stop', {}), app.reload()) },
    ].filter((x) => x !== null);
    const from = row.from === undefined ? null : row.from === null ? 'from a laptop not known' : row.from.id === app.data.me.id ? 'sent from this laptop' : `from ${row.from.name}`;
    const actions = [parked ? button('Take here', () => takeDialog(app, row, server), { look: 'you', big: true }) : button('Open in terminal', joinDialog, { sign: 'terminal' }), menu({ title: 'More', items: more })];
    paint(top, head({ title: nameOf(app, row), facts: [server, from, look(app, row).text], actions }));
    if (parked) {
      paint(chat, [el('p', { class: 'muted' }, `Claude does not run on ${server}: the session waits for ${row.for?.name ?? 'a laptop'}.`)]);
      for (const n of [asks, error, form]) n.remove();
    } else if (form.parentNode === null) node.append(asks, error, form);
    drawAsks(row);
  }

  /** What Claude asks, its answers as buttons where it shows a menu; a question put in words is answered below. */
  function drawAsks(row) {
    const choice = seen?.menu ?? null;
    const asked = row?.state === 'waiting' || choice !== null;
    const question = choice?.question || row?.question;
    const pick = async (o) => {
      for (const b of asks.querySelectorAll('button')) b.disabled = true;
      await act('choose', { n: o.n, label: o.label });
      await refresh();
    };
    paint(asks, [asked && question ? el('div', { class: 'asks' }, choice?.about ? el('pre', {}, choice.about) : null, el('b', {}, question), choice === null ? null : el('div', { class: 'row' }, choice.options.map((o) => button(o.label, () => void pick(o))))) : null]);
    // Text typed while Claude waits at a menu would press its keys.
    const shut = choice !== null ? 'Pick an answer above, or open it in a terminal' : seen?.atMenu ? 'Claude waits at a menu: answer it in a terminal' : seen?.running === false ? 'Claude does not run in it now' : null;
    input.disabled = post.disabled = shut !== null;
    input.placeholder = shut ?? 'Answer, or tell it something else';
  }

  function drawPane() {
    if (seen === null) return;
    pane.textContent = seen.ok ? (seen.running ? seen.tail : '(Claude does not run in tmux for this session)') : seen.message;
    pane.scrollTop = pane.scrollHeight;
  }

  async function refresh() {
    const { row } = find();
    if (row === undefined || row.state === 'parked') return;
    const [t, p] = await Promise.all([app.call('GET', `${via(server)}/transcript?id=${id}&steps=1`), app.call('GET', `${via(server)}/pane?id=${id}`)]);
    // Read at the end of the talk, it stays there; scrolled up, it stays where it is read.
    const follows = chat.childNodes.length === 0 || chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40;
    if (t.json.ok) paint(chat, t.json.said.length === 0 ? [el('p', { class: 'muted' }, 'Nothing said yet.')] : t.json.said.map(said));
    else if (chat.childNodes.length === 0) paint(chat, [el('p', { class: 'error' }, t.json.message)]);
    if (follows) chat.scrollTop = chat.scrollHeight;
    seen = p.json;
    drawPane();
    drawAsks(find().row);
  }
  const every = () => {
    const { row } = find();
    return row === undefined || row.state === 'parked' ? null : row.state === 'waiting' ? 2000 : 5000;
  };
  return { node, update, refresh, every };
}
