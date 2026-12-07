// The https address the Mini App needs (Telegram opens one only from https; the UI listens on loopback): a Cloudflare
// quick tunnel, ngrok, or your own server over `ssh -R`, where Caddy or nginx serves your address. Cloudflare and ngrok
// end the TLS at their edge, so what passes is theirs to read; Settings says so.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type TunnelChoice = 'cloudflared' | 'ngrok' | 'ssh';
export const TUNNEL_CHOICES: readonly TunnelChoice[] = ['cloudflared', 'ngrok', 'ssh'];
export const isTunnelChoice = (v: unknown): v is TunnelChoice => typeof v === 'string' && (TUNNEL_CHOICES as readonly string[]).includes(v);

/** Your own server: where ssh goes, the https address it serves, the port on its loopback the web server proxies. */
export interface ServerTunnel {
  host: string;
  url: string;
  port: number;
}

/** The program as the tunnel runs it: its output by line, its end, a way to end it. */
export interface TunnelProcess {
  onLine(fn: (line: string) => void): void;
  onExit(fn: (code: number | null) => void): void;
  kill(): void;
}

export type Spawn = (command: string, args: readonly string[]) => TunnelProcess;

export interface TunnelKind {
  label: string;
  command: string;
  /** Its arguments, for the UI at `target` (`127.0.0.1:7433`, `[fd7a::1]:7433`). */
  args(target: string): string[];
  /** The address a line of its output gives, or null. */
  url(line: string): string | null;
  /** An address known before it starts (your server's): it counts once the program kept running this long. */
  fixed?: { url: string; afterMs: number };
  /** What went wrong, from a line that says so; null for any other line. */
  error(line: string): string | null;
  install: string;
}

/** `key=value` or `key="quoted value"` of a logfmt line. */
function logfmt(line: string, key: string): string | null {
  const m = new RegExp(`(?:^|\\s)${key}=(?:"((?:[^"\\\\]|\\\\.)*)"|(\\S+))`).exec(line);
  if (m === null) return null;
  return m[1] === undefined ? (m[2] ?? null) : m[1].replace(/\\(.)/g, (_, c: string) => (c === 'n' || c === 'r' || c === 't' ? ' ' : c)).replace(/\s+/g, ' ').trim();
}

/**
 * The address of a quick tunnel: the one in the box cloudflared prints (`|  https://x.trycloudflare.com  |`), not any
 * address in its output: an error names Cloudflare's own API, which is no tunnel.
 */
function quickTunnelUrl(line: string): string | null {
  const url = /\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/.exec(line)?.[1] ?? null;
  return url !== null && !url.startsWith('https://api.') ? url : null;
}

/** ngrok's address: an https one on its own domains only. */
const NGROK_URL = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ngrok(?:-free)?\.(?:app|dev|io)$/;

export const TUNNELS: Readonly<Record<Exclude<TunnelChoice, 'ssh'>, TunnelKind>> = {
  cloudflared: {
    label: 'cloudflared',
    command: 'cloudflared',
    args: (target) => ['tunnel', '--no-autoupdate', '--url', `http://${target}`],
    url: quickTunnelUrl,
    error: (line) => (/\bERR\b/.test(line) ? line.replace(/^\S+\s+ERR\s+/, '').trim() : null),
    install: 'cloudflared is not installed on the server: see pkg.cloudflare.com',
  },
  ngrok: {
    label: 'ngrok',
    command: 'ngrok',
    args: (target) => ['http', target, '--log', 'stdout', '--log-format', 'logfmt'],
    url: (line) => {
      const url = logfmt(line, 'msg') === 'started tunnel' ? logfmt(line, 'url') : null;
      return url !== null && NGROK_URL.test(url) ? url : null;
    },
    error: (line) => (/^(eror|crit)$/.test(logfmt(line, 'lvl') ?? '') ? (logfmt(line, 'err') ?? logfmt(line, 'msg')) : null),
    install: 'ngrok is not installed on the server, or not signed in: see ngrok.com/download, then ngrok config add-authtoken <token>',
  },
};

/** An SSH destination as `ssh` takes one: a host or a `~/.ssh/config` alias, with a user; never an option (`-o…`). */
export const SSH_HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** Your server's address: https, a host name, no path. */
export const SERVER_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/?$/;
/** How long `ssh -R` must keep running for its forward to count: it exits at once when the server refuses it. */
const SSH_SETTLE_MS = 3000;

/** The tunnel to your own server, or why there is none: `ssh -N -R` to the server's loopback, with a key only. */
export function serverTunnel(s: ServerTunnel): TunnelKind | string {
  if (!SSH_HOST.test(s.host)) return "fill in your server's ssh host (user@host, or a Host of ~/.ssh/config)";
  if (!SERVER_URL.test(s.url)) return "fill in your server's address: https://, a host name, no path";
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return 'fill in the port on its loopback, 1 to 65535';
  return {
    label: `ssh to ${s.host}`,
    command: 'ssh',
    args: (target) => ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-R', `127.0.0.1:${s.port}:${target}`, '--', s.host],
    url: () => null,
    fixed: { url: s.url.replace(/\/$/, ''), afterMs: SSH_SETTLE_MS },
    // ssh prints only what went wrong.
    error: (line) => line.trim() || null,
    install: 'ssh is not installed on the server',
  };
}

export function tunnelKind({ choice, server }: { choice: TunnelChoice; server: ServerTunnel }): TunnelKind | string {
  return choice === 'ssh' ? serverTunnel(server) : TUNNELS[choice];
}

/** Where a program is on PATH, or null: looked up here, so nothing runs a shell. */
export async function findOnPath({ command, env = process.env }: { command: string; env?: NodeJS.ProcessEnv }): Promise<string | null> {
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const file = path.join(dir, command);
    const ok = await fs.promises.access(file, fs.constants.X_OK).then(
      () => true,
      () => false,
    );
    if (ok) return file;
  }
  return null;
}

const nodeSpawn: Spawn = (command, args) => {
  const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lineFns: ((line: string) => void)[] = [];
  const read = (stream: NodeJS.ReadableStream): void => {
    let rest = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) for (const fn of lineFns) fn(line);
    });
  };
  read(child.stdout);
  read(child.stderr);
  return {
    onLine: (fn) => void lineFns.push(fn),
    onExit: (fn) => {
      child.on('exit', (code) => fn(code));
      child.on('error', () => fn(null));
    },
    kill: () => void child.kill(),
  };
};

export interface TunnelArgs {
  kind: TunnelKind;
  /** Where the UI listens, `host:port`. */
  target: string;
  find: (command: string) => Promise<string | null>;
  /** A new address, or null while there is none. */
  onUrl: (url: string | null) => void;
  log: (line: string) => void;
  spawn?: Spawn;
  /** The pauses before starting again, by how many times in a row it ended. */
  backoffMs?: readonly number[];
}

const BACKOFF_MS = [2000, 5000, 15_000, 60_000];

/** Runs the tunnel program until disposed, starting it again when it ends, and tells each address it gets. */
export class Tunnel {
  readonly #a: TunnelArgs;
  #proc: TunnelProcess | null = null;
  #timer: NodeJS.Timeout | undefined;
  #fails = 0;
  #disposed = false;
  url: string | null = null;
  /** What went wrong last, for Settings. */
  problem: string | null = null;

  constructor(args: TunnelArgs) {
    this.#a = args;
    void this.#start();
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#timer);
    this.#proc?.kill();
    this.#proc = null;
    if (this.url !== null) {
      this.url = null;
      this.#a.onUrl(null);
    }
  }

  #got(url: string): void {
    if (url === this.url) return;
    this.url = url;
    this.#fails = 0;
    this.problem = null;
    this.#a.onUrl(url);
  }

  async #start(): Promise<void> {
    const { kind } = this.#a;
    const command = await this.#a.find(kind.command);
    if (this.#disposed) return;
    if (command === null) {
      this.problem = kind.install;
      this.#a.log(`cchand serve: ${kind.install}`);
      return;
    }
    const proc = (this.#a.spawn ?? nodeSpawn)(command, kind.args(this.#a.target));
    this.#proc = proc;
    let error: string | null = null;
    const fixed = kind.fixed;
    const settled = fixed === undefined ? undefined : setTimeout(() => this.#proc === proc && this.#got(fixed.url), fixed.afterMs);
    settled?.unref();
    proc.onLine((line) => {
      error = kind.error(line) ?? error;
      const url = kind.url(line);
      if (url !== null) this.#got(url);
    });
    proc.onExit((code) => {
      clearTimeout(settled);
      if (this.#proc !== proc) return;
      this.#proc = null;
      if (this.#disposed) return;
      if (this.url !== null) {
        this.url = null;
        this.#a.onUrl(null);
      }
      const backoff = this.#a.backoffMs ?? BACKOFF_MS;
      const wait = backoff[Math.min(this.#fails, backoff.length - 1)] ?? 60_000;
      this.problem = `${kind.label} exited${code === null ? '' : ` with ${code}`}${error === null ? '' : `: ${error}`}`;
      if (this.#fails === 0) this.#a.log(`cchand serve: the tunnel ended (${this.problem}); it starts again`);
      this.#fails++;
      this.#timer = setTimeout(() => void this.#start(), wait);
      this.#timer.unref();
    });
  }
}
