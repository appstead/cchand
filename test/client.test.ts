// The laptop's client as the server reaches it, through a real Unix socket: the five methods, and every refusal.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { LOG, nextPause, serveClient } from '../src/connect.js';
import type { Runner } from '../src/exec.js';
import { confirmHandoff, fetchSession, laptopList, returnSession } from '../src/laptop-link.js';
import { readHandoff } from '../src/handoff.js';
import { sha256File } from '../src/hash.js';
import { accept, release } from '../src/server.js';
import { serverPaths } from '../src/server-paths.js';
import { parseSessionId } from '../src/session-id.js';
import { git, laptopWithSession, sessionLine, tmp } from './helpers.js';

const parsed = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(parsed);
const id = parsed;
const NOW = Date.now();
const OLD = NOW - 10 * 60_000;
const cli = { node: '/usr/bin/node', script: '/opt/cchand/dist/src/cli.js' };
const fakeTmux: Runner = { run: async (_c, args) => ({ code: args[0] === 'has-session' ? 1 : 0, stdout: '', stderr: '' }) };

async function client(): Promise<{ l: ReturnType<typeof laptopWithSession>; socket: string; close: () => Promise<void> }> {
  const l = laptopWithSession({ id, oldMs: OLD });
  const socket = path.join(l.stateDir, 'client.sock');
  const server = await serveClient({ socket, ctx: { claudeDir: l.claudeDir, stateDir: l.stateDir, home: l.home, nowMs: () => NOW, host: 'droplet', cli } });
  return { l, socket, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** A raw request, as anything on the server could send it. */
function post({ socket, method, body, verb = 'POST' }: { socket: string; method: string; body: string | Buffer; verb?: string }): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, method: verb, path: `/${method}` }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const parcel = (header: object, body: string): string => `CCHAND-PARCEL 1\n${JSON.stringify(header)}\n${body}`;

test('serveClient: the socket is the user\'s alone', async () => {
  const c = await client();
  try {
    assert.equal(fs.statSync(c.socket).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(c.socket)).mode & 0o777, 0o700);
  } finally {
    await c.close();
  }
});

test('the server takes a session through the client, as a push brings it, and gives it back', async () => {
  const c = await client();
  try {
    const listed = await laptopList({ socket: c.socket });
    assert.ok(listed.ok);
    assert.deepEqual(listed.sessions.map((s) => (s as { id: string }).id), [id]);

    const home = tmp('server-home');
    const paths = serverPaths(home);
    const fetched = await fetchSession({ socket: c.socket, id, base: null, dir: paths.incoming(id) });
    assert.ok(fetched.ok, JSON.stringify(fetched));
    assert.ok(fs.existsSync(path.join(paths.incoming(id), 'settings', 'agents', 'planner.md')), 'the settings come inside get-session');
    const accepted = await accept({ home, id, cli, runner: fakeTmux });
    assert.ok(accepted.ok, JSON.stringify(accepted));
    assert.equal(fs.readFileSync(path.join(accepted.cwd, 'wip.txt'), 'utf8'), 'unsaved\n');
    assert.equal(await readHandoff({ stateDir: c.l.stateDir, id }), null, 'nothing is recorded before the server confirms');
    assert.deepEqual(await confirmHandoff({ socket: c.socket, id, transcriptSha256: await sha256File(c.l.transcript) }), { ok: true });
    assert.equal((await readHandoff({ stateDir: c.l.stateDir, id }))?.host, 'droplet');
    assert.ok('SessionStart' in JSON.parse(fs.readFileSync(path.join(c.l.claudeDir, 'settings.json'), 'utf8')).hooks, 'the laptop warns when it is opened here');

    fs.writeFileSync(path.join(accepted.cwd, 'server.txt'), 'from the server\n');
    const transcript = fs.readdirSync(path.join(paths.claude, 'projects')).map((d) => path.join(paths.claude, 'projects', d, `${id}.jsonl`)).find((f) => fs.existsSync(f));
    assert.ok(transcript);
    fs.appendFileSync(transcript, sessionLine({ id, n: 3, cwd: accepted.cwd }));
    fs.utimesSync(transcript, new Date(OLD), new Date(OLD));
    const released = await release({ home, id, runner: fakeTmux, nowMs: NOW });
    assert.ok(released.ok, JSON.stringify(released));

    const back = await returnSession({ socket: c.socket, id, dir: paths.outgoing(id) });
    assert.deepEqual(back, { ok: true, outcome: 'updated', forkId: null, branch: `handoff/${id}`, writtenHereAfterHandoff: false });
    assert.equal(git(c.l.repo, 'show', `handoff/${id}:pkg/server.txt`), 'from the server');
    assert.match(fs.readFileSync(c.l.transcript, 'utf8'), /"n":3/);
    assert.equal(await readHandoff({ stateDir: c.l.stateDir, id }), null, 'back here: the handoff is over');

    const log = fs.readFileSync(path.join(c.l.stateDir, LOG), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; status: number });
    assert.deepEqual(log.map((e) => [e.method, e.status]), [['list', 200], ['get-session', 200], ['get-code', 200], ['confirm-handoff', 200], ['put-code', 200], ['put-session', 200]], 'every request is logged');
  } finally {
    await c.close();
  }
});

test('the client refuses what is not one of its methods, a session that is not its own, and arguments it does not take', async () => {
  const c = await client();
  try {
    const refused = async (method: string, body: string, status: number, reason: string, verb?: string) => {
      const r = await post({ socket: c.socket, method, body, ...(verb === undefined ? {} : { verb }) });
      assert.deepEqual([r.status, r.json['reason']], [status, reason], `${verb ?? 'POST'} ${method} ${body}`);
    };
    await refused('read-file', JSON.stringify({ path: '/Users/me/.ssh/id_ed25519' }), 404, 'no_such_method');
    await refused('exec', JSON.stringify({ command: 'id' }), 404, 'no_such_method');
    await refused('../list', '{}', 404, 'no_such_method');
    await refused('list', '', 405, 'post_only', 'GET');
    await refused('get-session', JSON.stringify({ id: '../../.claude.json' }), 400, 'bad_id');
    await refused('get-session', JSON.stringify({ id: 'A674947E-59DC-49D6-9E65-D665E9AE4821' }), 400, 'bad_id');
    await refused('get-session', JSON.stringify({ id: '0b5a3f0e-1c1d-4e7a-9a43-7d1b2c3d4e5f' }), 404, 'unknown_session');
    await refused('get-session', JSON.stringify({ id, path: '/etc/passwd' }), 400, 'bad_args');
    await refused('get-code', JSON.stringify({ id, cwd: '/Users/me/.ssh' }), 400, 'bad_args');
    await refused('get-code', JSON.stringify({ id, base: '--upload-pack=sh' }), 400, 'bad_args');
    await refused('get-session', 'not json', 400, 'bad_args');
    const lines = fs.readFileSync(path.join(c.l.stateDir, LOG), 'utf8').trim().split('\n');
    assert.equal(lines.length, 11, 'refusals are logged too');
  } finally {
    await c.close();
  }
});

test('put-session and put-code take only their one file, and write nothing for a parcel that names another place', async () => {
  const c = await client();
  try {
    const before = fs.readFileSync(c.l.transcript, 'utf8');
    const file = (p: string) => ({ path: p, size: 1, sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' });
    for (const p of ['../../.ssh/authorized_keys', '/etc/passwd', 'settings/agents/x.md', 'C:/x', 'a\\b']) {
      const r = await post({ socket: c.socket, method: 'put-session', body: parcel({ meta: { id }, files: [file(p)] }, 'x') });
      assert.deepEqual([r.status, r.json['reason']], [400, 'bad_parcel'], p);
    }
    const unknown = await post({ socket: c.socket, method: 'put-session', body: parcel({ meta: { id: '0b5a3f0e-1c1d-4e7a-9a43-7d1b2c3d4e5f' }, files: [] }, '') });
    assert.equal(unknown.json['reason'], 'unknown_session');
    const extra = await post({ socket: c.socket, method: 'put-code', body: parcel({ meta: { id, head: 'a'.repeat(40), dir: '/tmp' }, files: [] }, '') });
    assert.equal(extra.json['reason'], 'bad_parcel');
    assert.equal(fs.readFileSync(c.l.transcript, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(c.l.home, '.ssh')), false);
  } finally {
    await c.close();
  }
});

test('get-code and get-session refuse work and settings that hold a credential, naming the file and never the value', async () => {
  const c = await client();
  try {
    const key = `AKIA${'IOSFODNN7EXAMPLE'}`;
    fs.writeFileSync(path.join(c.l.repo, 'pkg', 'deploy.sh'), `KEY=${key}\n`);
    const code = await post({ socket: c.socket, method: 'get-code', body: JSON.stringify({ id }) });
    assert.deepEqual([code.status, code.json['reason']], [422, 'secrets']);
    assert.deepEqual((code.json['findings'] as { file: string }[]).map((f) => f.file), ['pkg/deploy.sh']);
    fs.writeFileSync(path.join(c.l.claudeDir, 'agents', 'ops.md'), `token ${key}\n`);
    const session = await post({ socket: c.socket, method: 'get-session', body: JSON.stringify({ id }) });
    assert.deepEqual([session.status, session.json['reason']], [422, 'secrets']);
    assert.ok(!JSON.stringify([code.json, session.json]).includes(key));
  } finally {
    await c.close();
  }
});

test('confirm-handoff: recorded only for this machine\'s session, unchanged since it was sent, and only once', async () => {
  const c = await client();
  try {
    const sha = await sha256File(c.l.transcript);
    const refused = async (body: object, status: number, reason: string) => {
      const r = await post({ socket: c.socket, method: 'confirm-handoff', body: JSON.stringify(body) });
      assert.deepEqual([r.status, r.json['reason']], [status, reason], JSON.stringify(body));
    };
    await refused({ id: '../../.claude.json', transcriptSha256: sha }, 400, 'bad_id');
    await refused({ id, transcriptSha256: sha, host: 'evil.example' }, 400, 'bad_args');
    await refused({ id, transcriptSha256: 'abc' }, 400, 'bad_args');
    await refused({ id: '0b5a3f0e-1c1d-4e7a-9a43-7d1b2c3d4e5f', transcriptSha256: sha }, 404, 'unknown_session');
    await refused({ id, transcriptSha256: 'f'.repeat(64) }, 409, 'changed_here');
    assert.equal(await readHandoff({ stateDir: c.l.stateDir, id }), null);
    assert.deepEqual(await confirmHandoff({ socket: c.socket, id, transcriptSha256: sha }), { ok: true });
    await refused({ id, transcriptSha256: sha }, 409, 'handed_off');
  } finally {
    await c.close();
  }
});

test('nextPause: the pause doubles from a second up to thirty, and starts over after a tunnel that held', () => {
  assert.deepEqual([0, 1000, 2000, 16_000, 30_000].map((p) => nextPause({ previousMs: p, heldMs: 5000 })), [1000, 2000, 4000, 30_000, 30_000]);
  assert.equal(nextPause({ previousMs: 30_000, heldMs: 60_000 }), 1000);
});
