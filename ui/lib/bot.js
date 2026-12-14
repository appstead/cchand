// The server's Telegram bot and the Mini App's tunnel, as cards: on the server's page, and on the plugin's Servers page
// through its link to that server. `ctx` says how to reach the server and what this page may do:
//   call(method, route, body) → { json }   route as `telegram/token`, without `/api/`
//   can(key) → boolean                     key as `POST /api/telegram/token`
//   redraw()                               after a change
//   link(url) → node                       a link the page opens its own way
//   phone: boolean                         the Mini App, which changes neither token nor tunnel
import { el } from './dom.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const NOTICES = [
  ['needs-answer', 'Claude needs your answer'],
  ['finished', 'Claude finished'],
  ['moved', 'A session handed over, brought back, or moved to another laptop, and conflicts'],
  ['login', 'Claude’s sign-in on the server expired'],
  ['laptop', 'A laptop connected or went away'],
];

export function noticesBox(ctx, t) {
  const error = el('p', { class: 'error', role: 'alert' });
  return el(
    'fieldset',
    { class: 'notices' },
    el('legend', {}, 'The bot tells you when'),
    ...NOTICES.map(([key, label]) =>
      el(
        'label',
        { class: 'check' },
        el('input', {
          type: 'checkbox',
          'data-notice': key,
          checked: t.notify?.[key] === true,
          disabled: !ctx.can('POST /api/telegram/notify'),
          onchange: async (e) => {
            error.textContent = '';
            const r = await ctx.call('POST', 'telegram/notify', { notify: { [key]: e.target.checked } });
            if (!r.json.ok) [error.textContent, e.target.checked] = [r.json.message, !e.target.checked];
          },
        }),
        label,
      ),
    ),
    error,
  );
}

export function telegramCard(ctx, t) {
  const bot = t.bot;
  const box = el('div', { class: 'panel', 'data-card': 'telegram' });
  const error = el('p', { class: 'error', role: 'alert' });
  const token = el('input', { class: 'wide', type: 'password', placeholder: '123456789:AA…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Bot token' });
  const save = el(
    'form',
    {
      class: 'reply',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await ctx.call('POST', 'telegram/token', { token: token.value });
        token.value = '';
        if (!r.json.ok) return (error.textContent = r.json.message);
        ctx.redraw();
      },
    },
    token,
    el('button', { type: 'submit' }, bot.set ? 'Replace' : 'Save'),
  );
  const state = !bot.set
    ? 'No bot yet.'
    : bot.problem
      ? el('span', { class: 'warn' }, `Bot ${bot.botId}: ${bot.problem}`)
      : bot.running
        ? `Bot ${bot.username ? `@${bot.username}` : bot.botId} is running.`
        : `Bot ${bot.botId}: not running.`;
  const pairing = el('div');
  if (bot.set && bot.running && ctx.can('GET /api/telegram')) {
    const who = t.paired ? `Answers ${t.paired.name}, paired ${new Date(t.paired.pairedAt).toLocaleString()}.` : 'Not paired with anyone yet: it answers no one.';
    const pairButton = el(
      'button',
      {
        type: 'button',
        class: t.paired ? 'ghost' : '',
        onclick: async () => {
          error.textContent = '';
          const r = await ctx.call('POST', 'telegram/pair');
          if (!r.json.ok) return (error.textContent = r.json.message);
          pairing.replaceChildren(
            el('p', {}, 'On your phone, send the bot ', el('code', {}, `/start ${r.json.code}`), ` within 10 minutes${r.json.link ? ', or open ' : '.'}`, r.json.link ? ctx.link(r.json.link) : ''),
            el('p', { class: 'muted small' }, 'This page does not change by itself: reload it once the bot says it is paired.'),
          );
        },
      },
      t.paired ? 'Pair again' : 'Pair your Telegram',
    );
    const unpair = el('button', { type: 'button', class: 'ghost', onclick: async () => (await ctx.call('POST', 'telegram/unpair'), ctx.redraw()) }, 'Unpair');
    pairing.append(
      el('p', {}, who),
      t.paired ? el('p', { class: 'muted small' }, 'Pairing again replaces whom the bot answers.') : '',
      t.paired ? noticesBox(ctx, t) : '',
      el('div', { class: 'row' }, ctx.can('POST /api/telegram/pair') ? pairButton : '', t.paired ? unpair : ''),
    );
  }
  box.replaceChildren(
    el('h2', {}, 'Telegram bot'),
    el('p', {}, state),
    pairing,
    ctx.phone ? '' : el('p', { class: 'muted small' }, 'cchand’s own bot, from @BotFather; the server’s page opens in it as a Mini App. The token is kept on the server (0600) and never shown again. From a terminal on the server: ', el('code', {}, 'cchand telegram token'), ', then restart ', el('code', {}, 'cchand serve'), '.'),
    ctx.can('POST /api/telegram/token') ? save : '',
    bot.set && ctx.can('POST /api/telegram/token/clear') ? el('button', { type: 'button', class: 'ghost', onclick: async () => (await ctx.call('POST', 'telegram/token/clear'), ctx.redraw()) }, 'Remove') : '',
    error,
  );
  return box;
}

export const TUNNEL_NOTES = {
  '': 'Off: the page is reached only over ssh -L or Tailscale, and Telegram cannot open it.',
  cloudflared: 'A Cloudflare quick tunnel: a new trycloudflare.com address at each start. Cloudflare ends the TLS, so it can read what passes.',
  ngrok: 'ngrok, signed in on the server (ngrok config add-authtoken). ngrok ends the TLS, so it can read what passes.',
  ssh: 'Your own server: ssh -R to a port on its loopback, which Caddy or nginx serves at your https address. Only you read what passes.',
};

/** The tunnel's card; `wait` is how long it waits before it looks again for the address of a tunnel starting. */
export function tunnelCard(ctx, t, wait = 2000) {
  const box = el('div', { class: 'panel', 'data-card': 'tunnel' });
  const error = el('p', { class: 'error', role: 'alert' });
  const choice = el('select', { 'aria-label': 'Tunnel' }, ...['', 'cloudflared', 'ngrok', 'ssh'].map((v) => el('option', { value: v, selected: (t.settings.tunnel ?? '') === v }, v === '' ? 'Off' : v)));
  const note = el('p', { class: 'muted small' });
  const host = el('input', { class: 'wide', placeholder: 'user@your-server, or a Host of ~/.ssh/config', value: t.settings.server.host, spellcheck: 'false', 'aria-label': 'ssh host' });
  const url = el('input', { class: 'wide', placeholder: 'https://cchand.example.com', value: t.settings.server.url, spellcheck: 'false', 'aria-label': 'Its https address' });
  const port = el('input', { type: 'number', min: '1', max: '65535', value: String(t.settings.server.port), 'aria-label': 'Port on its loopback' });
  const server = el('div', { class: 'fields' }, el('label', {}, 'ssh host', host), el('label', {}, 'Its https address', url), el('label', {}, 'Port on its loopback', port));
  const shown = () => {
    note.textContent = TUNNEL_NOTES[choice.value];
    server.hidden = choice.value !== 'ssh';
  };
  choice.addEventListener('change', shown);
  shown();
  const stateLine = (st) => (st.url !== null ? el('p', {}, 'Address: ', el('code', {}, st.url)) : el('p', { class: st.problem ? 'warn' : 'muted' }, st.problem ?? 'Starting…'));
  let state = t.settings.tunnel === null ? el('p') : stateLine(t.state);
  // A tunnel gets its address a few seconds after it starts; the line follows it while this card is shown.
  const follow = async () => {
    await pause(wait);
    if (!box.isConnected) return;
    const r = await ctx.call('GET', 'tunnel').catch(() => null);
    if (!r?.json.ok || r.json.settings.tunnel === null || !box.isConnected) return;
    const next = stateLine(r.json.state);
    state.replaceWith(next);
    state = next;
    if (r.json.state.url === null && r.json.state.problem === null) void follow();
  };
  if (t.settings.tunnel !== null && t.state.url === null && t.state.problem === null) void follow();
  const save = el(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const r = await ctx.call('POST', 'tunnel', { tunnel: choice.value === '' ? null : choice.value, server: { host: host.value.trim(), url: url.value.trim(), port: Number(port.value) } });
        if (!r.json.ok) return (error.textContent = r.json.message);
        ctx.redraw();
      },
    },
    choice,
    server,
    el('button', { type: 'submit' }, 'Save'),
  );
  box.append(el('h2', {}, 'Tunnel for the Mini App'), state, note, save, el('p', { class: 'muted small' }, 'Through it only the Telegram Mini App signs in: a browser is paired only over ssh -L or Tailscale.'), error);
  return box;
}
