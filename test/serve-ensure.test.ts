// `cchand serve --ensure`: the serve that runs is reused, a missing or dead one is started in tmux, two asking at once
// start one, and what goes wrong is said by its reason.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecResult, Runner } from '../src/exec.js';
import { bearerMatches, ownerFiles, prepareOwner, publishOwner, readOwner, type Owner } from '../src/owner.js';
import { ensureServe, serveLog, whyStopped } from '../src/serve-ensure.js';
import { serverHome } from './helpers.js';

const result = (code: number, stderr = ''): ExecResult => ({ code, stdout: '', stderr });
const servers: http.Server[] = [];
test.after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

/** What `serve` does for its owner: the socket answers `/api/me` to its token, and `owner.json` names both. */
async function fakeServe({ stateDir, pid = process.pid }: { stateDir: string; pid?: number }): Promise<Owner> {
  const prepared = await prepareOwner({ stateDir });
  assert.ok(prepared.ok);
  const server = http.createServer((req, res) => {
    res.writeHead(bearerMatches({ header: req.headers.authorization, token: prepared.token }) ? 200 : 401);
    res.end('{}');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(prepared.socket, resolve));
  const owner = { socket: prepared.socket, token: prepared.token, api: 1, version: 'test', pid };
  await publishOwner({ stateDir, owner });
  return owner;
}

/** tmux as ensureServe asks it: `new-session` runs `start` a moment later, and the session lives while `alive` says. */
function fakeTmux({ start, alive = () => true, missing = false }: { start: () => Promise<unknown>; alive?: () => boolean; missing?: boolean }): Runner & { calls: string[] } {
  let created = false;
  const calls: string[] = [];
  return {
    calls,
    run: async (_c, args) => {
      calls.push(args[0] ?? '');
      if (missing) return result(127);
      if (args[0] === 'has-session') return result(created && alive() ? 0 : 1);
      created = true;
      setTimeout(() => void start(), 20);
      return result(0);
    },
  };
}

/** A clock that moves only when waited on, so a timeout comes without waiting for it. */
function clock(): { nowMs: () => number; pause: (ms: number) => Promise<void> } {
  let now = 0;
  return { nowMs: () => now, pause: async (ms) => void ((now += ms), await new Promise((r) => setTimeout(r, 5))) };
}

const stateOf = (): string => path.join(serverHome(), '.cchand');
const args = (stateDir: string, runner: Runner, more: { alive?: (pid: number) => boolean } = {}) => ({ stateDir, runner, command: 'cchand serve', ...clock(), ...more });

test('ensureServe: a serve that runs and answers is the one, and tmux is not asked', async () => {
  const stateDir = stateOf();
  const owner = await fakeServe({ stateDir });
  const tmux = fakeTmux({ start: async () => undefined });
  assert.deepEqual(await ensureServe(args(stateDir, tmux)), { ok: true, owner, started: false });
  assert.deepEqual(tmux.calls, []);
});

test('ensureServe: none runs, or owner.json names a dead one: one is started in tmux', async () => {
  for (const dead of [false, true]) {
    const stateDir = stateOf();
    if (dead) {
      await fakeServe({ stateDir, pid: 999_999 });
      const gone = servers.pop();
      await new Promise((r) => gone?.close(r));
    }
    let started: Owner | null = null;
    const tmux = fakeTmux({ start: async () => (started = await fakeServe({ stateDir })) });
    const r = await ensureServe(args(stateDir, tmux, { alive: (pid) => pid === process.pid }));
    assert.ok(r.ok && r.started, JSON.stringify(r));
    assert.deepEqual(r.owner, started);
    assert.deepEqual(tmux.calls.slice(0, 2), ['has-session', 'new-session']);
  }
});

test("whyStopped: a port taken says what holds it most often; else the last error, never the line of Node's version", () => {
  const node = 'file:///x/web.js:264\n  throw new Error(`opening the listener`)\n\nError: opening the listener on 127.0.0.1:7433\n  [cause]: Error: listen EADDRINUSE: address already in use 127.0.0.1:7433\n}\n\nNode.js v22.23.5';
  assert.match(whyStopped(node), /^127\.0\.0\.1:7433 is taken/);
  assert.equal(whyStopped('starting\nTypeError: x is not a function\n    at y\n\nNode.js v22.23.5\n'), 'TypeError: x is not a function');
  assert.equal(whyStopped('just a line\nNode.js v22.0.0'), 'just a line');
  assert.equal(whyStopped(''), 'no reason in its log');
});

test('ensureServe: two at once start one serve, and both get it', async () => {
  const stateDir = stateOf();
  const tmux = fakeTmux({ start: () => fakeServe({ stateDir }) });
  const [a, b] = await Promise.all([ensureServe(args(stateDir, tmux)), ensureServe(args(stateDir, tmux))]);
  assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
  assert.deepEqual(a.owner, b.owner);
  assert.equal(tmux.calls.filter((c) => c === 'new-session').length, 1);
});

test('ensureServe: no tmux, a serve that stops as it starts, and one that never answers, each say so', async () => {
  const none = await ensureServe(args(stateOf(), fakeTmux({ start: async () => undefined, missing: true })));
  assert.ok(!none.ok && none.reason === 'no_tmux');

  const stateDir = stateOf();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serveLog(stateDir), `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')}\nError: listen EADDRINUSE 127.0.0.1:7433\n`);
  const failed = await ensureServe(args(stateDir, fakeTmux({ start: async () => undefined, alive: () => false })));
  assert.ok(!failed.ok && failed.reason === 'serve_failed', JSON.stringify(failed));
  assert.match(failed.message, /^cchand serve stopped as it started: 127\.0\.0\.1:7433 is taken: another cchand serve may run there/);
  assert.match(failed.message, /EADDRINUSE/);
  assert.doesNotMatch(failed.message, /line 10\n/, 'only its last lines');

  const silent = await ensureServe(args(stateOf(), fakeTmux({ start: async () => undefined })));
  assert.ok(!silent.ok && silent.reason === 'timeout', JSON.stringify(silent));
});

test('cchand serve --ensure --print: starts serve in tmux once, prints owner.json, and finds it running after', async () => {
  const home = serverHome();
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  // tmux that runs the command in the background, and says the session lives while that process does.
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\ncase "$1" in\n  has-session) [ -f "$HOME/tmux.pid" ] && kill -0 "$(cat "$HOME/tmux.pid")" 2>/dev/null;;\n  new-session) sh -c "$5" </dev/null >/dev/null 2>&1 & echo $! > "$HOME/tmux.pid";;\nesac\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  delete env['CLAUDE_CONFIG_DIR'];
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const port = String(20_000 + Math.floor(Math.random() * 20_000));
  const run = (): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, 'serve', '--ensure', '--print', '--port', port], { env });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      child.once('exit', (code) => resolve({ code, out }));
    });
  const stateDir = path.join(home, '.cchand');
  try {
    const first = await run();
    assert.equal(first.code, 0, first.out);
    const owner = await readOwner({ stateDir });
    assert.deepEqual(JSON.parse(first.out), { ...owner, started: true });
    const second = await run();
    assert.deepEqual(JSON.parse(second.out), { ...owner, started: false }, 'the same serve');
  } finally {
    const owner = await readOwner({ stateDir });
    if (owner !== null) process.kill(owner.pid, 'SIGTERM');
    for (let i = 0; i < 50 && fs.existsSync(ownerFiles(stateDir).file); i++) await new Promise((r) => setTimeout(r, 50));
  }
});
