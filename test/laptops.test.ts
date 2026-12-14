// Several laptops on one server: each has its own id and its own socket there, and one laptop never takes another's.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sayHello } from '../src/connect.js';
import { exec, type ExecResult } from '../src/exec.js';
import { defaultLaptopName, ensureLaptop, parseLaptopId, parseLaptopName, readLaptop, renameLaptop } from '../src/laptop-id.js';
import { knownLaptops, readOrigin } from '../src/laptops.js';
import { takeLock } from '../src/lock.js';
import type { Remote } from '../src/remote.js';
import { serverPaths } from '../src/server-paths.js';
import { parseSessionId } from '../src/session-id.js';
import { LINUX, MAC, serverHome, tmp } from './helpers.js';

const cliScript = fileURLToPath(new URL('../src/cli.js', import.meta.url));

/** cchand on a server whose home is `home`, run here as ssh would run it there. */
const cchand = (home: string, ...args: string[]): Promise<ExecResult> => exec(process.execPath, [cliScript, ...args], { cwd: home, env: { ...process.env, HOME: home } });

const answerOf = (r: ExecResult): Record<string, unknown> => JSON.parse(r.stdout) as Record<string, unknown>;

/** A socket something listens on, as a live tunnel's is. */
async function listen(socket: string): Promise<net.Server> {
  await fs.promises.mkdir(path.dirname(socket), { recursive: true });
  const server = net.createServer((c) => c.end());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return server;
}

test('a laptop gets its id once and keeps it; a new name changes only the name', async () => {
  const stateDir = path.join(tmp('laptop'), '.cchand');
  assert.equal(await readLaptop({ stateDir }), null);
  const first = await ensureLaptop({ stateDir, hostname: 'Yurii-MacBook.local' });
  assert.notEqual(parseLaptopId(first.id), null);
  assert.equal(first.name, 'Yurii-MacBook');
  assert.deepEqual(await ensureLaptop({ stateDir, hostname: 'other' }), first, 'made once');
  assert.deepEqual(await renameLaptop({ stateDir, hostname: 'other', name: ' work mac ' }), { id: first.id, name: 'work mac' });
  assert.equal((fs.statSync(path.join(stateDir, 'laptop.json')).mode & 0o777).toString(8), '600');

  fs.writeFileSync(path.join(stateDir, 'laptop.json'), '{"id":"../x","name":"mac"}');
  await assert.rejects(ensureLaptop({ stateDir, hostname: 'h' }), /not a laptop record/, 'a broken record is an error, never a new id');
});

test("a laptop's id is a lower-case UUID, and its name 1 to 40 printable characters", () => {
  for (const bad of ['', '../etc', MAC.id.toUpperCase(), `${MAC.id}.sock`, 42]) assert.equal(parseLaptopId(bad), null, String(bad));
  for (const bad of ['', '   ', 'x'.repeat(41), 'a\nb', 'a\u0000b', 'evil‮', 'a b', 7]) assert.equal(parseLaptopName(bad), null, JSON.stringify(bad));
  assert.equal(parseLaptopName('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(parseLaptopName('Юрків ноут 💻'), 'Юрків ноут 💻');
  assert.equal(defaultLaptopName('\u0007.local'), 'laptop');
});

test('one connect at a time: a second process is refused, a lock left by a dead one is taken over', async () => {
  const file = path.join(tmp('lock'), 'connect', 'x.lock');
  const first = await takeLock({ file, pid: 100, alive: (pid) => pid === 100 });
  assert.ok(first.ok);
  assert.deepEqual(await takeLock({ file, pid: 200, alive: (pid) => pid === 100 }), { ok: false, pid: 100 });

  const afterCrash = await takeLock({ file, pid: 300, alive: () => false });
  assert.ok(afterCrash.ok, 'the owner is gone');
  await first.release();
  assert.equal(fs.readFileSync(file, 'utf8'), '300\n', 'a release removes only its own lock');
  await afterCrash.release();
  assert.equal(fs.existsSync(file), false);
});

test('laptop hello: two laptops get two sockets, and neither touches the other\'s live tunnel', async () => {
  const home = serverHome();
  const mac = await cchand(home, 'laptop', 'hello', '--id', MAC.id, '--name', MAC.name);
  assert.equal(mac.code, 0, mac.stderr);
  assert.equal(answerOf(mac)['socket'], serverPaths(home).laptopSocket(MAC.id));
  const macTunnel = await listen(serverPaths(home).laptopSocket(MAC.id));
  try {
    const linux = await cchand(home, 'laptop', 'hello', '--id', LINUX.id, '--name', LINUX.name);
    assert.equal(answerOf(linux)['socket'], serverPaths(home).laptopSocket(LINUX.id));
    assert.ok(fs.existsSync(serverPaths(home).laptopSocket(MAC.id)), "the other laptop's socket stays");
    assert.deepEqual((await knownLaptops({ home })).map((l) => l.name).sort(), ['mac', 'thinkpad']);
  } finally {
    await new Promise((resolve) => macTunnel.close(resolve));
  }
  assert.equal((fs.statSync(serverPaths(home).laptops).mode & 0o777).toString(8), '700');
});

test('laptop hello: the socket its own dead tunnel left is removed, so ssh can bind again', async () => {
  const home = serverHome();
  const socket = serverPaths(home).laptopSocket(MAC.id);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  const r = await cchand(home, 'laptop', 'hello', '--id', MAC.id, '--name', 'renamed');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(socket), false);
  assert.deepEqual((await knownLaptops({ home })).map((l) => [l.id, l.name]), [[MAC.id, 'renamed']]);
});

test('laptop hello and accept: an id or a name out of form is refused, and nothing is written', async () => {
  const home = serverHome();
  for (const args of [
    ['--id', '../../.ssh/authorized_keys', '--name', 'x'],
    ['--id', MAC.id, '--name', 'a\nb'],
    ['--id', MAC.id],
  ]) {
    const r = await cchand(home, 'laptop', 'hello', ...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(answerOf(r)['reason'], 'bad_laptop');
  }
  assert.equal(fs.existsSync(serverPaths(home).laptops), false);

  const session = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
  assert.ok(session);
  const accepted = await cchand(home, 'accept', session, '--from', MAC.id);
  assert.deepEqual([accepted.code, answerOf(accepted)['reason']], [1, 'bad_laptop'], 'a laptop named by half');
  assert.equal(await readOrigin({ home, id: session }), null);
});

/** A server reached by a fake ssh: `cchand` runs here with the server's home, or `answer` stands in for it. */
function remoteOf({ home, answer }: { home: string; answer?: ExecResult }): Remote {
  return {
    host: 'droplet',
    run: async (command, args) => (answer !== undefined ? answer : command === 'cchand' ? cchand(home, ...args) : { code: 127, stdout: '', stderr: `${command}: not found` }),
    upload: async () => undefined,
    download: async () => undefined,
  };
}

test('sayHello: the tunnel ends where the server says, only at this laptop\'s socket under its home', async () => {
  const home = serverHome();
  assert.deepEqual(await sayHello({ remote: remoteOf({ home }), laptop: MAC }), { ok: true, socket: serverPaths(home).laptopSocket(MAC.id) });

  const elsewhere = (socket: string) => remoteOf({ home, answer: { code: 0, stdout: JSON.stringify({ ok: true, socket }), stderr: '' } });
  for (const socket of [`${home}/.cchand/laptop.sock`, `${home}/.cchand/laptops/${LINUX.id}.sock`, `relative/.cchand/laptops/${MAC.id}.sock`, `/x/../${home}/.cchand/laptops/${MAC.id}.sock`, `/a:b/.cchand/laptops/${MAC.id}.sock`]) {
    const r = await sayHello({ remote: elsewhere(socket), laptop: MAC });
    assert.equal(r.ok, false, socket);
  }

  const old = await sayHello({ remote: remoteOf({ home, answer: { code: 2, stdout: '', stderr: 'cchand laptop: not implemented yet' } }), laptop: MAC });
  assert.deepEqual(old, { ok: false, reachable: true, message: 'cchand on droplet did not take this laptop (cchand laptop: not implemented yet): update it there' });
  const away = await sayHello({ remote: remoteOf({ home, answer: { code: 255, stdout: '', stderr: 'ssh: connect to host droplet port 22: Connection refused' } }), laptop: MAC });
  assert.deepEqual(away, { ok: false, reachable: false, message: 'ssh: connect to host droplet port 22: Connection refused' });
});
