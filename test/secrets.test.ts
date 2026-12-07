import test from 'node:test';
import * as assert from 'node:assert/strict';
import { scanDiff, scanText } from '../src/secrets.js';

// Built from parts, so this file is not itself a finding when the repository is scanned.
const AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;

const diffOf = (file: string, added: string[]): string =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -0,0 +1,${added.length} @@`, ...added.map((l) => `+${l}`), ''].join('\n');

test('scanDiff: a credential on an added line is named by file, line and kind, and shown only by its start', () => {
  const found = scanDiff(diffOf('deploy.sh', ['echo hi', `KEY=${AWS}`]));
  assert.deepEqual(found, [{ file: 'deploy.sh', line: 2, what: 'an AWS access key', excerpt: `AKIAIO… (${AWS.length} characters)` }]);
  assert.ok(!JSON.stringify(found).includes(AWS));
});

test('scanDiff: a file that holds credentials by its name is found, an example file is not', () => {
  assert.deepEqual(scanDiff(diffOf('config/.env.production', ['A=1'])).map((f) => f.what), ['a file that holds credentials by its name']);
  assert.deepEqual(scanDiff(diffOf('.env.example', ['A=1'])), []);
});

test('scanDiff: a password in a URL is found, a placeholder or a local host is not', () => {
  assert.equal(scanDiff(diffOf('a.ts', ['const u = "postgres://app:s3cretpw@db.prod.acme.io/x"'])).length, 1);
  assert.deepEqual(scanDiff(diffOf('a.ts', ['const u = "postgres://app:s3cretpw@localhost/x"'])), []);
  assert.deepEqual(scanDiff(diffOf('a.ts', ['const u = "postgres://app:changeme@db.prod.acme.io/x"'])), []);
});

test('scanDiff: a line that was there before, and a removed one, are not looked at', () => {
  const diff = ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ` KEY=${AWS}`, `-OLD=${AWS}`, '+NEW=1', ''].join('\n');
  assert.deepEqual(scanDiff(diff), []);
});

test('scanDiff: an added line that starts with ++ is the file\'s, not the next file\'s header', () => {
  const diff = ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -0,0 +1,2 @@', '+++ b/.env', `+KEY=${AWS}`, ''].join('\n');
  assert.deepEqual(scanDiff(diff).map((f) => [f.file, f.line]), [['a', 2]]);
});

test('scanText: a credential anywhere in a whole file is named by its line, and the file by its name', () => {
  assert.deepEqual(scanText({ file: 'skills/x/run.sh', text: `echo hi\nKEY=${AWS}\n` }).map((f) => [f.file, f.line, f.what]), [['skills/x/run.sh', 2, 'an AWS access key']]);
  assert.deepEqual(scanText({ file: 'skills/x/.env', text: 'A=1' }).map((f) => f.what), ['a file that holds credentials by its name']);
  assert.deepEqual(scanText({ file: 'skills/x/SKILL.md', text: '# A skill\n' }), []);
});
