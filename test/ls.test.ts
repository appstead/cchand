import test from 'node:test';
import * as assert from 'node:assert/strict';
import { formatSessions } from '../src/ls.js';
import { parseSessionId } from '../src/session-id.js';
import type { Session } from '../src/sessions.js';

const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
assert.ok(id);
const now = Date.parse('2026-12-07T12:00:00Z');
const session = (patch: Partial<Session>): Session => ({ id, file: '/f', folder: '-work-api', cwd: '/work/api', title: null, size: 1, mtimeMs: now - 30_000, ...patch });

test('formatSessions: id, state, age and cwd per line', () => {
  assert.equal(formatSessions({ sessions: [session({})], nowMs: now }), `${id}  active  30s ago   /work/api\n`);
  assert.equal(formatSessions({ sessions: [session({ mtimeMs: now - 3 * 3600_000 })], nowMs: now }), `${id}  idle    3h ago    /work/api\n`);
});

test('formatSessions: the folder stands in for a cwd the transcript does not record; none is said', () => {
  assert.match(formatSessions({ sessions: [session({ cwd: null })], nowMs: now }), /-work-api\n$/);
  assert.equal(formatSessions({ sessions: [], nowMs: now }), 'no sessions\n');
});
