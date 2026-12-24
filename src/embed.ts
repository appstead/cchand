// `cchand serve --embed`: the laptop's side of the Claudestrator plugin. A page and a JSON API on 127.0.0.1 at a port
// the system gives, for the editor's frame only: every API call carries the token printed at the start, in a header no
// other site can send without asking, and only a loopback Host is answered, so a page elsewhere reaches nothing.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type { News } from './embed-news.js';
import { CSP, UI_DIR } from './web.js';

export const TOKEN_HEADER = 'x-cchand-token';
/** Claudestrator's own question, with the same token under the name it gives every plugin. */
const NEWS_PATH = '/claudestrator/news';
const NEWS_HEADER = 'x-claudestrator-token';
const MAX_BODY = 1024 * 1024;

/** The embedded page's files: a fixed list, so no part of a URL ever becomes a path. */
const STATIC: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: 'embed.html', type: 'text/html; charset=utf-8' },
  '/embed.js': { file: 'embed.js', type: 'text/javascript; charset=utf-8' },
  '/console.css': { file: 'console.css', type: 'text/css; charset=utf-8' },
  '/onest-latin.woff2': { file: 'fonts/onest-latin.woff2', type: 'font/woff2' },
  '/onest-cyrillic.woff2': { file: 'fonts/onest-cyrillic.woff2', type: 'font/woff2' },
  ...Object.fromEntries(
    ['lib/dom.js', 'lib/bot.js', ...['app', 'header', 'host', 'icons', 'manage', 'moves', 'parts', 'servers', 'session', 'sessions', 'setup', 'tasks'].map((f) => `console/${f}.js`)].map((f) => [`/${f}`, { file: f, type: 'text/javascript; charset=utf-8' }]),
  ),
};

/**
 * The editor shows the page in a frame of its own (a VS Code webview, the desktop app's view, a JetBrains browser),
 * each with another origin: no frame-ancestors names them all, and the token, not the framer, guards the API.
 */
const HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': `${CSP}; font-src 'self'`,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store',
};

export interface EmbedReply {
  status: number;
  body: object;
}

/** An API call of the embedded page, keyed `GET /api/x`. */
export type EmbedRoutes = Readonly<Record<string, (req: { query: URLSearchParams; body: unknown }) => Promise<EmbedReply>>>;

/** A call no fixed route takes, by its path (the proxy to a server); null when it is none of its either. */
export type EmbedFallback = (req: { method: string; path: string; query: URLSearchParams; body: unknown }) => Promise<EmbedReply | null>;

export interface EmbedServer {
  port: number;
  token: string;
  close(): Promise<void>;
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(c as Buffer);
  }
  if (size === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export async function serveEmbed({ routes, fallback = async () => null, news = async () => null, uiDir = UI_DIR, log }: { routes: EmbedRoutes; fallback?: EmbedFallback; news?: () => Promise<News | null>; uiDir?: string; log: (line: string) => void }): Promise<EmbedServer> {
  const token = randomBytes(32).toString('base64url');
  let port = 0;
  const send = (res: http.ServerResponse, status: number, body: object | null): void => {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: http.ServerResponse, status: number, reason: string, message: string): void => send(res, status, { ok: false, reason, message });

  async function answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return refuse(res, 421, 'wrong_host', 'not this server');
    const url = new URL(req.url ?? '/', 'http://cchand');
    const method = req.method ?? 'GET';
    const holds = (header: string): boolean => {
      const given = req.headers[header];
      return typeof given === 'string' && sameToken(given, token);
    };
    if (url.pathname === NEWS_PATH && method === 'GET') return holds(NEWS_HEADER) ? send(res, 200, await news()) : refuse(res, 403, 'no_token', 'not the plugin of this editor');
    if (!url.pathname.startsWith('/api/')) {
      const file = STATIC[url.pathname];
      if (file === undefined || method !== 'GET') return refuse(res, 404, 'not_found', 'no such page');
      const data = await fs.promises.readFile(path.join(uiDir, file.file));
      res.writeHead(200, { ...HEADERS, 'content-type': file.type });
      res.end(data);
      return;
    }
    if (!holds(TOKEN_HEADER)) return refuse(res, 403, 'no_token', 'this page lost its session: open cchand again from the editor');
    const body = method === 'GET' ? null : await readBody(req);
    if (body === undefined) return refuse(res, 400, 'bad_request', 'the request is not JSON of at most 1 MiB');
    const route = routes[`${method} ${url.pathname}`];
    const r = route === undefined ? await fallback({ method, path: url.pathname, query: url.searchParams, body }) : await route({ query: url.searchParams, body });
    if (r === null) return refuse(res, 404, 'not_found', 'no such call');
    send(res, r.status, r.body);
  }

  const server = http.createServer((req, res) => {
    answer(req, res).catch((e: unknown) => {
      log(`cchand embed: ${req.method ?? '?'} ${(req.url ?? '').slice(0, 100)} failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) refuse(res, 500, 'internal', 'cchand failed; its log says why');
      else res.destroy();
    });
  });
  server.requestTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    port,
    token,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        // The frame keeps its connections open: they go with the editor that held them.
        server.closeAllConnections();
      }),
  };
}
