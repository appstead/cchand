// Starting a session in tmux on the server, against a fake tmux that answers as the real one does.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ExecResult, Runner } from '../src/exec.js';
import { parseSessionId } from '../src/session-id.js';
import { attachCommand, startInTmux } from '../src/tmux.js';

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
