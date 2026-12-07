// The built command, as a user runs it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('cchand --version prints the version of package.json', () => {
  const pkg: unknown = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const expected = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  const r = run('--version');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), expected);
});

test('cchand with a command that is not written yet says so and exits with 2', () => {
  const r = run('push');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not implemented yet/);
});

test('cchand with an unknown command exits with 2 and shows the help', () => {
  const r = run('nope');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command: nope/);
  assert.match(r.stderr, /Usage: cchand/);
});
