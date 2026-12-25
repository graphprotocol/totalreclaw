/** When automatic memory must not replace a stored memory: the cases Hermes runs too. */
import fs from 'fs';
import path from 'path';

import { blobSource, protectedTargetReason } from '../src/subgraph/protected-target.js';
import { piiDecision } from '../src/pii-check.js';

const table = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/protected-target-v1.json'), 'utf8'),
);

describe('protectedTargetReason', () => {
  it.each(table.cases)('$name', (c: any) => {
    expect(
      protectedTargetReason({
        newSource: c.new_source,
        newText: c.new_text,
        relation: c.relation,
        targetText: c.target_text,
        targetSource: c.target_source,
        textAllowed: (t) => piiDecision(t).decision === 'allow',
      }),
    ).toBe(c.reason);
  });

  it('keeps the target when the sensitive-data check fails', () => {
    expect(
      protectedTargetReason({
        newSource: 'user', newText: 'a', targetText: 'b', targetSource: 'user',
        textAllowed: () => { throw new Error('x'); },
      }),
    ).toBe('sensitive_target');
  });
});

describe('blobSource', () => {
  it.each(table.blob_source)('$blob', (c: any) => {
    expect(blobSource(c.blob)).toBe(c.source);
  });
});
