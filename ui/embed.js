// The page the Claudestrator plugin shows: cchand on this laptop. The editor opens it with the session token in the
// query; the page takes it out of the address at once (no history, no Referer keeps it) and sends it as a header.
const app = document.getElementById('app');
const params = new URLSearchParams(location.search);
const TOKEN_KEY = 'cchand-token';
const token = params.get('token') ?? sessionStorage.getItem(TOKEN_KEY) ?? '';
if (params.has('token')) {
  sessionStorage.setItem(TOKEN_KEY, token);
  params.delete('token');
  history.replaceState(null, '', `${location.pathname}${params.size > 0 ? `?${params}` : ''}`);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

/** A call to this laptop's cchand; a page that lost its token is told how to get one again. */
async function api(method, path, body) {
  const init = { method, headers: { 'x-cchand-token': token } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  return { status: res.status, json: await res.json().catch(() => ({ ok: false, message: `cchand answered ${res.status}` })) };
}

async function start() {
  const me = await api('GET', '/api/me');
  if (!me.json.ok) return app.replaceChildren(el('p', { class: 'error' }, me.json.message));
  app.replaceChildren(el('main', { class: 'embed' }, el('h1', {}, 'cchand'), el('p', { class: 'muted' }, `This laptop: ${me.json.laptop.name} · cchand ${me.json.version}`)));
}

start().catch((e) => app.replaceChildren(el('p', { class: 'error' }, `cannot reach cchand: ${e.message}`)));
