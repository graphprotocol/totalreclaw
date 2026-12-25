/**
 * What a host model reads: an answer that asks first says that nothing
 * happened yet; a suggested replacement is told to the user; an explicit
 * remember has one `source`; recall names the six v1 types.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildV1ClaimBlob, readBlobUnified, recallType } from '../src/claims-helper';
import { gateStopResult, pinnedReplaceResult } from '../src/remember-gate';
import { RESTATES_MESSAGE } from '../src/forget/guard';
import { pinConfirmation, type PinAction } from '../src/pin-confirm';
import { rememberToolDefinition } from '../src/tools/remember';

const INDEX = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf-8');

describe('an answer that asks first says that nothing happened yet', () => {
  test.each([
    ['replace', 'This memory was not stored yet.'],
    ['forget', 'Nothing was removed yet.'],
    ['unpin', 'Nothing was changed yet.'],
    ['retype', 'Nothing was changed yet.'],
    ['set_scope', 'Nothing was changed yet.'],
  ])('pinned %s', (action, start) => {
    expect(pinConfirmation(action as PinAction, `id|${action}`, undefined)?.message.startsWith(start)).toBe(true);
  });

  test('pinned_replace carries stored: false', () => {
    const out = pinnedReplaceResult(() => true, 'old-1', 'User lives in Porto', {});
    expect(out).toMatchObject({ stored: false, success: false, action: 'confirmation_required' });
  });

  test('a restatement of a forgotten fact', () => {
    expect(RESTATES_MESSAGE.startsWith('This memory was not stored yet.')).toBe(true);
  });
});

describe('a replacement is told to the user', () => {
  test('possible_duplicate reason', () => {
    const out = gateStopResult({
      action: 'ask',
      match: { fact_id: 'old-1', text: 'User drinks coffee black', kind: 'near_duplicate', similarity: 0.9, pinned: false },
    } as never);
    expect(out?.reason).toContain('replaces="old-1", then tell the user what you replaced.');
  });

  test('the replaces parameter, in both forms', () => {
    const props = rememberToolDefinition.inputSchema.properties as any;
    for (const p of [props.replaces, props.facts.items.properties.replaces]) {
      expect(p.description).toContain('Tell the user what you replaced.');
    }
  });
});

describe('source of an explicit remember', () => {
  test('does not depend on fact or facts[]; only the own extraction is user-inferred', () => {
    expect(INDEX).toContain("const source = internalAuto ? 'user-inferred' : 'user';");
    expect(INDEX).not.toContain('isExplicitRemember');
  });
});

describe('recall names the v1 types', () => {
  test.each(['claim', 'preference', 'directive', 'commitment', 'episode', 'summary'] as const)(
    'a stored %s',
    (type) => {
      const blob = buildV1ClaimBlob({ text: 'x y z', type, source: 'user', id: 'a' });
      expect(recallType(readBlobUnified(blob))).toBe(type);
    },
  );

  test.each([
    ['pref', 'preference'], ['rule', 'directive'], ['goal', 'commitment'], ['epi', 'episode'],
    ['sum', 'summary'], ['dec', 'claim'], ['ctx', 'claim'], ['fact', 'claim'],
    ['decision', 'claim'], ['episodic', 'episode'], ['preference', 'preference'], ['summary', 'summary'],
    ['unknown', 'claim'], ['constructor', 'claim'],
  ])('a memory from before v1 with category %s', (category, type) => {
    expect(recallType({ category })).toBe(type);
  });

  test.each(['preference', 'summary'])('a stored {text, metadata} blob of type %s', (type) => {
    expect(recallType(readBlobUnified(JSON.stringify({ text: 'x y z', metadata: { type } })))).toBe(type);
  });

  test('a stored v0 blob', () => {
    expect(recallType(readBlobUnified(JSON.stringify({ t: 'x y z', c: 'pref', i: 5 })))).toBe('preference');
  });

  test('recall uses it for the result and for the block', () => {
    expect(INDEX).toContain('typeMap.set(c.id, recallType(doc));');
    expect(INDEX.match(/type: typeMap\.get\(r\.id\)/g)).toHaveLength(2);
  });
});
