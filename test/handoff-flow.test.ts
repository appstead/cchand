// A session from the laptop to the server and back, end to end: real git, real cchand on both sides, two temporary
// homes. The server is reached through a fake Remote that runs on this machine; on it, `claude` and `tmux` are fakes.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from '../src/exec.js';
import { readHandoff } from '../src/handoff.js';
import { pullSession, pushSession } from '../src/laptop.js';
import type { Remote } from '../src/remote.js';
import { parseSessionId } from '../src/session-id.js';
import { folderOf } from '../src/transcript.js';
import { git, machines, tmp } from './helpers.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const cli = { node: process.execPath, script: fileURLToPath(new URL('../src/cli.js', import.meta.url)) };
const NOW = Date.now();
const OLD = new Date(NOW - 10 * 60_000);
const line = (n: number | string, cwd: string): string => `${JSON.stringify({ sessionId: id, cwd, n })}\n`;

/** A server home with fake `claude` and `tmux` first on its PATH; tmux writes what it was asked to `tmux.log`. */
function server(): { home: string; bin: string } {
  const home = tmp('server-home');
  const bin = tmp('server-bin');
  const script = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script('claude', `case "$1" in --version) echo "2.1.337 (Claude Code)";; auth) echo '{"loggedIn":true,"loginExpiresAt":null}';; esac`);
  script('tmux', `echo "$*" >> "$HOME/tmux.log"\ncase "$1" in has-session) exit 1;; esac`);
  return { home, bin };
}

function fakeRemote({ home, bin }: { home: string; bin: string }): Remote {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}` };
  delete env['CLAUDE_CONFIG_DIR'];
  return {
    host: 'droplet',
    run: (command, args, options = {}) =>
      command === 'cchand' ? exec(cli.node, [cli.script, ...args], { cwd: home, env: { ...env, ...options.env } }) : exec(command, args, { cwd: home, env: { ...env, ...options.env } }),
    upload: ({ from, to }) => fs.promises.cp(from, path.join(home, to), { recursive: true }),
    download: ({ from, to }) => fs.promises.cp(path.join(home, from), to, { recursive: true }),
  };
}

/** A laptop with a session in a repo: committed work, unsaved work, a transcript and some settings. */
function laptop(): { home: string; claudeDir: string; stateDir: string; repo: string; transcript: string } {
  const { laptop: repo } = machines();
  fs.mkdirSync(path.join(repo, 'pkg'));
  fs.writeFileSync(path.join(repo, 'pkg', 'wip.txt'), 'unsaved\n');
  const home = tmp('laptop-home');
  const claudeDir = path.join(home, '.claude');
  const cwd = path.join(repo, 'pkg');
  const transcript = path.join(claudeDir, 'projects', folderOf(cwd), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, line(1, cwd) + line(2, cwd));
  fs.utimesSync(transcript, OLD, OLD);
  fs.mkdirSync(path.join(claudeDir, 'agents'));
  fs.writeFileSync(path.join(claudeDir, 'agents', 'planner.md'), '# Planner\n');
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `${home}/bin/guard` }] }] } }));
  return { home, claudeDir, stateDir: path.join(home, '.cchand'), repo, transcript };
}

test('push, then pull: the session, its unsaved work and the settings go; the server work and transcript come back', async () => {
  const l = laptop();
  const s = server();
  const remote = fakeRemote(s);
  const cwd = path.join(l.repo, 'pkg');

  const pushed = await pushSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, remote, cli, nowMs: NOW, id: null, cwd });
  assert.ok(pushed.ok, JSON.stringify(pushed));
  assert.deepEqual(pushed.hooksWithLocalPaths, ['PreToolUse']);
  assert.equal(pushed.wholeHistory, true, 'the server had none of the repository');
  assert.deepEqual(pushed.attach, ['ssh', 'droplet', '-t', 'tmux', 'attach-session', '-t', `=cchand-${id}`]);

  const work = path.join(s.home, '.cchand', 'work', id);
  const serverCwd = path.join(work, 'pkg');
  assert.equal(fs.readFileSync(path.join(serverCwd, 'wip.txt'), 'utf8'), 'unsaved\n', 'the unsaved work is checked out there');
  const serverClaude = path.join(s.home, '.cchand', 'claude');
  const serverTranscript = path.join(serverClaude, 'projects', folderOf(serverCwd), `${id}.jsonl`);
  assert.equal(fs.readFileSync(serverTranscript, 'utf8'), fs.readFileSync(l.transcript, 'utf8'));
  assert.equal(fs.readFileSync(path.join(serverClaude, 'agents', 'planner.md'), 'utf8'), '# Planner\n');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(serverClaude, 'settings.json'), 'utf8')).hooks).sort(), ['Notification', 'PreToolUse', 'Stop']);
  assert.equal(fs.existsSync(path.join(s.home, '.claude')), false, "the server's own ~/.claude is not touched");
  assert.match(fs.readFileSync(path.join(s.home, 'tmux.log'), 'utf8'), new RegExp(`new-session -d -s cchand-${id} -c ${serverCwd} -e CLAUDE_CONFIG_DIR=${serverClaude} -- claude --resume ${id}`));
  assert.equal((await readHandoff({ stateDir: l.stateDir, id }))?.host, 'droplet');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(l.claudeDir, 'settings.json'), 'utf8')).hooks).sort(), ['PreToolUse', 'SessionStart']);
  assert.equal(fs.existsSync(path.join(s.home, '.cchand', 'incoming', id)), false, 'what arrived is cleaned up');

  const again = await pushSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, remote, cli, nowMs: NOW, id, cwd });
  assert.ok(!again.ok && again.reason === 'handed_off', 'a session away is not sent twice');

  // The server goes on: claude writes, the agent changes a file.
  fs.appendFileSync(serverTranscript, line(3, serverCwd));
  fs.utimesSync(serverTranscript, OLD, OLD);
  fs.writeFileSync(path.join(serverCwd, 'server.txt'), 'from the server\n');

  const pulled = await pullSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, remote, id });
  assert.ok(pulled.ok, JSON.stringify(pulled));
  assert.equal(pulled.outcome.kind, 'updated');
  assert.equal(pulled.branch, `handoff/${id}`);
  assert.equal(pulled.from, 'feat/x');
  assert.equal(fs.readFileSync(l.transcript, 'utf8'), line(1, cwd) + line(2, cwd) + line(3, serverCwd));
  assert.equal(git(l.repo, 'show', `handoff/${id}:pkg/server.txt`), 'from the server');
  assert.equal(git(l.repo, 'show', `handoff/${id}:pkg/wip.txt`), 'unsaved');
  assert.equal(git(l.repo, 'branch', '--show-current'), 'feat/x', 'the checkout here is untouched');
  assert.equal(await readHandoff({ stateDir: l.stateDir, id }), null);
  assert.match(fs.readFileSync(path.join(s.home, 'tmux.log'), 'utf8'), new RegExp(`kill-session -t =cchand-${id}`));
  assert.equal(fs.existsSync(work), false, "the server's checkout is gone once the laptop has the session");
  assert.equal(fs.existsSync(serverTranscript), true, 'the server keeps its transcript as history');
});

test('push: a server where claude is not signed in is refused before anything is sent', async () => {
  const l = laptop();
  const s = server();
  fs.writeFileSync(path.join(s.bin, 'claude'), `#!/bin/sh\ncase "$1" in --version) echo "2.1.337";; auth) echo '{"loggedIn":false,"loginExpiresAt":null}'; exit 1;; esac\n`, { mode: 0o755 });
  const r = await pushSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, remote: fakeRemote(s), cli, nowMs: NOW, id, cwd: path.join(l.repo, 'pkg') });
  assert.ok(!r.ok && r.reason === 'server_not_ready');
  assert.equal(r.readiness?.login.state, 'signed-out');
  assert.equal(fs.existsSync(path.join(s.home, '.cchand')), false);
  assert.equal(await readHandoff({ stateDir: l.stateDir, id }), null);
});

test('push: unsaved work that holds a credential is refused, named by file, and nothing is sent', async () => {
  const l = laptop();
  const s = server();
  fs.writeFileSync(path.join(l.repo, 'pkg', 'deploy.sh'), `KEY=AKIA${'IOSFODNN7EXAMPLE'}\n`);
  const r = await pushSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, remote: fakeRemote(s), cli, nowMs: NOW, id, cwd: path.join(l.repo, 'pkg') });
  assert.ok(!r.ok && r.reason === 'secrets');
  assert.deepEqual(r.findings?.map((f) => f.file), ['pkg/deploy.sh']);
  assert.equal(fs.existsSync(path.join(s.home, '.cchand', 'incoming')), false);
});

test('push: a session being written right now is refused', async () => {
  const l = laptop();
  fs.utimesSync(l.transcript, new Date(NOW), new Date(NOW));
  const r = await pushSession({ claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, remote: fakeRemote(server()), cli, nowMs: NOW, id, cwd: path.join(l.repo, 'pkg') });
  assert.ok(!r.ok && r.reason === 'active');
});
