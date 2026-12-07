// The handoff commands as a user types them: arguments in, a short report out. `accept` and `release` run on the
// server for the laptop's `push` and `pull`, and answer with one JSON line the laptop reads.
import * as os from 'node:os';
import * as path from 'node:path';
import { LOCAL_SOCKET, runTunnel, serveClient } from './connect.js';
import { localRunner } from './exec.js';
import { handoffsIn, isHost, readHandoff } from './handoff.js';
import { pullSession, pushSession, type Failure } from './laptop.js';
import { shellQuote, sshRemote } from './remote.js';
import { accept, release, releaseDone } from './server.js';
import { serverPaths } from './server-paths.js';
import { acceptTrust } from './tmux.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { claudeDir } from './sessions.js';
import { serveWeb } from './web.js';
import { claudeRunnerFor, webRoutes } from './web-api.js';
import { laptopSocket } from './laptop-link.js';
import { createPairing, PAIRING_TTL_MS } from './web-auth.js';

export interface Io {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cli: { node: string; script: string };
}

type Flags = { positional: string[]; options: Map<string, string | true> };

/** `--name value` options from `known`, the rest positional; an unknown option or a missing value is an error. */
function parseFlags(args: readonly string[], known: Readonly<Record<string, 'value' | 'flag'>>): Flags | string {
  const positional: string[] = [];
  const options = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const kind = known[a];
    if (kind === undefined) return `unknown option: ${a}`;
    if (kind === 'flag') {
      options.set(a, true);
      continue;
    }
    const value = args[++i];
    if (value === undefined) return `${a} needs a value`;
    options.set(a, value);
  }
  return { positional, options };
}

function sessionArg(flags: Flags, io: Io, { required }: { required: boolean }): SessionId | null | 'bad' {
  if (flags.positional.length > 1) {
    io.err(`one session at a time, not ${flags.positional.length}\n`);
    return 'bad';
  }
  const [word] = flags.positional;
  if (word === undefined) {
    if (required) io.err('name the session: its id\n');
    return required ? 'bad' : null;
  }
  const id = parseSessionId(word);
  if (id === null) io.err(`not a session id: ${word}\n`);
  return id ?? 'bad';
}

const printable = (words: readonly string[]): string => words.map((w) => (/^[A-Za-z0-9_./=:@-]+$/.test(w) ? w : shellQuote(w))).join(' ');

function reportFailure(io: Io, f: Failure): number {
  io.err(`${f.message}\n`);
  for (const x of f.findings ?? []) io.err(`  ${x.file}${x.line === undefined ? '' : `:${x.line}`}: ${x.what}${x.excerpt === undefined ? '' : ` (${x.excerpt})`}\n`);
  if (f.readiness !== undefined) {
    io.err(`  claude: ${f.readiness.claude ?? 'not installed'}\n  login: ${f.readiness.login.state}\n`);
    if (f.readiness.claude !== null && f.readiness.login.state !== 'signed-in') io.err('  sign in there with: ssh -t <host> \'CLAUDE_CONFIG_DIR=~/.cchand/claude claude auth login\'\n');
  }
  return 1;
}

const laptopPaths = (io: Io) => ({ claudeDir: claudeDir({ env: io.env, home: io.home }), stateDir: path.join(io.home, '.cchand') });

export async function push(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--to': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: false });
  const host = flags.options.get('--to');
  if (id === 'bad') return 2;
  if (typeof host !== 'string' || !isHost(host)) return (io.err('say where to: --to <ssh host>\n'), 2);
  const r = await pushSession({ ...laptopPaths(io), home: io.home, remote: sshRemote(host), cli: io.cli, nowMs: Date.now(), id, cwd: io.cwd });
  if (!r.ok) return reportFailure(io, r);
  io.out(`Sent ${r.id} to ${host}${r.wholeHistory ? ' (with the whole history of the repository)' : ''}.\nJoin it: ${printable(r.attach)}\n`);
  if (r.hooksWithLocalPaths.length > 0) io.out(`These hooks name paths of this machine and will not find them there: ${r.hooksWithLocalPaths.join(', ')}\n`);
  for (const s of r.settingsSkipped) io.out(`Not sent: ${s}\n`);
  return 0;
}

export async function pull(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--from': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const named = sessionArg(flags, io, { required: false });
  if (named === 'bad') return 2;
  const paths = laptopPaths(io);
  let id = named;
  let host = flags.options.get('--from');
  if (id === null) {
    const here = await handoffsIn({ stateDir: paths.stateDir, cwd: io.cwd });
    if (here.length !== 1) return (io.err(here.length === 0 ? `no session of ${io.cwd} was sent from here\n` : `${here.length} sessions of ${io.cwd} are away: name one\n`), 2);
    id = here[0]?.id ?? null;
    host ??= here[0]?.host;
  }
  if (id === null) return 2;
  host ??= (await readHandoff({ stateDir: paths.stateDir, id }))?.host;
  if (typeof host !== 'string' || !isHost(host)) return (io.err(`session ${id} was not sent from here\n`), 2);
  const r = await pullSession({ ...paths, remote: sshRemote(host), id });
  if (!r.ok) return reportFailure(io, r);
  const o = r.outcome;
  const what =
    o.kind === 'forked'
      ? `both copies went on: this one is as it was, and the server's is now session ${o.fork.id} (claude --resume ${o.fork.id})`
      : o.kind === 'here-ahead'
        ? 'this copy holds more than the server: it is kept as it is'
        : o.kind === 'updated'
          ? `the server's transcript is in place; the one it replaced is kept as ${o.kept ?? 'a copy'}`
          : o.kind === 'created'
            ? "the server's transcript is in place"
            : 'the transcript is the same as here';
  io.out(`Back: ${r.id}: ${what}.\n`);
  if (r.writtenHereAfterHandoff) io.out('This copy was written after it was sent: two machines wrote the session.\n');
  if (r.branch !== null) {
    io.out(`The server's work is on the branch ${r.branch}; your checkout is untouched.\n`);
    io.out(`  see it:  git log --oneline ${r.from === '' ? 'HEAD' : r.from}..${r.branch}\n`);
    io.out(`  take it: git stash push -u && git switch ${r.branch}   (the stashed changes are in its first commits)\n`);
  }
  if (r.serverNote !== undefined) io.err(`${r.serverNote}\n`);
  return 0;
}

/** Opens the tunnel and answers the server until Ctrl-C. */
export async function connect(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--to': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const host = flags.options.get('--to');
  if (flags.positional.length > 0 || typeof host !== 'string' || !isHost(host)) return (io.err('say where to: cchand connect --to <ssh host>\n'), 2);
  const paths = laptopPaths(io);
  const socket = path.join(paths.stateDir, LOCAL_SOCKET);
  const server = await serveClient({ socket, ctx: { ...paths, home: io.home, nowMs: Date.now, host, cli: io.cli } });
  const stopped = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  io.out(`The server can now ask this laptop for its sessions, and only that; every request is logged in ${path.join(paths.stateDir, 'client.log')}. Ctrl-C closes it.\n`);
  await runTunnel({ remote: sshRemote(host), localSocket: socket, say: (line) => io.out(`${line}\n`), stopped });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return 0;
}

const realPause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const answer = (io: Io, value: object, ok: boolean): number => (io.out(`${JSON.stringify(value)}\n`), ok ? 0 : 1);

export async function acceptCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, {});
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const r = await accept({ home: io.home, id, cli: io.cli, runner: localRunner });
  if (!r.ok) return answer(io, r, false);
  const trust = await acceptTrust({ runner: localRunner, id, worktree: serverPaths(io.home).workOf(id), pause: realPause });
  return answer(io, { ...r, trust }, true);
}

export async function releaseCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--done': 'flag' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const r = flags.options.has('--done') ? await releaseDone({ home: io.home, id }) : await release({ home: io.home, id, runner: localRunner, nowMs: Date.now() });
  return answer(io, r, r.ok);
}

export const DEFAULT_PORT = 7433;

/**
 * Where the UI may listen: loopback, or a Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48). Never a wildcard
 * or a public address: the page drives sessions and their code.
 */
export function isPrivateListen(address: string): boolean {
  if (address === '127.0.0.1' || address === '::1' || address === 'localhost') return true;
  const v4 = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4 !== null) return v4.slice(1).every((n) => Number(n) <= 255) && Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
  return /^fd7a:115c:a1e0:[0-9a-f:]*$/i.test(address);
}

const stateOf = (io: Io): string => path.join(io.home, '.cchand');

const codeLine = (code: string): string => `Pairing code: ${code} (one browser, within ${PAIRING_TTL_MS / 60_000} minutes)\n`;

/** Runs the web UI until Ctrl-C, and prints a pairing code for the first browser. */
export async function serve(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--listen': 'value', '--port': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const listen = flags.options.get('--listen') ?? '127.0.0.1';
  const portText = flags.options.get('--port') ?? String(DEFAULT_PORT);
  const port = typeof portText === 'string' && /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
  if (flags.positional.length > 0 || typeof listen !== 'string' || !isPrivateListen(listen)) return (io.err('--listen takes 127.0.0.1, ::1 or a Tailscale address; the UI never listens publicly\n'), 2);
  if (!(port >= 1 && port <= 65535)) return (io.err('--port takes a number from 1 to 65535\n'), 2);
  const stateDir = stateOf(io);
  const routes = webRoutes({ home: io.home, runner: localRunner, claudeRunner: claudeRunnerFor(io.home), laptopSocket: laptopSocket(stateDir), cli: io.cli, nowMs: Date.now, log: (line) => io.err(`${line}\n`), pause: realPause });
  const server = await serveWeb({ stateDir, listen, port, routes, nowMs: Date.now });
  const shown = listen.includes(':') ? `[${listen}]` : listen;
  io.out(`cchand UI: http://${shown}:${port}\n`);
  if (listen === '127.0.0.1' || listen === '::1' || listen === 'localhost') io.out(`  from the laptop: ssh -N -L ${port}:${listen === '::1' ? '[::1]' : '127.0.0.1'}:${port} <this host>, then http://localhost:${port}\n`);
  io.out(codeLine(await createPairing({ stateDir, nowMs: Date.now() })));
  io.out('A new code: cchand pair. Ctrl-C stops the UI.\n');
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return 0;
}

/** A new pairing code for the running UI; the one before it stops working. */
export async function pair(args: readonly string[], io: Io): Promise<number> {
  if (args.length > 0) return (io.err('cchand pair takes no arguments\n'), 2);
  io.out(codeLine(await createPairing({ stateDir: stateOf(io), nowMs: Date.now() })));
  return 0;
}

export const realIo = (cli: { node: string; script: string }): Io => ({
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  cwd: process.cwd(),
  env: process.env,
  home: os.homedir(),
  cli,
});
