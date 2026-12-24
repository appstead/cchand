// Send, Bring back, Take and Move to laptop: a dialog that checks first, then follows the job step by step. A session
// of this laptop moves here; one of another laptop moves on the server, through its link, as from the phone.
import { check, el, modal, short } from '../lib/dom.js';

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A command to run, with a button that copies it; a frame the clipboard is shut to says to select it. */
export function copyLine(text) {
  const button = el('button', { class: 'ghost small', type: 'button' }, 'Copy');
  button.addEventListener('click', () => {
    const done = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'));
    done.then(
      () => (button.textContent = 'Copied'),
      () => (button.textContent = 'Select it and copy'),
    );
  });
  return el('div', { class: 'copy' }, el('code', {}, text), button);
}

const title = (row) => row.title ?? row.project ?? short(row.id);
const via = (server) => `/api/servers/${encodeURIComponent(server)}`;

const OUTCOME = {
  created: 'The transcript is here now.',
  updated: "The server's transcript is in place; the one it replaced is kept beside it.",
  unchanged: 'The transcript is the same as here.',
  'here-ahead': 'The copy here holds more than the server: it is kept as it is.',
  forked: 'Both copies went on: the one here is as it was, the server copy is a new session.',
};

/** What a bring-back or a take leaves to do: the branch to switch to, and the session to resume. */
function arrived(result, id) {
  // Here the outcome is pull's own; a server's bring-back names its kind and the fork apart.
  const kind = typeof result.outcome === 'string' ? result.outcome : result.outcome?.kind;
  const fork = result.forkId ?? result.outcome?.fork?.id;
  const out = [el('p', {}, OUTCOME[kind] ?? '')];
  if (result.branch) {
    out.push(el('p', { class: 'muted small' }, 'The work is on ', el('code', {}, result.branch), ', your checkout untouched. Go on with it:'));
    out.push(copyLine(`${result.cwd ? `cd ${result.cwd} && ` : ''}git stash push -u && git switch ${result.branch}`));
  }
  out.push(copyLine(`claude --resume ${fork ?? id}`));
  if (result.writtenHereAfterHandoff) out.push(el('p', { class: 'warn' }, 'The copy here was written after it was sent: two machines wrote the session.'));
  if (result.serverNote) out.push(el('p', { class: 'muted small' }, result.serverNote));
  return out;
}

/** Follows a job (here, or on a server through `jobAt`) until it ends, and says how it ended. */
export async function follow({ app, m, job, row, jobAt = '/api/job', wait = 1000 }) {
  const list = el('ul', { class: 'steps' });
  const bar = el('div', { class: 'bar' }, el('div'));
  const end = el('div', { class: 'end' });
  const heading = el('h2', {}, { send: 'Sending…', 'bring-back': 'Bringing back…', take: 'Taking…', install: 'Installing…' }[job.kind] ?? 'Moving…');
  m.box.replaceChildren(heading, el('p', { class: 'muted' }, row.id === undefined ? title(row) : `${title(row)} · ${short(row.id)}`), list, bar, end);
  for (;;) {
    list.replaceChildren(...job.steps.map((s) => el('li', { class: s.state }, el('span', { class: 'dot' }), el('span', {}, s.label), el('span', { class: 'muted small' }, s.state))));
    bar.firstChild.style.width = `${Math.round((job.steps.filter((s) => s.state === 'done').length / job.steps.length) * 100)}%`;
    if (job.state !== 'running') break;
    await pause(wait);
    const r = await app.call('GET', `${jobAt}?id=${encodeURIComponent(job.id)}`);
    if (!r.json.ok) {
      end.append(el('p', { class: 'error' }, r.json.message));
      break;
    }
    job = r.json.job;
  }
  heading.textContent = job.state === 'done' ? { send: 'Sent', 'bring-back': 'Back', take: 'Taken', install: 'Installed' }[job.kind] : job.state === 'failed' ? 'Stopped' : heading.textContent;
  if (job.state === 'failed') {
    end.append(el('p', { class: 'error' }, job.failure.message));
    if (job.failure.findings) end.append(el('ul', { class: 'findings' }, job.failure.findings.map((f) => el('li', {}, el('code', {}, `${f.file}${f.line === null || f.line === undefined ? '' : `:${f.line}`}`), ` ${f.what}`))));
  } else if (job.state === 'done' && job.kind === 'send') {
    const r = job.result ?? {};
    if (r.for) end.append(el('p', {}, `It waits on ${r.server} for ${r.for.name}, which takes it with Take here.`));
    else if (r.attach) end.append(el('p', {}, 'Claude runs it on the server now. Join it there:'), copyLine(r.attach.join(' ')));
    else end.append(el('p', {}, 'Claude runs it on the server now.'));
  } else if (job.state === 'done' && job.kind === 'install') {
    end.append(el('p', {}, `cchand is on ${title(row)}. This page connects to it now; then sign Claude in there.`));
  } else if (job.state === 'done') end.append(...arrived(job.result ?? {}, row.id));
  end.append(el('div', { class: 'row end' }, el('button', { type: 'button', onclick: () => (m.close(), app.changed(), void app.reload()) }, 'Close')));
  return job;
}

export async function begin({ app, m, path, body, row, jobAt }) {
  const r = await app.call('POST', path, body);
  if (r.json.job === undefined) return void m.box.append(el('p', { class: 'error' }, r.json.message));
  return follow({ app, m, job: r.json.job, row, jobAt, wait: app.wait });
}

/** Where a session of this laptop can go: each server, and each other laptop a server knows, through it. */
function targets(app) {
  const out = [];
  for (const s of app.data.servers) {
    out.push({ key: `s:${s.name}`, label: `Server ${s.name}`, server: s.name });
    for (const l of s.laptops) if (l.id !== app.data.me.id) out.push({ key: `l:${s.name}:${l.id}`, label: `${l.name} (waits on ${s.name})`, server: s.name, for: l.id });
  }
  return out;
}

/** Send a session of this laptop: every check told before anything goes; a credential or a server not ready stops it. */
export function sendDialog(app, row, { fork = false } = {}) {
  const options = targets(app);
  const select = el('select', { 'aria-label': 'Send to' }, options.map((t) => el('option', { value: t.key }, t.label)));
  const checks = el('ul', { class: 'checks' });
  const send = el('button', { type: 'button', disabled: true }, 'Send');
  const m = modal(
    el('h2', {}, fork ? `Send a copy of ${title(row)}` : `Send ${title(row)}`),
    el('label', {}, 'To ', select),
    checks,
    el('p', { class: 'muted small' }, 'What goes: the transcript; CLAUDE.md, skills, agents, commands and hooks; the repository as a git bundle. Never: ~/.claude.json, credentials, MCP tokens, .env.'),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', type: 'button', onclick: () => m.close() }, 'Cancel'), send),
  );
  const chosen = () => options.find((t) => t.key === select.value);
  const body = () => ({ id: row.id, server: chosen()?.server, ...(chosen()?.for && { for: chosen().for }), ...(fork && { fork: true }) });
  async function recheck() {
    send.disabled = true;
    if (chosen() === undefined) return void checks.replaceChildren(check(false, 'No server in the list: add one under Servers'));
    checks.replaceChildren(el('li', { class: 'muted' }, 'Checking…'));
    const r = await app.call('POST', '/api/send/check', body());
    if (!r.json.ok) return void checks.replaceChildren(check(false, r.json.message));
    checks.replaceChildren(
      ...r.json.checks.map((c) => {
        const item = check(c.ok, c.label, c.detail);
        if (c.findings) item.append(el('ul', { class: 'findings' }, c.findings.map((f) => el('li', {}, el('code', {}, `${f.file}${f.line ? `:${f.line}` : ''}`), ` ${f.what}`))));
        return item;
      }),
    );
    send.disabled = r.json.blocked;
  }
  select.addEventListener('change', () => void recheck());
  send.addEventListener('click', () => void begin({ app, m, path: '/api/send', body: body(), row }));
  void recheck();
  return m;
}

/** Bring back a session: one of this laptop here, one of another laptop on the server it is on, to that laptop. */
export function bringBackDialog(app, row, { server } = {}) {
  const mine = server === undefined || row.from?.id === app.data.me.id;
  const to = mine ? `this laptop (${app.data.me.name})` : (row.from?.name ?? 'its laptop');
  const m = modal(
    el('h2', {}, `Bring ${title(row)} back to ${to}`),
    el(
      'ul',
      { class: 'checks' },
      check(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? 'It wrote in the last two minutes: bring it back once that settles.' : null),
      check(null, "Claude stops on the server; its work comes as the branch handoff/<id>, the checkout untouched"),
      check(null, 'If the copy there was written meanwhile, both are kept: the server copy goes on under a new id'),
    ),
    el(
      'div',
      { class: 'row end' },
      el('button', { class: 'ghost', type: 'button', onclick: () => m.close() }, 'Cancel'),
      el('button', { type: 'button', onclick: () => void (mine ? begin({ app, m, path: '/api/bring-back', body: { id: row.id }, row }) : begin({ app, m, path: `${via(server)}/bring-back`, body: { id: row.id }, row, jobAt: `${via(server)}/job` })) }, 'Bring back'),
    ),
  );
  return m;
}

/** Send a session of another laptop to the server it is connected to, as the phone does. */
export function sendOtherDialog(app, laptop, row) {
  const server = laptop.via[0];
  const m = modal(
    el('h2', {}, `Send ${title(row)} from ${laptop.name} to ${server}`),
    el('ul', { class: 'checks' }, check(row.state !== 'active', `Not active on ${laptop.name}`, row.state === 'active' ? 'Claude is writing it; wait until it stops.' : null), check(null, `${laptop.name} sends it through its own tunnel to ${server}; a credential in its work stops it`)),
    el('div', { class: 'row end' }, el('button', { class: 'ghost', type: 'button', onclick: () => m.close() }, 'Cancel'), el('button', { type: 'button', disabled: row.state === 'active', onclick: () => void begin({ app, m, path: `${via(server)}/send`, body: { id: row.id, laptop: laptop.id }, row, jobAt: `${via(server)}/job` }) }, 'Send')),
  );
  return m;
}

/** Take a session that waits on a server; one for another laptop asks first. A checkout not found is asked for. */
export function takeDialog(app, row, server) {
  const forOther = row.for !== undefined && row.for.id !== app.data.me.id;
  const into = el('input', { class: 'wide', placeholder: '/path/to/your/checkout', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Checkout' });
  const where = el('div', { class: 'fields', hidden: true }, el('label', {}, 'Which checkout of the repository here? ', into));
  const error = el('p', { class: 'error', role: 'alert' });
  const take = el('button', { type: 'button' }, forOther ? `Take it from ${row.for.name}` : 'Take here');
  const m = modal(
    el('h2', {}, `Take ${title(row)} here`),
    el(
      'ul',
      { class: 'checks' },
      forOther ? check(false, `It waits for ${row.for.name}, not this laptop`, `Take it only if ${row.for.name} will not.`) : null,
      check(null, 'Its work comes as the branch handoff/<id> of your checkout of the repository, nothing else in it touched'),
    ),
    where,
    error,
    el('div', { class: 'row end' }, el('button', { class: 'ghost', type: 'button', onclick: () => m.close() }, 'Cancel'), take),
  );
  take.addEventListener('click', async () => {
    error.textContent = '';
    take.disabled = true;
    const r = await app.call('POST', '/api/take', { id: row.id, server, ...(into.value !== '' && { into: into.value }), ...(forOther && { anyway: true }) });
    if (r.json.job === undefined) return void ((error.textContent = r.json.message), (take.disabled = false));
    const dialog = { box: el('div'), close: () => undefined };
    const job = await follow({ app, m: dialog, job: r.json.job, row, wait: app.wait });
    if (job.state === 'failed' && (job.failure.reason === 'need_checkout' || job.failure.reason === 'wrong_checkout')) {
      where.hidden = false;
      error.textContent = job.failure.message;
      if (job.failure.candidates?.length) into.value = job.failure.candidates[0];
      take.disabled = false;
      into.focus();
      return;
    }
    m.box.replaceChildren(...dialog.box.childNodes);
  });
  return m;
}

/** Move a session on a server to a laptop: Claude stops there, and it waits for that laptop to take it. */
export function moveDialog(app, row, server) {
  const known = app.data.servers.find((s) => s.name === server)?.laptops ?? [];
  const select = el('select', { 'aria-label': 'Laptop' }, known.map((l) => el('option', { value: l.id }, `${l.name}${l.id === app.data.me.id ? ' (this laptop)' : ''}`)));
  const error = el('p', { class: 'error', role: 'alert' });
  const m = modal(
    el('h2', {}, `Move ${title(row)} to a laptop`),
    el('ul', { class: 'checks' }, check(!row.writing, row.writing ? 'Claude is writing it' : 'Claude is not writing it', row.writing ? 'It wrote in the last two minutes: move it once that settles.' : null), check(null, 'Claude stops on the server; the session waits there until that laptop takes it')),
    known.length === 0 ? el('p', { class: 'muted' }, `No laptop has connected to ${server} yet.`) : el('label', {}, 'To ', select),
    error,
    el(
      'div',
      { class: 'row end' },
      el('button', { class: 'ghost', type: 'button', onclick: () => m.close() }, 'Cancel'),
      el(
        'button',
        {
          type: 'button',
          disabled: known.length === 0,
          onclick: async () => {
            const r = await app.call('POST', `${via(server)}/park`, { id: row.id, laptop: select.value });
            if (!r.json.ok) return void (error.textContent = r.json.message);
            m.close();
            app.changed();
            await app.reload();
          },
        },
        'Move',
      ),
    ),
  );
  return m;
}

export async function runHereAgain(app, row, server) {
  const r = await app.call('POST', `${via(server)}/unpark`, { id: row.id });
  if (!r.json.ok) app.alert(r.json.message);
  await app.reload();
}
