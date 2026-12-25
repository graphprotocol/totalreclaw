/** A forget also tells the agent to look at its own notes (shared fixture). */

import { forgetNotFoundResponse } from '../src/tools/forget';

const said = require('../../tests/parity/fixtures/forget-own-notes-v1.json') as {
  removed_only: string;
  own_notes: string;
  replaced: string;
};

const nextStep = (why: 'missing' | 'inactive'): string =>
  JSON.parse(forgetNotFoundResponse('some-id', why).content[0].text).next_step;

describe('the agent is told about its own notes', () => {
  test('a memory that was already forgotten', () => {
    expect(nextStep('inactive')).toContain(`${said.replaced} ${said.own_notes}`);
    expect(nextStep('inactive')).not.toContain(said.removed_only);
    expect(nextStep('inactive')).toContain('Do not save a note about this request.');
  });

  test('not for an id the vault does not have', () => {
    expect(nextStep('missing')).not.toContain(said.own_notes);
  });
});
