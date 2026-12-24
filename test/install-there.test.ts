// cchand put on a server from this laptop: what is looked for first, what is copied, and what is said when it fails.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExecResult, Runner } from '../src/exec.js';
import { installWork, INSTALL_STEPS } from '../src/install-there.js';
import type { Remote } from '../src/remote.js';

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const no = (code: number, stderr = ''): ExecResult => ({ code, stdout: '', stderr });

function setting(answers: Record<string, ExecResult> = {}) {
  const ran: string[] = [];
  const copied: string[][] = [];
  const steps: string[] = [];
  let packedIn = '';
  const remote: Remote = {
    host: 'me@box',
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      ran.push(line);
      return answers[line] ?? (command === 'node' ? ok('v22.3.0\n') : ok());
    },
    upload: async ({ from, to }) => void copied.push([to, ...(await fs.promises.readdir(from))]),
    download: async () => assert.fail('nothing comes back'),
  };
  const runner: Runner = {
    run: async (command, args) => {
      assert.deepEqual([command, ...args.slice(0, 3)], ['npm', 'pack', '--silent', '--ignore-scripts']);
      assert.equal(args.at(-1), '/pkg');
      packedIn = args[4] ?? '';
      await fs.promises.writeFile(path.join(packedIn, 'cchand-0.0.0.tgz'), 'x');
      return ok();
    },
  };
  return { ran, copied, steps, packedIn: () => packedIn, work: () => installWork({ remote, runner, root: '/pkg' })((s) => void steps.push(s)) };
}

test('install: looks first, packs this cchand, copies it, installs it, and leaves nothing behind', async () => {
  const s = setting();
  assert.deepEqual(await s.work(), { ok: true, result: {} });
  assert.deepEqual(s.steps, INSTALL_STEPS.map((x) => x.key));
  assert.deepEqual(s.copied, [['.cchand-install', 'cchand-0.0.0.tgz']]);
  assert.deepEqual(s.ran.slice(3), ['rm -rf .cchand-install', 'npm install -g ./.cchand-install/cchand-0.0.0.tgz', 'rm -rf .cchand-install', 'cchand --version']);
  assert.equal(fs.existsSync(s.packedIn()), false, 'the package here is gone too');
});

test('install: a server not reachable, without Node or tmux, stops it before anything is copied', async () => {
  for (const [answers, reason, said] of [
    [{ 'node --version': no(255, 'ssh: timed out') }, 'unreachable', /timed out/],
    [{ 'node --version': no(127) }, 'no_node', /needs Node\.js 22/],
    [{ 'node --version': ok('v18.1.0') }, 'no_node', /it has v18\.1\.0/],
    [{ 'tmux -V': no(127) }, 'missing', /needs tmux/],
  ] as [Record<string, ExecResult>, string, RegExp][]) {
    const s = setting(answers);
    const r = await s.work();
    assert.ok(!r.ok && r.reason === reason && said.test(r.message), JSON.stringify(r));
    assert.deepEqual(s.copied, []);
  }
});

test('install: where npm may not write, the package stays and the command to run is given; one not on the PATH says so', async () => {
  const s = setting({ 'npm install -g ./.cchand-install/cchand-0.0.0.tgz': no(243, 'npm error code EACCES') });
  const r = await s.work();
  assert.ok(!r.ok && r.reason === 'needs_sudo' && r.message.includes("ssh -t me@box 'sudo npm install -g ./.cchand-install/cchand-0.0.0.tgz'"), JSON.stringify(r));
  assert.ok(!s.ran.some((l) => l.includes('sudo')), 'nothing is run with sudo here');
  assert.equal(s.ran.filter((l) => l.startsWith('rm')).length, 1, 'it still waits there');
  const lost = await setting({ 'cchand --version': no(127) }).work();
  assert.ok(!lost.ok && lost.reason === 'not_on_path');
});
