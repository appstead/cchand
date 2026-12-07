// The web UI's API calls, each a thin step over what the CLI already does.
import { exec, type Runner } from './exec.js';
import { laptopList } from './laptop-link.js';
import { checkReadiness, type Readiness } from './readiness.js';
import { serverPaths } from './server-paths.js';
import type { Routes } from './web.js';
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
  nowMs: () => number;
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
  };
}
