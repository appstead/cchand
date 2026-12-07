// The command line the server's shell reads: every word arrives as it was, whatever it holds.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { exec } from '../src/exec.js';
import { remoteCommand, sshRemote } from '../src/remote.js';

test('remoteCommand: quotes, spaces, `$` and `;` reach the program as they are, through a real sh', async () => {
  const args = ["it's", 'a b', '$HOME', '; rm -rf /', '`id`'];
  const line = remoteCommand({ command: 'printf', args: ['%s\\n', ...args], env: { CLAUDE_CONFIG_DIR: "/home/u/x y'z" } });
  const clean: NodeJS.ProcessEnv = { ...process.env };
  delete clean['CLAUDE_CONFIG_DIR'];
  const r = await exec('sh', ['-c', `${line}; printf '%s' "$CLAUDE_CONFIG_DIR"`], { env: clean });
  assert.equal(r.stdout, `${args.join('\n')}\n`, 'every word as it was, and the variable not set for the shell after');
  const env = await exec('sh', ['-c', remoteCommand({ command: 'printenv', args: ['CLAUDE_CONFIG_DIR'], env: { CLAUDE_CONFIG_DIR: "/home/u/x y'z" } })]);
  assert.equal(env.stdout, "/home/u/x y'z\n");
});

test('remoteCommand: a variable name that is not one is refused', () => {
  assert.throws(() => remoteCommand({ command: 'true', args: [], env: { 'A;B': 'x' } }), /not an environment variable name/);
});

test('sshRemote: a host that ssh would read as an option is refused; so is a copy path out of the home folder', async () => {
  assert.throws(() => sshRemote('-oProxyCommand=sh'), /not an ssh host/);
  const remote = sshRemote('droplet');
  for (const to of ['../x', '/etc/x', '-r', 'a//b', 'host:x']) await assert.rejects(remote.upload({ from: '/tmp/x', to }), /not a path under the remote home/, to);
});
