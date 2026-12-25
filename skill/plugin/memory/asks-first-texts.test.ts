// An answer that asks first says that nothing happened yet, and a suggested
// replacement is told to the user.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { possibleDuplicateText } from '../extraction/write-gate.js';
import { RESTATES_MESSAGE } from '../forget/guard.js';
import { PIN_FORGET_MESSAGE, PIN_REPLACE_MESSAGE } from './pin-confirm.js';
import { recallBlock } from './recall-block.js';

test('asks first: nothing happened yet', () => {
  assert.ok(PIN_REPLACE_MESSAGE.startsWith('This memory was not stored yet.'));
  assert.ok(PIN_FORGET_MESSAGE.startsWith('Nothing was removed yet.'));
  assert.ok(RESTATES_MESSAGE.startsWith('This memory was not stored yet.'));
});

test('a suggested replacement is told to the user', () => {
  assert.match(possibleDuplicateText('User drinks coffee black', 'old-1'), /replaces="old-1", then tell the user what you replaced\./);
});

test('recalled memories are tagged with the v1 types', () => {
  let seen: Array<{ category: string }> = [];
  const core = { wrapRecallContext: (json: string) => ((seen = JSON.parse(json)), 'block') };
  const stored = ['pref', 'rule', 'goal', 'epi', 'sum', 'fact', 'preference', 'constructor'];
  recallBlock(core, stored.map((category) => ({ category, text: 't', created_at: 0 })));
  assert.deepEqual(
    seen.map((i) => i.category),
    ['preference', 'directive', 'commitment', 'episode', 'summary', 'claim', 'preference', 'claim'],
  );
});
