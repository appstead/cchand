// `cchand serve --embed`: the laptop's backend of the Claudestrator plugin, as the editor starts and talks to it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import { fileURLToPath } from 'node:url';
import { TOKEN_HEADER } from '../src/embed.js';
import { tmp } from './helpers.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function get({ port, path, headers = {} }: { port: number; path: string; headers?: Record<string, string> }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('serve --embed: one JSON line of port and token, a page and API for that token on a loopback Host only, gone when stdin closes', async () => {
  const home = tmp('embed-home');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDESTRATOR_WORKSPACE: '/elsewhere' };
  delete env['CLAUDE_CONFIG_DIR'];
  const child = spawn(process.execPath, [cli, 'serve', '--embed'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    const line = await new Promise<string>((resolve) => {
      let out = '';
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString();
        if (out.includes('\n')) resolve(out.split('\n')[0] ?? '');
      });
    });
    const first: unknown = JSON.parse(line);
    assert.ok(typeof first === 'object' && first !== null);
    assert.deepEqual(Object.keys(first).sort(), ['port', 'token']);
    const { port, token } = first as { port: number; token: string };
    assert.ok(Number.isInteger(port) && port > 0);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);

    const page = await get({ port, path: `/?token=${token}&embed=1&page=sessions` });
    assert.equal(page.status, 200);
    assert.match(page.text, /src="\/embed.js"/);
    assert.match(String(page.headers['content-security-policy']), /script-src 'self'.*font-src 'self'/);
    assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
    for (const p of ['/embed.js', '/console.css', '/onest-latin.woff2', '/onest-cyrillic.woff2', '/lib/dom.js', '/lib/bot.js', ...['app', 'header', 'host', 'icons', 'manage', 'moves', 'parts', 'servers', 'session', 'sessions', 'setup', 'tasks'].map((f) => `/console/${f}.js`)]) assert.equal((await get({ port, path: p })).status, 200, p);
    for (const p of ['/console/', '/console/../app.js', '/ui/embed.js', '/app.js']) assert.equal((await get({ port, path: p })).status, 404, p);
    for (const p of ['/app.js', '/embed.html', '/../package.json']) assert.equal((await get({ port, path: p })).status, 404, p);

    const me = await get({ port, path: '/api/me', headers: { [TOKEN_HEADER]: token } });
    assert.equal(me.status, 200);
    const body = JSON.parse(me.text) as { laptop: { name: string } };
    assert.ok(body.laptop.name.length > 0);
    for (const headers of [{}, { [TOKEN_HEADER]: 'A'.repeat(43) }, { authorization: `Bearer ${token}` }]) assert.equal((await get({ port, path: '/api/me', headers })).status, 403, JSON.stringify(headers));
    for (const host of ['evil.example', `localhost.evil.example:${port}`, `127.0.0.1:${port + 1}`]) assert.equal((await get({ port, path: '/api/me', headers: { host, [TOKEN_HEADER]: token } })).status, 421, host);

    const news = (headers: Record<string, string>) => get({ port, path: '/claudestrator/news', headers });
    assert.deepEqual([(await news({ 'x-claudestrator-token': token })).status, (await news({ 'x-claudestrator-token': token })).text], [200, 'null'], 'no server: nothing to say');
    for (const headers of [{}, { [TOKEN_HEADER]: token }, { 'x-claudestrator-token': 'A'.repeat(43) }]) assert.equal((await news(headers)).status, 403, JSON.stringify(headers));

    child.stdin.end();
    assert.equal(await exited, 0);
  } finally {
    child.kill('SIGKILL');
  }
});

test('serve --embed: SIGTERM stops it too', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmp('embed-home') };
  const child = spawn(process.execPath, [cli, 'serve', '--embed'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
});
