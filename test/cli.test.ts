// The built command, as a user runs it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const runIn = (config: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: config } });

test('cchand --version prints the version of package.json', () => {
  const pkg: unknown = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const expected = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? pkg.version : undefined;
  const r = run('--version');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), expected);
});

test('cchand ls lists the sessions of the config folder, and says so when there are none', () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'cchand-ls-'));
  assert.equal(runIn(config, 'ls').stdout, 'no sessions\n');
  const id = 'a674947e-59dc-49d6-9e65-d665e9ae4821';
  fs.mkdirSync(path.join(config, 'projects', '-work-api'), { recursive: true });
  fs.writeFileSync(path.join(config, 'projects', '-work-api', `${id}.jsonl`), `${JSON.stringify({ cwd: '/work/api' })}\n`);
  const r = runIn(config, 'ls');
  assert.equal(r.status, 0);
  assert.match(r.stdout, new RegExp(`^${id}  active  .*  /work/api\n$`));
});

test('cchand with a command that is not written yet says so and exits with 2', () => {
  const r = run('pull');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not implemented yet/);
});

test('cchand with an unknown command exits with 2 and shows the help', () => {
  const r = run('nope');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command: nope/);
  assert.match(r.stderr, /Usage: cchand/);
});
