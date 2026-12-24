// The menus Claude Code draws, as captured from claude 2.1.358, and what is typed to answer one.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { Runner } from '../src/exec.js';
import { atMenu, menuOf } from '../src/pane-menu.js';
import { parseSessionId } from '../src/session-id.js';
import { choose } from '../src/tmux.js';

const RULE = '─'.repeat(100);
const ASK = `❯ Ask me\n\n${RULE}\n  Ask · Currency\n\n  Which currency for the seed data?\n\n  ❯ 1. EUR\n       Seed data uses euros.\n    2. USD\n       Seed data uses US dollars.\n    3. Type something else\n\n  ↑/↓ to navigate · enter to select · esc to cancel\n`;
const BASH = `⏺ Creating a file\n\n${RULE}\n Bash command\n\n Create an empty file\n${'╌'.repeat(100)}\n touch hello.txt\n${'╌'.repeat(100)}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n tab to amend · esc to cancel\n`;

test('menuOf: the question and its options; what takes text is left out; a tool asked for says what it would do', () => {
  assert.deepEqual(menuOf(ASK), { question: 'Which currency for the seed data?', about: '', options: [{ n: 1, label: 'EUR' }, { n: 2, label: 'USD' }] });
  assert.deepEqual(menuOf(BASH), { question: 'Do you want to proceed?', about: 'Bash command\nCreate an empty file\ntouch hello.txt', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] });
});

test('menuOf: nothing where no menu waits, where it was answered, or where not all of it is seen', () => {
  assert.equal(menuOf('1. first\n2. second\n❯ '), null, 'a list Claude wrote');
  assert.equal(menuOf(`${ASK}\n⏺ You picked USD.\n\n❯ \n`), null, 'answered');
  assert.equal(menuOf(BASH.slice(BASH.indexOf(' touch'))), null, 'what it would run is cut off');
  assert.equal(menuOf(ASK.replace('1. EUR', '1. [ ] EUR').replace('2. USD', '2. [x] USD')), null, 'several are ticked');
  assert.equal(menuOf(ASK.replace('❯ 1', '  1')), null, 'no cursor');
});

test('atMenu: a menu waits, read or not; not once it is answered', () => {
  assert.deepEqual([ASK, BASH, ASK.replace('1. EUR', '1. [ ] EUR'), 'hello\n❯ ', `${ASK}\n⏺ You picked USD.\n\n❯ \n`].map(atMenu), [true, true, true, false, false]);
});

test('choose: the digit alone, once the pane still shows that option', async () => {
  const id = parseSessionId('a674947e-59dc-49d6-9e65-d665e9ae4821');
  assert.ok(id);
  const typed: string[][] = [];
  let pane: string | null = ASK;
  const runner: Runner = {
    run: async (_c, args) => {
      if (args[0] === 'send-keys') typed.push([...args]);
      return pane === null ? { code: 1, stdout: '', stderr: "can't find session" } : { code: 0, stdout: pane, stderr: '' };
    },
  };
  assert.deepEqual(await choose({ runner, id, n: 2, label: 'USD' }), { ok: true });
  assert.deepEqual(typed, [['send-keys', '-t', `=cchand-${id}:`, '-l', '2']], 'no Enter: it would answer the next one');
  for (const wrong of [{ n: 1, label: 'USD' }, { n: 3, label: 'Type something else' }]) {
    const r = await choose({ runner, id, ...wrong });
    assert.ok(!r.ok && r.reason === 'menu_changed');
  }
  pane = null;
  const gone = await choose({ runner, id, n: 2, label: 'USD' });
  assert.ok(!gone.ok && gone.reason === 'not_running');
  assert.equal(typed.length, 1);
});
