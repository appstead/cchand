// The plugin's link to one server: `cchand serve --ensure --print` over ssh gives the owner's socket and token, and
// `ssh -L` forwards that socket to one of this laptop's own. The page's calls to the server go through it, those of a
// fixed list only. A link that drops is opened again, each server on its own, with a pause that grows to 5 minutes.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { exec, type ExecResult } from './exec.js';
import { OWNER_API, ownerAnswers, parseOwner, type Owner } from './owner.js';
import { remoteCommand } from './remote.js';

/** Why a link is not up: the server cannot be reached, has no cchand, or has one this cchand cannot talk to. */
type Down = { state: 'unreachable'; error: string } | { state: 'not_installed'; error: string } | { state: 'incompatible'; version: string; error: string };

/** `started`: this link started serve there, which the page says. */
export type LinkState = { state: 'connecting' } | { state: 'ready'; version: string; started: boolean } | (Down & { retryAt: string });

/** A running `ssh -L`. */
export interface Forward {
  /** Resolves when ssh ends, with the last line it said. */
  closed: Promise<string>;
  stop(): void;
}

/** ssh, as a link uses it; tests give a fake that runs on this machine. */
export interface SshEdge {
  /** `ssh host cchand serve --ensure --print`. */
  ensure(host: string): Promise<ExecResult>;
  forward(args: { host: string; local: string; remote: string }): Forward;
}

const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

export const realSsh: SshEdge = {
  ensure: (host) => exec('ssh', [...SSH_OPTIONS, host, '--', remoteCommand({ command: 'cchand', args: ['serve', '--ensure', '--print'] })], { env: process.env, timeoutMs: 60_000 }),
  forward: ({ host, local, remote }) => {
    const opts = ['-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'StreamLocalBindUnlink=yes', '-o', 'StreamLocalBindMask=0177'];
    const ssh = spawn('ssh', ['-N', ...SSH_OPTIONS, ...opts, '-L', `${local}:${remote}`, '--', host], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    ssh.stderr.on('data', (d: Buffer) => (said = (said + d.toString('utf8')).slice(-2000)));
    return {
      closed: new Promise((resolve) => ssh.once('close', (code) => resolve(said.trim().split('\n').pop() || `ssh ended (exit ${code ?? 'signal'})`))),
      stop: () => void ssh.kill('SIGTERM'),
    };
  },
};

/** The server's calls the page may make through a link. Pairing, the Mini App and the tunnel's own way in are not among them. */
export const LINK_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/me',
  'GET /api/status',
  'GET /api/sessions',
  'GET /api/pane',
  'GET /api/transcript',
  'GET /api/changes',
  'GET /api/job',
  'GET /api/jobs',
  'GET /api/moved',
  'POST /api/reply',
  'POST /api/choose',
  'POST /api/stop',
  'POST /api/send',
  'POST /api/bring-back',
  'POST /api/park',
  'POST /api/unpark',
  'POST /api/claude/login',
  'POST /api/claude/login/code',
  'POST /api/claude/login/cancel',
  'GET /api/telegram',
  'POST /api/telegram/token',
  'POST /api/telegram/token/clear',
  'POST /api/telegram/pair',
  'POST /api/telegram/notify',
  'POST /api/telegram/unpair',
  'GET /api/tunnel',
  'POST /api/tunnel',
]);

const MAX_REPLY = 16 * 1024 * 1024;
const READY_WITHIN_MS = 15_000;
const FIRST_PAUSE_MS = 2_000;
const MAX_PAUSE_MS = 5 * 60_000;
/** A link that held this long counts as good: the next drop starts the pauses again. */
const HELD_MS = 60_000;

export interface LinkReply {
  status: number;
  body: object;
}

export interface HostLinkArgs {
  /** The ssh host. */
  host: string;
  stateDir: string;
  ssh?: SshEdge;
  log: (line: string) => void;
  nowMs?: () => number;
  /** Waits, or ends early when the link stops. */
  sleep?: (ms: number, stopped: Promise<void>) => Promise<void>;
}

const realSleep = (ms: number, stopped: Promise<void>): Promise<void> => Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms).unref()), stopped]);

/** Where this laptop's end of a link is: a name of the host's hash, as a host may hold `@`, `:` or `[`. */
export const linkSocket = ({ stateDir, host }: { stateDir: string; host: string }): string =>
  path.join(stateDir, 'links', `${createHash('sha256').update(host).digest('hex').slice(0, 16)}.sock`);

/** The last line of what failed, short: what the page shows of an ssh or serve error. */
const lastLine = (text: string): string => (text.trim().split('\n').pop() ?? '').slice(0, 300);

export class HostLink {
  readonly host: string;
  readonly #stateDir: string;
  readonly #ssh: SshEdge;
  readonly #log: (line: string) => void;
  readonly #nowMs: () => number;
  readonly #sleep: (ms: number, stopped: Promise<void>) => Promise<void>;
  #state: LinkState = { state: 'connecting' };
  #owner: Owner | null = null;
  #stop: () => void = () => undefined;
  readonly #stopped: Promise<void>;
  #running: Promise<void> | null = null;
  #wake: () => void = () => undefined;

  constructor({ host, stateDir, ssh = realSsh, log, nowMs = Date.now, sleep = realSleep }: HostLinkArgs) {
    this.host = host;
    this.#stateDir = stateDir;
    this.#ssh = ssh;
    this.#log = log;
    this.#nowMs = nowMs;
    this.#sleep = sleep;
    this.#stopped = new Promise((resolve) => (this.#stop = resolve));
  }

  state(): LinkState {
    return this.#state;
  }

  start(): void {
    this.#running ??= this.#run().catch((e: unknown) => this.#log(`cchand: the link to ${this.host} failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Tries again now, rather than at `retryAt`; one that is up or being tried stays as it is. */
  retry(): void {
    this.#wake();
  }

  async stop(): Promise<void> {
    this.#stop();
    await this.#running;
  }

  /** One of the server's calls, through the link; 503 while the link is not ready, 404 for one not on the list. */
  async call({ method, route, query, body }: { method: string; route: string; query: URLSearchParams; body: unknown }): Promise<LinkReply> {
    if (!LINK_ROUTES.has(`${method} /api/${route}`)) return { status: 404, body: { ok: false, reason: 'not_found', message: 'no such call to a server' } };
    const owner = this.#owner;
    if (this.#state.state !== 'ready' || owner === null) return { status: 503, body: { ok: false, reason: 'server_unreachable', message: `${this.host} is not reachable now` } };
    const qs = query.size > 0 ? `?${query}` : '';
    return request({ socket: linkSocket({ stateDir: this.#stateDir, host: this.host }), token: owner.token, method, path: `/api/${route}${qs}`, body });
  }

  #set(state: LinkState): void {
    this.#state = state;
    if (state.state !== 'connecting') this.#log(`cchand: ${this.host}: ${state.state}${'error' in state ? ` (${state.error})` : ''}`);
  }

  async #run(): Promise<void> {
    let pause = 0;
    let stopped = false;
    void this.#stopped.then(() => (stopped = true));
    while (!stopped) {
      this.#set({ state: 'connecting' });
      const started = this.#nowMs();
      const failure = await this.#connectOnce(() => stopped);
      this.#owner = null;
      if (stopped) break;
      pause = this.#nowMs() - started >= HELD_MS ? FIRST_PAUSE_MS : Math.min(Math.max(pause * 2, FIRST_PAUSE_MS), MAX_PAUSE_MS);
      const retryAt = new Date(this.#nowMs() + pause).toISOString();
      this.#set({ ...failure, retryAt });
      const woken = new Promise<void>((resolve) => (this.#wake = resolve));
      await this.#sleep(pause, Promise.race([this.#stopped, woken]));
    }
    await fs.promises.rm(linkSocket({ stateDir: this.#stateDir, host: this.host }), { force: true });
  }

  /** Opens the link and holds it until it drops; says why it is not (or no longer) ready. */
  async #connectOnce(isStopped: () => boolean): Promise<Down> {
    const r = await this.#ssh.ensure(this.host);
    // 255 is ssh's own failure; 127 a shell there that found no cchand.
    if (r.code === 255) return { state: 'unreachable', error: lastLine(r.stderr) || `cannot reach ${this.host}` };
    if (r.code === 127) return { state: 'not_installed', error: `cchand is not installed on ${this.host} (or not on the PATH of a command run over ssh)` };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      // Neither the owner's file nor cchand's refusal: said below without the output, which could hold anything.
    }
    if (r.code !== 0) {
      const said = typeof parsed === 'object' && parsed !== null && 'message' in parsed && typeof parsed.message === 'string' ? parsed.message : lastLine(r.stderr);
      // A refusal's first line says why; what follows it is the log behind it.
      const why = said.split('\n')[0]?.trim() ?? '';
      return { state: 'unreachable', error: `cchand serve did not start on ${this.host}: ${why || `exit ${r.code}`}` };
    }
    const owner = parseOwner(parsed);
    if (owner === null) return { state: 'incompatible', version: 'unknown', error: `cchand on ${this.host} answered in a form this one does not know: update cchand there` };
    if (owner.api !== OWNER_API) return { state: 'incompatible', version: owner.version, error: `cchand ${owner.version} on ${this.host} speaks another API: update cchand there or here` };
    // `ssh -L` splits its argument at `:`.
    if (owner.socket.includes(':')) return { state: 'incompatible', version: owner.version, error: `the socket on ${this.host} has a name ssh cannot forward` };
    const local = linkSocket({ stateDir: this.#stateDir, host: this.host });
    await fs.promises.mkdir(path.dirname(local), { recursive: true, mode: 0o700 });
    await fs.promises.chmod(path.dirname(local), 0o700);
    await fs.promises.rm(local, { force: true });
    const forward = this.#ssh.forward({ host: this.host, local, remote: owner.socket });
    let closedWith: string | null = null;
    void forward.closed.then((line) => (closedWith = line));
    const here = { ...owner, socket: local };
    const deadline = this.#nowMs() + READY_WITHIN_MS;
    while (closedWith === null && !isStopped() && !(await ownerAnswers({ owner: here, timeoutMs: 1_000 }))) {
      if (this.#nowMs() >= deadline) {
        forward.stop();
        return { state: 'unreachable', error: `the forward to ${this.host} did not answer` };
      }
      await this.#sleep(100, this.#stopped);
    }
    if (closedWith !== null) return { state: 'unreachable', error: closedWith };
    if (isStopped()) {
      forward.stop();
      await forward.closed;
      return { state: 'unreachable', error: 'stopped' };
    }
    this.#owner = owner;
    const started = typeof parsed === 'object' && parsed !== null && 'started' in parsed && parsed.started === true;
    if (started) this.#log(`cchand: started cchand serve on ${this.host}`);
    this.#set({ state: 'ready', version: owner.version, started });
    const why = await Promise.race([forward.closed, this.#stopped.then(() => null)]);
    if (why === null) {
      forward.stop();
      await forward.closed;
      return { state: 'unreachable', error: 'stopped' };
    }
    return { state: 'unreachable', error: why };
  }
}

/** One HTTP call over a Unix socket, with the owner's token; a reply over 16 MiB is cut off as an error. */
function request({ socket, token, method, path: p, body }: { socket: string; token: string; method: string; path: string; body: unknown }): Promise<LinkReply> {
  return new Promise((resolve) => {
    const data = body === null || body === undefined ? null : JSON.stringify(body);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (data !== null) headers['content-type'] = 'application/json';
    const req = http.request({ socketPath: socket, method, path: p, headers, timeout: 60_000 }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_REPLY) {
          res.destroy();
          resolve({ status: 502, body: { ok: false, reason: 'too_large', message: 'the server answered with more than 16 MiB' } });
        } else chunks.push(c);
      });
      res.on('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ status: res.statusCode ?? 502, body: typeof parsed === 'object' && parsed !== null ? parsed : { ok: false, reason: 'bad_answer', message: 'the server answered with something else' } });
        } catch {
          resolve({ status: 502, body: { ok: false, reason: 'bad_answer', message: 'the server answered with something that is not JSON' } });
        }
      });
    });
    req.once('timeout', () => req.destroy());
    req.once('error', (e) => resolve({ status: 502, body: { ok: false, reason: 'server_unreachable', message: `the link dropped: ${e.message}` } }));
    req.end(data ?? undefined);
  });
}

/** What the page's calls need of a link to a server. */
export interface ServerLink {
  state(): LinkState;
  retry(): void;
  call(req: { method: string; route: string; query: URLSearchParams; body: unknown }): Promise<LinkReply>;
}

export interface ServerLinks {
  sync(servers: readonly { name: string; ssh: string }[]): void;
  get(name: string): ServerLink | undefined;
}

/** One link for each server the page knows, by its name; one taken out of the list is closed. */
export class Links implements ServerLinks {
  readonly #links = new Map<string, { ssh: string; link: HostLink }>();
  readonly #make: (ssh: string) => HostLink;

  constructor(make: (ssh: string) => HostLink) {
    this.#make = make;
  }

  sync(servers: readonly { name: string; ssh: string }[]): void {
    const wanted = new Map(servers.map((s) => [s.name, s.ssh]));
    for (const [name, { ssh, link }] of this.#links) {
      if (wanted.get(name) === ssh) continue;
      this.#links.delete(name);
      void link.stop();
    }
    for (const [name, ssh] of wanted) {
      if (this.#links.has(name)) continue;
      const link = this.#make(ssh);
      this.#links.set(name, { ssh, link });
      link.start();
    }
  }

  get(name: string): HostLink | undefined {
    return this.#links.get(name)?.link;
  }

  async stopAll(): Promise<void> {
    const all = [...this.#links.values()];
    this.#links.clear();
    await Promise.all(all.map(({ link }) => link.stop()));
  }
}
