// Signing Claude in on the server from the page, against a fake tmux that plays `claude auth login`.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ExecResult, Runner } from '../src/exec.js';
import { finishLogin, startLogin } from '../src/claude-login.js';
import { webRoutes } from '../src/web-api.js';
import type { Device } from '../src/web-auth.js';
import { tmp } from './helpers.js';

const LINK = 'https://claude.ai/oauth/authorize?code=true&client_id=abc-123&state=xyz_9';
const pause = async (): Promise<void> => undefined;

/** tmux with one `claude auth login`: it shows `pane` from the `showAfter`-th look, and ends once a code is typed if `endsOnCode`. */
function fakeTmux({ pane = `Opening browser to sign in…\nIf the browser didn't open, visit:\n${LINK}\nPaste code here if prompted > \n`, showAfter = 2, endsOnCode = true, running = true } = {}): { runner: Runner; calls: string[][] } {
  const calls: string[][] = [];
  let looks = 0;
  let alive = running;
  const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
  const runner: Runner = {
    run: async (_c, args) => {
      calls.push([...args]);
      switch (args[0]) {
        case 'new-session':
          alive = true;
          return ok();
        case 'kill-session':
          alive = false;
          return ok();
        case 'has-session':
          return { code: alive ? 0 : 1, stdout: '', stderr: '' };
        case 'capture-pane':
          return ++looks >= showAfter ? ok(pane) : ok('');
        case 'send-keys':
          if (args.includes('Enter') && endsOnCode) alive = false;
          return ok();
        default:
          return { code: 1, stdout: '', stderr: '' };
      }
    },
  };
  return { runner, calls };
}

test('startLogin: claude auth login runs in tmux with cchand\'s Claude folder, and its link is shown', async () => {
  const t = fakeTmux();
  assert.deepEqual(await startLogin({ runner: t.runner, claudeDir: '/home/u/.cchand/claude', pause }), { ok: true, url: LINK });
  assert.deepEqual(t.calls[1], ['new-session', '-d', '-s', 'cchand-login', '-x', '400', '-y', '50', '-e', 'CLAUDE_CONFIG_DIR=/home/u/.cchand/claude', '--', 'claude', 'auth', 'login']);
});

test('startLogin: a link to anywhere but claude.ai is never shown; with none, the login is stopped', async () => {
  const t = fakeTmux({ pane: 'visit: https://claude.ai.evil.example/oauth/authorize?x=1\nhttp://claude.ai/oauth/authorize?x=1\n' });
  const r = await startLogin({ runner: t.runner, claudeDir: '/c', pause });
  assert.deepEqual([r.ok, !r.ok && r.reason], [false, 'no_link']);
  assert.deepEqual(t.calls.at(-1), ['kill-session', '-t', '=cchand-login']);
});

test('finishLogin: the code is typed literally, then Enter; the login ending is reported', async () => {
  const t = fakeTmux();
  assert.deepEqual(await finishLogin({ runner: t.runner, pause, code: ' abc123DEF#xyz-789 \n' }), { ok: true, ended: true });
  assert.deepEqual(t.calls.filter((c) => c[0] === 'send-keys'), [
    ['send-keys', '-t', '=cchand-login:', '-l', 'abc123DEF#xyz-789'],
    ['send-keys', '-t', '=cchand-login:', 'Enter'],
  ]);
});

test('finishLogin: what is not a code is never typed; no waiting login is said so; one that hangs is stopped', async () => {
  for (const code of ['short', 'abc def ghi jk', 'abc123;rm -rf ~', 'abc123\nEnter', 'C-c C-c C-c']) {
    const t = fakeTmux();
    const r = await finishLogin({ runner: t.runner, pause, code });
    assert.deepEqual([r.ok, !r.ok && r.reason, t.calls.length], [false, 'bad_code', 0], code);
  }
  const none = fakeTmux({ running: false });
  const r = await finishLogin({ runner: none.runner, pause, code: 'abc123DEF456' });
  assert.deepEqual([r.ok, !r.ok && r.reason], [false, 'not_running']);
  const hangs = fakeTmux({ endsOnCode: false });
  assert.deepEqual(await finishLogin({ runner: hangs.runner, pause, code: 'abc123DEF456' }), { ok: true, ended: false });
  assert.deepEqual(hangs.calls.at(-1), ['kill-session', '-t', '=cchand-login']);
});

test('POST /api/claude/login/code: Claude is asked afresh, not from the 30 s answer kept before the code', async () => {
  let signedIn = false;
  const claude: Runner = { run: async (_c, args) => (args[0] === '--version' ? { code: 0, stdout: '2.1.337\n', stderr: '' } : { code: signedIn ? 0 : 1, stdout: JSON.stringify({ loggedIn: signedIn }), stderr: '' }) };
  const t = fakeTmux();
  const home = tmp('server-home');
  const routes = webRoutes({ home, runner: t.runner, claudeRunner: claude, laptopSocket: `${home}/none.sock`, cli: { node: '/n', script: '/s' }, nowMs: () => 0, log: () => undefined, pause });
  const device: Device = { id: 'd', sha256: '0'.repeat(64), name: 't', pairedAt: '' };
  const call = async (key: string, body: unknown = null) => {
    const route = routes[key];
    assert.ok(route);
    return route({ method: 'POST', path: '', query: new URLSearchParams(), body, device, via: 'browser' });
  };
  assert.deepEqual(((await call('GET /api/status')).body as { claude: { login: unknown } }).claude.login, { state: 'signed-out' });
  assert.equal((await call('POST /api/claude/login')).status, 200);
  signedIn = true;
  const done = await call('POST /api/claude/login/code', { code: 'abc123DEF456' });
  assert.equal(done.status, 200);
  assert.deepEqual((done.body as { claude: { login: unknown } }).claude.login, { state: 'signed-in', expiresAt: null });
});
