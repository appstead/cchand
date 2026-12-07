// Signing Claude in on the server from the browser: `claude auth login` has no way to run without a terminal, so it
// runs in a tmux session of its own. The page shows the link it prints and types back the code the user pastes. The
// pane is never sent to the page: after the code is typed it holds that code.
import type { Runner } from './exec.js';

export const LOGIN_TMUX = 'cchand-login';
const TARGET = `=${LOGIN_TMUX}:`;
/** The link, only on Anthropic's own sign-in page: nothing else the pane holds is shown as a link. */
const LINK = /https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9._~%&=+\-/]{1,2000}/;
const CODE = /^[A-Za-z0-9._~#\-]{8,1024}$/;

export interface LoginArgs {
  runner: Runner;
  /** The Claude folder cchand keeps here. */
  claudeDir: string;
  /** Waits; a test passes one that returns at once. */
  pause: (ms: number) => Promise<void>;
}

export type LoginFailure = { ok: false; reason: 'no_tmux' | 'no_link' | 'bad_code' | 'not_running' | 'failed'; message: string };

async function stop(runner: Runner): Promise<void> {
  const r = await runner.run('tmux', ['kill-session', '-t', `=${LOGIN_TMUX}`]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`claude-login: tmux kill-session exited with ${r.code}`);
}

/** Starts `claude auth login` afresh and waits, up to 20 s, for the link it asks the user to open. */
export async function startLogin({ runner, claudeDir, pause }: LoginArgs): Promise<{ ok: true; url: string } | LoginFailure> {
  await stop(runner);
  // Wide, so the link is on one line; `-J` below joins it anyway if it wraps.
  const started = await runner.run('tmux', ['new-session', '-d', '-s', LOGIN_TMUX, '-x', '400', '-y', '50', '-e', `CLAUDE_CONFIG_DIR=${claudeDir}`, '--', 'claude', 'auth', 'login']);
  if (started.code === 127) return { ok: false, reason: 'no_tmux', message: 'tmux is not installed on the server' };
  if (started.code !== 0) return { ok: false, reason: 'failed', message: 'tmux could not start `claude auth login`' };
  for (let i = 0; i < 40; i++) {
    await pause(500);
    const pane = await runner.run('tmux', ['capture-pane', '-p', '-J', '-t', TARGET]);
    if (pane.code !== 0) return { ok: false, reason: 'failed', message: '`claude auth login` ended before it showed a link' };
    const url = LINK.exec(pane.stdout)?.[0];
    if (url !== undefined) return { ok: true, url };
  }
  await stop(runner);
  return { ok: false, reason: 'no_link', message: '`claude auth login` showed no sign-in link in 20 seconds' };
}

/**
 * Types the code into the waiting `claude auth login` and waits, up to 30 s, for it to end. Whether that signed Claude
 * in is for the caller to ask (`claude auth status`); a login still waiting then is stopped.
 */
export async function finishLogin({ runner, pause, code }: Omit<LoginArgs, 'claudeDir'> & { code: string }): Promise<{ ok: true; ended: boolean } | LoginFailure> {
  const trimmed = code.trim();
  if (!CODE.test(trimmed)) return { ok: false, reason: 'bad_code', message: 'that is not a code from the sign-in page' };
  if ((await runner.run('tmux', ['has-session', '-t', `=${LOGIN_TMUX}`])).code !== 0) return { ok: false, reason: 'not_running', message: 'no sign-in is waiting: start again' };
  // `-l`: the code is typed as it is, never read as tmux key names.
  if ((await runner.run('tmux', ['send-keys', '-t', TARGET, '-l', trimmed])).code !== 0) return { ok: false, reason: 'failed', message: 'the code could not be typed in' };
  await runner.run('tmux', ['send-keys', '-t', TARGET, 'Enter']);
  for (let i = 0; i < 60; i++) {
    await pause(500);
    if ((await runner.run('tmux', ['has-session', '-t', `=${LOGIN_TMUX}`])).code !== 0) return { ok: true, ended: true };
  }
  await stop(runner);
  return { ok: true, ended: false };
}

export const cancelLogin = ({ runner }: { runner: Runner }): Promise<void> => stop(runner);
