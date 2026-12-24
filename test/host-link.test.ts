// The plugin's link to a server: `serve --ensure --print` and `ssh -L`, faked on this machine; the server's owner socket
// is a small HTTP server that asks for its token. States, the proxy's list, reconnection, and no token in a log.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import type { ExecResult } from '../src/exec.js';
import { HostLink, Links, type Forward, type LinkState, type SshEdge } from '../src/host-link.js';
import { proxyToServers } from '../src/embed-api.js';
import { bearerMatches, prepareOwner, type Owner } from '../src/owner.js';
import { recordHandoff } from '../src/handoff.js';
import { knownServers, serversFile } from '../src/servers.js';
import { parseSessionId } from '../src/session-id.js';
import { serverHome } from './helpers.js';

const closers: (() => Promise<void>)[] = [];
test.after(() => Promise.all(closers.map((c) => c())));

/** A serve's owner socket: `/api/me` and `/api/sessions` for its token, and what it was asked. */
async function ownerServer(): Promise<{ owner: Owner; asked: string[] }> {
  const stateDir = path.join(serverHome(), '.cchand');
  const prepared = await prepareOwner({ stateDir });
  assert.ok(prepared.ok);
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method ?? ''} ${req.url ?? ''}`);
    const ok = bearerMatches({ header: req.headers.authorization, token: prepared.token });
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { ok: true, sessions: [], url: req.url } : { ok: false }));
  });
  await new Promise<void>((resolve) => server.listen(prepared.socket, resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { owner: { socket: prepared.socket, token: prepared.token, api: 1, version: '0.9.0', pid: process.pid }, asked };
}

const ran = (code: number, stdout = '', stderr = ''): ExecResult => ({ code, stdout, stderr });

/** ssh that answers `ensure` with what `answers` gives in turn, and forwards a local socket to the remote one here. */
function fakeSsh(answers: (() => ExecResult)[]): SshEdge & { forwards: { drop: () => void }[]; ensured: number } {
  const edge = {
    ensured: 0,
    forwards: [] as { drop: () => void }[],
    ensure: async () => {
      const next = answers[Math.min(edge.ensured, answers.length - 1)];
      edge.ensured += 1;
      assert.ok(next);
      return next();
    },
    forward: ({ local, remote }: { host: string; local: string; remote: string }): Forward => {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((c) => {
        const r = net.connect(remote);
        sockets.add(c).add(r);
        c.pipe(r).pipe(c);
        c.on('error', () => r.destroy());
        r.on('error', () => c.destroy());
      });
      server.listen(local);
      let close: (line: string) => void = () => undefined;
      const closed = new Promise<string>((resolve) => (close = resolve));
      const end = (line: string): void => {
        for (const s of sockets) s.destroy();
        server.close();
        close(line);
      };
      edge.forwards.push({ drop: () => end('Connection to droplet closed by remote host.') });
      return { closed, stop: () => end('stopped') };
    },
  };
  return edge;
}

const sleep = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(link: HostLink, state: LinkState['state']): Promise<LinkState> {
  for (let i = 0; i < 400; i++) {
    if (link.state().state === state) return link.state();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`still ${JSON.stringify(link.state())}, not ${state}`);
}

const call = (link: HostLink, method: string, route: string, query = '') => link.call({ method, route, query: new URLSearchParams(query), body: null });

test('HostLink: ready once the forwarded socket answers; the calls on the list go through with the token, no other does', async () => {
  const { owner, asked } = await ownerServer();
  const log: string[] = [];
  const ssh = fakeSsh([() => ran(0, `${JSON.stringify({ ...owner, started: true })}\n`)]);
  const link = new HostLink({ host: 'droplet', stateDir: path.join(serverHome(), '.cchand'), ssh, log: (l) => log.push(l), sleep });
  assert.equal((await call(link, 'GET', 'sessions')).status, 503, 'not before it is ready');
  link.start();
  try {
    assert.deepEqual(await until(link, 'ready'), { state: 'ready', version: '0.9.0', started: true });
    assert.ok(log.includes('cchand: started cchand serve on droplet'));
    const r = await call(link, 'GET', 'sessions', 'x=1');
    assert.deepEqual([r.status, (r.body as { url: string }).url], [200, '/api/sessions?x=1']);
    for (const [method, route] of [['POST', 'pair'], ['POST', 'miniapp/auth'], ['GET', 'devices'], ['DELETE', 'sessions']] as const) assert.equal((await call(link, method, route)).status, 404, `${method} ${route}`);
    assert.ok(!asked.some((a) => a.includes('pair') || a.includes('miniapp')), 'never reached the server');
    assert.ok(!log.join('\n').includes(owner.token), 'the token is in no log line');
    assert.ok(!JSON.stringify(link.state()).includes(owner.token));
  } finally {
    await link.stop();
  }
});

test('HostLink: ssh unreachable, no cchand there, another API, and serve failing each say so, and are tried again', async () => {
  const { owner } = await ownerServer();
  const cases: [ExecResult, LinkState['state'], RegExp][] = [
    [ran(255, '', 'ssh: connect to host droplet port 22: Connection refused\n'), 'unreachable', /Connection refused/],
    [ran(127, '', 'sh: cchand: command not found\n'), 'not_installed', /not installed on droplet/],
    [ran(0, JSON.stringify({ ...owner, api: 2 })), 'incompatible', /another API/],
    [ran(0, `token=${owner.token} garbage`), 'incompatible', /form this one does not know/],
    [ran(1, JSON.stringify({ ok: false, reason: 'no_tmux', message: 'tmux is not installed on the server' })), 'unreachable', /tmux is not installed/],
  ];
  for (const [answer, state, said] of cases) {
    const log: string[] = [];
    const ssh = fakeSsh([() => answer]);
    const link = new HostLink({ host: 'droplet', stateDir: path.join(serverHome(), '.cchand'), ssh, log: (l) => log.push(l), sleep: () => new Promise((r) => setTimeout(r, 5)) });
    link.start();
    try {
      const s = await until(link, state);
      assert.ok('error' in s && said.test(s.error), JSON.stringify(s));
      assert.ok('retryAt' in s && Number.isFinite(Date.parse(s.retryAt)));
      for (let i = 0; i < 100 && ssh.ensured < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(ssh.ensured >= 2, 'tried again');
      assert.ok(!log.join('\n').includes(owner.token) && !JSON.stringify(s).includes(owner.token), 'the token is in no log line or state');
    } finally {
      await link.stop();
    }
  }
});

test('HostLink: retry tries again at once instead of waiting out the pause', async () => {
  const ssh = fakeSsh([() => ran(255, '', 'ssh: timed out\n')]);
  const link = new HostLink({ host: 'droplet', stateDir: path.join(serverHome(), '.cchand'), ssh, log: () => undefined, sleep: (_ms, wake) => wake });
  link.start();
  try {
    await until(link, 'unreachable');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ssh.ensured, 1, 'it waits');
    link.retry();
    for (let i = 0; i < 100 && ssh.ensured < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(ssh.ensured, 2);
  } finally {
    await link.stop();
  }
});

test('HostLink: a forward that drops is opened again', async () => {
  const { owner } = await ownerServer();
  const ssh = fakeSsh([() => ran(0, JSON.stringify(owner))]);
  const link = new HostLink({ host: 'droplet', stateDir: path.join(serverHome(), '.cchand'), ssh, log: () => undefined, sleep });
  link.start();
  try {
    await until(link, 'ready');
    ssh.forwards[0]?.drop();
    for (let i = 0; i < 200 && ssh.forwards.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(ssh.forwards.length, 2);
    await until(link, 'ready');
    assert.equal((await call(link, 'GET', 'me')).status, 200);
  } finally {
    await link.stop();
  }
});

test('Links and the proxy: one link per server named; a server taken out is closed; an unknown name is 404', async () => {
  const { owner } = await ownerServer();
  const stateDir = path.join(serverHome(), '.cchand');
  const made: HostLink[] = [];
  const links = new Links((host) => {
    const link = new HostLink({ host, stateDir, ssh: fakeSsh([() => ran(0, JSON.stringify(owner))]), log: () => undefined, sleep });
    made.push(link);
    return link;
  });
  try {
    links.sync([{ name: 'oracle', ssh: 'oracle' }, { name: 'droplet', ssh: 'me@droplet' }]);
    links.sync([{ name: 'oracle', ssh: 'oracle' }, { name: 'droplet', ssh: 'me@droplet' }]);
    assert.equal(made.length, 2, 'a server already linked is not linked again');
    const droplet = links.get('droplet');
    assert.ok(droplet);
    await until(droplet, 'ready');
    const proxy = proxyToServers({ links });
    const r = await proxy({ method: 'GET', path: '/api/servers/droplet/sessions', query: new URLSearchParams(), body: null });
    assert.equal(r?.status, 200);
    assert.equal((await proxy({ method: 'GET', path: '/api/servers/nope/sessions', query: new URLSearchParams(), body: null }))?.status, 404);
    assert.equal(await proxy({ method: 'GET', path: '/api/other', query: new URLSearchParams(), body: null }), null);
    links.sync([{ name: 'oracle', ssh: 'oracle' }]);
    assert.equal(links.get('droplet'), undefined);
    for (let i = 0; i < 100 && fs.existsSync(path.join(stateDir, 'links')) && fs.readdirSync(path.join(stateDir, 'links')).length > 1; i++) await new Promise((r) => setTimeout(r, 10));
  } finally {
    await links.stopAll();
  }
});

test('knownServers: the ones added, then each host a session of this laptop is on; a file out of form is none', async () => {
  const stateDir = path.join(serverHome(), '.cchand');
  assert.deepEqual(await knownServers({ stateDir }), []);
  const at = new Date().toISOString();
  for (const [id, host] of [['a674947e-59dc-49d6-9e65-d665e9ae4821', 'me@droplet'], ['b674947e-59dc-49d6-9e65-d665e9ae4822', 'oracle']] as const) {
    const parsedId = parseSessionId(id);
    assert.ok(parsedId);
    await recordHandoff({ stateDir, handoff: { id: parsedId, host, sha256: 'a'.repeat(64), at, cwd: '/w' } });
  }
  fs.writeFileSync(serversFile(stateDir), JSON.stringify([{ name: 'oracle', ssh: 'oracle', reachableForPhone: true }, { name: '-oProxyCommand=x', ssh: 'x' }, 'junk']));
  assert.deepEqual(await knownServers({ stateDir }), [
    { name: 'oracle', ssh: 'oracle', reachableForPhone: true },
    { name: 'me@droplet', ssh: 'me@droplet', reachableForPhone: false },
  ]);
  fs.writeFileSync(serversFile(stateDir), '{not json');
  assert.deepEqual((await knownServers({ stateDir })).map((s) => s.name), ['me@droplet', 'oracle']);
});
