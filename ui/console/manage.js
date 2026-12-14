// Looking after this laptop's sessions: what each one is (its details, and the command that resumes it), and
// deleting some into cchand's trash, with an Undo that puts them back.
import { ago, el, modal, short } from '../lib/dom.js';
import { copyLine } from './moves.js';

/** A session that can go to the trash: Claude does not write it, and it is not away on a server. */
export const deletable = (row) => row.state === 'idle' || row.state === 'moved';

/** A path as a shell takes it as one word. */
const quoted = (p) => `'${p.replaceAll("'", "'\\''")}'`;

/** Claude Code finds a session by the folder it ran in: one whose folder is gone resumes from that folder made again. */
export function resumeCommand(row) {
  if (!row.cwd) return `claude --resume ${row.id}`;
  return `${row.gone ? `mkdir -p ${quoted(row.cwd)} && ` : ''}cd ${quoted(row.cwd)} && claude --resume ${row.id}`;
}

/** What one session is, and what can be done with it from here. */
export function detailsDialog(app, row) {
  const facts = [
    ['Project', row.project ?? '—'],
    ['Folder', row.cwd ?? 'not recorded'],
    ['Id', row.id],
    ['Updated', `${ago(row.updatedAt)} · ${new Date(row.updatedAt).toLocaleString()}`],
  ];
  const del = el('button', { type: 'button', class: 'ghost bad' }, 'Delete…');
  del.addEventListener('click', () => (m.close(), deleteDialog(app, [row])));
  const m = modal(
    el('h2', {}, row.title ?? row.project ?? short(row.id)),
    el('dl', { class: 'facts' }, facts.flatMap(([k, v]) => [el('dt', {}, k), el('dd', { class: k === 'Folder' || k === 'Id' ? 'mono small' : '' }, v)])),
    row.gone ? el('p', { class: 'warn small' }, 'Its folder is gone (a worktree removed, or the folder moved): its code cannot be sent. Claude resumes it in that folder made again, empty; or delete it.') : null,
    el('p', { class: 'muted small' }, 'Go on with it in a terminal:'),
    copyLine(resumeCommand(row)),
    el('div', { class: 'row end' }, deletable(row) ? del : null, el('button', { type: 'button', class: 'ghost', onclick: () => m.close() }, 'Close')),
  );
  return m;
}

/** Asks before deleting; then deletes, and offers to put back what went. */
export function deleteDialog(app, rows) {
  const shown = rows.slice(0, 6);
  const go = el('button', { type: 'button', class: 'bad' }, rows.length === 1 ? 'Delete' : `Delete ${rows.length}`);
  const error = el('p', { class: 'error', role: 'alert' });
  const m = modal(
    el('h2', {}, rows.length === 1 ? 'Delete this session?' : `Delete ${rows.length} sessions?`),
    el('ul', { class: 'plain' }, shown.map((r) => el('li', {}, r.title ?? r.project ?? short(r.id), el('span', { class: 'muted small mono' }, ` ${short(r.id)}`))), rows.length > shown.length ? el('li', { class: 'muted' }, `and ${rows.length - shown.length} more`) : null),
    el('p', { class: 'muted small' }, 'They leave Claude Code’s list (claude --resume) and wait 30 days in cchand’s trash, from where Undo puts them back. Your code and its folders are not touched.'),
    error,
    el('div', { class: 'row end' }, el('button', { type: 'button', class: 'ghost', onclick: () => m.close() }, 'Cancel'), go),
  );
  go.addEventListener('click', async () => {
    go.disabled = true;
    const r = await app.call('POST', '/api/sessions/delete', { ids: rows.map((x) => x.id) });
    if (!r.json.ok) return void ((error.textContent = r.json.message), (go.disabled = false));
    m.close();
    for (const id of r.json.trashed) app.ui.selected.delete(id);
    deletedNotice(app, r.json);
    await app.reload();
  });
  return m;
}

/** What went and what did not, with an Undo for what went. */
function deletedNotice(app, { trashed, refused }) {
  const note = el('div', { class: 'banner notice' });
  const undo = el('button', { type: 'button', class: 'ghost small' }, 'Undo');
  undo.addEventListener('click', async () => {
    undo.disabled = true;
    const r = await app.call('POST', '/api/sessions/restore', { ids: trashed });
    note.replaceChildren(el('span', {}, r.json.ok && r.json.refused.length === 0 ? `Put back ${r.json.restored.length === 1 ? 'the session' : `${r.json.restored.length} sessions`}.` : `Not put back: ${(r.json.refused ?? [r.json]).map((x) => x.message).join('; ')}`), close);
    await app.reload();
  });
  const close = el('button', { type: 'button', class: 'ghost small', 'aria-label': 'Dismiss' }, '×');
  close.addEventListener('click', () => note.remove());
  const parts = [
    el('span', {}, trashed.length === 0 ? 'Nothing deleted.' : `Deleted ${trashed.length === 1 ? 'a session' : `${trashed.length} sessions`}.`),
    trashed.length > 0 ? undo : null,
    close,
    refused.length > 0 ? el('ul', { class: 'plain small' }, refused.map((x) => el('li', {}, x.message))) : null,
  ];
  note.append(...parts.filter(Boolean));
  app.notice(note);
}
