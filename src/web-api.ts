// The web UI's API calls, each a thin step over what the CLI already does.
import * as fs from 'node:fs';
import * as os from 'node:os';
import { cancelLogin, finishLogin, startLogin } from './claude-login.js';
import { exec, type Runner } from './exec.js';
import { parseLaptopId, type LaptopId } from './laptop-id.js';
import { laptopList } from './laptop-link.js';
import { knownLaptops, readOrigins, type KnownLaptop } from './laptops.js';
import { parkRunning, unpark } from './parked.js';
import { checkReadiness, type Readiness } from './readiness.js';
import { readMoved } from './parked-records.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { atMenu, menuOf } from './pane-menu.js';
import { choose, paneTail, stopTmux, typeReply } from './tmux.js';
import { findSession } from './sessions.js';
import { transcriptTail } from './transcript-tail.js';
import { serverChanges } from './server-changes.js';
import { BRING_BACK_STEPS, bringBackWork, SEND_STEPS, sendWork } from './web-flows.js';
import { Jobs } from './web-jobs.js';
import { serverPaths } from './server-paths.js';
import type { ApiReply, Routes } from './web.js';
import { listening } from './watch.js';
import { mergeSessions, parseLaptopSessions, serverSessions, type LaptopList, type LaptopSession } from './web-sessions.js';

export interface WebContext {
  /** The server user's home: cchand's folders are under it. */
  home: string;
  /** Runs tmux and git here. */
  runner: Runner;
  /** Runs `claude` with cchand's own Claude folder. */
  claudeRunner: Runner;
  /** node and cchand's script here, for the hooks of sessions that run here. */
  cli: { node: string; script: string };
  nowMs: () => number;
  /** Where an unexpected failure of a job is told. */
  log: (line: string) => void;
  /** Waits; tests pass one that returns at once. */
  pause: (ms: number) => Promise<void>;
}

/** How long a laptop has to list its sessions before the page shows it as away. */
const LIST_TIMEOUT_MS = 5_000;

/** `claude` asked about its version and login takes a second or two; the answer is kept this long. */
const READINESS_TTL_MS = 30_000;

/** Runs `claude` with the Claude folder cchand keeps on the server, never the machine's own `~/.claude`. */
export const claudeRunnerFor = (home: string): Runner => ({
  run: (command, args) => exec(command, args, { env: { ...process.env, CLAUDE_CONFIG_DIR: serverPaths(home).claude }, timeoutMs: 30_000 }),
});

/** The most sessions one `GET /api/moved` asks about. */
const MAX_MOVED_ASKED = 200;

export function webRoutes(ctx: WebContext): Routes {
  let readiness: { at: number; value: Readiness } | null = null;
  const ready = async (): Promise<Readiness> => {
    const now = ctx.nowMs();
    if (readiness === null || now - readiness.at >= READINESS_TTL_MS) readiness = { at: now, value: await checkReadiness({ runner: ctx.claudeRunner, nowMs: now }) };
    return readiness.value;
  };

  const jobs = new Jobs({ nowMs: ctx.nowMs, log: ctx.log });
  /** Each laptop's sessions as it last listed them: while it is away, the page still shows them, marked as from then. */
  const lastListed = new Map<LaptopId, { sessions: LaptopSession[]; at: number }>();
  const flow = { home: ctx.home, runner: ctx.runner, cli: ctx.cli, ready, nowMs: ctx.nowMs, pause: ctx.pause };

  /** Every known laptop asked at once, each for at most 5 s: one away does not hold the others up. */
  const listLaptops = async () => {
    const laptops = await knownLaptops({ home: ctx.home });
    return Promise.all(
      laptops.map(async (laptop) => {
        const listed = await laptopList({ socket: serverPaths(ctx.home).laptopSocket(laptop.id), timeoutMs: LIST_TIMEOUT_MS });
        if (listed.ok) lastListed.set(laptop.id, { sessions: parseLaptopSessions(listed.sessions), at: ctx.nowMs() });
        const cached = lastListed.get(laptop.id);
        const state = listed.ok ? { connected: true } : { connected: false, reason: listed.reason, ...(cached === undefined ? {} : { cachedAt: new Date(cached.at).toISOString() }) };
        return { shown: { id: laptop.id, name: laptop.name, ...state }, list: cached === undefined ? null : { laptop: { id: laptop.id, name: laptop.name }, sessions: cached.sessions } };
      }),
    );
  };

  /** A session that runs here (it has a worktree): the only ones whose pane the page may see or type into. */
  const hereId = async (value: unknown): Promise<SessionId | null> => {
    const id = parseSessionId(value);
    if (id === null) return null;
    return fs.promises.access(serverPaths(ctx.home).workOf(id)).then(
      () => id,
      () => null,
    );
  };
  const notHere = { status: 404, body: { ok: false, reason: 'not_here', message: 'no such session on the server' } };
  const field = (body: unknown, key: string): unknown => (typeof body === 'object' && body !== null && key in body ? (body as Record<string, unknown>)[key] : null);
  /** A refusal of the session as it is now, told with its reason; a move of it already under way first. */
  const refusal = (r: { reason: string; message: string }): ApiReply => ({ status: r.reason === 'not_parked' || r.reason === 'not_here' ? 404 : 409, body: { ok: false, reason: r.reason, message: r.message } });

  /** Starts a send or a bring-back of the session the body names; one job per session at a time. */
  const move = async ({ kind, body }: { kind: 'send' | 'bring-back'; body: unknown }): Promise<ApiReply> => {
    const id = typeof body === 'object' && body !== null && 'id' in body ? parseSessionId(body.id) : null;
    if (id === null) return { status: 400, body: { ok: false, reason: 'bad_request', message: 'name the session by its id' } };
    const laptop = typeof body === 'object' && body !== null && 'laptop' in body ? parseLaptopId(body.laptop) : null;
    if (kind === 'send' && laptop === null) return { status: 400, body: { ok: false, reason: 'bad_request', message: 'name the laptop to send from by its id' } };
    const running = jobs.runningFor(id);
    if (running !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'this session is being moved already', job: running } };
    const { job } = kind === 'send' && laptop !== null ? jobs.start({ kind, session: id, steps: SEND_STEPS, work: sendWork({ ctx: flow, id, laptop }) }) : jobs.start({ kind: 'bring-back', session: id, steps: BRING_BACK_STEPS, work: bringBackWork({ ctx: flow, id }) });
    return { status: 202, body: { ok: true, job } };
  };

  return {
    'GET /api/me': async ({ device, via }) => ({ status: 200, body: { ok: true, via, device: { id: device.id, name: device.name, pairedAt: device.pairedAt } } }),

    'GET /api/status': async ({ via }) => {
      // Whether each tunnel is up, without asking the laptops anything: their logs stay quiet.
      const up = async (l: KnownLaptop) => ({ id: l.id, name: l.name, seenAt: l.seenAt, connected: await listening(serverPaths(ctx.home).laptopSocket(l.id)) });
      const [claude, laptops] = await Promise.all([ready(), knownLaptops({ home: ctx.home }).then((all) => Promise.all(all.map(up)))]);
      // Whose sign-in it is goes to the owner's own laptop only, not through the tunnel.
      const login = via === 'owner' || claude.login.state !== 'signed-in' ? claude.login : { state: claude.login.state, expiresAt: claude.login.expiresAt };
      return { status: 200, body: { ok: true, claude: { ...claude, login }, laptops, upSince: new Date(ctx.nowMs() - os.uptime() * 1000).toISOString() } };
    },

    'GET /api/sessions': async () => {
      const [laptops, server] = await Promise.all([listLaptops(), serverSessions({ home: ctx.home, runner: ctx.runner, nowMs: ctx.nowMs() })]);
      const origins = await readOrigins({ home: ctx.home, ids: server.map((s) => s.id) });
      const lists = laptops.flatMap((l): LaptopList[] => (l.list === null ? [] : [l.list]));
      return { status: 200, body: { ok: true, laptops: laptops.map((l) => l.shown), sessions: mergeSessions({ laptops: lists, server, origins }) } };
    },

    'POST /api/send': async ({ body }) => move({ kind: 'send', body }),

    'POST /api/bring-back': async ({ body }) => move({ kind: 'bring-back', body }),

    /** Move to laptop: claude here stops and the session waits for that laptop, which takes it with `cchand take`. */
    'POST /api/park': async ({ body }) => {
      const id = await hereId(field(body, 'id'));
      if (id === null) return notHere;
      const laptopId = parseLaptopId(field(body, 'laptop'));
      const forLaptop = laptopId === null ? undefined : (await knownLaptops({ home: ctx.home })).find((l) => l.id === laptopId);
      if (forLaptop === undefined) return { status: 400, body: { ok: false, reason: 'unknown_laptop', message: 'no laptop with this id has connected to this server' } };
      if (jobs.runningFor(id) !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'the session is being moved right now' } };
      const r = await parkRunning({ home: ctx.home, id, runner: ctx.runner, nowMs: ctx.nowMs(), forLaptop: { id: forLaptop.id, name: forLaptop.name } });
      return r.ok ? { status: 200, body: { ok: true, for: r.parked.for } } : refusal(r);
    },

    /** Run here again: a session that waits for a laptop runs on the server instead. */
    'POST /api/unpark': async ({ body }) => {
      const id = parseSessionId(field(body, 'id'));
      if (id === null) return notHere;
      if (jobs.runningFor(id) !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'the session is being moved right now' } };
      const r = await unpark({ home: ctx.home, id, runner: ctx.runner, cli: ctx.cli, nowMs: ctx.nowMs(), pause: ctx.pause });
      return r.ok ? { status: 200, body: { ok: true } } : refusal(r);
    },

    'POST /api/claude/login': async () => {
      const r = await startLogin({ runner: ctx.runner, claudeDir: serverPaths(ctx.home).claude, pause: ctx.pause });
      return r.ok ? { status: 200, body: { ok: true, url: r.url } } : { status: 502, body: r };
    },

    'POST /api/claude/login/code': async ({ body }) => {
      const code = typeof body === 'object' && body !== null && 'code' in body && typeof body.code === 'string' ? body.code : '';
      const r = await finishLogin({ runner: ctx.runner, pause: ctx.pause, code });
      if (!r.ok) return { status: r.reason === 'bad_code' ? 400 : 409, body: r };
      readiness = null;
      const claude = await ready();
      if (claude.login.state === 'signed-in') return { status: 200, body: { ok: true, claude } };
      return { status: 409, body: { ok: false, reason: 'not_signed_in', message: r.ended ? 'Claude did not take the code: start again for a new link' : 'Claude did not finish signing in within 30 seconds: start again', claude } };
    },

    'POST /api/claude/login/cancel': async () => {
      await cancelLogin({ runner: ctx.runner });
      return { status: 200, body: { ok: true } };
    },

    'GET /api/transcript': async ({ query }) => {
      const id = await hereId(query.get('id'));
      if (id === null) return notHere;
      const session = await findSession({ claudeDir: serverPaths(ctx.home).claude, id });
      if (session === null) return notHere;
      return { status: 200, body: { ok: true, said: await transcriptTail({ file: session.file, steps: query.get('steps') === '1' }) } };
    },

    'GET /api/changes': async ({ query }) => {
      const id = await hereId(query.get('id'));
      if (id === null) return notHere;
      // null: no record of the commit it arrived at, so nothing to compare with.
      return { status: 200, body: { ok: true, changes: await serverChanges({ home: ctx.home, id }) } };
    },

    'POST /api/stop': async ({ body }) => {
      const id = await hereId(typeof body === 'object' && body !== null && 'id' in body ? body.id : null);
      if (id === null) return notHere;
      if (jobs.runningFor(id) !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'the session is being moved right now' } };
      await stopTmux({ runner: ctx.runner, id });
      ctx.log(`cchand serve: stopped claude of session ${id} from the page`);
      return { status: 200, body: { ok: true } };
    },

    'GET /api/pane': async ({ query }) => {
      const id = await hereId(query.get('id'));
      if (id === null) return notHere;
      const tail = await paneTail({ runner: ctx.runner, id });
      return { status: 200, body: { ok: true, running: tail !== null, tail: tail ?? '', menu: tail === null ? null : menuOf(tail), atMenu: tail !== null && atMenu(tail) } };
    },

    'POST /api/reply': async ({ body }) => {
      const rec = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      const id = await hereId(rec['id']);
      if (id === null) return notHere;
      const r = await typeReply({ runner: ctx.runner, id, text: typeof rec['text'] === 'string' ? rec['text'] : '' });
      return r.ok ? { status: 200, body: { ok: true } } : { status: r.reason === 'bad_text' ? 400 : 409, body: r };
    },

    /** Picks an option of the menu Claude waits at. */
    'POST /api/choose': async ({ body }) => {
      const id = await hereId(field(body, 'id'));
      if (id === null) return notHere;
      const [n, label] = [field(body, 'n'), field(body, 'label')];
      if (typeof n !== 'number' || typeof label !== 'string') return { status: 400, body: { ok: false, reason: 'bad_request', message: 'name the option by its number and label' } };
      const r = await choose({ runner: ctx.runner, id, n, label });
      return r.ok ? { status: 200, body: { ok: true } } : { status: 409, body: r };
    },

    'GET /api/job': async ({ query }) => {
      const job = jobs.get(query.get('id') ?? '');
      return job === undefined ? { status: 404, body: { ok: false, reason: 'no_job', message: 'no such job (the server may have restarted)' } } : { status: 200, body: { ok: true, job } };
    },

    'GET /api/jobs': async () => ({ status: 200, body: { ok: true, jobs: jobs.list() } }),

    /** Which of these sessions another laptop took, and when: a laptop asks of the ones it sent here. */
    'GET /api/moved': async ({ query }) => {
      const ids = (query.get('ids') ?? '').split(',').slice(0, MAX_MOVED_ASKED).flatMap((v) => parseSessionId(v) ?? []);
      const moved = await Promise.all(ids.map(async (id) => ({ id, moved: await readMoved({ home: ctx.home, id }) })));
      return { status: 200, body: { ok: true, moved: moved.flatMap(({ id, moved: m }) => (m === null ? [] : [{ id, to: m.to, at: m.at }])) } };
    },
  };
}
