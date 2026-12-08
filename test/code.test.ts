// The code of a session from one machine to another, on real repositories.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exportCode, importCode } from '../src/code.js';
import { parseSessionId } from '../src/session-id.js';
import { commitFile, git, machines, tmp } from './helpers.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;
const bundleIn = (): string => path.join(tmp('out'), 'code.bundle');

test('exportCode: committed work goes as a bundle of what the other machine lacks, and nothing is saved', async () => {
  const { laptop } = machines();
  commitFile({ dir: laptop, name: 'a.txt', text: '1\n', message: 'a' });
  const out = bundleIn();
  const r = await exportCode({ cwd: laptop, id, out });
  assert.ok(r.ok);
  assert.deepEqual([r.branch, r.saved, r.bundle], ['feat/x', false, out]);
  assert.equal(r.head, git(laptop, 'rev-parse', 'HEAD'));
  assert.equal(r.base, git(laptop, 'rev-parse', 'main'));
  assert.equal(git(laptop, 'show-ref', '--hash', `refs/cchand/handoff/${id}`), r.head);
});

test('exportCode: the unsaved work, untracked files too, is saved without touching the checkout, and ignored files stay', async () => {
  const { laptop } = machines();
  fs.writeFileSync(path.join(laptop, '.gitignore'), '.env\nnode_modules/\n');
  git(laptop, 'add', '.gitignore');
  git(laptop, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ignore');
  // A hook that fails, and a signature that cannot be made: neither may matter.
  fs.writeFileSync(path.join(laptop, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.appendFileSync(path.join(laptop, 'README.md'), 'more\n');
  fs.writeFileSync(path.join(laptop, 'notes.txt'), 'wip\n');
  fs.writeFileSync(path.join(laptop, '.env'), 'TOKEN=1\n');
  git(laptop, 'add', 'notes.txt'); // partly staged: the index is the user's, and stays as it is
  const [headBefore, statusBefore, branchBefore] = [git(laptop, 'rev-parse', 'HEAD'), git(laptop, 'status', '--porcelain'), git(laptop, 'branch', '--show-current')];

  const r = await exportCode({ cwd: laptop, id, out: bundleIn() });
  assert.ok(r.ok);
  assert.equal(r.saved, true);
  assert.deepEqual(r.ignored, ['.env']);
  assert.deepEqual([git(laptop, 'rev-parse', 'HEAD'), git(laptop, 'status', '--porcelain'), git(laptop, 'branch', '--show-current')], [headBefore, statusBefore, branchBefore]);
  assert.equal(git(laptop, 'rev-parse', `${r.head}^`), headBefore, 'the saved work is one commit on the head');
  assert.match(git(laptop, 'log', '-1', '--format=%s', r.head), /^wip: the unsaved work of session a674947e/);
  assert.equal(git(laptop, 'show', `${r.head}:notes.txt`), 'wip');
  assert.equal(git(laptop, 'show', `${r.head}:README.md`), 'hello\nmore');
  assert.throws(() => git(laptop, 'show', `${r.head}:.env`), 'the ignored file is not in it');
});

test('exportCode: a credential in the unsaved work stops it, names the file and kind, and leaves nothing behind', async () => {
  const { laptop } = machines();
  fs.writeFileSync(path.join(laptop, 'deploy.sh'), `KEY=${AWS}\n`);
  const out = bundleIn();
  const r = await exportCode({ cwd: laptop, id, out });
  assert.ok(!r.ok && r.reason === 'secrets');
  assert.deepEqual(r.findings?.map((f) => [f.file, f.what]), [['deploy.sh', 'an AWS access key']]);
  assert.ok(!JSON.stringify(r).includes(AWS), 'the value is not in the answer');
  assert.equal(fs.existsSync(out), false);
  assert.equal(git(laptop, 'for-each-ref', 'refs/cchand'), '', 'no ref was made');
});

test('exportCode: a branch with nothing the other side lacks carries no bundle; no repo, no commits and a detached head are said', async () => {
  const { laptop } = machines();
  const r = await exportCode({ cwd: laptop, id, out: bundleIn() });
  assert.ok(r.ok);
  assert.deepEqual([r.bundle, r.saved, r.head], [null, false, git(laptop, 'rev-parse', 'HEAD')]);

  assert.deepEqual(await exportCode({ cwd: tmp('plain'), id, out: bundleIn() }), { ok: false, reason: 'not_repo' });
  const empty = tmp('empty');
  git(empty, 'init', '-q');
  assert.deepEqual(await exportCode({ cwd: empty, id, out: bundleIn() }), { ok: false, reason: 'no_commits' });
  git(laptop, 'checkout', '-q', '--detach');
  assert.deepEqual(await exportCode({ cwd: laptop, id, out: bundleIn() }), { ok: false, reason: 'detached' });
});

test('exportCode: from a folder inside the repository', async () => {
  const { laptop } = machines();
  fs.mkdirSync(path.join(laptop, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(laptop, 'src', 'deep', 'x.ts'), 'x\n');
  const r = await exportCode({ cwd: path.join(laptop, 'src', 'deep'), id, out: bundleIn() });
  assert.ok(r.ok && r.saved);
  assert.equal(git(laptop, 'show', `${r.head}:src/deep/x.ts`), 'x');
});

test('importCode: the other machine gets the branch handoff/<id> with the saved work, and its files are not touched', async () => {
  const { laptop, server } = machines();
  commitFile({ dir: laptop, name: 'a.txt', text: '1\n', message: 'a' });
  fs.writeFileSync(path.join(laptop, 'notes.txt'), 'unsaved\n');
  const out = bundleIn();
  const sent = await exportCode({ cwd: laptop, id, out });
  assert.ok(sent.ok && sent.bundle);
  fs.writeFileSync(path.join(server, 'mine.txt'), 'local\n');
  const got = await importCode({ dir: server, id, bundle: sent.bundle, head: sent.head });
  assert.deepEqual(got, { ok: true, branch: `handoff/${id}`, head: sent.head });
  assert.equal(git(server, 'show', `handoff/${id}:notes.txt`), 'unsaved');
  assert.equal(git(server, 'show', `handoff/${id}:a.txt`), '1');
  assert.equal(git(server, 'branch', '--show-current'), 'main');
  assert.equal(fs.readFileSync(path.join(server, 'mine.txt'), 'utf8'), 'local\n');
  // The same again changes nothing.
  assert.deepEqual(await importCode({ dir: server, id, bundle: sent.bundle, head: sent.head }), got);
});

test('importCode: a repository without the commit the bundle starts from says so, and gets no branch', async () => {
  const { laptop, server } = machines(); // the server was cloned before the branch was pushed
  commitFile({ dir: laptop, name: 'a.txt', text: '1\n', message: 'a' });
  git(laptop, 'push', '-q', 'origin', 'feat/x');
  commitFile({ dir: laptop, name: 'b.txt', text: '2\n', message: 'b' });
  const sent = await exportCode({ cwd: laptop, id, out: bundleIn() });
  assert.ok(sent.ok && sent.bundle);
  assert.equal(sent.base, git(laptop, 'rev-parse', 'HEAD~1'), 'it starts from what the remote has: a smaller bundle');
  const r = await importCode({ dir: server, id, bundle: sent.bundle, head: sent.head });
  assert.ok(!r.ok);
  assert.equal(r.reason, 'base_missing');
  assert.equal(git(server, 'branch', '--list', `handoff/${id}`), '');
});

test('importCode: a branch here that has gone another way is not overwritten', async () => {
  const { laptop, server } = machines();
  commitFile({ dir: laptop, name: 'a.txt', text: '1\n', message: 'a' });
  const sent = await exportCode({ cwd: laptop, id, out: bundleIn() });
  assert.ok(sent.ok && sent.bundle);
  git(server, 'checkout', '-q', '-b', `handoff/${id}`);
  commitFile({ dir: server, name: 'own.txt', text: 'x\n', message: 'own' });
  const own = git(server, 'rev-parse', 'HEAD');
  git(server, 'checkout', '-q', 'main');
  const r = await importCode({ dir: server, id, bundle: sent.bundle, head: sent.head });
  assert.ok(!r.ok && r.reason === 'branch_diverged');
  assert.equal(git(server, 'rev-parse', `handoff/${id}`), own);
});

test('importCode: nothing to carry only needs the commit to be here; a damaged bundle and a plain folder are refused', async () => {
  const { laptop, server } = machines();
  const sent = await exportCode({ cwd: laptop, id, out: bundleIn() });
  assert.ok(sent.ok && sent.bundle === null);
  assert.deepEqual(await importCode({ dir: server, id, bundle: null, head: sent.head }), { ok: true, branch: null, head: sent.head });
  const r = await importCode({ dir: server, id, bundle: null, head: 'f'.repeat(40) });
  assert.ok(!r.ok && r.reason === 'base_missing');

  const junk = path.join(tmp('junk'), 'x.bundle');
  fs.writeFileSync(junk, 'not a bundle');
  const bad = await importCode({ dir: server, id, bundle: junk, head: sent.head });
  assert.ok(!bad.ok && bad.reason === 'bad_bundle');
  const plain = await importCode({ dir: tmp('plain'), id, bundle: null, head: sent.head });
  assert.ok(!plain.ok && plain.reason === 'not_repo');
});
