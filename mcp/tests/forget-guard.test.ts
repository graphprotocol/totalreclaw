/** #934 section 5, the MCP row: writes are checked against what this process forgot. */

import { buildV1ClaimBlob } from '../src/claims-helper';
import {
  ForgottenGate,
  ForgottenList,
  RESTATES_MESSAGE,
  checkWrite,
  cleanNewSummary,
  mustDrop,
  type GuardCore,
} from '../src/forget/guard';
import { CONFIRM_TOKEN_MIN_AGE_MS, ConfirmationStore } from '../src/pii';

const core = require('@totalreclaw/core') as GuardCore;

const SCUBA = 'User wants to get a scuba diving certification';
const NOTE =
  'User explicitly requested that memories about wanting a scuba diving certification be permanently deleted and never stored again.';
const REQUEST = 'User asked to forget that they work as a vet assistant';

let now = 1_700_000_000_000;

function setup() {
  now = 1_700_000_000_000;
  const list = new ForgottenList();
  const gate = new ForgottenGate(list, () => core, new ConfirmationStore(() => now), () => now);
  return { list, gate };
}
const forgotten = () => ({ id: 'f-1', text: SCUBA });
const stop = (v: ReturnType<ForgottenGate['check']>) => {
  if (v.kind !== 'stop') throw new Error('expected a stop');
  return v.result;
};

describe('the explicit path', () => {
  test('a deletion note is refused, also with an empty list', () => {
    const { gate } = setup();
    expect(stop(gate.check(REQUEST, null, undefined))).toMatchObject({ stored: false, skipped: 'forget_note' });
  });

  test('with an empty list, a normal fact passes', () => {
    const { gate } = setup();
    expect(gate.check(SCUBA, null, undefined).kind).toBe('proceed');
  });

  test('a restatement asks; the token stores it and releases the entry', () => {
    const { list, gate } = setup();
    list.add(forgotten());
    const first = stop(gate.check(SCUBA, null, undefined));
    expect(first).toMatchObject({
      stored: false,
      confirmation_required: 'restates_forgotten',
      message: RESTATES_MESSAGE,
      fact_id: 'f-1',
    });

    // Too soon (MCP's 5-second rule): asked again.
    expect(stop(gate.check(SCUBA, null, first.confirm_token)).confirmation_required).toBe('restates_forgotten');

    now += CONFIRM_TOKEN_MIN_AGE_MS;
    const ok = gate.check(SCUBA, null, first.confirm_token);
    expect(ok).toMatchObject({ kind: 'proceed', releaseIds: ['f-1'] });
    if (ok.kind === 'proceed') expect([...ok.exemptIds]).toEqual(['f-1']);
  });

  test('a token for another text is refused', () => {
    const { list, gate } = setup();
    list.add(forgotten());
    list.add({ id: 'f-9', text: 'User has a dog named Rex' });
    const token = stop(gate.check(SCUBA, null, undefined)).confirm_token;
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check('User has a dog named Rex', null, token).kind).toBe('stop');
  });

  test('a confirmed note is stored and the entry stays', () => {
    const { list, gate } = setup();
    list.add(forgotten());
    const token = stop(gate.check(NOTE, null, undefined)).confirm_token;
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check(NOTE, null, token)).toMatchObject({ kind: 'proceed', releaseIds: [] });
    expect(list.size).toBe(1);
  });

  test('a yes stays until the text is stored, so a second confirmation cannot loop', () => {
    const { list, gate } = setup();
    list.add(forgotten());
    const token = stop(gate.check(SCUBA, null, undefined)).confirm_token;
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check(SCUBA, null, token).kind).toBe('proceed');
    // The next call carries another gate's token.
    expect(gate.check(SCUBA, null, 'token-of-the-pinned-check').kind).toBe('proceed');
    gate.stored(SCUBA);
    expect(gate.check(SCUBA, null, undefined).kind).toBe('stop');
  });

  test('a later forget that also matches asks again', () => {
    const { list, gate } = setup();
    list.add(forgotten());
    const token = stop(gate.check(SCUBA, null, undefined)).confirm_token;
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    gate.check(SCUBA, null, token);
    list.add({ id: 'f-2', text: SCUBA });
    expect(gate.check(SCUBA, null, undefined).kind).toBe('stop');
  });

  test('a mention alone blocks nothing', () => {
    const { list, gate } = setup();
    list.add({ id: 'f-3', text: 'User works as a vet assistant' });
    expect(gate.check('User works near the vet school', null, undefined).kind).toBe('proceed');
  });
});

describe('automatic writes', () => {
  test('note, request and restatement are dropped', () => {
    const entries = [forgotten()];
    for (const text of [SCUBA, NOTE, REQUEST]) {
      expect(mustDrop(core, { text, embedding: null }, entries)).toBe(true);
    }
    expect(mustDrop(core, { text: 'User drinks oat milk', embedding: null }, entries)).toBe(false);
  });

  const summary = (text: string, topics: string[] = []) =>
    buildV1ClaimBlob({
      id: 's-1', text, type: 'summary', source: 'derived',
      metadata: { subtype: 'session_crystal', topics_discussed: topics },
    });

  test('a new summary is cleaned first', () => {
    const cleaned = cleanNewSummary(
      core,
      summary('The user wants to get a scuba diving certification. They booked a dentist visit.'),
      [forgotten()],
    );
    expect(JSON.parse(cleaned!.blob).text).toBe('They booked a dentist visit.');
    expect(cleaned!.dropped).toBeGreaterThan(0);
  });

  test('a summary with nothing left is null; with an empty list it is unchanged', () => {
    const only = summary('The user wants to get a scuba diving certification.');
    expect(cleanNewSummary(core, only, [forgotten()])).toBeNull();
    expect(cleanNewSummary(core, only, [])).toEqual({ blob: only, dropped: 0 });
  });

  test('a summary is also checked in every string before submit', () => {
    const blob = summary('They booked a dentist visit.', ['scuba diving certification']);
    expect(mustDrop(core, { text: 'They booked a dentist visit.', embedding: null, summaryBlob: blob }, [forgotten()])).toBe(true);
  });

  test.each([
    ['cleaning', { cleanSummary: () => { throw new Error('bad'); } }],
    ['the check', { checkForgottenWrite: () => { throw new Error('bad'); } }],
    ['the string check', { rowHits: () => { throw new Error('bad'); } }],
  ])('a core error in %s does not store a summary', (_name, broken) => {
    const bad = { ...core, ...broken } as GuardCore;
    const blob = summary('They booked a dentist visit.');
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const cleaned = cleanNewSummary(bad, blob, [forgotten()]);
    const stored = cleaned !== null && !mustDrop(bad, { text: 'They booked a dentist visit.', embedding: null, summaryBlob: cleaned.blob }, [forgotten()]);
    expect(stored).toBe(false);
    expect(spy.mock.calls.join(' ')).toContain('reason=core_error');
    spy.mockRestore();
  });

  test('a core error stores (reason code in the log, no text)', () => {
    const broken = { ...core, checkForgottenWrite: () => { throw new Error('bad entries'); } } as GuardCore;
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(checkWrite(broken, SCUBA, null, [forgotten()])).toBeNull();
    expect(spy.mock.calls.join(' ')).toContain('reason=core_error');
    expect(spy.mock.calls.join(' ')).not.toContain('scuba');
    spy.mockRestore();
  });
});

describe('text with a broken character', () => {
  test('it is stored in a clean form, and the other entries are still checked', () => {
    const { list } = setup();
    list.add(forgotten());
    list.add({ id: 'f-2', text: 'User likes the beach \ud83d' });
    expect(list.get('f-2')?.text).toBe('User likes the beach ');
    list.add({ id: 'f-3', text: 'User likes the sea \ud83c\udf0a' });
    expect(list.get('f-3')?.text).toBe('User likes the sea \ud83c\udf0a');
    expect(checkWrite(core, SCUBA, null, list.entries())?.id).toBe('f-1');
  });

  test('an entry left empty, or with an empty vector, does not switch the others off', () => {
    const { list } = setup();
    list.add(forgotten());
    list.add({ id: 'f-2', text: '\ud83d', embedding: [] });
    expect(checkWrite(core, SCUBA, [1, 0], list.entries())?.id).toBe('f-1');
  });

  test('a vector that core cannot read is left out of its entry alone', () => {
    const { list } = setup();
    list.add(forgotten());
    list.add({ id: 'f-2', text: 'User drinks oat milk', embedding: [NaN, 1] });
    expect(list.get('f-2')?.embedding).toBeUndefined();
    expect(checkWrite(core, SCUBA, [1, 0], list.entries())?.id).toBe('f-1');
  });
});
