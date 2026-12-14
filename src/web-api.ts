// The web UI's API calls, each a thin step over what the CLI already does.
import * as fs from 'node:fs';
import { cancelLogin, finishLogin, startLogin } from './claude-login.js';
import { exec, type Runner } from './exec.js';
import { laptopList, type LinkFailure } from './laptop-link.js';
import { currentLaptop } from './laptops.js';
import { checkReadiness, type Readiness } from './readiness.js';
import { parseSessionId, type SessionId } from './session-id.js';
import { paneTail, stopTmux, typeReply } from './tmux.js';
import { findSession } from './sessions.js';
import { transcriptTail } from './transcript-tail.js';
import { serverChanges } from './server-changes.js';
import { BRING_BACK_STEPS, bringBackWork, SEND_STEPS, sendWork } from './web-flows.js';
import { Jobs } from './web-jobs.js';
import { serverPaths } from './server-paths.js';
import type { ApiReply, Routes } from './web.js';
import { mergeSessions, parseLaptopSessions, serverSessions, type LaptopSession } from './web-sessions.js';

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

/** `claude` asked about its version and login takes a second or two; the answer is kept this long. */
const READINESS_TTL_MS = 30_000;

/** Runs `claude` with the Claude folder cchand keeps on the server, never the machine's own `~/.claude`. */
export const claudeRunnerFor = (home: string): Runner => ({
  run: (command, args) => exec(command, args, { env: { ...process.env, CLAUDE_CONFIG_DIR: serverPaths(home).claude }, timeoutMs: 30_000 }),
});

export function webRoutes(ctx: WebContext): Routes {
  let readiness: { at: number; value: Readiness } | null = null;
  const ready = async (): Promise<Readiness> => {
    const now = ctx.nowMs();
    if (readiness === null || now - readiness.at >= READINESS_TTL_MS) readiness = { at: now, value: await checkReadiness({ runner: ctx.claudeRunner, nowMs: now }) };
    return readiness.value;
  };

  const jobs = new Jobs({ nowMs: ctx.nowMs, log: ctx.log });
  /** The laptop's sessions as it last listed them: while it is away, the page still shows them, marked as from then. */
  let lastLaptop: { sessions: LaptopSession[]; at: number } | null = null;
  const flow = { home: ctx.home, runner: ctx.runner, cli: ctx.cli, ready, nowMs: ctx.nowMs, pause: ctx.pause };

  /** The sessions of the laptop connected last; no laptop yet is the same as one not connected. */
  const listLaptop = async (timeoutMs?: number): Promise<{ ok: true; sessions: unknown[] } | LinkFailure> => {
    const laptop = await currentLaptop({ home: ctx.home });
    if (laptop === null) return { ok: false, reason: 'not_connected', message: 'no laptop has connected' };
    return laptopList({ socket: serverPaths(ctx.home).laptopSocket(laptop.id), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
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

  /** Starts a send or a bring-back of the session the body names; one job per session at a time. */
  const move = async ({ kind, body }: { kind: 'send' | 'bring-back'; body: unknown }): Promise<ApiReply> => {
    const id = typeof body === 'object' && body !== null && 'id' in body ? parseSessionId(body.id) : null;
    if (id === null) return { status: 400, body: { ok: false, reason: 'bad_request', message: 'name the session by its id' } };
    const running = jobs.runningFor(id);
    if (running !== undefined) return { status: 409, body: { ok: false, reason: 'busy', message: 'this session is being moved already', job: running } };
    const { job } = kind === 'send' ? jobs.start({ kind, session: id, steps: SEND_STEPS, work: sendWork({ ctx: flow, id }) }) : jobs.start({ kind, session: id, steps: BRING_BACK_STEPS, work: bringBackWork({ ctx: flow, id }) });
    return { status: 202, body: { ok: true, job } };
  };

  return {
    'GET /api/me': async ({ device, via }) => ({ status: 200, body: { ok: true, via, device: { id: device.id, name: device.name, pairedAt: device.pairedAt } } }),

    'GET /api/status': async () => {
      const [claude, laptop] = await Promise.all([ready(), listLaptop(5_000)]);
      return { status: 200, body: { ok: true, claude, laptop: { connected: laptop.ok } } };
    },

    'GET /api/sessions': async () => {
      const [laptop, server] = await Promise.all([listLaptop(), serverSessions({ home: ctx.home, runner: ctx.runner, nowMs: ctx.nowMs() })]);
      if (laptop.ok) lastLaptop = { sessions: parseLaptopSessions(laptop.sessions), at: ctx.nowMs() };
      const sessions = mergeSessions({ laptop: lastLaptop?.sessions ?? null, server });
      if (laptop.ok) return { status: 200, body: { ok: true, laptop: { connected: true }, sessions } };
      const cached = lastLaptop === null ? {} : { cachedAt: new Date(lastLaptop.at).toISOString() };
      return { status: 200, body: { ok: true, laptop: { connected: false, reason: laptop.reason, ...cached }, sessions } };
    },

    'POST /api/send': async ({ body }) => move({ kind: 'send', body }),

    'POST /api/bring-back': async ({ body }) => move({ kind: 'bring-back', body }),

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
      return { status: 200, body: { ok: true, said: await transcriptTail(session.file) } };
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
      return { status: 200, body: { ok: true, running: tail !== null, tail: tail ?? '' } };
    },

    'POST /api/reply': async ({ body }) => {
      const rec = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      const id = await hereId(rec['id']);
      if (id === null) return notHere;
      const r = await typeReply({ runner: ctx.runner, id, text: typeof rec['text'] === 'string' ? rec['text'] : '' });
      return r.ok ? { status: 200, body: { ok: true } } : { status: r.reason === 'bad_text' ? 400 : 409, body: r };
    },

    'GET /api/job': async ({ query }) => {
      const job = jobs.get(query.get('id') ?? '');
      return job === undefined ? { status: 404, body: { ok: false, reason: 'no_job', message: 'no such job (the server may have restarted)' } } : { status: 200, body: { ok: true, job } };
    },

    'GET /api/jobs': async () => ({ status: 200, body: { ok: true, jobs: jobs.list() } }),
  };
}
