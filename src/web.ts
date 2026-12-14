// The web UI's HTTP server on the droplet: a few static files and a JSON API, nothing else. It listens on loopback (or
// a Tailscale address); every API call but pairing needs a paired device's cookie, and a change needs a header no
// other site can send without asking, so a page elsewhere cannot act through the user's browser.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bearerMatches } from './owner.js';
import { deviceOf, redeemPairing, type Device } from './web-auth.js';
import type { SignIn } from './web-miniapp.js';

export const COOKIE = 'cchand';
export const CHANGE_HEADER = 'x-cchand';
/** The Mini App's session token: in a header, as an address is what tunnels log. */
export const SESSION_HEADER = 'x-cchand-tg';
const MAX_BODY = 64 * 1024;
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;

/** The UI's files, from the package: a fixed list, so no part of a URL ever becomes a path. */
const STATIC: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/lib/dom.js': { file: 'lib/dom.js', type: 'text/javascript; charset=utf-8' },
  '/lib/bot.js': { file: 'lib/bot.js', type: 'text/javascript; charset=utf-8' },
};

export const UI_DIR = fileURLToPath(new URL('../../ui/', import.meta.url));

export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";

/** Through the tunnel, Telegram's web client may show the page in its frame; nothing else may frame it. */
function securityHeaders(viaTunnel: boolean): Record<string, string> {
  return {
    'content-security-policy': `${CSP}; frame-ancestors ${viaTunnel ? 'https://web.telegram.org' : "'none'"}`,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
  };
}

/**
 * What the Mini App may call: what the desktop does with sessions and Claude's sign-in. Not the bot's token, a new
 * pairing code or the tunnel: from the phone those could only cut the phone off.
 */
export const PHONE_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/me',
  'GET /api/status',
  'GET /api/sessions',
  'POST /api/send',
  'POST /api/bring-back',
  'POST /api/park',
  'POST /api/unpark',
  'GET /api/job',
  'GET /api/jobs',
  'GET /api/transcript',
  'GET /api/changes',
  'GET /api/pane',
  'POST /api/reply',
  'POST /api/stop',
  'POST /api/claude/login',
  'POST /api/claude/login/code',
  'POST /api/claude/login/cancel',
  'GET /api/telegram',
  'POST /api/telegram/notify',
  'POST /api/telegram/unpair',
]);

export interface ApiRequest {
  method: string;
  /** The path without the query. */
  path: string;
  query: URLSearchParams;
  /** The parsed JSON body; null when there is none. */
  body: unknown;
  device: Device;
  /** A paired browser on loopback or Tailscale, the Mini App through the tunnel, or the owner on the Unix socket. */
  via: 'browser' | 'telegram' | 'owner';
}

export interface ApiReply {
  status: number;
  body: object;
}

/** An API route for a paired device, keyed `GET /api/x`. */
export type Routes = Readonly<Record<string, (req: ApiRequest) => Promise<ApiReply>>>;

export interface WebArgs {
  stateDir: string;
  /** The address it listens on; loopback by default. */
  listen: string;
  port: number;
  routes: Routes;
  nowMs: () => number;
  uiDir?: string;
  /** The host of the tunnel's public address, while there is one. */
  publicHost?: () => string | null;
  /** The Mini App's sign-in, through the tunnel only. */
  miniApp?: { signIn(initData: string): Promise<SignIn>; device(token: string): Promise<Device | null> };
  /** The owner's Unix socket and the token it asks for: what a paired browser may do, without a cookie. */
  owner?: { socket: string; token: string };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether the `Host` a browser sent names this server. Loopback names pass on any port, as `ssh -L` picks its own;
 * other names are refused, so a hostile domain that resolves to 127.0.0.1 (DNS rebinding) reaches nothing.
 */
export function isOwnHost({ host, listen }: { host: string | undefined; listen: string }): boolean {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(host ?? '');
  if (m === null) return false;
  const name = (m[1] ?? '').toLowerCase();
  return LOOPBACK.has(name) || name === listen.toLowerCase() || name === `[${listen.toLowerCase()}]`;
}

function cookieToken(header: string | undefined): string | null {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

function reply({ res, status, body, headers = {} }: { res: http.ServerResponse; status: number; body: object; headers?: Record<string, string> }): void {
  res.writeHead(status, { ...securityHeaders(false), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const refuse = ({ res, status, reason, message }: { res: http.ServerResponse; status: number; reason: string; message: string }): void => reply({ res, status, body: { ok: false, reason, message } });

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyError(413, 'too_large', 'the request is too large');
    chunks.push(c as Buffer);
  }
  if (size === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new BodyError(400, 'bad_json', 'the request is not JSON');
  }
}

class BodyError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Headers a proxy or tunnel adds: a request with one came from outside, whatever `Host` it names. */
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-host'];

/**
 * Whether a request came in through the tunnel: its `Host` is the tunnel's, or a proxy marked it on the way (nginx,
 * by default, names the loopback as the host). Such a request may not pair or use a browser's cookie.
 */
export function cameThroughTunnel({ headers, publicHost }: { headers: http.IncomingHttpHeaders; publicHost: string | null }): boolean {
  if (PROXY_HEADERS.some((h) => headers[h] !== undefined)) return true;
  return publicHost !== null && (headers.host ?? '').toLowerCase() === publicHost;
}

/** Where the tunnel program sends what it carries: a listener of its own on the loopback, given by the system. */
export const TUNNEL_LISTEN = '127.0.0.1';

/** Who calls on the owner's socket: the server's own user, as a paired browser is a device. */
const ownerDevice = (since: string): Device => ({ id: 'owner', sha256: '', name: 'owner', pairedAt: since });

export interface WebServers {
  /** The page for browsers: over `ssh -L` or Tailscale, paired with a code. */
  page: http.Server;
  /**
   * The tunnel's way in. All that comes here is from outside, whatever its headers say, so no proxy setting can make a
   * request look local; its `Host` must be the tunnel's address.
   */
  tunnel: http.Server;
  /** The owner's way in, when one was asked for. */
  owner: http.Server | null;
  close(): Promise<void>;
}

async function listenOn({ server, at }: { server: http.Server; at: { port: number; host: string } | { path: string } }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(at, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

const closeServer = (server: http.Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

export async function serveWeb({ stateDir, listen, port, routes, nowMs, uiDir = UI_DIR, publicHost = () => null, miniApp, owner }: WebArgs): Promise<WebServers> {
  // Pairing reads and writes one file; one at a time, so two guesses cannot both spend the same try.
  let pairingQueue: Promise<unknown> = Promise.resolve();

  async function pair({ req, res }: { req: http.IncomingMessage; res: http.ServerResponse }): Promise<void> {
    const body = await readBody(req);
    if (!isRecord(body) || typeof body['code'] !== 'string' || body['code'].length > 32) return refuse({ res, status: 400, reason: 'bad_request', message: 'send the pairing code' });
    const name = typeof body['name'] === 'string' ? body['name'] : 'browser';
    const code = body['code'];
    const run = pairingQueue.then(() => redeemPairing({ stateDir, code, name, nowMs: nowMs() }));
    pairingQueue = run.catch(() => undefined);
    const r = await run;
    if (!r.ok) {
      const message = r.reason === 'wrong_code' ? 'that is not the code' : 'no code is waiting: run `cchand pair` on the server for a new one';
      return refuse({ res, status: 403, reason: r.reason, message });
    }
    reply({ res, status: 200, body: { ok: true, device: { id: r.device.id, name: r.device.name } }, headers: { 'set-cookie': `${COOKIE}=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}` } });
  }

  async function handle({ req, res, fromTunnel }: { req: http.IncomingMessage; res: http.ServerResponse; fromTunnel: boolean }): Promise<void> {
    const tunnelHost = publicHost();
    const viaTunnel = fromTunnel || cameThroughTunnel({ headers: req.headers, publicHost: tunnelHost });
    const named = (req.headers.host ?? '').toLowerCase();
    const isTunnels = tunnelHost !== null && named === tunnelHost;
    if (fromTunnel ? !isTunnels : !isOwnHost({ host: req.headers.host, listen }) && !isTunnels) return refuse({ res, status: 421, reason: 'wrong_host', message: 'not this server' });
    const url = new URL(req.url ?? '/', 'http://cchand');
    const method = req.method ?? 'GET';
    if (!url.pathname.startsWith('/api/')) {
      const file = STATIC[url.pathname];
      if (file === undefined || method !== 'GET') return refuse({ res, status: 404, reason: 'not_found', message: 'no such page' });
      const data = await fs.promises.readFile(path.join(uiDir, file.file));
      res.writeHead(200, { ...securityHeaders(viaTunnel), 'content-type': file.type, 'cache-control': 'no-cache' });
      res.end(data);
      return;
    }
    if (method !== 'GET') {
      const origin = req.headers.origin;
      if (req.headers[CHANGE_HEADER] !== '1' || (origin !== undefined && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`)) {
        return refuse({ res, status: 403, reason: 'cross_site', message: 'a change must come from the cchand page' });
      }
    }
    if (method === 'POST' && url.pathname === '/api/pair') {
      if (viaTunnel) return refuse({ res, status: 403, reason: 'local_only', message: 'pair from the server or over Tailscale; through the tunnel only Telegram signs in' });
      return pair({ req, res });
    }
    if (method === 'POST' && url.pathname === '/api/miniapp/auth') {
      if (!viaTunnel || miniApp === undefined) return refuse({ res, status: 404, reason: 'not_found', message: 'the Mini App signs in through the tunnel only' });
      const body = await readBody(req);
      const r = await miniApp.signIn(isRecord(body) && typeof body['initData'] === 'string' ? body['initData'] : '');
      return r.ok ? reply({ res, status: 200, body: { ok: true, token: r.token, routes: [...PHONE_ROUTES] } }) : refuse({ res, status: 403, reason: r.reason, message: r.message });
    }
    const key = `${method} ${url.pathname}`;
    let device: Device | null;
    if (viaTunnel) {
      // Through the tunnel a browser's cookie counts for nothing: only the Mini App's session does.
      const header = req.headers[SESSION_HEADER];
      device = typeof header === 'string' && miniApp !== undefined ? await miniApp.device(header) : null;
      if (device === null) return refuse({ res, status: 401, reason: 'not_signed_in', message: 'open cchand from its Telegram bot' });
      if (!PHONE_ROUTES.has(key)) return refuse({ res, status: 403, reason: 'not_on_phone', message: 'not from the phone: do this on the server’s page' });
    } else {
      const token = cookieToken(req.headers.cookie);
      device = token === null ? null : await deviceOf({ stateDir, token });
      if (device === null) return refuse({ res, status: 401, reason: 'not_paired', message: 'pair this browser first' });
    }
    const route = routes[key];
    if (route === undefined) return refuse({ res, status: 404, reason: 'not_found', message: 'no such call' });
    const body = method === 'GET' ? null : await readBody(req);
    const r = await route({ method, path: url.pathname, query: url.searchParams, body, device, via: viaTunnel ? 'telegram' : 'browser' });
    reply({ res, status: r.status, body: r.body });
  }

  const since = new Date(nowMs()).toISOString();
  async function handleOwner({ req, res, token }: { req: http.IncomingMessage; res: http.ServerResponse; token: string }): Promise<void> {
    if (!bearerMatches({ header: req.headers.authorization, token })) return refuse({ res, status: 401, reason: 'not_owner', message: 'the token of this serve is asked for' });
    const url = new URL(req.url ?? '/', 'http://cchand');
    const method = req.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    if (key === 'POST /api/pair' || key === 'POST /api/miniapp/auth') return refuse({ res, status: 403, reason: 'not_for_owner', message: 'pairing and the Mini App sign in elsewhere' });
    const route = routes[key];
    if (route === undefined) return refuse({ res, status: 404, reason: 'not_found', message: 'no such call' });
    const body = method === 'GET' ? null : await readBody(req);
    const r = await route({ method, path: url.pathname, query: url.searchParams, body, device: ownerDevice(since), via: 'owner' });
    reply({ res, status: r.status, body: r.body });
  }

  const create = (work: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>): http.Server => {
    const server = http.createServer((req, res) => {
      work(req, res).catch((e: unknown) => {
        if (e instanceof BodyError) return refuse({ res, status: e.status, reason: e.reason, message: e.message });
        process.stderr.write(`cchand serve: ${req.method ?? '?'} ${(req.url ?? '').slice(0, 100)} failed: ${e instanceof Error ? e.message : String(e)}\n`);
        if (!res.headersSent) refuse({ res, status: 500, reason: 'internal', message: 'the server failed; its log says why' });
        else res.destroy();
      });
    });
    server.requestTimeout = 60_000;
    return server;
  };
  const page = create((req, res) => handle({ req, res, fromTunnel: false }));
  const tunnel = create((req, res) => handle({ req, res, fromTunnel: true }));
  const own = owner === undefined ? null : create((req, res) => handleOwner({ req, res, token: owner.token }));
  const open: http.Server[] = [];
  try {
    await listenOn({ server: page, at: { port, host: listen } });
    open.push(page);
    await listenOn({ server: tunnel, at: { port: 0, host: TUNNEL_LISTEN } });
    open.push(tunnel);
    if (own !== null && owner !== undefined) {
      await listenOn({ server: own, at: { path: owner.socket } });
      open.push(own);
    }
  } catch (e) {
    await Promise.all(open.map(closeServer));
    throw new Error(`opening the listener ${open.length === 0 ? `on ${listen}:${port}` : open.length === 1 ? 'of the tunnel' : 'of the owner'}`, { cause: e });
  }
  return { page, tunnel, owner: own, close: async () => void (await Promise.all(open.map(closeServer))) };
}
