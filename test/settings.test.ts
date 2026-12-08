// The user's settings by allowlist, from one Claude folder to another, on real temporary folders.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { addHooks, applySettings, collectSettings, parseManifest, type SettingsManifest } from '../src/settings.js';
import { tmp } from './helpers.js';

// Built from parts, so this file is not itself a finding when the repository is scanned.
const AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;
const HOOK = { matcher: 'Bash', hooks: [{ type: 'command', command: '~/.claude/hooks/guard.sh' }] };

const put = (dir: string, rel: string, text: string, mode = 0o644): string => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, { mode });
  return f;
};
const read = (dir: string, rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');

/** A home folder with a Claude folder that holds what goes and what never does. */
function laptop(): { home: string; claude: string } {
  const home = tmp('home');
  const claude = path.join(home, '.claude');
  put(claude, 'CLAUDE.md', '# Mine\n@RTK.md\n@~/notes/private.md\nmail me at a@b.c\n');
  put(claude, 'RTK.md', '# Output\n');
  put(claude, 'skills/review/SKILL.md', '# Review\n');
  put(claude, 'skills/review/run.sh', 'echo hi\n', 0o755);
  put(claude, 'agents/planner.md', '# Planner\n');
  put(claude, 'commands/ship.md', '# Ship\n');
  put(claude, 'hooks/guard.sh', '#!/bin/sh\nexit 0\n', 0o755);
  put(claude, 'settings.json', JSON.stringify({ env: { TOKEN: 'x' }, model: 'opus', hooks: { PreToolUse: [HOOK] } }));
  put(claude, '.credentials.json', '{"token":"never"}');
  put(claude, 'projects/-p/a674947e-59dc-49d6-9e65-d665e9ae4821.jsonl', '{}\n');
  put(claude, 'history.jsonl', '{}\n');
  put(home, 'notes/private.md', '# Not in the Claude folder\n');
  return { home, claude };
}

async function collected(claude: string, home: string): Promise<SettingsManifest> {
  const r = await collectSettings({ claudeDir: claude, home });
  assert.ok(r.ok, JSON.stringify(r));
  return r.manifest;
}

test('collectSettings: only the allowlist goes, the hooks without the rest of settings.json, scripts as programs', async () => {
  const { home, claude } = laptop();
  const r = await collectSettings({ claudeDir: claude, home });
  assert.ok(r.ok);
  assert.deepEqual(
    r.manifest.files.map((f) => [f.path, f.executable]),
    [
      ['CLAUDE.md', false],
      ['RTK.md', false],
      ['agents/planner.md', false],
      ['commands/ship.md', false],
      ['hooks/guard.sh', true],
      ['skills/review/SKILL.md', false],
      ['skills/review/run.sh', true],
    ],
  );
  assert.deepEqual(r.manifest.hooks, { PreToolUse: [HOOK] });
  assert.deepEqual(r.skipped, ['CLAUDE.md imports ~/notes/private.md: not in the allowlist']);
  assert.ok(!JSON.stringify(r).includes('TOKEN'), 'the env of settings.json does not go');
});

test('collectSettings: a skill installed as a link is followed; a link deeper in, and .git, are not', async () => {
  const { home, claude } = laptop();
  const repo = tmp('skill-repo');
  put(repo, 'SKILL.md', '# Linked\n');
  put(repo, '.git/config', '[core]\n');
  fs.symlinkSync(path.join(home, 'notes'), path.join(repo, 'notes'));
  fs.symlinkSync(repo, path.join(claude, 'skills', 'linked'));
  const r = await collectSettings({ claudeDir: claude, home });
  assert.ok(r.ok);
  assert.ok(r.manifest.files.some((f) => f.path === 'skills/linked/SKILL.md'));
  assert.ok(!r.manifest.files.some((f) => f.path.startsWith('skills/linked/.git') || f.path.startsWith('skills/linked/notes')));
  assert.ok(r.skipped.includes('skills/linked/notes: a link inside a folder'));
});

test('collectSettings: a credential in a skill or a hook blocks it all, named by file and kind, never by value', async () => {
  const { home, claude } = laptop();
  put(claude, 'skills/review/deploy.sh', `KEY=${AWS}\n`);
  put(claude, 'skills/review/.env', 'A=1\n');
  const r = await collectSettings({ claudeDir: claude, home });
  assert.ok(!r.ok && r.reason === 'secrets');
  assert.deepEqual(r.findings.map((f) => [f.file, f.what]), [
    ['skills/review/.env', 'a file that holds credentials by its name'],
    ['skills/review/deploy.sh', 'an AWS access key'],
  ]);
  assert.ok(!JSON.stringify(r).includes(AWS));

  const other = laptop();
  put(other.claude, 'settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `curl -H "k: ${AWS}" x` }] }] } }));
  const h = await collectSettings({ claudeDir: other.claude, home: other.home });
  assert.ok(!h.ok && h.reason === 'secrets');
  assert.deepEqual(h.findings.map((f) => [f.file, f.what]), [['settings.json → hooks', 'an AWS access key']]);
});

test('parseManifest: a name outside the allowlist, a way out of the folder or an unknown field refuses the whole manifest', async () => {
  const { home, claude } = laptop();
  const good = await collected(claude, home);
  assert.deepEqual(parseManifest(JSON.parse(JSON.stringify(good))), good);
  const withPath = (p: string): unknown => ({ ...good, files: [{ ...good.files[0], path: p }] });
  for (const p of ['../.credentials.json', '/etc/passwd', 'skills\\x.md', 'C:/x.md', 'skills/../.credentials.json', 'projects/-p/x.jsonl', '.credentials.json', 'settings.json', 'skills', 'skills//x.md', 'skills/./x.md']) {
    assert.equal(parseManifest(withPath(p)), null, p);
  }
  assert.equal(parseManifest({ ...good, extra: 1 }), null);
  assert.equal(parseManifest({ ...good, files: [{ ...good.files[0], mode: 0o4755 }] }), null);
  assert.equal(parseManifest({ ...good, files: [good.files[0], good.files[0]] }), null, 'a path twice');
  const file = { ...good.files[0], path: 'skills/a' };
  assert.equal(parseManifest({ ...good, files: [file, { ...file, path: 'skills/a/b.md' }] }), null, 'a file where a folder is');
  assert.equal(parseManifest({ ...good, hooks: { Stop: 'rm -rf /' } }), null);
});

test('applySettings: the settings arrive with their modes, hooks join those here, and the rest of settings.json stays', async () => {
  const { home, claude } = laptop();
  const manifest = await collected(claude, home);
  const server = path.join(tmp('server'), '.claude');
  const own = { hooks: [{ type: 'command', command: 'cchand-notify' }] };
  put(server, 'settings.json', JSON.stringify({ model: 'sonnet', hooks: { Stop: [own] } }), 0o600);

  const r = await applySettings({ claudeDir: server, source: claude, manifest, now: () => 7 });
  assert.ok(r.ok);
  assert.deepEqual(r.written, manifest.files.map((f) => f.path));
  assert.deepEqual([r.kept, r.hooksAdded], [['settings.json.bak-7'], 1]);
  assert.equal(read(server, 'skills/review/SKILL.md'), '# Review\n');
  assert.equal(fs.statSync(path.join(server, 'hooks/guard.sh')).mode & 0o777, 0o755);
  assert.deepEqual(JSON.parse(read(server, 'settings.json')), { model: 'sonnet', hooks: { Stop: [own], PreToolUse: [HOOK] } });
  assert.equal(fs.statSync(path.join(server, 'settings.json')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(server, '.credentials.json')), false);

  const again = await applySettings({ claudeDir: server, source: claude, manifest, now: () => 8 });
  assert.deepEqual(again, { ok: true, written: [], unchanged: manifest.files.map((f) => f.path), kept: [], hooksAdded: 0 });
});

test('applySettings: a file that differs here is replaced and the old one kept beside it', async () => {
  const { home, claude } = laptop();
  const manifest = await collected(claude, home);
  const server = path.join(tmp('server'), '.claude');
  put(server, 'agents/planner.md', '# Server planner\n');
  const r = await applySettings({ claudeDir: server, source: claude, manifest, now: () => 9 });
  assert.ok(r.ok);
  assert.deepEqual(r.kept, ['agents/planner.md.bak-9']);
  assert.equal(read(server, 'agents/planner.md'), '# Planner\n');
  assert.equal(read(server, 'agents/planner.md.bak-9'), '# Server planner\n');
});

test('applySettings: a file that is not what the manifest says, a link in the way or an unreadable settings.json writes nothing', async () => {
  const { home, claude } = laptop();
  const manifest = await collected(claude, home);
  const fresh = (): string => path.join(tmp('server'), '.claude');
  const listing = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

  const changed = tmp('changed');
  fs.cpSync(claude, changed, { recursive: true });
  put(changed, 'skills/review/SKILL.md', '# Tampered\n');
  const s1 = fresh();
  assert.deepEqual(await applySettings({ claudeDir: s1, source: changed, manifest }), { ok: false, reason: 'hash_mismatch', path: 'skills/review/SKILL.md' });
  assert.deepEqual(listing(s1), []);

  const s2 = fresh();
  const elsewhere = tmp('elsewhere');
  fs.mkdirSync(s2, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(s2, 'skills'));
  assert.deepEqual(await applySettings({ claudeDir: s2, source: claude, manifest }), { ok: false, reason: 'in_the_way', path: 'skills/review/SKILL.md' });
  assert.deepEqual(listing(elsewhere), []);
  assert.deepEqual(listing(s2), ['skills']);

  const s3 = fresh();
  put(s3, 'settings.json', '{ not json');
  assert.deepEqual(await applySettings({ claudeDir: s3, source: claude, manifest }), { ok: false, reason: 'bad_settings', path: 'settings.json' });
  assert.deepEqual(listing(s3), ['settings.json']);
});

test('addHooks: cchand hooks join those here once, and adding them again changes nothing', async () => {
  const claude = path.join(tmp('server'), '.claude');
  put(claude, 'settings.json', JSON.stringify({ hooks: { PreToolUse: [HOOK] } }));
  const mine = { Stop: [{ hooks: [{ type: 'command', command: 'cchand hook', timeout: 10 }] }] };
  assert.deepEqual(await addHooks({ claudeDir: claude, hooks: mine, now: () => 5 }), { ok: true, added: 1, removed: 0, kept: 'settings.json.bak-5' });
  assert.deepEqual(JSON.parse(read(claude, 'settings.json')).hooks, { PreToolUse: [HOOK], ...mine });
  assert.deepEqual(await addHooks({ claudeDir: claude, hooks: mine, now: () => 6 }), { ok: true, added: 0, removed: 0, kept: null });
  const fresh = path.join(tmp('server'), '.claude');
  assert.deepEqual(await addHooks({ claudeDir: fresh, hooks: mine }), { ok: true, added: 1, removed: 0, kept: null });
});

test('addHooks: a group the new ones replace is taken out, and those of the user stay', async () => {
  const claude = path.join(tmp('server'), '.claude');
  const old = { hooks: [{ type: 'command', command: "'/old/node' '/npx/a/cchand/dist/src/cli.js' hook", timeout: 10 }] };
  put(claude, 'settings.json', JSON.stringify({ hooks: { SessionStart: [old, HOOK] } }));
  const now = { SessionStart: [{ hooks: [{ type: 'command', command: "'/new/node' '/npx/b/cchand/dist/src/cli.js' hook", timeout: 10 }] }] };
  const isOld = (g: object): boolean => JSON.stringify(g).includes('/cchand/dist/src/cli.js');
  assert.deepEqual(await addHooks({ claudeDir: claude, hooks: now, stale: isOld, now: () => 1 }), { ok: true, added: 1, removed: 1, kept: 'settings.json.bak-1' });
  assert.deepEqual(JSON.parse(read(claude, 'settings.json')).hooks, { SessionStart: [HOOK, ...now.SessionStart] });
  assert.deepEqual(await addHooks({ claudeDir: claude, hooks: now, stale: isOld, now: () => 2 }), { ok: true, added: 0, removed: 0, kept: null }, 'the same again changes nothing');
});
