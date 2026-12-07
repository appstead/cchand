// The cchand page. Text from the server goes in with textContent only, never as HTML.

const app = document.getElementById('app');

/** Builds an element: el('p', {class: 'muted'}, 'text', child). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

/** A call to the API; a change carries the header the server asks of every change. */
async function api(method, path, body) {
  const init = { method, headers: {} };
  if (method !== 'GET') {
    init.headers['x-cchand'] = '1';
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, init);
  const json = await res.json().catch(() => ({ ok: false, message: 'the server answered with something that is not JSON' }));
  return { status: res.status, json };
}

function show(...nodes) {
  app.replaceChildren(...nodes);
}

function pairingScreen() {
  const input = el('input', { id: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD-EFGH', maxlength: '16' });
  const error = el('p', { class: 'error', role: 'alert' });
  const button = el('button', { type: 'submit' }, 'Pair');
  const form = el(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        error.textContent = '';
        const r = await api('POST', '/api/pair', { code: input.value, name: navigator.userAgent.slice(0, 80) });
        button.disabled = false;
        if (r.json.ok) return start();
        error.textContent = r.json.message ?? 'pairing failed';
      },
    },
    el('label', { for: 'code' }, 'Pairing code'),
    input,
    button,
    error,
  );
  show(
    el('h1', {}, 'Pair this browser'),
    el('p', { class: 'muted' }, 'Enter the code `cchand serve` printed on the server. `cchand pair` prints a new one.'),
    el('div', { class: 'panel' }, form),
  );
  input.focus();
}

function homeScreen(me) {
  show(el('h1', {}, 'cchand'), el('p', { class: 'muted' }, `Paired: ${me.device.name}`));
}

async function start() {
  const r = await api('GET', '/api/me');
  if (r.status === 401) return pairingScreen();
  if (!r.json.ok) return show(el('p', { class: 'error' }, r.json.message ?? 'the server failed'));
  homeScreen(r.json);
}

start().catch((e) => show(el('p', { class: 'error' }, `cannot reach the server: ${e.message}`)));
