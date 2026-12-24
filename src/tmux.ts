// A session on the server runs in tmux, so it lives on with nobody attached and can be joined from a phone over ssh.
// It is started as `claude --resume <id>` in the session's own cwd, in the permission mode its settings give: never
// with permissions bypassed.
import * as path from 'node:path';
import type { Runner } from './exec.js';
import { menuOf } from './pane-menu.js';
import type { SessionId } from './session-id.js';

/** The tmux session of a Claude Code session: one per id, so starting twice finds the first. */
export const tmuxName = (id: SessionId): string => `cchand-${id}`;

/** Stops it: claude gets SIGHUP; what it wrote to the transcript stays. Not running already is not an error. */
export async function stopTmux({ runner, id }: { runner: Runner; id: SessionId }): Promise<void> {
  const r = await runner.run('tmux', ['kill-session', '-t', `=${tmuxName(id)}`]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`stopTmux: tmux kill-session exited with ${r.code}: ${r.stderr.trim()}`);
}

/** What to run to join it, on the server. */
export const attachCommand = (id: SessionId): string[] => ['tmux', 'attach-session', '-t', `=${tmuxName(id)}`];

export type StartResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no_tmux' | 'running' | 'bad_cwd' | 'failed'; message: string };

const NOT_FOUND = 127;
const MAX_MESSAGE = 300;

export interface StartArgs {
  runner: Runner;
  id: SessionId;
  cwd: string;
  /** Set for claude in the tmux session, such as the Claude folder it uses. */
  env?: Readonly<Record<string, string>>;
}

export async function startInTmux({ runner, id, cwd, env = {} }: StartArgs): Promise<StartResult> {
  if (!path.isAbsolute(cwd)) return { ok: false, reason: 'bad_cwd', message: `the session's cwd is not an absolute path: ${cwd}` };
  const name = tmuxName(id);
  // `=` asks for this name exactly; without it tmux takes any session the name is the start of.
  const has = await runner.run('tmux', ['has-session', '-t', `=${name}`]);
  if (has.code === NOT_FOUND) return { ok: false, reason: 'no_tmux', message: 'tmux is not installed on this machine' };
  if (has.code === 0) return { ok: false, reason: 'running', message: `the session already runs in tmux as ${name}` };
  // Arguments after `--` reach claude as they are, without a shell.
  const vars = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const started = await runner.run('tmux', ['new-session', '-d', '-s', name, '-c', cwd, ...vars, '--', 'claude', '--resume', id]);
  if (started.code !== 0) return { ok: false, reason: 'failed', message: `tmux could not start it: ${started.stderr.trim().slice(0, MAX_MESSAGE) || `exit ${started.code}`}` };
  return { ok: true, name };
}

export type TrustOutcome = 'accepted' | 'no_prompt' | 'unrecognized' | 'ended';

const TRUST_YES = 'Yes, I trust this folder';
const TRUST_YES_REPO = `${TRUST_YES} and its repository`;
const REPO_LINE = 'This folder is part of the repository at:';

/** The Yes this prompt asks for, when it names a folder in `worktree` (and, asked for its repository, `repo`); else null. */
function ourTrustPrompt({ lines, worktree, repo }: { lines: readonly string[]; worktree: string; repo: string }): string | null {
  if (!lines.includes('Accessing workspace:') || !lines.some((l) => l === worktree || l.startsWith(`${worktree}/`))) return null;
  if (!lines.some((l) => l.endsWith(TRUST_YES_REPO))) return TRUST_YES;
  return lines.includes(REPO_LINE) && lines.includes(repo) ? TRUST_YES_REPO : null;
}

/** Steps down from "No, exit" at most this often: a key sent before the prompt takes keys is lost. */
const MAX_DOWNS = 3;

/**
 * Answers Claude's "Do you trust this folder?" for a session cchand itself started in its `worktree`, of the user's own
 * repository. Only that prompt, naming a folder in that worktree, is answered; anything else is left for the user. A
 * worktree is asked to trust its repository too: then only when the prompt names `repo`, the clone cchand made for it.
 * Each new worktree asks: trusting the folder above them does not carry over (spike on claude 2.1.337).
 */
export async function acceptTrust({ runner, id, worktree, repo, pause, tries = 20 }: { runner: Runner; id: SessionId; worktree: string; repo: string; pause: (ms: number) => Promise<void>; tries?: number }): Promise<TrustOutcome> {
  const target = `=${tmuxName(id)}:`;
  let seen = false;
  let downs = 0;
  for (let i = 0; i < tries; i++) {
    await pause(500);
    const r = await runner.run('tmux', ['capture-pane', '-p', '-J', '-t', target]);
    if (r.code !== 0) return 'ended';
    if (!r.stdout.includes(TRUST_YES)) continue;
    seen = true;
    // The prompt may still be drawing: it is looked at again rather than judged on one frame.
    const lines = r.stdout.split('\n').map((l) => l.trim());
    const yes = ourTrustPrompt({ lines, worktree, repo });
    if (yes === null) continue;
    // Enter only with the cursor seen on that Yes; it starts on "No, exit".
    if (lines.includes(`❯ ${yes}`)) {
      await runner.run('tmux', ['send-keys', '-t', target, 'Enter']);
      return 'accepted';
    }
    if (lines.includes('❯ No, exit') && downs < MAX_DOWNS) {
      await runner.run('tmux', ['send-keys', '-t', target, 'Down']);
      downs++;
    }
  }
  return seen ? 'unrecognized' : 'no_prompt';
}

/** The most of a pane the page is shown: its last lines, as the terminal draws them. */
export const TAIL_LINES = 80;
const MAX_TAIL_BYTES = 64 * 1024;
const MAX_REPLY = 4000;

/** The last lines of the session's pane, or null when it does not run. */
export async function paneTail({ runner, id }: { runner: Runner; id: SessionId }): Promise<string | null> {
  const r = await runner.run('tmux', ['capture-pane', '-p', '-J', '-S', `-${TAIL_LINES}`, '-t', `=${tmuxName(id)}:`]);
  if (r.code !== 0) return null;
  const lines = r.stdout.replace(/\s+$/, '').split('\n').slice(-TAIL_LINES).join('\n');
  return lines.length > MAX_TAIL_BYTES ? lines.slice(-MAX_TAIL_BYTES) : lines;
}

export type ReplyResult = { ok: true } | { ok: false; reason: 'bad_text' | 'not_running'; message: string };

/**
 * Types one line of text into the session and presses Enter, as the user would at the terminal. A control character
 * would be a key (Escape, Ctrl-C, a second Enter), so text with one is refused, not cleaned.
 */
export async function typeReply({ runner, id, text }: { runner: Runner; id: SessionId; text: string }): Promise<ReplyResult> {
  if (text.trim() === '' || text.length > MAX_REPLY || /[\u0000-\u001f\u007f-\u009f]/.test(text)) return { ok: false, reason: 'bad_text', message: `one line of text, at most ${MAX_REPLY} characters` };
  const target = `=${tmuxName(id)}:`;
  if ((await runner.run('tmux', ['has-session', '-t', `=${tmuxName(id)}`])).code !== 0) return { ok: false, reason: 'not_running', message: 'the session does not run on the server' };
  // `-l`: typed as it is; a word like "Enter" or "C-c" in the text stays text.
  const typed = await runner.run('tmux', ['send-keys', '-t', target, '-l', text]);
  if (typed.code !== 0) return { ok: false, reason: 'not_running', message: 'the session does not run on the server' };
  await runner.run('tmux', ['send-keys', '-t', target, 'Enter']);
  return { ok: true };
}

export type ChooseResult = { ok: true } | { ok: false; reason: 'not_running' | 'menu_changed'; message: string };

/**
 * Picks an option of the menu Claude waits at, by its key alone: an Enter after it would answer the next one unseen.
 * The label the user saw comes along, as the menu may have changed since.
 */
export async function choose({ runner, id, n, label }: { runner: Runner; id: SessionId; n: number; label: string }): Promise<ChooseResult> {
  const tail = await paneTail({ runner, id });
  if (tail === null) return { ok: false, reason: 'not_running', message: 'the session does not run on the server' };
  const option = menuOf(tail)?.options.find((o) => o.n === n);
  if (option === undefined || option.label !== label) return { ok: false, reason: 'menu_changed', message: 'Claude asks something else now: look again' };
  const typed = await runner.run('tmux', ['send-keys', '-t', `=${tmuxName(id)}:`, '-l', String(option.n)]);
  return typed.code === 0 ? { ok: true } : { ok: false, reason: 'not_running', message: 'the session does not run on the server' };
}
