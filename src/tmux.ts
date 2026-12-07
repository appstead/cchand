// A session on the server runs in tmux, so it lives on with nobody attached and can be joined from a phone over ssh.
// It is started as `claude --resume <id>` in the session's own cwd, in the permission mode its settings give: never
// with permissions bypassed.
import * as path from 'node:path';
import type { Runner } from './exec.js';
import type { SessionId } from './session-id.js';

/** The tmux session of a Claude Code session: one per id, so starting twice finds the first. */
export const tmuxName = (id: SessionId): string => `cchand-${id}`;

/** What to run to join it, on the server. */
export const attachCommand = (id: SessionId): string[] => ['tmux', 'attach-session', '-t', `=${tmuxName(id)}`];

export type StartResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no_tmux' | 'running' | 'bad_cwd' | 'failed'; message: string };

const NOT_FOUND = 127;
const MAX_MESSAGE = 300;

export async function startInTmux({ runner, id, cwd }: { runner: Runner; id: SessionId; cwd: string }): Promise<StartResult> {
  if (!path.isAbsolute(cwd)) return { ok: false, reason: 'bad_cwd', message: `the session's cwd is not an absolute path: ${cwd}` };
  const name = tmuxName(id);
  // `=` asks for this name exactly; without it tmux takes any session the name is the start of.
  const has = await runner.run('tmux', ['has-session', '-t', `=${name}`]);
  if (has.code === NOT_FOUND) return { ok: false, reason: 'no_tmux', message: 'tmux is not installed on this machine' };
  if (has.code === 0) return { ok: false, reason: 'running', message: `the session already runs in tmux as ${name}` };
  // Arguments after `--` reach claude as they are, without a shell.
  const started = await runner.run('tmux', ['new-session', '-d', '-s', name, '-c', cwd, '--', 'claude', '--resume', id]);
  if (started.code !== 0) return { ok: false, reason: 'failed', message: `tmux could not start it: ${started.stderr.trim().slice(0, MAX_MESSAGE) || `exit ${started.code}`}` };
  return { ok: true, name };
}
