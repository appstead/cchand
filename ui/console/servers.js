// The Servers page: the servers this laptop talks to (added, and each one a session is on), how each link is, the
// laptops connected to it, Claude's sign-in there, the phone's tunnel; then this laptop's name, its checkouts, its log.
import { ago, el } from '../lib/dom.js';

const via = (server) => `/api/servers/${encodeURIComponent(server)}`;

const LINK = {
  connecting: 'connecting…',
  ready: 'connected',
  unreachable: 'not reachable',
  not_installed: 'cchand is not installed there',
  incompatible: 'its cchand does not match this one',
};

function phoneLine(app, s) {
  const p = s.phone;
  if (p.state === 'held') {
    const by = p.by === 'terminal' ? 'cchand connect is running in a terminal' : p.by === 'window' ? 'held by another Claudestrator window' : `held by process ${p.pid}`;
    return el('p', { class: 'muted small' }, `Reachable from the phone: ${by}.`);
  }
  const box = el('input', { type: 'checkbox', class: 'switch', 'aria-label': `Reachable from the phone through ${s.name}` });
  box.checked = s.reachableForPhone;
  box.addEventListener('change', async () => {
    box.disabled = true;
    const r = await app.call('POST', '/api/servers/phone', { server: s.name, on: box.checked });
    if (!r.json.ok) app.alert(r.json.message);
    await app.reload();
  });
  return el('label', { class: 'switchrow' }, el('span', {}, 'Reachable from the phone while Claudestrator is open', p.state === 'on' ? el('span', { class: 'muted small' }, ` · ${p.line}`) : null), box);
}

/** Claude's sign-in on the server, as `claude auth login` there: a link to open, then the code it gives. */
function claudeBox(app, s, status) {
  const box = el('div', { class: 'claude' });
  if (status === null) return box;
  const c = status.claude;
  const login = c.login ?? {};
  const said = c.claude === null ? 'Claude is not installed there' : login.state === 'signed-in' ? 'Claude: signed in' : login.state === 'expired' ? 'Claude: the sign-in expired' : 'Claude: not signed in, so nothing can run there yet';
  const steps = el('div');
  const error = el('p', { class: 'error', role: 'alert' });
  const begin = el('button', { type: 'button', class: 'ghost small' }, login.state === 'signed-in' ? 'Sign in again' : 'Sign in');
  begin.addEventListener('click', async () => {
    error.textContent = '';
    const r = await app.call('POST', `${via(s.name)}/claude/login`);
    if (!r.json.ok) return void (error.textContent = r.json.message);
    if (typeof r.json.url !== 'string' || !r.json.url.startsWith('https://claude.ai/')) return void (error.textContent = 'the sign-in link is not on claude.ai');
    app.openUrl(r.json.url);
    const code = el('input', { class: 'wide', placeholder: 'Paste the code the page shows', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Code' });
    steps.replaceChildren(
      el(
        'form',
        {
          class: 'reply',
          onsubmit: async (e) => {
            e.preventDefault();
            const done = await app.call('POST', `${via(s.name)}/claude/login/code`, { code: code.value });
            if (!done.json.ok) return void (error.textContent = done.json.message);
            await app.reload();
          },
        },
        code,
        el('button', { type: 'submit' }, 'Sign in'),
      ),
    );
  });
  box.append(el('p', {}, said, ' ', c.claude === null ? null : begin), steps, error);
  return box;
}

function serverCard(app, s, status) {
  const link = el('p', { class: s.state === 'ready' ? 'ok' : s.state === 'connecting' ? 'muted' : 'warn' }, LINK[s.state] ?? s.state, s.version ? el('span', { class: 'muted small' }, ` · cchand ${s.version}`) : null, s.started ? el('span', { class: 'muted small' }, ' · cchand serve was started there') : null);
  const why = s.error ? el('p', { class: 'muted small' }, s.error, s.retryAt ? ` · tried again ${new Date(s.retryAt).toLocaleTimeString()}` : '') : null;
  const laptops = status?.laptops?.length ? el('p', { class: 'small' }, 'Laptops: ', status.laptops.flatMap((l, i) => [i > 0 ? ', ' : '', el('span', { class: l.connected ? 'ok' : 'muted' }, `${l.name}${l.id === app.data.me.id ? ' (this one)' : ''}${l.connected ? '' : ' (not connected)'}`)])) : null;
  const remove = s.added
    ? el(
        'button',
        {
          type: 'button',
          class: 'ghost small',
          onclick: async () => {
            const r = await app.call('POST', '/api/servers/remove', { name: s.name });
            if (r.json.stillListed) app.alert(`${s.name} stays listed: a session of this laptop is on it.`);
            await app.reload();
          },
        },
        'Remove',
      )
    : el('span', { class: 'muted small' }, 'listed for a session of this laptop on it');
  return el('div', { class: 'panel', 'data-server': s.name }, el('h2', {}, s.name, s.ssh !== s.name ? el('span', { class: 'muted small' }, ` · ssh ${s.ssh}`) : null), link, why, laptops, claudeBox(app, s, status), phoneLine(app, s), el('div', { class: 'row end' }, remove));
}

function addForm(app) {
  const ssh = el('input', { placeholder: 'ssh host', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'ssh host' });
  const name = el('input', { placeholder: 'name (optional)', autocomplete: 'off', 'aria-label': 'Name' });
  const error = el('p', { class: 'error', role: 'alert' });
  return el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        const r = await app.call('POST', '/api/servers/add', { ssh: ssh.value.trim(), name: name.value.trim() });
        if (!r.json.ok) return void (error.textContent = r.json.message);
        await app.reload();
      },
    },
    ssh,
    name,
    el('button', { type: 'submit' }, 'Add'),
    error,
  );
}

function nameForm(app) {
  const input = el('input', { value: app.data.me.name, maxlength: '40', autocomplete: 'off', 'aria-label': "This laptop's name" });
  const error = el('p', { class: 'error', role: 'alert' });
  return el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        const r = await app.call('POST', '/api/me/name', { name: input.value.trim() });
        if (!r.json.ok) return void (error.textContent = r.json.message);
        await app.reload();
      },
    },
    input,
    el('button', { type: 'submit' }, 'Rename'),
    error,
  );
}

function checkoutRow(app, c) {
  const dir = el('input', { class: 'wide', value: c.dir, autocomplete: 'off', spellcheck: 'false', 'aria-label': `Checkout of ${c.remote}` });
  const error = el('span', { class: 'error small' });
  const save = async () => {
    const r = await app.call('POST', '/api/checkouts/choose', { remote: c.remote, dir: dir.value.trim() });
    if (!r.json.ok) return void (error.textContent = r.json.message);
    await app.reload();
  };
  return el('tr', {}, el('td', { class: 'mono small' }, c.remote), el('td', {}, dir, error), el('td', { class: 'actions' }, el('button', { type: 'button', class: 'ghost small', onclick: save }, 'Change'), el('button', { type: 'button', class: 'ghost small', onclick: async () => (await app.call('POST', '/api/checkouts/forget', { remote: c.remote }), await app.reload()) }, 'Forget')));
}

/** Loads what the page shows beyond the session list: each reachable server's status, the checkouts, the log. */
export async function loadServers(app) {
  const statuses = await Promise.all(app.servers.map(async (s) => (s.state === 'ready' ? ((await app.call('GET', `${via(s.name)}/status`)).json ?? null) : null)));
  const [checkouts, log] = await Promise.all([app.call('GET', '/api/checkouts'), app.call('GET', '/api/client-log')]);
  return { statuses: statuses.map((s) => (s?.ok ? s : null)), checkouts: checkouts.json.checkouts ?? [], log: log.json.entries ?? [] };
}

export function serversPage(app, extra) {
  const out = [el('h1', {}, 'Servers')];
  out.push(...app.servers.map((s, i) => serverCard(app, s, extra.statuses[i] ?? null)));
  if (app.servers.length === 0) out.push(el('p', { class: 'muted' }, 'No server yet. Add one by its ssh host: cchand must be installed there (see its guide).'));
  for (const m of app.suggested) {
    out.push(el('div', { class: 'panel suggested', 'data-suggested': m.name }, el('span', { class: 'muted' }, `${m.name} · ssh ${m.ssh} · from Claudestrator`), el('button', { type: 'button', class: 'ghost small', onclick: async () => (await app.call('POST', '/api/servers/add', { name: m.name, ssh: m.ssh }), await app.reload()) }, 'Add')));
  }
  out.push(el('h2', {}, 'Add a server'), addForm(app));
  out.push(el('h2', {}, 'This laptop'), el('p', { class: 'muted small' }, 'The name the servers and the phone show it by.'), nameForm(app));
  out.push(el('h2', {}, 'Checkouts'), extra.checkouts.length === 0 ? el('p', { class: 'muted small' }, 'None chosen yet: a session taken here asks for its checkout the first time.') : el('table', { class: 'sessions' }, el('tbody', {}, extra.checkouts.map((c) => checkoutRow(app, c)))));
  out.push(
    el('h2', {}, 'What the servers asked of this laptop'),
    extra.log.length === 0 ? el('p', { class: 'muted small' }, 'Nothing yet.') : el('table', { class: 'sessions log' }, el('tbody', {}, extra.log.slice().reverse().map((e) => el('tr', {}, el('td', { class: 'muted small' }, ago(e.at)), el('td', { class: 'mono small' }, e.method), el('td', { class: 'small' }, `${e.status}${e.reason && e.reason !== 'ok' ? ` ${e.reason}` : ''}`))))),
  );
  return out;
}
