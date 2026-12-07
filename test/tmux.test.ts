// Starting a session in tmux on the server, against a fake tmux that answers as the real one does.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ExecResult, Runner } from '../src/exec.js';
import { parseSessionId } from '../src/session-id.js';
import { acceptTrust, attachCommand, paneTail, startInTmux, TAIL_LINES, typeReply } from '../src/tmux.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const NAME = `cchand-${id}`;

function fakeTmux(has: ExecResult, created: ExecResult = { code: 0, stdout: '', stderr: '' }): Runner & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    run: async (command, args) => {
      asked.push([command, ...args]);
      return args[0] === 'has-session' ? has : created;
    },
  };
}
const NO_SESSION: ExecResult = { code: 1, stdout: '', stderr: `can't find session: ${NAME}` };

test('startInTmux: claude resumes the session in its cwd, detached, its arguments given without a shell', async () => {
  const runner = fakeTmux(NO_SESSION);
  assert.deepEqual(await startInTmux({ runner, id, cwd: '/work/my api' }), { ok: true, name: NAME });
  assert.deepEqual(runner.asked, [
    ['tmux', 'has-session', '-t', `=${NAME}`],
    ['tmux', 'new-session', '-d', '-s', NAME, '-c', '/work/my api', '--', 'claude', '--resume', id],
  ]);
  assert.ok(!runner.asked.flat().some((a) => /dangerously|bypassPermissions/.test(a)), 'permissions are never bypassed');
  assert.deepEqual(attachCommand(id), ['tmux', 'attach-session', '-t', `=${NAME}`]);
});

test('startInTmux: a session that already runs is not started a second time', async () => {
  const runner = fakeTmux({ code: 0, stdout: '', stderr: '' });
  const r = await startInTmux({ runner, id, cwd: '/work/api' });
  assert.ok(!r.ok && r.reason === 'running');
  assert.equal(runner.asked.length, 1);
});

test('startInTmux: no tmux, a cwd that is not absolute, or tmux failing, each says why and starts nothing', async () => {
  const missing = await startInTmux({ runner: fakeTmux({ code: 127, stdout: '', stderr: '' }), id, cwd: '/work/api' });
  assert.ok(!missing.ok && missing.reason === 'no_tmux');
  const relative = fakeTmux(NO_SESSION);
  const r = await startInTmux({ runner: relative, id, cwd: 'work/api' });
  assert.ok(!r.ok && r.reason === 'bad_cwd');
  assert.deepEqual(relative.asked, []);
  const failed = await startInTmux({ runner: fakeTmux(NO_SESSION, { code: 1, stdout: '', stderr: 'no server running\n' }), id, cwd: '/work/api' });
  assert.deepEqual(failed, { ok: false, reason: 'failed', message: 'tmux could not start it: no server running' });
});

const WORK = '/home/u/.cchand/work/' + String(id);
const REPO = '/home/u/.cchand/repos/api';
/**
 * The prompt as claude 2.1.337 draws it, the cursor on `cursor`; with `repo`, as it asks in a git worktree, `repo` given
 * as the line under "part of the repository at:" (null: that line left out).
 */
const trustPane = ({ folder = WORK, cursor = 'No', repo }: { folder?: string; cursor?: 'No' | 'Yes'; repo?: string | null } = {}): string => {
  const asks = repo === undefined ? '' : ` This folder is part of the repository at:\n${repo === null ? '' : ` ${repo}\n`} Saying yes trusts that whole repository, including anything added there later,\n and its settings can run commands.\n`;
  const yes = repo === undefined ? 'Yes, I trust this folder' : 'Yes, I trust this folder and its repository';
  return ` Accessing workspace:\n ${folder}\n Quick safety check: Is this a project you created or one you trust?\n${asks}   ${cursor === 'No' ? '❯' : ' '} No, exit\n ${cursor === 'Yes' ? '❯' : ' '} ${yes}\n Enter to confirm · Esc to cancel\n`;
};

/**
 * A pane that shows `panes` one per look (the last one stays); a Down shows `moved`, unless `moves` is false or it is one
 * of the first `lost` Downs, sent before the prompt took keys.
 */
function paneTmux({ panes, moves = true, moved = trustPane({ cursor: 'Yes' }), lost = 0 }: { panes: (string | null)[]; moves?: boolean; moved?: string; lost?: number }): Runner & { keys: string[] } {
  const keys: string[] = [];
  let look = 0;
  let down = false;
  let downs = 0;
  return {
    keys,
    run: async (_c, args) => {
      if (args[0] === 'send-keys') {
        keys.push(String(args.at(-1)));
        if (args.at(-1) === 'Down' && moves && ++downs > lost) down = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      const pane = down ? moved : (panes[Math.min(look++, panes.length - 1)] ?? null);
      return pane === null ? { code: 1, stdout: '', stderr: "can't find pane" } : { code: 0, stdout: pane, stderr: '' };
    },
  };
}

const pause = async (): Promise<void> => undefined;

test('acceptTrust: the trust prompt for its own worktree is answered Yes: one step down, checked, then Enter', async () => {
  const t = paneTmux({ panes: ['', trustPane()] });
  assert.equal(await acceptTrust({ runner: t, id, worktree: WORK, repo: REPO, pause }), 'accepted');
  assert.deepEqual(t.keys, ['Down', 'Enter']);
  const sub = paneTmux({ panes: [trustPane({ folder: `${WORK}/pkg` })] });
  assert.equal(await acceptTrust({ runner: sub, id, worktree: WORK, repo: REPO, pause }), 'accepted');
});

test('acceptTrust: in a worktree the prompt that trusts its repository too is answered only for the session\'s own clone', async () => {
  const own = paneTmux({ panes: [trustPane({ repo: REPO })], moved: trustPane({ repo: REPO, cursor: 'Yes' }) });
  assert.equal(await acceptTrust({ runner: own, id, worktree: WORK, repo: REPO, pause }), 'accepted');
  assert.deepEqual(own.keys, ['Down', 'Enter']);
  for (const repo of ['/home/u/.cchand/repos/other', '/home/u', `${REPO}/sub`, null]) {
    const t = paneTmux({ panes: [trustPane({ repo })], moved: trustPane({ repo, cursor: 'Yes' }) });
    assert.equal(await acceptTrust({ runner: t, id, worktree: WORK, repo: REPO, pause }), 'unrecognized', String(repo));
    assert.deepEqual(t.keys, []);
  }
});

test('acceptTrust: a prompt still drawing is looked at again, and a Down sent before it took keys is sent again', async () => {
  const drawing = paneTmux({ panes: [trustPane({ repo: null }), trustPane({ repo: REPO })], moved: trustPane({ repo: REPO, cursor: 'Yes' }) });
  assert.equal(await acceptTrust({ runner: drawing, id, worktree: WORK, repo: REPO, pause }), 'accepted');
  assert.deepEqual(drawing.keys, ['Down', 'Enter']);
  const early = paneTmux({ panes: [trustPane({ repo: REPO })], moved: trustPane({ repo: REPO, cursor: 'Yes' }), lost: 1 });
  assert.equal(await acceptTrust({ runner: early, id, worktree: WORK, repo: REPO, pause }), 'accepted');
  assert.deepEqual(early.keys, ['Down', 'Down', 'Enter']);
});

test('acceptTrust: a prompt for another folder, or a cursor that did not reach Yes, is left for the user', async () => {
  for (const folder of ['/home/u/other', `${WORK}-x`, '/']) {
    const t = paneTmux({ panes: [trustPane({ folder })] });
    assert.equal(await acceptTrust({ runner: t, id, worktree: WORK, repo: REPO, pause }), 'unrecognized', folder);
    assert.deepEqual(t.keys, []);
  }
  const stuck = paneTmux({ panes: [trustPane()], moves: false });
  assert.equal(await acceptTrust({ runner: stuck, id, worktree: WORK, repo: REPO, pause }), 'unrecognized');
  assert.deepEqual(stuck.keys, ['Down', 'Down', 'Down'], 'a few Downs, and no Enter while the cursor is not seen on Yes');
});

test('acceptTrust: no prompt in time, or no pane at all, sends nothing', async () => {
  const quiet = paneTmux({ panes: ['❯ Try "create a util logging.py that…"'] });
  assert.equal(await acceptTrust({ runner: quiet, id, worktree: WORK, repo: REPO, pause, tries: 3 }), 'no_prompt');
  const gone = paneTmux({ panes: [null] });
  assert.equal(await acceptTrust({ runner: gone, id, worktree: WORK, repo: REPO, pause }), 'ended');
  assert.deepEqual([...quiet.keys, ...gone.keys], []);
});

/** A tmux with the session running or not, that records what it was asked. */
function sessionTmux({ running, pane = '' }: { running: boolean; pane?: string }): Runner & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    run: async (_c, args) => {
      asked.push([...args]);
      if (!running) return { code: 1, stdout: '', stderr: "can't find session" };
      return { code: 0, stdout: args[0] === 'capture-pane' ? pane : '', stderr: '' };
    },
  };
}

test('typeReply: one line is typed as it is, then Enter; a key name in it stays text', async () => {
  const t = sessionTmux({ running: true });
  assert.deepEqual(await typeReply({ runner: t, id, text: 'use a mock; then Enter C-c' }), { ok: true });
  assert.deepEqual(t.asked.slice(1), [
    ['send-keys', '-t', `=${NAME}:`, '-l', 'use a mock; then Enter C-c'],
    ['send-keys', '-t', `=${NAME}:`, 'Enter'],
  ]);
});

test('typeReply: text that would press keys (newline, Escape, Ctrl-C), empty or too long text is refused unsent', async () => {
  for (const text of ['yes\nrm -rf ~', 'a\u001b[A', 'stop\u0003', 'tab\there', '', '   ', 'x'.repeat(4001)]) {
    const t = sessionTmux({ running: true });
    const r = await typeReply({ runner: t, id, text });
    assert.deepEqual([r.ok, !r.ok && r.reason, t.asked.length], [false, 'bad_text', 0], JSON.stringify(text));
  }
  const off = sessionTmux({ running: false });
  const r = await typeReply({ runner: off, id, text: 'hello' });
  assert.deepEqual([r.ok, !r.ok && r.reason], [false, 'not_running']);
});

test('paneTail: the last lines of the pane; nothing when the session does not run', async () => {
  const pane = Array.from({ length: TAIL_LINES + 20 }, (_, i) => `line ${i}`).join('\n') + '\n\n   \n';
  const tail = await paneTail({ runner: sessionTmux({ running: true, pane }), id });
  assert.ok(tail !== null);
  assert.deepEqual([tail.split('\n').length, tail.split('\n').at(-1)], [TAIL_LINES, `line ${TAIL_LINES + 19}`]);
  assert.equal(await paneTail({ runner: sessionTmux({ running: false }), id }), null);
});
