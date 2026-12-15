// The plugin's own lists on the laptop: the servers it talks to, Claudestrator's machines offered to add, and the
// checkouts sessions are taken into.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chooseCheckout, forgetCheckout, listCheckouts } from '../src/checkouts.js';
import { addServer, claudestratorMachines, claudestratorTaskMachines, readServers, removeServer } from '../src/servers.js';
import { remoteOf } from '../src/git-remote.js';
import { clone, machines, tmp } from './helpers.js';

test('addServer and removeServer: a name or host there already is refused, and a host that is not one', async () => {
  const stateDir = path.join(tmp('state'), '.cchand');
  assert.deepEqual(await addServer({ stateDir, name: 'oracle', ssh: 'me@oracle' }), { ok: true });
  assert.equal((await addServer({ stateDir, name: 'o2', ssh: 'me@oracle' })).ok, false);
  assert.equal((await addServer({ stateDir, name: 'oracle', ssh: 'other' })).ok, false);
  assert.deepEqual(await addServer({ stateDir, name: 'x', ssh: '-oProxyCommand=sh' }), { ok: false, reason: 'bad_host', message: 'a server is an ssh host as ssh takes it: a name from ~/.ssh/config, user@host or an address' });
  await removeServer({ stateDir, name: 'oracle' });
  assert.deepEqual(await readServers({ stateDir }), []);
});

test("claudestratorMachines reads its simple forms by name and ssh; anything else, or no file, is no hint", async () => {
  const home = tmp('home');
  assert.deepEqual(await claudestratorMachines({ home }), []);
  fs.mkdirSync(path.join(home, '.claudestrator'));
  const file = path.join(home, '.claudestrator', 'machines.yaml');
  fs.writeFileSync(file, 'machines:\n  - { name: oracle, ssh: claudestrator-oracle, workspace: ~/w }\n  - name: "box"\n    ssh: me@box\n    cli: ~/.local/bin/claudestrator\n  - { name: bad, ssh: -oProxyCommand=x }\n');
  assert.deepEqual(await claudestratorMachines({ home }), [{ name: 'oracle', ssh: 'claudestrator-oracle' }, { name: 'box', ssh: 'me@box' }]);
  fs.writeFileSync(file, '{{{ not yaml');
  assert.deepEqual(await claudestratorMachines({ home }), []);
});

test('claudestratorTaskMachines: only a machine with its workspace and command line, each a path absolute or under ~', async () => {
  const home = tmp('home');
  assert.deepEqual(await claudestratorTaskMachines({ home }), []);
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(
    path.join(home, '.claudestrator', 'machines.yaml'),
    'machines:\n  - { name: oracle, ssh: claudestrator-oracle, workspace: ~/workspace, cli: ~/.local/bin/claudestrator }\n  - name: box\n    ssh: me@box\n    workspace: /srv/w\n    cli: /usr/bin/claudestrator\n  - { name: half, ssh: half, workspace: ~/w }\n  - { name: rel, ssh: rel, workspace: w, cli: c }\n',
  );
  assert.deepEqual(await claudestratorTaskMachines({ home }), [
    { name: 'oracle', ssh: 'claudestrator-oracle', workspace: '~/workspace', cli: '~/.local/bin/claudestrator' },
    { name: 'box', ssh: 'me@box', workspace: '/srv/w', cli: '/usr/bin/claudestrator' },
  ]);
});

test('checkouts: another one is chosen only if its origin is the same; forgotten, it is asked for again', async () => {
  const stateDir = path.join(tmp('state'), '.cchand');
  const { origin } = machines();
  const other = clone(origin, 'other');
  const remote = (await remoteOf(other)) ?? assert.fail('an origin');
  assert.equal((await chooseCheckout({ stateDir, remote, dir: other })).ok, true);
  assert.deepEqual(await listCheckouts({ stateDir }), [{ remote, dir: other }]);
  const elsewhere = tmp('not-git');
  assert.deepEqual(await chooseCheckout({ stateDir, remote, dir: elsewhere }), { ok: false, reason: 'wrong_checkout', message: `${elsewhere} is not in a git repository` });
  assert.equal((await chooseCheckout({ stateDir, remote: 'https://example.com/x.git', dir: other })).ok, false);
  assert.equal((await chooseCheckout({ stateDir, remote, dir: 'relative/path' })).ok, false);
  await forgetCheckout({ stateDir, remote });
  assert.deepEqual(await listCheckouts({ stateDir }), []);
});
