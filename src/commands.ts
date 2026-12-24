// The handoff commands as a user types them: arguments in, a short report out. `accept` and `release` run on the
// server for the laptop's `push` and `pull`, and answer with one JSON line the laptop reads.
import * as os from 'node:os';
import * as path from 'node:path';
import { pruneTrash } from './session-trash.js';
import { connectFiles, runTunnel, serveClient } from './connect.js';
import { localRunner } from './exec.js';
import { handoffsIn, isHost, readHandoff } from './handoff.js';
import { laptopNamed, pullSession, pushSession, serverLaptops, type Failure } from './laptop.js';
import { takeSession } from './take.js';
import { ensureLaptop, MAX_NAME, parseLaptopId, parseLaptopName, renameLaptop, type Laptop } from './laptop-id.js';
import { connectedLaptops, helloLaptop, knownLaptops, recordOrigin } from './laptops.js';
import { takeLock } from './lock.js';
import { bundleFor, parkArrived, parkRunning, taken, unpark } from './parked.js';
import { parkedIds, pruneMoves, readParked } from './parked-records.js';
import { OWNER_API, prepareOwner, publishOwner, withdrawOwner } from './owner.js';
import { cchandVersion } from './version.js';
import { ensureServe, serveLog, UI_SESSION } from './serve-ensure.js';
import { cchandCommand } from './hook.js';
import { serveEmbed } from './embed.js';
import { embedApi, proxyToServers } from './embed-api.js';
import { HostLink, Links } from './host-link.js';
import { knownServers } from './servers.js';
import { shellQuote, sshRemote } from './remote.js';
import { accept, release, releaseDone } from './server.js';
import { projectHere, recordMove } from './moves.js';
import { serverPaths } from './server-paths.js';
import { acceptTrust } from './tmux.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { claudeDir } from './sessions.js';
import { serveWeb, TUNNEL_LISTEN, type WebServers } from './web.js';
import { TunnelControl, tunnelRoutes } from './web-tunnel.js';
import { BotControl, telegramRoutes } from './web-telegram.js';
import { MiniAppSessions } from './web-miniapp.js';
import { laptopNotices, loginNotice, Notifier, type Notice } from './notify.js';
import { listening, Watch } from './watch.js';
import { checkReadiness } from './readiness.js';
import { findOnPath } from './tunnel.js';
import { readServeSettings, type NoticeKind } from './serve-settings.js';
import { claudeRunnerFor, webRoutes } from './web-api.js';
import { createPairing, PAIRING_TTL_MS } from './web-auth.js';
import { Jobs } from './web-jobs.js';
import { PhoneLinks, PLUGIN_HOLDER } from './phone-links.js';
import { botStatus, clearBotToken, setBotToken } from './telegram-token.js';

export interface Io {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cli: { node: string; script: string };
  /** One line the user types without it showing (from a terminal), or the first line of piped input; null on Ctrl-C. */
  readSecret: (prompt: string) => Promise<string | null>;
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
  const flags = parseFlags(args, { '--to': 'value', '--for': 'value', '--fork': 'flag' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: false });
  const host = flags.options.get('--to');
  const named = flags.options.get('--for');
  if (id === 'bad') return 2;
  if (typeof host !== 'string' || !isHost(host)) return (io.err('say where to: --to <ssh host>\n'), 2);
  if (named === true) return (io.err('--for names a laptop: its name or id\n'), 2);
  const paths = laptopPaths(io);
  const laptop = await ensureLaptop({ stateDir: paths.stateDir, hostname: os.hostname() });
  const remote = sshRemote(host);
  let forLaptop: Laptop | null = null;
  if (named !== undefined) {
    const listed = await serverLaptops(remote);
    if (!listed.ok) return reportFailure(io, listed);
    const found = laptopNamed({ laptops: listed.laptops, named });
    if (!found.ok) return reportFailure(io, found);
    forLaptop = found.laptop;
  }
  const r = await pushSession({ ...paths, home: io.home, remote, cli: io.cli, nowMs: Date.now(), id, cwd: io.cwd, laptop, forLaptop, fork: flags.options.has('--fork') });
  if (!r.ok) return reportFailure(io, r);
  const what = r.forkOf === undefined ? r.id : `a copy of ${r.forkOf} as ${r.id}`;
  io.out(`Sent ${what} to ${host}${r.wholeHistory ? ' (with the whole history of the repository)' : ''}.\n`);
  io.out(r.attach === null ? `It waits there for ${forLaptop?.name ?? 'the laptop'}: there, cchand take ${r.id} --from ${host}\n` : `Join it: ${printable(r.attach)}\n`);
  if (r.hooksWithLocalPaths.length > 0) io.out(`These hooks name paths of this machine and will not find them there: ${r.hooksWithLocalPaths.join(', ')}\n`);
  for (const s of r.settingsSkipped) io.out(`Not sent: ${s}\n`);
  return 0;
}

/** `cchand take <id> --from <host> [--into <checkout>] [--anyway]`: this laptop takes a session that waits on the server. */
export async function take(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--from': 'value', '--into': 'value', '--anyway': 'flag' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const host = flags.options.get('--from');
  const into = flags.options.get('--into');
  if (typeof host !== 'string' || !isHost(host)) return (io.err('say where from: --from <ssh host>\n'), 2);
  if (into === true) return (io.err('--into names a checkout of the repository\n'), 2);
  const paths = laptopPaths(io);
  const laptop = await ensureLaptop({ stateDir: paths.stateDir, hostname: os.hostname() });
  const r = await takeSession({ ...paths, remote: sshRemote(host), id, laptop, into: into ?? null, anyway: flags.options.has('--anyway') });
  if (!r.ok) {
    const code = reportFailure(io, r);
    for (const c of r.candidates ?? []) io.err(`  ${c}\n`);
    return code;
  }
  const o = r.outcome;
  io.out(o.kind === 'forked' ? `Taken: ${r.id}. A copy of it was here already and went on: the one taken is session ${o.fork.id}.\n` : `Taken: ${r.id}.\n`);
  io.out(`Go on with it: cd ${printable([r.cwd])} && claude --resume ${o.kind === 'forked' ? o.fork.id : r.id}\n`);
  if (r.branch !== null) {
    io.out(`Its work is on the branch ${r.branch} of ${r.checkout}; your checkout is untouched.\n`);
    io.out(`  take it: git stash push -u && git switch ${r.branch}\n`);
  }
  if (r.serverNote !== undefined) io.err(`${r.serverNote}\n`);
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
  const flags = parseFlags(args, { '--to': 'value', '--name': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const host = flags.options.get('--to');
  const name = flags.options.get('--name');
  if (flags.positional.length > 0 || typeof host !== 'string' || !isHost(host)) return (io.err('say where to: cchand connect --to <ssh host> [--name <this laptop\'s name>]\n'), 2);
  if (name !== undefined && parseLaptopName(name) === null) return (io.err(`a laptop's name is 1 to ${MAX_NAME} characters, without control characters\n`), 2);
  const paths = laptopPaths(io);
  const laptop = typeof name === 'string' ? await renameLaptop({ stateDir: paths.stateDir, hostname: os.hostname(), name }) : await ensureLaptop({ stateDir: paths.stateDir, hostname: os.hostname() });
  const files = connectFiles({ stateDir: paths.stateDir, host });
  const lock = await takeLock({ file: files.lock, holder: 'connect' });
  if (!lock.ok) {
    const by = lock.holder === PLUGIN_HOLDER ? 'Claudestrator keeps this laptop reachable from the phone through' : 'cchand connect already runs to';
    return (io.err(`${by} ${host} (pid ${lock.pid})\n`), 1);
  }
  try {
    const server = await serveClient({ socket: files.socket, ctx: { ...paths, home: io.home, nowMs: Date.now, host, cli: io.cli } });
    const stopped = new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    io.out(`The server can now ask this laptop (${laptop.name}) for its sessions, and only that; every request is logged in ${path.join(paths.stateDir, 'client.log')}. Ctrl-C closes it.\n`);
    await runTunnel({ remote: sshRemote(host), laptop, localSocket: files.socket, say: (line) => io.out(`${line}\n`), stopped });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return 0;
  } finally {
    await lock.release();
  }
}

const realPause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const answer = (io: Io, value: object, ok: boolean): number => (io.out(`${JSON.stringify(value)}\n`), ok ? 0 : 1);

/** `--from <laptop id> --name <its name>`: both or neither (a laptop's cchand from before laptops had ids). */
function laptopFlags(flags: Flags): { laptop: Laptop | null } | 'bad' {
  const from = flags.options.get('--from');
  const name = flags.options.get('--name');
  if (from === undefined && name === undefined) return { laptop: null };
  const id = parseLaptopId(from);
  const checked = parseLaptopName(name);
  return id === null || checked === null ? 'bad' : { laptop: { id, name: checked } };
}

export async function acceptCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--from': 'value', '--name': 'value' });
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const from = laptopFlags(flags);
  if (from === 'bad') return answer(io, { ok: false, reason: 'bad_laptop', message: `the laptop is named by its id and a name of 1 to ${MAX_NAME} characters` }, false);
  const r = await accept({ home: io.home, id, cli: io.cli, runner: localRunner });
  if (!r.ok) return answer(io, r, false);
  if (from.laptop !== null) await recordOrigin({ home: io.home, id, laptop: from.laptop, nowMs: Date.now() });
  const trust = await acceptTrust({ runner: localRunner, id, worktree: serverPaths(io.home).workOf(id), repo: r.repo, pause: realPause });
  await recordMove({ home: io.home, id, kind: 'handed', nowMs: Date.now(), project: await projectHere({ home: io.home, id }) });
  return answer(io, { ...r, trust }, true);
}

/** A laptop that ever connected here, by its id; the answer to give when the id names none. */
async function knownLaptop({ io, value }: { io: Io; value: string | true | undefined }): Promise<Laptop | number> {
  const id = parseLaptopId(value);
  const known = id === null ? undefined : (await knownLaptops({ home: io.home })).find((l) => l.id === id);
  if (known === undefined) return answer(io, { ok: false, reason: 'unknown_laptop', message: 'no laptop with this id has connected to this server' }, false);
  return { id: known.id, name: known.name };
}

export async function releaseCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--done': 'flag', '--for': 'value' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  if (flags.options.has('--for')) {
    const forLaptop = await knownLaptop({ io, value: flags.options.get('--for') });
    if (typeof forLaptop === 'number') return forLaptop;
    const r = await parkRunning({ home: io.home, id, runner: localRunner, nowMs: Date.now(), forLaptop });
    return answer(io, r, r.ok);
  }
  if (!flags.options.has('--done')) {
    const r = await release({ home: io.home, id, runner: localRunner, nowMs: Date.now() });
    return answer(io, r, r.ok);
  }
  // Read before the checkout goes: it names the repository.
  const project = await projectHere({ home: io.home, id });
  const r = await releaseDone({ home: io.home, id });
  if (r.ok) await recordMove({ home: io.home, id, kind: 'returned', nowMs: Date.now(), project });
  return answer(io, r, r.ok);
}

/** `cchand park <id> --for <laptop id> [--from <laptop id> --name <its name>]`: what a laptop uploaded waits for another. */
export async function parkCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--for': 'value', '--from': 'value', '--name': 'value' });
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const from = laptopFlags(flags);
  if (from === 'bad') return answer(io, { ok: false, reason: 'bad_laptop', message: `the laptop is named by its id and a name of 1 to ${MAX_NAME} characters` }, false);
  const forLaptop = await knownLaptop({ io, value: flags.options.get('--for') });
  if (typeof forLaptop === 'number') return forLaptop;
  const r = await parkArrived({ home: io.home, id, nowMs: Date.now(), forLaptop, from: from.laptop });
  return answer(io, r, r.ok);
}

/** `cchand unpark <id>`: a session that waits for a laptop runs here (again). */
export async function unparkCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, {});
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const r = await unpark({ home: io.home, id, runner: localRunner, cli: io.cli, nowMs: Date.now(), pause: realPause });
  return answer(io, r, r.ok);
}

/** `cchand bundle <id> --have <commit>…`: packs a waiting session for the laptop that takes it. */
export async function bundleCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--have': 'flag' });
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const [word, ...have] = flags.positional;
  const id = parseSessionId(word);
  if (id === null) return answer(io, { ok: false, reason: 'bad_request', message: 'cchand bundle <session id> --have <commit>…' }, false);
  const r = await bundleFor({ home: io.home, id, have });
  return answer(io, r, r.ok);
}

/**
 * `cchand taken <id> --by <laptop id> --name <its name>`: the laptop has the session; the server lets it go and
 * remembers where. The laptop need not have connected here: `take` runs over ssh alone.
 */
export async function takenCommand(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--by': 'value', '--name': 'value' });
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const id = sessionArg(flags, io, { required: true });
  if (id === 'bad' || id === null) return 2;
  const byId = parseLaptopId(flags.options.get('--by'));
  const name = parseLaptopName(flags.options.get('--name'));
  if (byId === null || name === null) return answer(io, { ok: false, reason: 'bad_laptop', message: `the laptop is named by its id and a name of 1 to ${MAX_NAME} characters` }, false);
  const r = await taken({ home: io.home, id, by: { id: byId, name }, nowMs: Date.now() });
  return answer(io, r, r.ok);
}

/** `cchand parked`: the sessions that wait here for a laptop, for one to take. */
export async function parkedCommand(args: readonly string[], io: Io): Promise<number> {
  if (args.length > 0) return answer(io, { ok: false, reason: 'bad_request', message: 'cchand parked takes no arguments' }, false);
  const ids = await parkedIds({ home: io.home });
  const all = await Promise.all(ids.map(async (id) => ({ id, parked: await readParked({ home: io.home, id }) })));
  return answer(io, { ok: true, parked: all.flatMap(({ id, parked }) => (parked === null ? [] : [{ id, ...parked }])) }, true);
}

/**
 * `cchand laptop hello --id <id> --name <name>`: a laptop's `connect` says who it is before it opens its tunnel.
 * `cchand laptop list`: the laptops that ever connected here, for `push --for` to name one.
 */
export async function laptopCommand(args: readonly string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'list' && rest.length === 0) return answer(io, { ok: true, laptops: await knownLaptops({ home: io.home }) }, true);
  if (sub !== 'hello') return answer(io, { ok: false, reason: 'bad_request', message: 'cchand laptop hello --id <laptop id> --name <name> | cchand laptop list' }, false);
  const flags = parseFlags(rest, { '--id': 'value', '--name': 'value' });
  if (typeof flags === 'string') return answer(io, { ok: false, reason: 'bad_request', message: flags }, false);
  const id = parseLaptopId(flags.options.get('--id'));
  const name = parseLaptopName(flags.options.get('--name'));
  if (flags.positional.length > 0 || id === null || name === null) return answer(io, { ok: false, reason: 'bad_laptop', message: `the laptop is named by its id and a name of 1 to ${MAX_NAME} characters` }, false);
  const { socket } = await helloLaptop({ home: io.home, laptop: { id, name }, nowMs: Date.now() });
  return answer(io, { ok: true, socket }, true);
}

export const DEFAULT_PORT = 7433;
const DAY_MS = 24 * 60 * 60_000;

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
  const flags = parseFlags(args, { '--listen': 'value', '--port': 'value', '--ensure': 'flag', '--print': 'flag', '--embed': 'flag' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  if (flags.options.has('--embed')) return flags.options.size === 1 && flags.positional.length === 0 ? embed(io) : (io.err('--embed takes no other option\n'), 2);
  if (flags.options.has('--print') && !flags.options.has('--ensure')) return (io.err('--print goes with --ensure\n'), 2);
  const listen = flags.options.get('--listen') ?? '127.0.0.1';
  const portText = flags.options.get('--port') ?? String(DEFAULT_PORT);
  const port = typeof portText === 'string' && /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
  if (flags.positional.length > 0 || typeof listen !== 'string' || !isPrivateListen(listen)) return (io.err('--listen takes 127.0.0.1, ::1 or a Tailscale address; the UI never listens publicly\n'), 2);
  if (!(port >= 1 && port <= 65535)) return (io.err('--port takes a number from 1 to 65535\n'), 2);
  const stateDir = stateOf(io);
  if (flags.options.has('--ensure')) {
    const passed = [...(flags.options.has('--listen') ? ['--listen', listen] : []), ...(flags.options.has('--port') ? ['--port', String(port)] : [])];
    const command = `${cchandCommand(io.cli)} serve ${passed.map(shellQuote).join(' ')} >> ${shellQuote(serveLog(stateDir))} 2>&1`;
    const r = await ensureServe({ stateDir, runner: localRunner, command, nowMs: Date.now, pause: realPause });
    if (!r.ok) return answer(io, r, false);
    if (flags.options.has('--print')) return (io.out(`${JSON.stringify({ ...r.owner, started: r.started })}\n`), 0);
    return (io.out(`cchand serve ${r.started ? 'started' : 'runs'} (pid ${r.owner.pid}), in tmux: tmux attach -t ${UI_SESSION}\n`), 0);
  }
  // Listened for from the start: a stop that comes while it starts still takes owner.json away.
  const stopped = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  const routes = webRoutes({ home: io.home, runner: localRunner, claudeRunner: claudeRunnerFor(io.home), cli: io.cli, nowMs: Date.now, log: (line) => io.err(`${line}\n`), pause: realPause });
  const shown = listen.includes(':') ? `[${listen}]` : listen;
  const log = (line: string): void => io.err(`${line}\n`);
  const bot = new BotControl({ stateDir, nowMs: Date.now, log });
  let servers: WebServers | undefined;
  const tunnel = new TunnelControl({
    target: () => {
      const a = servers?.tunnel.address();
      if (a === null || a === undefined || typeof a === 'string') throw new Error('the tunnel\'s listener is not open');
      return `${TUNNEL_LISTEN}:${a.port}`;
    },
    find: (command) => findOnPath({ command }),
    log,
    onUrl: (url) => {
      log(url === null ? 'cchand serve: the tunnel has no address now' : `cchand serve: the tunnel's address is ${url}`);
      bot.setApp(url);
    },
  });
  const owner = await prepareOwner({ stateDir });
  if (!owner.ok) return (io.err(`${owner.message}\n`), 1);
  const ownerAt = { socket: owner.socket, token: owner.token };
  servers = await serveWeb({ stateDir, listen, port, routes: { ...routes, ...telegramRoutes({ stateDir, control: bot, nowMs: Date.now }), ...tunnelRoutes({ stateDir, control: tunnel }) }, nowMs: Date.now, publicHost: () => tunnel.publicHost(), miniApp: new MiniAppSessions({ stateDir, nowMs: Date.now, log }), owner: ownerAt });
  await publishOwner({ stateDir, owner: { ...ownerAt, api: OWNER_API, version: await cchandVersion(), pid: process.pid } });
  tunnel.apply(await readServeSettings(stateDir));
  await bot.restart();
  const enabled = async (kind: NoticeKind): Promise<boolean> => (await readServeSettings(stateDir)).notify[kind];
  const tell = async (notice: Notice | null): Promise<void> => {
    if (notice !== null && (await enabled(notice.kind))) await bot.notify(notice);
  };
  const notifier = new Notifier({ stateDir, projectOf: (id) => projectHere({ home: io.home, id }), enabled, send: (notice) => bot.notify(notice), log });
  await notifier.start();
  const watches = [
    new Watch({ probe: async () => (await checkReadiness({ runner: claudeRunnerFor(io.home), nowMs: Date.now() })).login.state, everyMs: 10 * 60_000, onChange: (c) => tell(loginNotice(c)), log }),
    new Watch({
      probe: () => connectedLaptops({ home: io.home }),
      everyMs: 30_000,
      settle: 2,
      onChange: async (c) => {
        for (const notice of laptopNotices({ ...c, laptops: await knownLaptops({ home: io.home }) })) await tell(notice);
      },
      log,
    }),
  ];
  for (const w of watches) w.start();
  const prune = (): void => void pruneMoves({ home: io.home, nowMs: Date.now() }).catch((e: unknown) => log(`cchand serve: forgetting old moves: ${e instanceof Error ? e.message : String(e)}`));
  prune();
  const pruning = setInterval(prune, DAY_MS);
  pruning.unref();
  io.out(`cchand UI: http://${shown}:${port}\n`);
  if (listen === '127.0.0.1' || listen === '::1' || listen === 'localhost') io.out(`  from the laptop: ssh -N -L ${port}:${listen === '::1' ? '[::1]' : '127.0.0.1'}:${port} <this host>, then http://localhost:${port}\n`);
  io.out(codeLine(await createPairing({ stateDir, nowMs: Date.now() })));
  io.out('A new code: cchand pair. Ctrl-C stops the UI.\n');
  await stopped;
  notifier.stop();
  for (const w of watches) w.stop();
  clearInterval(pruning);
  tunnel.dispose();
  bot.stop();
  await withdrawOwner({ stateDir });
  await servers.close();
  return 0;
}

/**
 * `cchand serve --embed`, on the laptop, for the Claudestrator plugin: prints `{"port","token"}` as one line and serves
 * the plugin's page until its stdin closes (the editor went) or it is told to stop.
 */
async function embed(io: Io): Promise<number> {
  // ssh cannot forward a Unix socket on Windows, and cchand talks to its servers through them.
  if (process.platform === 'win32') return (io.err('cchand needs macOS or Linux\n'), 1);
  const paths = laptopPaths(io);
  const { stateDir } = paths;
  let laptop = await ensureLaptop({ stateDir, hostname: os.hostname() });
  const log = (line: string): void => io.err(`${line}\n`);
  const pruned = await pruneTrash({ stateDir, nowMs: Date.now() }).catch((e: unknown) => (log(`cchand: the trash could not be emptied: ${e instanceof Error ? e.message : String(e)}`), 0));
  if (pruned > 0) log(`cchand: ${pruned} session(s) deleted more than 30 days ago are gone for good`);
  const links = new Links((host) => new HostLink({ host, stateDir, log }));
  const known = await knownServers({ stateDir });
  links.sync(known);
  const phone = new PhoneLinks({ ctx: { ...paths, home: io.home, nowMs: Date.now, cli: io.cli }, laptop: () => laptop, remoteOf: sshRemote, log });
  await phone.sync(known.filter((s) => s.reachableForPhone));
  const rename = async (name: string): Promise<Laptop> => (laptop = await renameLaptop({ stateDir, hostname: os.hostname(), name }));
  const jobs = new Jobs({ nowMs: Date.now, log });
  const { routes, news } = embedApi({ ...paths, home: io.home, me: () => laptop, rename, phone, version: await cchandVersion(), links, jobs, cli: io.cli, remoteOf: sshRemote, nowMs: Date.now });
  const server = await serveEmbed({ routes, news, fallback: proxyToServers({ links }), log });
  // Listened for before the line goes out: the editor may stop it as soon as it reads it.
  const stopped = new Promise<void>((resolve) => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
    process.stdin.resume();
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  io.out(`${JSON.stringify({ port: server.port, token: server.token })}\n`);
  await stopped;
  process.stdin.destroy();
  await Promise.all([server.close(), links.stopAll(), phone.stopAll()]);
  return 0;
}

/** A new pairing code for the running UI; the one before it stops working. */
export async function pair(args: readonly string[], io: Io): Promise<number> {
  if (args.length > 0) return (io.err('cchand pair takes no arguments\n'), 2);
  io.out(codeLine(await createPairing({ stateDir: stateOf(io), nowMs: Date.now() })));
  return 0;
}

/**
 * `cchand telegram` says whether a bot token is stored; `cchand telegram token` stores one, read without echo, never
 * from the command line (where `ps` and the shell's history would keep it); `--clear` removes it.
 */
export async function telegram(args: readonly string[], io: Io): Promise<number> {
  const flags = parseFlags(args, { '--clear': 'flag' });
  if (typeof flags === 'string') return (io.err(`${flags}\n`), 2);
  const stateDir = stateOf(io);
  const [sub, ...rest] = flags.positional;
  if (sub === undefined && !flags.options.has('--clear')) {
    const s = await botStatus(stateDir);
    io.out(s.set ? `Telegram bot: ${s.botId} (token stored)\n` : 'Telegram bot: no token stored. Add one: cchand telegram token\n');
    return 0;
  }
  if (sub !== 'token' || rest.length > 0) return (io.err('usage: cchand telegram [token [--clear]]   (the token is read from the terminal or stdin, never an argument)\n'), 2);
  if (flags.options.has('--clear')) {
    await clearBotToken(stateDir);
    io.out('Telegram bot token removed.\n');
    return 0;
  }
  const typed = await io.readSecret('Bot token from BotFather (not shown): ');
  if (typed === null) return (io.err('nothing stored\n'), 1);
  const r = await setBotToken({ stateDir, token: typed });
  if (!r.ok) return (io.err(`${r.message}\n`), 1);
  io.out(`Stored the token of bot ${r.botId}. A running cchand serve uses it once restarted.\n`);
  return 0;
}

/** Reads a line from a terminal with echo off, or the first line of piped input. */
async function readSecretLine(prompt: string): Promise<string | null> {
  const input = process.stdin;
  if (!input.isTTY) {
    let text = '';
    for await (const chunk of input) {
      text += String(chunk);
      if (text.includes('\n') || text.length > 4096) break;
    }
    return text.split('\n')[0] ?? '';
  }
  process.stderr.write(prompt);
  input.setRawMode(true);
  input.resume();
  try {
    return await new Promise<string | null>((resolve) => {
      let line = '';
      const onData = (data: Buffer): void => {
        for (const ch of data.toString('utf8')) {
          if (ch === '\u0003') return finish(null);
          if (ch === '\r' || ch === '\n') return finish(line);
          if (ch === '\u007f' || ch === '\b') line = line.slice(0, -1);
          else if (line.length < 4096) line += ch;
        }
      };
      const finish = (value: string | null): void => {
        input.off('data', onData);
        resolve(value);
      };
      input.on('data', onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stderr.write('\n');
  }
}

export const realIo = (cli: { node: string; script: string }): Io => ({
  out: (t) => process.stdout.write(t),
  err: (t) => process.stderr.write(t),
  cwd: process.cwd(),
  env: process.env,
  home: os.homedir(),
  cli,
  readSecret: readSecretLine,
});
