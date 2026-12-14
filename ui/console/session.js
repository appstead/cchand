// A session on a server: the end of its transcript, Claude's pane in tmux, a reply typed into it, and the moves.
import { el, short } from '../lib/dom.js';
import { bringBackDialog, copyLine, moveDialog, runHereAgain, takeDialog } from './moves.js';

const via = (server) => `/api/servers/${encodeURIComponent(server)}`;

/** The page, and a refresh the app runs while it is shown: every 2 s while Claude asks, else every 5 s. */
export function sessionPage(app, { server, id }) {
  const s = app.data.servers.find((x) => x.name === server);
  const row = s?.sessions?.find((r) => r.id === id);
  const ssh = app.servers.find((x) => x.name === server)?.ssh ?? server;
  const back = el('a', { href: '#/', class: 'muted small' }, '← Sessions');
  if (s === undefined || row === undefined) return { nodes: [back, el('h1', {}, short(id)), el('p', { class: 'muted' }, `No such session on ${server} now.`)], every: null, refresh: async () => undefined };

  const head = [back, el('h1', {}, row.project ?? short(id)), el('p', { class: 'muted mono small' }, `${id} · on ${server}`)];
  const moves = el('div', { class: 'row' });
  if (row.state === 'parked') {
    moves.append(el('button', { type: 'button', onclick: () => takeDialog(app, row, server) }, 'Take here'), el('button', { type: 'button', class: 'ghost', onclick: () => void runHereAgain(app, row, server) }, 'Run here again'));
  } else moves.append(el('button', { type: 'button', class: 'ghost', onclick: () => moveDialog(app, row, server) }, 'Move to laptop…'));
  moves.append(el('button', { type: 'button', class: 'ghost', onclick: () => bringBackDialog(app, row, { server }) }, 'Bring back'));
  if (row.state === 'parked') return { nodes: [...head, el('div', { class: 'card' }, el('p', {}, `Claude does not run on ${server}: the session waits for ${row.for?.name ?? 'a laptop'}.`)), moves], every: null, refresh: async () => undefined };

  const said = el('div', { class: 'chat', 'aria-label': 'Transcript' });
  const pane = el('pre', { class: 'pane', 'aria-label': 'Pane' }, 'Loading…');
  const input = el('input', { class: 'wide', placeholder: 'Reply to Claude…', maxlength: '4000', autocomplete: 'off', 'aria-label': 'Reply' });
  const error = el('p', { class: 'error', role: 'alert' });
  const asks = el('div', { class: 'asks' });
  async function refresh() {
    const [t, p] = await Promise.all([app.call('GET', `${via(server)}/transcript?id=${id}`), app.call('GET', `${via(server)}/pane?id=${id}`)]);
    if (t.json.ok) said.replaceChildren(...t.json.said.map((m) => el('div', { class: `said ${m.who}` }, el('div', { class: 'who' }, m.who === 'you' ? 'You' : 'Claude'), el('div', {}, m.text))));
    pane.textContent = p.json.ok ? (p.json.running ? p.json.tail : '(Claude does not run in tmux for this session)') : p.json.message;
    pane.scrollTop = pane.scrollHeight;
    said.scrollTop = said.scrollHeight;
  }
  asks.replaceChildren(...(row.question ? [el('div', { class: 'who' }, 'Claude asks'), el('p', {}, row.question)] : []));
  const form = el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await app.call('POST', `${via(server)}/reply`, { id, text: input.value });
        if (!r.json.ok) return void (error.textContent = r.json.message);
        input.value = '';
        await refresh();
      },
    },
    input,
    el('button', { type: 'submit' }, 'Send'),
  );
  const stop = el('button', {
    type: 'button',
    class: 'ghost',
    onclick: async () => {
      const r = await app.call('POST', `${via(server)}/stop`, { id });
      if (!r.json.ok) error.textContent = r.json.message;
      await app.reload();
    },
  }, 'Stop');
  moves.prepend(stop);
  const nodes = [...head, row.question ? asks : null, said, pane, form, error, el('p', { class: 'muted small' }, 'Typed into the session as one line, then Enter. To choose in a menu, join it in a terminal:'), copyLine(`ssh ${ssh} -t tmux attach-session -t =cchand-${id}`), moves];
  return { nodes, every: row.state === 'waiting' ? 2000 : 5000, refresh };
}
