// Whether a server can take a session, against a fake `claude` that answers as the real one does.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { ExecResult, Runner } from '../src/exec.js';
import { checkReadiness, parseLogin } from '../src/readiness.js';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const SIGNED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none', loginExpiresAt: null });

/** A `claude` that answers each command with the result given for it; anything else is a test bug. */
function fakeClaude(answers: Record<string, ExecResult>): Runner & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    run: async (command, args) => {
      const key = [command, ...args].join(' ');
      asked.push(key);
      const answer = answers[key];
      if (answer === undefined) throw new Error(`unexpected command: ${key}`);
      return answer;
    },
  };
}
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });

test('checkReadiness: a signed-in claude is ready, with its version and when the login ends', async () => {
  const runner = fakeClaude({
    'claude --version': ok('2.1.337 (Claude Code)\n'),
    'claude auth status --json': ok(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2026-12-28T11:38:38.372Z' })),
  });
  assert.deepEqual(await checkReadiness({ runner, nowMs: NOW }), {
    claude: '2.1.337',
    login: { state: 'signed-in', expiresAt: '2026-12-28T11:38:38.372Z' },
    ready: true,
  });
});

test('checkReadiness: without claude the server is not ready, and login is not asked', async () => {
  const runner = fakeClaude({ 'claude --version': { code: 127, stdout: '', stderr: '' } });
  assert.deepEqual(await checkReadiness({ runner, nowMs: NOW }), { claude: null, login: { state: 'unknown' }, ready: false });
  assert.deepEqual(runner.asked, ['claude --version']);
});

test('checkReadiness: signed out (claude exits with 1 and still prints its status) is not ready', async () => {
  const runner = fakeClaude({ 'claude --version': ok('2.1.337 (Claude Code)\n'), 'claude auth status --json': { code: 1, stdout: SIGNED_OUT, stderr: '' } });
  assert.deepEqual(await checkReadiness({ runner, nowMs: NOW }), { claude: '2.1.337', login: { state: 'signed-out' }, ready: false });
});

test('parseLogin: a login that ran out reads as expired only when claude also says signed out', () => {
  const past = '2026-12-01T00:00:00Z';
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: false, loginExpiresAt: past }), nowMs: NOW }), { state: 'expired', expiredAt: past });
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: past }), nowMs: NOW }), { state: 'signed-in', expiresAt: past });
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: false, loginExpiresAt: '2027-01-01T00:00:00Z' }), nowMs: NOW }), { state: 'signed-out' });
});

test('parseLogin: whose sign-in it is, when claude says', () => {
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: true, email: 'you@example.com' }), nowMs: NOW }), { state: 'signed-in', expiresAt: null, email: 'you@example.com' });
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: true, email: 7 }), nowMs: NOW }), { state: 'signed-in', expiresAt: null });
});

test('parseLogin: output it cannot read is unknown, and so not ready', () => {
  assert.deepEqual(parseLogin({ stdout: 'Not logged in. Run claude auth login to authenticate.', nowMs: NOW }), { state: 'unknown' });
  assert.deepEqual(parseLogin({ stdout: JSON.stringify({ loggedIn: 'yes' }), nowMs: NOW }), { state: 'unknown' });
  assert.deepEqual(parseLogin({ stdout: '[]', nowMs: NOW }), { state: 'unknown' });
});
