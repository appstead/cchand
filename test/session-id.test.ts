import test from 'node:test';
import * as assert from 'node:assert/strict';
import { parseSessionId } from '../src/session-id.js';

const ID = 'a674947e-59dc-49d6-9e65-d665e9ae4821';

test('parseSessionId: a lower-case uuid is a session id', () => {
  assert.equal(parseSessionId(ID), ID);
});

test('parseSessionId: anything else is not, above all what could be a path', () => {
  for (const bad of ['', ID.toUpperCase(), ID.slice(0, 30), `${ID}/..`, `../${ID}`, `/${ID}`, `${ID}.jsonl`, `${ID}\n`, ` ${ID}`, 'agent-a1b2c3d', '..', 42, null, undefined, {}]) {
    assert.equal(parseSessionId(bad), null, JSON.stringify(bad));
  }
});
