// `cchand connect`: the laptop's client listens on a Unix socket of its own (0600, in a 0700 folder), and ssh forwards
// the server's socket of this laptop to it (`ssh -R`). Only the laptop opens the tunnel; closing `connect` closes it.
// After sleep or a dropped network ssh exits, and the tunnel is opened again with a growing pause.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { handle, type ClientContext, type Reply } from './client-api.js';
import { writeParcel } from './parcel.js';
import { isHost } from './handoff.js';
import type { Laptop } from './laptop-id.js';
import type { Remote } from './remote.js';
import { laptopSocketOf } from './server-paths.js';
import { parseSessionId, type SessionId } from './session-id.js';

export const LOG = 'client.log';

/** The client's socket and the lock of one `connect` to `host`: one tunnel to a server at a time, several servers at once. */
export function connectFiles({ stateDir, host }: { stateDir: string; host: string }): { socket: string; lock: string } {
  // A hash, not the host: a socket path is short (104 bytes on macOS), and a host may hold `@`, `:` or `[`.
  const key = createHash('sha256').update(host).digest('hex').slice(0, 16);
  return { socket: path.join(stateDir, 'connect', `${key}.sock`), lock: path.join(stateDir, 'connect', `${key}.lock`) };
}

/** One line of `client.log` as the page shows it: when, which method, how it ended, which server asked, of which session. */
export interface ClientLogEntry {
  at: string;
  method: string;
  status: number;
  reason?: string;
  /** The server that asked, by its ssh host, and the session it named. */
  server?: string;
  id?: SessionId;
}

/** The last `max` lines of the log, from its last 64 KiB: it grows by a line a request and is never rotated. */
export async function readClientLog({ stateDir, max }: { stateDir: string; max: number }): Promise<ClientLogEntry[]> {
  let text: string;
  try {
    const file = await fs.promises.open(path.join(stateDir, LOG), 'r');
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(length);
      await file.read(buf, 0, length, size - length);
      text = buf.toString('utf8');
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line): ClientLogEntry[] => {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return [];
    }
    if (typeof v !== 'object' || v === null) return [];
    const { at, method, status, reason, server, id: named } = v as Record<string, unknown>;
    const id = parseSessionId(named);
    if (typeof at !== 'string' || typeof method !== 'string' || typeof status !== 'number') return [];
    return [{ at: at.slice(0, 40), method: method.slice(0, 40), status, ...(typeof reason === 'string' && { reason: reason.slice(0, 40) }), ...(typeof server === 'string' && isHost(server) && { server }), ...(id !== null && { id }) }];
  }).slice(-max);
}

async function logLine({ stateDir, entry }: { stateDir: string; entry: Record<string, unknown> }): Promise<void> {
  await fs.promises.appendFile(path.join(stateDir, LOG), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

async function send({ res, reply }: { res: http.ServerResponse; reply: Reply }): Promise<void> {
  if (reply.kind === 'json') {
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
    return;
  }
  try {
    res.writeHead(200, { 'content-type': 'application/x-cchand-parcel' });
    await writeParcel({ out: res, meta: reply.meta, dir: reply.dir, paths: reply.paths });
  } finally {
    await fs.promises.rm(reply.dir, { recursive: true, force: true });
  }
}

/** The client's HTTP server on `socket`: POST /<method>, nothing else. Each request is logged, without contents. */
export async function serveClient({ socket, ctx }: { socket: string; ctx: ClientContext }): Promise<http.Server> {
  await fs.promises.mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  await fs.promises.chmod(path.dirname(socket), 0o700);
  await fs.promises.rm(socket, { force: true });
  const server = http.createServer((req, res) => {
    const method = (req.url ?? '').replace(/^\//, '');
    const at = new Date(ctx.nowMs()).toISOString();
    const done = (entry: Record<string, unknown>): Promise<void> => logLine({ stateDir: ctx.stateDir, entry: { at, method: method.slice(0, 40), server: ctx.host, ...entry } });
    void (async () => {
      try {
        if (req.method !== 'POST') {
          await done({ status: 405 });
          res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, reason: 'post_only', message: 'only POST' }));
          return;
        }
        const reply = await handle({ method, input: req, ctx });
        // Logged before it is sent: when the server has the answer, the log already has the request.
        await done(reply.kind === 'json' ? { status: reply.status, reason: reply.body['reason'] ?? 'ok' } : { status: 200, id: reply.meta['id'], files: reply.paths.length });
        await send({ res, reply });
      } catch (e) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, reason: 'internal', message: 'the client failed' }));
        else res.destroy();
        await done({ status: 500, error: e instanceof Error ? e.message : String(e) }).catch((le: unknown) => {
          process.stderr.write(`cchand connect: the log could not be written: ${le instanceof Error ? le.message : String(le)}\n`);
        });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // The mask makes the socket 0600 as it is created, so no one else on this machine can ask anything of it.
    const mask = process.umask(0o177);
    server.listen(socket, () => {
      process.umask(mask);
      resolve();
    });
  });
  return server;
}

/** The pause before opening the tunnel again: doubling from a second, at most thirty; a tunnel that held a minute starts over. */
export function nextPause({ previousMs, heldMs }: { previousMs: number; heldMs: number }): number {
  if (heldMs >= 60_000) return 1000;
  return Math.min(Math.max(previousMs * 2, 1000), 30_000);
}

export type Hello = { ok: true; socket: string } | { ok: false; reachable: boolean; message: string };

/** The server's answer to `laptop hello` names the socket of this laptop under its home, and nothing else. */
function helloSocket({ stdout, laptop }: { stdout: string; laptop: Laptop }): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const socket = typeof parsed === 'object' && parsed !== null && 'socket' in parsed ? parsed.socket : null;
  if (typeof socket !== 'string' || !path.posix.isAbsolute(socket) || !socket.endsWith(`/${laptopSocketOf(laptop.id)}`)) return null;
  // `ssh -R` splits its argument at `:`; `..` would leave the home.
  return /[:\p{Cc}]/u.test(socket) || socket.split('/').includes('..') ? null : socket;
}

/** Tells the server which laptop opens a tunnel; it answers with where the tunnel ends, having cleared what this laptop left there. */
export async function sayHello({ remote, laptop }: { remote: Remote; laptop: Laptop }): Promise<Hello> {
  const r = await remote.run('cchand', ['laptop', 'hello', '--id', laptop.id, '--name', laptop.name]);
  // 255 is ssh's own failure: the server was not reached at all.
  if (r.code === 255) return { ok: false, reachable: false, message: r.stderr.trim().split('\n').pop() || `cannot reach ${remote.host}` };
  const socket = r.code === 0 ? helloSocket({ stdout: r.stdout, laptop }) : null;
  if (socket !== null) return { ok: true, socket };
  const said = (r.stderr.trim() || r.stdout.trim()).split('\n').pop() ?? '';
  return { ok: false, reachable: true, message: `cchand on ${remote.host} did not take this laptop${said === '' ? '' : ` (${said.slice(0, 300)})`}: update it there` };
}

export interface TunnelArgs {
  remote: Remote;
  laptop: Laptop;
  localSocket: string;
  /** Called with each line worth telling the user. */
  say: (line: string) => void;
  /** Resolves when the user stops `connect`. */
  stopped: Promise<void>;
  nowMs?: () => number;
}

/** Keeps `ssh -R` open until stopped. Each time, `hello` first: sshd does not bind over the socket a dead tunnel left. */
export async function runTunnel({ remote, laptop, localSocket, say, stopped, nowMs = Date.now }: TunnelArgs): Promise<void> {
  let stop = false;
  void stopped.then(() => {
    stop = true;
  });
  let pause = 0;
  let remoteSocket: string | null = null;
  while (!stop) {
    const hello = await sayHello({ remote, laptop });
    if (hello.ok) {
      remoteSocket = hello.socket;
      const started = nowMs();
      say(`connected to ${remote.host} as ${laptop.name}`);
      const ssh = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-R', `${hello.socket}:${localSocket}`, remote.host], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      ssh.stderr.on('data', (d: Buffer) => {
        stderr = (stderr + d.toString('utf8')).slice(-2000);
      });
      const exited = new Promise<number>((resolve) => ssh.once('close', (code) => resolve(code ?? 1)));
      const which = await Promise.race([exited.then((code) => ({ code })), stopped.then(() => null)]);
      if (which === null) {
        ssh.kill('SIGTERM');
        await exited;
        break;
      }
      say(`the tunnel closed (${stderr.trim().split('\n').pop() || `exit ${which.code}`})`);
      pause = nextPause({ previousMs: pause, heldMs: nowMs() - started });
    } else {
      pause = nextPause({ previousMs: pause, heldMs: 0 });
      say(hello.reachable ? hello.message : `cannot reach ${remote.host}: ${hello.message}`);
    }
    say(`opening it again in ${Math.round(pause / 1000)} s`);
    await Promise.race([new Promise((resolve) => setTimeout(resolve, pause)), stopped]);
  }
  if (remoteSocket !== null) await remote.run('rm', ['-f', '--', remoteSocket]);
}
