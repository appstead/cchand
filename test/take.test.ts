// A session from laptop A to laptop B through the server, end to end: real git, real cchand on the server, A's and B's
// homes apart. B's checkout is a clone of the same origin as A's; nothing in it but the branch handoff/<id> changes.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readHandoff } from '../src/handoff.js';
import { handleHook } from '../src/hook.js';
import { helloLaptop } from '../src/laptops.js';
import { laptopNamed, pullSession, pushSession } from '../src/laptop.js';
import { readMoved, readParked } from '../src/parked-records.js';
import { parseSessionId, type SessionId } from '../src/session-id.js';
import { TAKE_STEPS, takeSession } from '../src/take.js';
import { folderOf } from '../src/transcript.js';
import { clone, CLI_SCRIPT, fakeRemote, git, laptopWithSession, LINUX, MAC, server, sessionLine, tmp } from './helpers.js';

const parsed = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(parsed);
const id = parsed;
const NOW = Date.now();
const OLD = NOW - 10 * 60_000;
const cli = { node: process.execPath, script: CLI_SCRIPT };

/** Laptop B: a clone of A's origin, with a session of its own in it, so that B knows the checkout. */
function laptopB(origin: string): { claudeDir: string; stateDir: string; checkout: string } {
  const checkout = clone(origin, 'b');
  const home = tmp('b-home');
  const claudeDir = path.join(home, '.claude');
  const own = 'b0000000-0000-4000-8000-000000000001';
  const file = path.join(claudeDir, 'projects', folderOf(checkout), `${own}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sessionLine({ id: own, n: 1, cwd: checkout }));
  return { claudeDir, stateDir: path.join(home, '.cchand'), checkout };
}

/** A sent the session to wait on the server for B. */
async function sentForB(): Promise<{ a: ReturnType<typeof laptopWithSession>; b: ReturnType<typeof laptopB>; s: ReturnType<typeof server>; remote: ReturnType<typeof fakeRemote> }> {
  const a = laptopWithSession({ id, oldMs: OLD });
  const s = server();
  const remote = fakeRemote(s);
  await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW });
  const pushed = await pushSession({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, remote, cli, nowMs: NOW, id, cwd: path.join(a.repo, 'pkg'), laptop: MAC, forLaptop: LINUX, fork: false });
  assert.ok(pushed.ok, JSON.stringify(pushed));
  assert.equal(pushed.attach, null, 'nothing to join: it waits');
  return { a, b: laptopB(git(a.repo, 'config', 'remote.origin.url')), s, remote };
}

const take = (args: { b: ReturnType<typeof laptopB>; remote: ReturnType<typeof fakeRemote> } & Partial<{ into: string; anyway: boolean; as: typeof MAC }>) =>
  takeSession({ claudeDir: args.b.claudeDir, stateDir: args.b.stateDir, remote: args.remote, id, laptop: args.as ?? LINUX, into: args.into ?? null, anyway: args.anyway ?? false });

test('push --for, then take: B gets the work as a branch of its own checkout and the transcript beside its sessions', async () => {
  const { a, b, s, remote } = await sentForB();
  assert.equal(fs.existsSync(path.join(s.home, 'tmux.log')), false, 'claude does not start on the server');
  assert.equal((await readHandoff({ stateDir: a.stateDir, id }))?.for, 'thinkpad');
  const before = git(b.checkout, 'status', '--porcelain', '--branch');

  const steps: string[] = [];
  const r = await takeSession({ claudeDir: b.claudeDir, stateDir: b.stateDir, remote, id, laptop: LINUX, into: null, anyway: false, onStep: (s) => steps.push(s) });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(steps, TAKE_STEPS.map((s) => s.key));
  assert.deepEqual([r.checkout, r.cwd, r.branch, r.outcome.kind], [b.checkout, b.checkout, `handoff/${id}`, 'created'], 'pkg/ is only on the branch');
  assert.equal(git(b.checkout, 'show', `handoff/${id}:pkg/wip.txt`), 'unsaved');
  assert.equal(git(b.checkout, 'status', '--porcelain', '--branch'), before, "B's checkout is untouched");
  assert.equal(fs.readFileSync(path.join(b.claudeDir, 'projects', folderOf(b.checkout), `${id}.jsonl`), 'utf8'), fs.readFileSync(a.transcript, 'utf8'));
  assert.equal(await readParked({ home: s.home, id }), null);
  assert.deepEqual((await readMoved({ home: s.home, id }))?.to, LINUX);
  assert.equal(fs.existsSync(path.join(s.home, '.cchand', 'outgoing', id)), false);

  // A asks for it back: the server says where it went, and A keeps that.
  const back = await pullSession({ claudeDir: a.claudeDir, stateDir: a.stateDir, remote, id });
  assert.ok(!back.ok && back.reason === 'moved', JSON.stringify(back));
  assert.equal((await readHandoff({ stateDir: a.stateDir, id }))?.moved?.to, 'thinkpad');
  const hook = await handleHook({ payload: { session_id: id, hook_event_name: 'SessionStart', source: 'resume' }, stateDir: a.stateDir, nowMs: NOW });
  assert.equal(hook.exitCode, 2);
  assert.match(hook.stderr ?? '', /went on on thinkpad/);

  const again = await pushSession({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, remote, cli, nowMs: NOW, id, cwd: path.join(a.repo, 'pkg'), laptop: MAC, forLaptop: null, fork: false });
  assert.ok(!again.ok && again.reason === 'moved', 'sending it again would split it');
  const fork = await pushSession({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, remote, cli, nowMs: NOW, id, cwd: path.join(a.repo, 'pkg'), laptop: MAC, forLaptop: null, fork: true });
  assert.ok(fork.ok, JSON.stringify(fork));
  assert.equal(fork.forkOf, id);
  assert.notEqual(fork.id, id);
  const forked = path.join(s.home, '.cchand', 'claude', 'projects', folderOf(path.join(s.home, '.cchand', 'work', fork.id, 'pkg')), `${fork.id}.jsonl`);
  assert.ok(fs.readFileSync(forked, 'utf8').split('\n').filter((l) => l !== '').every((l) => (JSON.parse(l) as { sessionId: SessionId }).sessionId === fork.id), 'the copy is a session of its own');
  assert.equal((await readHandoff({ stateDir: a.stateDir, id }))?.moved?.to, 'thinkpad', 'the session here is as it was');
});

test('take: a session that waits for another laptop is refused unless asked; one B has no checkout of asks for one', async () => {
  const { b, s, remote } = await sentForB();
  const other = await take({ b, remote, as: MAC });
  assert.ok(!other.ok && other.reason === 'not_for_you', JSON.stringify(other));

  const none = { ...laptopB(git(b.checkout, 'config', 'remote.origin.url')), claudeDir: path.join(tmp('empty'), '.claude') };
  const asked = await take({ b: none, remote });
  assert.ok(!asked.ok && asked.reason === 'need_checkout', JSON.stringify(asked));
  const elsewhere = laptopWithSession({ id: 'c0000000-0000-4000-8000-000000000002', oldMs: OLD });
  const wrong = await take({ b, remote, into: elsewhere.repo });
  assert.ok(!wrong.ok && wrong.reason === 'wrong_checkout', JSON.stringify(wrong));
  assert.notEqual(await readParked({ home: s.home, id }), null, 'it still waits');

  const named = await take({ b: none, remote, into: path.join(b.checkout, '.') });
  assert.ok(named.ok, JSON.stringify(named));
  assert.equal(named.checkout, b.checkout);
});

test('take: a copy of the session B has already and that went on stays as it is; the one taken is a session of its own', async () => {
  const { b, remote } = await sentForB();
  const mine = path.join(b.claudeDir, 'projects', folderOf(b.checkout), `${id}.jsonl`);
  const cwd = '/elsewhere';
  const text = sessionLine({ id, n: 1, cwd }) + sessionLine({ id, n: 'b only', cwd });
  fs.writeFileSync(mine, text);
  const r = await take({ b, remote });
  assert.ok(r.ok && r.outcome.kind === 'forked', JSON.stringify(r));
  assert.equal(fs.readFileSync(mine, 'utf8'), text);
  assert.notEqual(r.outcome.fork.id, id);
});

test('laptopNamed: by id, by a name only one has; a name several have, or none, is refused with the choice', () => {
  const twin = { ...LINUX, id: MAC.id.replace('3f', '4f') as typeof MAC.id, name: 'mac' };
  assert.deepEqual(laptopNamed({ laptops: [MAC, LINUX], named: 'thinkpad' }), { ok: true, laptop: LINUX });
  assert.deepEqual(laptopNamed({ laptops: [MAC, twin], named: MAC.id }), { ok: true, laptop: MAC });
  const both = laptopNamed({ laptops: [MAC, twin], named: 'mac' });
  assert.ok(!both.ok && both.reason === 'ambiguous_laptop' && both.message.includes(twin.id));
  const none = laptopNamed({ laptops: [MAC], named: 'pc' });
  assert.ok(!none.ok && none.reason === 'unknown_laptop' && none.message.includes('mac'));
});

test('a session that runs on the server goes to B: release --for there, then take', async () => {
  const a = laptopWithSession({ id, oldMs: OLD });
  const s = server();
  const remote = fakeRemote(s);
  await helloLaptop({ home: s.home, laptop: LINUX, nowMs: NOW });
  const pushed = await pushSession({ claudeDir: a.claudeDir, stateDir: a.stateDir, home: a.home, remote, cli, nowMs: NOW, id, cwd: path.join(a.repo, 'pkg'), laptop: MAC, forLaptop: null, fork: false });
  assert.ok(pushed.ok, JSON.stringify(pushed));
  const serverCwd = path.join(s.home, '.cchand', 'work', id, 'pkg');
  const serverTranscript = path.join(s.home, '.cchand', 'claude', 'projects', folderOf(serverCwd), `${id}.jsonl`);
  fs.appendFileSync(serverTranscript, sessionLine({ id, n: 3, cwd: serverCwd }));
  fs.writeFileSync(path.join(serverCwd, 'server.txt'), 'from the server\n');
  fs.utimesSync(serverTranscript, new Date(OLD), new Date(OLD));
  const parked = await remote.run('cchand', ['release', id, '--for', LINUX.id]);
  assert.equal(parked.code, 0, parked.stdout);

  const b = laptopB(git(a.repo, 'config', 'remote.origin.url'));
  fs.mkdirSync(path.join(b.checkout, 'pkg'));
  const r = await take({ b, remote });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.cwd, path.join(b.checkout, 'pkg'), 'where it ran in the checkout');
  assert.equal(git(b.checkout, 'show', `handoff/${id}:pkg/server.txt`), 'from the server');
  assert.match(fs.readFileSync(path.join(b.claudeDir, 'projects', folderOf(r.cwd), `${id}.jsonl`), 'utf8'), /"n":3/);
  assert.equal(fs.existsSync(path.join(s.home, '.cchand', 'work', id)), false);
});
