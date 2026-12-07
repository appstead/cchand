import test from 'node:test';
import * as assert from 'node:assert/strict';
import { COMMANDS, parseArgs } from '../src/cli-args.js';

test('parseArgs: no arguments and the help flags ask for help', () => {
  for (const argv of [[], ['--help'], ['-h'], ['help']]) assert.deepEqual(parseArgs(argv), { kind: 'help' });
});

test('parseArgs: the version flags ask for the version', () => {
  for (const argv of [['--version'], ['-v']]) assert.deepEqual(parseArgs(argv), { kind: 'version' });
});

test('parseArgs: every command is taken with the arguments after it', () => {
  for (const command of COMMANDS) assert.deepEqual(parseArgs([command, 'abc', '--to', 'host']), { kind: 'command', command, args: ['abc', '--to', 'host'] });
});

test('parseArgs: an unknown word is an error that names it', () => {
  assert.deepEqual(parseArgs(['nope']), { kind: 'error', message: 'unknown command: nope' });
});
