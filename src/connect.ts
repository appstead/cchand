// `cchand connect`: the laptop's client listens on a Unix socket of its own (0600, in a 0700 folder), and ssh forwards
// a socket on the server to it (`ssh -R`). Only the laptop opens the tunnel; closing `connect` closes it. After sleep
// or a dropped network ssh exits, and the tunnel is opened again with a growing pause.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { handle, type ClientContext, type Reply } from './client-api.js';
import { writeParcel } from './parcel.js';
import type { Remote } from './remote.js';
import { STATE } from './server-paths.js';

/** The socket on the server the web UI reaches the laptop through, under the remote home. */
export const REMOTE_SOCKET = `${STATE}/laptop.sock`;
export const LOCAL_SOCKET = 'client.sock';
export const LOG = 'client.log';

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
    const done = (entry: Record<string, unknown>): Promise<void> => logLine({ stateDir: ctx.stateDir, entry: { at, method: method.slice(0, 40), ...entry } });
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

export interface TunnelArgs {
  remote: Remote;
  localSocket: string;
  /** Called with each line worth telling the user. */
  say: (line: string) => void;
  /** Resolves when the user stops `connect`. */
  stopped: Promise<void>;
  nowMs?: () => number;
}

/** Keeps `ssh -R` open until stopped. The server's old socket is removed first: sshd does not bind over a stale one. */
export async function runTunnel({ remote, localSocket, say, stopped, nowMs = Date.now }: TunnelArgs): Promise<void> {
  let stop = false;
  void stopped.then(() => {
    stop = true;
  });
  let pause = 0;
  while (!stop) {
    const home = (await remote.run('printenv', ['HOME'])).stdout.trim();
    if (path.posix.isAbsolute(home)) {
      await remote.run('rm', ['-f', '--', REMOTE_SOCKET]);
      const started = nowMs();
      say(`connected to ${remote.host}`);
      const ssh = spawn('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-R', `${home}/${REMOTE_SOCKET}:${localSocket}`, remote.host], { stdio: ['ignore', 'ignore', 'pipe'] });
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
      say(`cannot reach ${remote.host}`);
    }
    say(`opening it again in ${Math.round(pause / 1000)} s`);
    await Promise.race([new Promise((resolve) => setTimeout(resolve, pause)), stopped]);
  }
  await remote.run('rm', ['-f', '--', REMOTE_SOCKET]);
}
