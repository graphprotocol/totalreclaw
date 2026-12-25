// An answer that asks first says that nothing happened yet, and a suggested
// replacement is told to the user.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { possibleDuplicateText } from '../extraction/write-gate.js';
import { RESTATES_MESSAGE } from '../forget/guard.js';
import { PIN_FORGET_MESSAGE, PIN_REPLACE_MESSAGE } from './pin-confirm.js';

test('asks first: nothing happened yet', () => {
  assert.ok(PIN_REPLACE_MESSAGE.startsWith('Nothing was stored yet.'));
  assert.ok(PIN_FORGET_MESSAGE.startsWith('Nothing was removed yet.'));
  assert.ok(RESTATES_MESSAGE.startsWith('Nothing was stored yet.'));
});

test('a suggested replacement is told to the user', () => {
  assert.match(possibleDuplicateText('User drinks coffee black', 'old-1'), /replaces="old-1", then tell the user what you replaced\./);
});
