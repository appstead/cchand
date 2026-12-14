// Sending from the web UI: the same steps as `push`, with the laptop reached through its tunnel. The handoff counts only
// once the laptop confirms it; until then, and whenever it will not, the session is the laptop's and nothing runs here.
import * as fs from 'node:fs';
import type { Runner } from './exec.js';
import { confirmHandoff, fetchSession, laptopList, returnSession } from './laptop-link.js';
import { currentLaptop, readOrigin, recordOrigin } from './laptops.js';
import type { Readiness } from './readiness.js';
import { accept, release, releaseDone } from './server.js';
import { projectHere, recordMove } from './moves.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { acceptTrust, stopTmux } from './tmux.js';
import { readTransfer } from './transfer.js';
import type { JobWork } from './web-jobs.js';

export interface FlowContext {
  home: string;
  runner: Runner;
  /** node and cchand's script here, for the hooks of sessions that run here. */
  cli: { node: string; script: string };
  ready: () => Promise<Readiness>;
  nowMs: () => number;
  pause: (ms: number) => Promise<void>;
}

const exists = (p: string): Promise<boolean> => fs.promises.access(p).then(
  () => true,
  () => false,
);

export const SEND_STEPS = [
  { key: 'ready', label: 'Checking Claude on the server' },
  { key: 'fetch', label: 'Taking the session, its settings and its code from the laptop' },
  { key: 'accept', label: 'Starting Claude in tmux on the server' },
  { key: 'confirm', label: 'Marking the session handed on the laptop' },
] as const;

export function sendWork({ ctx, id }: { ctx: FlowContext; id: SessionId }): JobWork {
  return async (step) => {
    const paths = serverPaths(ctx.home);
    const incoming = paths.incoming(id);
    step('ready');
    const ready = await ctx.ready();
    if (!ready.ready) return { ok: false, reason: 'not_ready', message: ready.claude === null ? 'claude is not installed on the server' : 'Claude on the server is not signed in: Settings → Claude account' };
    if (await exists(paths.workOf(id))) return { ok: false, reason: 'already_here', message: 'this session is already on the server: bring it back first' };
    const laptop = await currentLaptop({ home: ctx.home });
    if (laptop === null) return { ok: false, reason: 'laptop_offline', message: 'no laptop has connected: run `npx cchand connect` there' };
    const socket = paths.laptopSocket(laptop.id);

    step('fetch');
    await fs.promises.rm(incoming, { recursive: true, force: true });
    const fetched = await fetchSession({ socket, id, base: null, dir: incoming });
    if (!fetched.ok) {
      await fs.promises.rm(incoming, { recursive: true, force: true });
      return fetched;
    }
    const read = await readTransfer({ dir: incoming, id });
    if (!read.ok) return { ok: false, reason: 'bad_transfer', message: read.message };

    step('accept');
    const accepted = await accept({ home: ctx.home, id, cli: ctx.cli, runner: ctx.runner });
    if (!accepted.ok) {
      await fs.promises.rm(incoming, { recursive: true, force: true });
      return accepted;
    }
    await recordOrigin({ home: ctx.home, id, laptop, nowMs: ctx.nowMs() });
    const trust = await acceptTrust({ runner: ctx.runner, id, worktree: paths.workOf(id), repo: accepted.repo, pause: ctx.pause });

    step('confirm');
    const confirmed = await confirmHandoff({ socket, id, transcriptSha256: read.manifest.transcriptSha256 });
    if (!confirmed.ok) {
      // Without the laptop's word the session stays the laptop's: what started here stops, so only one copy goes on.
      // The transcript copy here stays as history, as after a bring-back.
      await stopTmux({ runner: ctx.runner, id });
      await releaseDone({ home: ctx.home, id });
      const message = confirmed.reason === 'changed_here' ? 'the session was written on the laptop while it was being sent; it stays there, nothing runs here' : `the laptop did not confirm (${confirmed.message}); the session stays there, nothing runs here`;
      return { ok: false, reason: confirmed.reason, message };
    }
    await recordMove({ home: ctx.home, id, kind: 'handed', nowMs: ctx.nowMs(), project: await projectHere({ home: ctx.home, id }) });
    return { ok: true, result: { cwd: accepted.cwd, tmux: accepted.tmux, attach: accepted.attach, trust } };
  };
}

export const BRING_BACK_STEPS = [
  { key: 'laptop', label: 'Checking the laptop is connected' },
  { key: 'release', label: 'Stopping Claude and saving the server\'s work' },
  { key: 'return', label: 'Giving the code and the transcript to the laptop' },
  { key: 'clean', label: 'Removing the session\'s checkout on the server' },
] as const;

/** Brings a session back to the laptop it came from, as `pull` does; both versions are kept when the two copies split. */
export function bringBackWork({ ctx, id }: { ctx: FlowContext; id: SessionId }): JobWork {
  return async (step) => {
    step('laptop');
    // A session sent before laptops had ids has no origin: the laptop connected last takes it, as it did then.
    const laptop = (await readOrigin({ home: ctx.home, id })) ?? (await currentLaptop({ home: ctx.home }));
    const socket = laptop === null ? null : serverPaths(ctx.home).laptopSocket(laptop.id);
    // Asked first: claude is stopped next, and without the laptop the session would sit stopped with nowhere to go.
    const listed = socket === null ? null : await laptopList({ socket });
    if (laptop === null || socket === null || listed?.ok !== true) return { ok: false, reason: 'laptop_offline', message: `${laptop === null ? 'the laptop' : laptop.name} is not connected: run \`npx cchand connect\` there, then bring it back` };

    step('release');
    const released = await release({ home: ctx.home, id, runner: ctx.runner, nowMs: ctx.nowMs() });
    if (!released.ok) return released;

    step('return');
    const back = await returnSession({ socket, id, dir: serverPaths(ctx.home).outgoing(id) });
    if (!back.ok) return { ...back, message: `${back.message}; claude is stopped here and the session waits on the server: bring it back again` };

    step('clean');
    const project = await projectHere({ home: ctx.home, id });
    await releaseDone({ home: ctx.home, id });
    await recordMove({ home: ctx.home, id, kind: back.outcome === 'forked' ? 'conflict' : 'returned', nowMs: ctx.nowMs(), project });
    const { ok: _ok, ...result } = back;
    return { ok: true, result: { ...result } };
  };
}
