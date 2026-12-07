// The web UI's API calls, each a thin step over what the CLI already does.
import { exec, type Runner } from './exec.js';
import { laptopList } from './laptop-link.js';
import { checkReadiness, type Readiness } from './readiness.js';
import { parseSessionId } from './session-id.js';
import { BRING_BACK_STEPS, bringBackWork, SEND_STEPS, sendWork } from './web-flows.js';
import { Jobs } from './web-jobs.js';
import { serverPaths } from './server-paths.js';
import type { ApiReply, Routes } from './web.js';
import { mergeSessions, parseLaptopSessions, serverSessions } from './web-sessions.js';

export interface WebContext {
  /** The server user's home: cchand's folders are under it. */
  home: string;
  /** Runs tmux and git here. */
  runner: Runner;
  /** Runs `claude` with cchand's own Claude folder. */
  claudeRunner: Runner;
  /** The socket `cchand connect` forwards to the laptop's client. */
  laptopSocket: string;
  /** node and cchand's script here, for the hooks of sessions that run here. */
  cli: { node: string; script: string };
  nowMs: () => number;
  /** Where an unexpected failure of a job is told. */
  log: (line: string) => void;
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
  const flow = { home: ctx.home, runner: ctx.runner, laptopSocket: ctx.laptopSocket, cli: ctx.cli, ready, nowMs: ctx.nowMs };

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
    'GET /api/me': async ({ device }) => ({ status: 200, body: { ok: true, device: { id: device.id, name: device.name, pairedAt: device.pairedAt } } }),

    'GET /api/status': async () => {
      const [claude, laptop] = await Promise.all([ready(), laptopList({ socket: ctx.laptopSocket, timeoutMs: 5_000 })]);
      return { status: 200, body: { ok: true, claude, laptop: { connected: laptop.ok } } };
    },

    'GET /api/sessions': async () => {
      const [laptop, server] = await Promise.all([laptopList({ socket: ctx.laptopSocket }), serverSessions({ home: ctx.home, runner: ctx.runner, nowMs: ctx.nowMs() })]);
      const sessions = mergeSessions({ laptop: laptop.ok ? parseLaptopSessions(laptop.sessions) : null, server });
      return { status: 200, body: { ok: true, laptop: laptop.ok ? { connected: true } : { connected: false, reason: laptop.reason }, sessions } };
    },

    'POST /api/send': async ({ body }) => move({ kind: 'send', body }),

    'POST /api/bring-back': async ({ body }) => move({ kind: 'bring-back', body }),

    'GET /api/job': async ({ query }) => {
      const job = jobs.get(query.get('id') ?? '');
      return job === undefined ? { status: 404, body: { ok: false, reason: 'no_job', message: 'no such job (the server may have restarted)' } } : { status: 200, body: { ok: true, job } };
    },

    'GET /api/jobs': async () => ({ status: 200, body: { ok: true, jobs: jobs.list() } }),
  };
}
