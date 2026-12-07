// Sending from the web UI: the same steps as `push`, with the laptop reached through its tunnel. The handoff counts only
// once the laptop confirms it; until then, and whenever it will not, the session is the laptop's and nothing runs here.
import * as fs from 'node:fs';
import type { Runner } from './exec.js';
import { confirmHandoff, fetchSession } from './laptop-link.js';
import type { Readiness } from './readiness.js';
import { accept, releaseDone } from './server.js';
import { serverPaths } from './server-paths.js';
import type { SessionId } from './session-id.js';
import { stopTmux } from './tmux.js';
import { readTransfer } from './transfer.js';
import type { JobWork } from './web-jobs.js';

export interface FlowContext {
  home: string;
  runner: Runner;
  laptopSocket: string;
  /** node and cchand's script here, for the hooks of sessions that run here. */
  cli: { node: string; script: string };
  ready: () => Promise<Readiness>;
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

    step('fetch');
    await fs.promises.rm(incoming, { recursive: true, force: true });
    const fetched = await fetchSession({ socket: ctx.laptopSocket, id, base: null, dir: incoming });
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

    step('confirm');
    const confirmed = await confirmHandoff({ socket: ctx.laptopSocket, id, transcriptSha256: read.manifest.transcriptSha256 });
    if (!confirmed.ok) {
      // Without the laptop's word the session stays the laptop's: what started here stops, so only one copy goes on.
      // The transcript copy here stays as history, as after a bring-back.
      await stopTmux({ runner: ctx.runner, id });
      await releaseDone({ home: ctx.home, id });
      const message = confirmed.reason === 'changed_here' ? 'the session was written on the laptop while it was being sent; it stays there, nothing runs here' : `the laptop did not confirm (${confirmed.message}); the session stays there, nothing runs here`;
      return { ok: false, reason: confirmed.reason, message };
    }
    return { ok: true, result: { cwd: accepted.cwd, tmux: accepted.tmux, attach: accepted.attach } };
  };
}
