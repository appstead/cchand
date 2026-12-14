// The manifest of what travels: anything out of its allowed form refuses the whole of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { normalizeRemote } from '../src/git-remote.js';
import { parseTransferManifest } from '../src/transfer.js';

const good = {
  id: 'a674947e-59dc-49d6-9e65-d665e9ae4821',
  transcriptSha256: 'a'.repeat(64),
  code: { repo: 'api', subdir: 'pkg/sub', branch: 'feat/x', head: 'b'.repeat(40), base: null, bundle: true, remote: 'github.com/org/api' },
  settings: null,
};

test('parseTransferManifest: a manifest in its form is read as it is; one without `remote`, from an older cchand, as having none', () => {
  assert.deepEqual(parseTransferManifest(good), good);
  const { remote: _remote, ...older } = good.code;
  assert.deepEqual(parseTransferManifest({ ...good, code: older })?.code.remote, null);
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
    code({ remote: 'https://github.com/org/api' }),
    code({ remote: 'user:token@github.com/org/api' }),
    code({ remote: 'github.com/../etc' }),
    code({ remote: 'github.com' }),
    code({ remote: 42 }),
    { ...good, extra: 1 },
    { ...good, id: '../../x' },
    { ...good, settings: { files: [{ path: '../.credentials.json', size: 1, sha256: 'c'.repeat(64), executable: false }], hooks: null } },
  ]) {
    assert.equal(parseTransferManifest(bad), null, JSON.stringify(bad));
  }
});

test('normalizeRemote: host and path only; a user, a token or a port never stays', () => {
  for (const [url, want] of [
    ['https://user:ghp_secret@github.com/org/api.git', 'github.com/org/api'],
    ['https://github.com/org/api', 'github.com/org/api'],
    ['ssh://git@GitHub.com:2222/org/api.git', 'github.com/org/api'],
    ['git@github.com:org/api.git', 'github.com/org/api'],
    ['gitlab.example.com:group/sub/api.git\n', 'gitlab.example.com/group/sub/api'],
    ['/srv/git/api.git', 'local/srv/git/api'],
    ['file:///srv/git/api.git', 'local/srv/git/api'],
  ] as const) {
    assert.equal(normalizeRemote(url), want, url);
  }
  for (const url of ['', 'api', 'ftp://host/x', 'https://github.com/', 'ext::sh -c touch% /tmp/x', '/path with space/x.git']) assert.equal(normalizeRemote(url), null, url);
});
