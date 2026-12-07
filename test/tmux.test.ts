// Starting a session in tmux on the server, against a fake tmux that answers as the real one does.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ExecResult, Runner } from '../src/exec.js';
import { parseSessionId } from '../src/session-id.js';
import { acceptTrust, attachCommand, startInTmux } from '../src/tmux.js';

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
/** The prompt as claude 2.1.337 draws it, the cursor on `cursor`. */
const trustPane = ({ folder = WORK, cursor = 'No' }: { folder?: string; cursor?: 'No' | 'Yes' } = {}): string =>
  ` Accessing workspace:\n ${folder}\n Quick safety check: Is this a project you created or one you trust?\n ${cursor === 'No' ? '❯' : ' '} No, exit\n ${cursor === 'Yes' ? '❯' : ' '} Yes, I trust this folder\n Enter to confirm · Esc to cancel\n`;

/** A pane that shows `panes` one per look (the last one stays); keys sent move nothing unless `moves`. */
function paneTmux({ panes, moves = true }: { panes: (string | null)[]; moves?: boolean }): Runner & { keys: string[] } {
  const keys: string[] = [];
  let look = 0;
  let down = false;
  return {
    keys,
    run: async (_c, args) => {
      if (args[0] === 'send-keys') {
        keys.push(String(args.at(-1)));
        if (args.at(-1) === 'Down' && moves) down = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      const pane = down ? trustPane({ cursor: 'Yes' }) : (panes[Math.min(look++, panes.length - 1)] ?? null);
      return pane === null ? { code: 1, stdout: '', stderr: "can't find pane" } : { code: 0, stdout: pane, stderr: '' };
    },
  };
}

const pause = async (): Promise<void> => undefined;

test('acceptTrust: the trust prompt for its own worktree is answered Yes: one step down, checked, then Enter', async () => {
  const t = paneTmux({ panes: ['', trustPane()] });
  assert.equal(await acceptTrust({ runner: t, id, worktree: WORK, pause }), 'accepted');
  assert.deepEqual(t.keys, ['Down', 'Enter']);
  const sub = paneTmux({ panes: [trustPane({ folder: `${WORK}/pkg` })] });
  assert.equal(await acceptTrust({ runner: sub, id, worktree: WORK, pause }), 'accepted');
});

test('acceptTrust: a prompt for another folder, or a cursor that did not reach Yes, is left for the user', async () => {
  for (const folder of ['/home/u/other', `${WORK}-x`, '/']) {
    const t = paneTmux({ panes: [trustPane({ folder })] });
    assert.equal(await acceptTrust({ runner: t, id, worktree: WORK, pause }), 'unrecognized', folder);
    assert.deepEqual(t.keys, []);
  }
  const stuck = paneTmux({ panes: [trustPane()], moves: false });
  assert.equal(await acceptTrust({ runner: stuck, id, worktree: WORK, pause }), 'unrecognized');
  assert.deepEqual(stuck.keys, ['Down'], 'no Enter on what may be No');
});

test('acceptTrust: no prompt in time, or no pane at all, sends nothing', async () => {
  const quiet = paneTmux({ panes: ['❯ Try "create a util logging.py that…"'] });
  assert.equal(await acceptTrust({ runner: quiet, id, worktree: WORK, pause, tries: 3 }), 'no_prompt');
  const gone = paneTmux({ panes: [null] });
  assert.equal(await acceptTrust({ runner: gone, id, worktree: WORK, pause }), 'ended');
  assert.deepEqual([...quiet.keys, ...gone.keys], []);
});
