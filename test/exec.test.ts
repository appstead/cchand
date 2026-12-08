import test from 'node:test';
import * as assert from 'node:assert/strict';
import { exec } from '../src/exec.js';

test('exec: a program that is not there exits with 127, as a shell says it, instead of throwing', async () => {
  const r = await exec('cchand-no-such-program', ['--version']);
  assert.equal(r.code, 127);
});

test('exec: the exit code and the output of a program that fails are kept', async () => {
  const r = await exec(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)']);
  assert.deepEqual(r, { code: 3, stdout: 'out', stderr: 'err' });
});
