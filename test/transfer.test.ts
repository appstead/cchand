// The manifest of what travels: anything out of its allowed form refuses the whole of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { parseTransferManifest } from '../src/transfer.js';

const good = {
  id: 'a674947e-59dc-49d6-9e65-d665e9ae4821',
  transcriptSha256: 'a'.repeat(64),
  code: { repo: 'api', subdir: 'pkg/sub', branch: 'feat/x', head: 'b'.repeat(40), base: null, bundle: true },
  settings: null,
};

test('parseTransferManifest: a manifest in its form is read as it is', () => {
  assert.deepEqual(parseTransferManifest(good), good);
});

test('parseTransferManifest: a repo or subdir that leaves its folder, a branch git would read as an option, or an unknown field refuses it', () => {
  const code = (over: object): unknown => ({ ...good, code: { ...good.code, ...over } });
  for (const bad of [
    code({ repo: '..' }),
    code({ repo: 'a/b' }),
    code({ repo: '-oProxyCommand=x' }),
    code({ subdir: '../etc' }),
    code({ subdir: '/etc' }),
    code({ subdir: 'a\\b' }),
    code({ subdir: 'C:/x' }),
    code({ branch: '-f' }),
    code({ branch: 'a..b' }),
    code({ branch: 'x.lock' }),
    code({ head: 'HEAD' }),
    code({ base: 'origin/main' }),
    code({ extra: 1 }),
    { ...good, extra: 1 },
    { ...good, id: '../../x' },
    { ...good, settings: { files: [{ path: '../.credentials.json', size: 1, sha256: 'c'.repeat(64), executable: false }], hooks: null } },
  ]) {
    assert.equal(parseTransferManifest(bad), null, JSON.stringify(bad));
  }
});
