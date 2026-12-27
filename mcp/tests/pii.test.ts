/**
 * PRD-04 DEP-4 — MCP adapter for the core PII / credential filter.
 *
 * Covers `src/pii.ts` against the live `@totalreclaw/core` binding and the
 * trajectory poller's allow-only gate. The handlers in `src/index.ts` are run
 * in `managed-sensitive.test.ts`.
 *
 * Sensitive values are public test vectors (PSP test card) or fake-shaped.
 *
 * Run with: npx jest tests/pii.test.ts --no-cache
 */

export {};

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pii = require('../src/pii') as typeof import('../src/pii');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startTrajectoryPoller } = require('../src/trajectory-poller') as typeof import('../src/trajectory-poller');

const CARD = '4111 1111 1111 1111';
const CARD_TEXT = `My card number is ${CARD}`;
const CLEAN_TEXT = 'My doctor is Dr. Ana Sousa';

let errorSpy: jest.SpyInstance;
let nowSpy: jest.SpyInstance | null = null;

beforeEach(() => {
  jest.clearAllMocks();
  pii._setPiiFilterForTests(null);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
  nowSpy?.mockRestore();
  nowSpy = null;
});

function loggedText(): string {
  return errorSpy.mock.calls.map((c) => c.join(' ')).join('\n');
}

function advanceClock(ms: number): void {
  const base = Date.now();
  nowSpy?.mockRestore();
  nowSpy = jest.spyOn(Date, 'now').mockReturnValue(base + ms);
}

describe('pii.ts decisions from the live core binding', () => {
  test('allow', () => {
    expect(pii.piiDecision(CLEAN_TEXT)).toEqual({ decision: 'allow', category: undefined, message: undefined });
  });

  test('block carries category and the core message', () => {
    const d = pii.piiDecision(CARD_TEXT);
    expect(d.decision).toBe('block');
    expect(d.category).toBe('payment_card');
    expect(d.message).toMatch(/^Not saved: /);
  });

  test('fails closed to flag/filter_error when the binding throws', () => {
    pii._setPiiFilterForTests(() => {
      throw new Error('boom');
    });
    expect(pii.piiDecision(CLEAN_TEXT)).toEqual({ decision: 'flag', category: 'filter_error' });
    expect(pii.filterForAutoExtraction([{ text: CLEAN_TEXT }]).kept).toEqual([]);
  });

  test.each([
    [true, true],
    ['true', true],
    [' TRUE ', true],
    [false, false],
    ['false', false],
    [1, false],
    ['yes', false],
    [undefined, false],
  ])('parseAllowSensitive(%p) === %p', (value, expected) => {
    expect(pii.parseAllowSensitive(value)).toBe(expected);
  });

  test('block notice keys and order match Hermes', () => {
    const d = pii.piiDecision(CARD_TEXT);
    expect(Object.keys(pii.sensitiveBlockNotice(d))).toEqual(['stored', 'blocked', 'category', 'message', 'override']);
    const withToken = pii.sensitiveBlockNotice(d, 'abc');
    expect(Object.keys(withToken)).toEqual([
      'stored', 'blocked', 'category', 'message', 'override', 'confirm_token', 'next_step',
    ]);
    expect(withToken).toMatchObject({ stored: false, blocked: 'sensitive', category: 'payment_card', override: 'allow_sensitive' });
    expect(withToken.next_step).toBe(
      'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
        'call totalreclaw_remember again with allow_sensitive=true and this confirm_token.',
    );
  });

  test('filterForAutoExtraction keeps only allow', () => {
    const flagText = 'number 123-45-6789 on the form';
    const out = pii.filterForAutoExtraction([{ text: CLEAN_TEXT }, { text: CARD_TEXT }, { text: flagText }]);
    expect(out.kept.map((f) => f.text)).toEqual([CLEAN_TEXT]);
    expect(out.droppedCategories).toEqual(['payment_card', 'government_id']);
    expect(loggedText()).not.toContain(CARD);
  });
});

describe('ConfirmationStore', () => {
  test('rejects unknown, same-turn, mismatched, expired; accepts once', () => {
    let t = 1_000_000;
    const store = new pii.ConfirmationStore(() => t);
    expect(store.redeem(undefined, 'payment_card')).toBe('no_token');
    expect(store.redeem('nope', 'payment_card')).toBe('unknown_token');

    const token = store.issue('payment_card');
    expect(token).toMatch(/^[0-9a-f]{16}$/);
    expect(store.redeem(token, 'payment_card')).toBe('too_soon');
    t += pii.CONFIRM_TOKEN_MIN_AGE_MS;
    expect(store.redeem(token, 'api_key')).toBe('category_mismatch');
    expect(store.redeem(token, 'payment_card')).toBeNull();
    expect(store.redeem(token, 'payment_card')).toBe('unknown_token'); // single use

    const old = store.issue('payment_card');
    t += pii.CONFIRM_TOKEN_TTL_MS;
    expect(store.redeem(old, 'payment_card')).toBe('expired');
  });

  test('keeps at most CONFIRM_TOKEN_MAX_LIVE tokens', () => {
    let t = 0;
    const store = new pii.ConfirmationStore(() => t);
    const first = store.issue('x');
    for (let i = 0; i < pii.CONFIRM_TOKEN_MAX_LIVE; i++) store.issue('x');
    t += pii.CONFIRM_TOKEN_MIN_AGE_MS;
    expect(store.redeem(first, 'x')).toBe('unknown_token');
  });
});

describe('ConfirmationStore value binding (#718)', () => {
  const CARD_B = 'my other card is 5500 0000 0000 0004';

  test('same value accepted (whitespace/case-insensitive); different value rejected; reuse rejected', () => {
    let t = 1_000_000;
    const store = new pii.ConfirmationStore(() => t);
    const token = store.issue('payment_card', CARD_TEXT);
    t += pii.CONFIRM_TOKEN_MIN_AGE_MS;
    expect(store.redeem(token, 'payment_card', CARD_B)).toBe('value_mismatch');
    expect(store.redeem(token, 'payment_card', undefined)).toBe('value_mismatch');
    // A rejected attempt does not consume the token.
    expect(store.redeem(token, 'payment_card', `  ${CARD_TEXT.toUpperCase()}  `)).toBeNull();
    expect(store.redeem(token, 'payment_card', CARD_TEXT)).toBe('unknown_token');
  });

  test('expiry and minimum age are unchanged', () => {
    let t = 0;
    const store = new pii.ConfirmationStore(() => t);
    const token = store.issue('payment_card', CARD_TEXT);
    expect(store.redeem(token, 'payment_card', CARD_TEXT)).toBe('too_soon');
    t += pii.CONFIRM_TOKEN_TTL_MS;
    expect(store.redeem(token, 'payment_card', CARD_TEXT)).toBe('expired');
  });

  test('store never holds the plaintext value', () => {
    const store = new pii.ConfirmationStore(() => 0);
    store.issue('payment_card', CARD_TEXT);
    expect(JSON.stringify([...((store as any).tokens as Map<string, unknown>).values()])).not.toContain('4111');
  });

  test('screenExplicit: a retry with a different card gets a fresh block notice', () => {
    let t = 1_000_000;
    const store = new pii.ConfirmationStore(() => t);
    const first = pii.screenExplicit(CARD_TEXT, false, undefined, store);
    t += pii.CONFIRM_TOKEN_MIN_AGE_MS;
    const retry = pii.screenExplicit(CARD_B, true, first.notice!.confirm_token, store);
    expect(retry.notice?.blocked).toBe('sensitive');
    expect(retry.notice?.confirm_token).not.toBe(first.notice!.confirm_token);
    expect(pii.screenExplicit(CARD_TEXT, true, first.notice!.confirm_token, store).notice).toBeNull();
  });
});

describe('every stored field is checked, not only the text', () => {
  const REASON_TEXT = 'User pays by card at the market';
  const REASON = `the card is ${CARD}`;
  const later = () => advanceClock(pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);

  test('each field, and text and reason together', () => {
    expect(pii.memoryDecision({ text: 'User moved', reasoning: 'closer to work' }).decision).toBe('allow');
    expect(pii.memoryDecision({ text: REASON_TEXT, reasoning: REASON }).category).toBe('payment_card');
    // Only the two together give the value away.
    expect(pii.memoryDecision({ text: 'Set a new PIN code for the phone', reasoning: 'it is 4821' }).category).toBe('password');
    // Core's own window, as in one text: the keyword first, the value near it.
    const far = 'Set a new PIN code for the phone';
    expect(pii.piiDecision(`${far} 4821`).decision).toBe('allow');
    expect(pii.memoryDecision({ text: far, reasoning: '4821' }).decision).toBe('allow');
    // Both orders are read: the keyword of the reason and then the number of the text.
    expect(pii.memoryDecision({ text: '4821', reasoning: 'my PIN code' }).category).toBe('password');
    // The value whole in the text, whatever the reason says.
    expect(pii.memoryDecision({ text: "User's PIN code is 4821", reasoning: 'it changed' }).category).toBe('password');
    expect(pii.memoryDecision({ text: "User's PIN code", reasoning: '4821' }).category).toBe('password');
    expect(pii.memoryDecision({ text: 'User has a form', others: { type: undefined, scope: CARD } }).category).toBe('payment_card');
    expect(pii.memoryDecision({ text: 'User has a form', reasoning: 'number 123-45-6789' }).decision).toBe('flag');
  });

  test('automatic extraction drops the fact', () => {
    const clean = { text: CLEAN_TEXT, reasoning: 'moved to Porto' };
    expect(pii.filterForAutoExtraction([
      { text: REASON_TEXT, reasoning: REASON },
      { text: 'User has a form', reasoning: 'number 123-45-6789' },
      clean,
    ])).toEqual({ kept: [clean], droppedCategories: ['payment_card', 'government_id'] });
  });

  test('a yes covers the blocked field: that reason only, and any harmless one', () => {
    const store = new pii.ConfirmationStore();
    const ask = (m: Parameters<typeof pii.screenExplicit>[0], token?: string) =>
      pii.screenExplicit(m, token !== undefined, token, store).notice;
    const reason = ask({ text: REASON_TEXT, reasoning: REASON })!;
    const text = ask({ text: CARD_TEXT, reasoning: 'they asked' })!;
    expect(text.next_step).toBe(pii.CONFIRM_NEXT_STEP);
    later();
    expect(ask({ text: REASON_TEXT, reasoning: 'the card is 5555 5555 5555 4444' }, reason.confirm_token)).not.toBeNull();
    expect(ask({ text: CARD_TEXT }, text.confirm_token)).toBeNull();
    // Both blocked: the yes covers both, not only the first.
    const both = ask({ text: CARD_TEXT, reasoning: REASON })!;
    later();
    expect(ask({ text: CARD_TEXT, reasoning: 'the card is 5555 5555 5555 4444' }, both.confirm_token)).not.toBeNull();
  });

  test('two categories are both named in one question', () => {
    const store = new pii.ConfirmationStore();
    const m = { text: CARD_TEXT, reasoning: "User's PIN code is 4821" };
    const notice = pii.screenExplicit(m, false, undefined, store).notice!;
    expect(notice.category).toBe('payment_card, password');
    for (const t of [m.text, m.reasoning]) expect(notice.message).toContain(pii.piiDecision(t).message);
    later();
    expect(pii.screenExplicit(m, true, notice.confirm_token, store).notice).toBeNull();
  });

  test('the reason is also read next to a text that is already blocked', () => {
    const store = new pii.ConfirmationStore();
    const m = { text: `${CARD_TEXT}. Also my PIN code`, reasoning: '4821' };
    const cardOnly = pii.screenExplicit({ ...m, reasoning: 'ok' }, false, undefined, store).notice!;
    expect(cardOnly.category).toBe('payment_card');
    later();
    const both = pii.screenExplicit(m, true, cardOnly.confirm_token, store).notice!;
    expect(both.category).toBe('payment_card, password');
    later();
    expect(pii.screenExplicit(m, true, both.confirm_token, store).notice).toBeNull();
  });

  test('the managed handler checks the whole item', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
    expect(src).toContain('screenExplicit(item, allowSensitive, confirmToken, confirmations, true)');
  });
});

describe('totalreclaw_debrief is checked too', () => {
  test('a sensitive list entry is removed, the rest of the summary stays', () => {
    const metadata = {
      subtype: 'session_crystal',
      key_outcomes: ['trip booked', `paid with ${CARD}`],
      files_affected: ['src/a.ts', 'ab'.repeat(32)],
      lessons: [],
      session_id: 'ab'.repeat(32),
    };
    expect(pii.screenDebrief('Planned the Porto trip.', metadata, false)).toEqual({
      notice: null,
      removed: 2,
      categories: ['payment_card', expect.any(String)],
      failed: false,
      metadata: { ...metadata, key_outcomes: ['trip booked'], files_affected: ['src/a.ts'] },
    });
    // A value split over two entries costs that list, not the summary.
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['the PIN code', '4821'], open_threads: ['book'] }, false))
      .toEqual({ notice: null, removed: 2, categories: ['password'], failed: false, metadata: { lessons: [], open_threads: ['book'] } });
    expect(pii.screenDebrief('Planned the trip.', { session_id: CARD }, false).metadata).toEqual({});
    expect(loggedText()).not.toContain(CARD);
  });

  test('the managed handler screens both forms before the summary is prepared', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
    const start = src.indexOf('async function handleDebriefSubgraph(');
    const [crystal, facts] = src.slice(start, src.indexOf('\n}\n', start)).split('Legacy facts array path');
    expect(crystal.indexOf('screenDebrief(narrative, crystalMetadata,')).toBeGreaterThan(0);
    expect(crystal.indexOf('screenDebrief(')).toBeLessThan(crystal.indexOf('prepareSummary('));
    expect(crystal).toContain('Object.entries(screened.metadata)');
    expect(crystal).toContain('removed_sensitive: screened.removed, removed_categories: screened.categories');
    expect(facts.indexOf('blockedDebriefItem(')).toBeGreaterThan(0);
    expect(facts.indexOf('blockedDebriefItem(')).toBeLessThan(facts.indexOf('prepareSummary('));
  });
});

describe('trajectory poller stores only allow verdicts', () => {
  test('a block-verdict fact never reaches persistFacts', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pii-poller-'));
    const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'sessions.json'), '{}');
    const lines = [JSON.stringify({ type: 'session.started' })];
    for (const [u, a] of [['hello', 'hi'], ['again', 'ok']]) {
      lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: u } }));
      lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: [a] } }));
    }
    fs.writeFileSync(path.join(sessions, 's1.trajectory.jsonl'), lines.join('\n') + '\n');
    // A chat that the reader already knows: without a mark it starts at its end.
    fs.mkdirSync(path.join(home, '.totalreclaw'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.totalreclaw', 'extract-state.json'),
      JSON.stringify({ [path.join(sessions, 's1.trajectory.jsonl')]: { offset: 0 } }),
    );
    // The group rule has run here before: the chat is not from before it.
    fs.writeFileSync(path.join(home, '.totalreclaw', 'groups-marks.json'), JSON.stringify({ marks: {}, gateSince: 0 }));

    const persisted: Array<{ text: string }> = [];
    const origHome = process.env.HOME;
    const origHomedir = os.homedir;
    process.env.HOME = home;
    (os as unknown as { homedir: () => string }).homedir = () => home;
    const quiet = { info: () => {}, warn: () => {}, error: () => {} };
    try {
      const handle = startTrajectoryPoller(
        {
          logger: quiet,
          ensureInitialized: async () => {},
          isPairingPending: () => false,
          isImportActive: () => false,
          getExtractInterval: () => 2,
          getMaxFactsPerExtraction: () => 10,
          isDedupEnabled: () => false,
          getDedupCandidates: async () => [],
          runExtraction: async () => [
            { text: CLEAN_TEXT, importance: 8 },
            { text: CARD_TEXT, importance: 9 },
            { text: 'User pays by card', reasoning: `the card is ${CARD}`, importance: 9 },
          ],
          filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
          isStored: async () => false,
          persistFacts: async (facts) => {
            persisted.push(...(facts as Array<{ text: string }>));
            return facts.length;
          },
        },
        { pollIntervalMs: 60_000, stateFile: path.join(home, '.totalreclaw', 'extract-state.json') },
      );
      try {
        await handle.pollOnce();
      } finally {
        handle.stop();
      }
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      (os as unknown as { homedir: () => string }).homedir = origHomedir;
    }
    expect(persisted.map((f) => f.text)).toEqual([CLEAN_TEXT]);
  });
});

describe('follow-up of the debrief check', () => {
  const later = () => advanceClock(pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);
  const narrative = 'User reset the door PIN code';

  test('a value split over the narrative and a list entry asks, and stores after the confirmation', () => {
    const store = new pii.ConfirmationStore();
    const metadata = { key_outcomes: ['4821'], lessons: ['test first'] };
    const first = pii.screenDebrief(narrative, metadata, false, undefined, store).notice!;
    expect(first).toMatchObject({ blocked: 'sensitive', category: 'password' });
    expect(first.next_step).toContain('Sensitive part: text and list entries together.');
    later();
    expect(pii.screenDebrief(narrative, metadata, true, first.confirm_token, store)).toMatchObject({
      notice: null,
      metadata,
    });
    // Without the entry the narrative is stored.
    expect(pii.screenDebrief(narrative, { lessons: ['test first'] }, false).notice).toBeNull();
  });

  test('a value split over two lists asks', () => {
    const metadata = { key_outcomes: ['the PIN code'], lessons: ['4821'] };
    expect(pii.screenDebrief('Planned the trip.', metadata, false).notice)
      .toMatchObject({ blocked: 'sensitive', category: 'password' });
  });

  test('a filter that fails on the text read together with the entries is reported', () => {
    pii._setPiiFilterForTests((text) => {
      if (text.includes('alpha') && text.includes('beta')) throw new Error('no filter');
      return JSON.stringify({ decision: 'allow' });
    });
    // Each part passes alone: the narrative with an entry, two entries of one list, two lists.
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned.', { lessons: ['alpha', 'beta'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned.', { lessons: ['alpha'], open_threads: ['beta'] }, false).failed).toBe(true);
    pii._setPiiFilterForTests(null);
  });

  test('no text read together with the entries is asked twice', () => {
    const asked: string[] = [];
    pii._setPiiFilterForTests((text) => {
      if (!(text.includes('alpha') && text.includes('beta'))) return JSON.stringify({ decision: 'allow' });
      // A second run of one text would fail, and a failed run does not block.
      if (asked.includes(text)) throw new Error('no filter');
      asked.push(text);
      return JSON.stringify({ decision: 'block', category: 'password' });
    });
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).notice).toMatchObject({ blocked: 'sensitive' });
    expect(asked).toEqual(['alpha beta', 'beta alpha']);
    pii._setPiiFilterForTests(null);
  });

  test('a filter that fails on a list is reported, so no half summary is stored', () => {
    pii._setPiiFilterForTests((text) => {
      if (text.includes('boom')) throw new Error('no filter');
      return JSON.stringify({ decision: 'allow' });
    });
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['boom'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['a', 'boom'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['book'] }, false).failed).toBe(false);
    // No lists: the text is stored, as an explicit memory is.
    expect(pii.screenDebrief('boom', {}, false)).toMatchObject({ notice: null, failed: false });
    pii._setPiiFilterForTests(null);
  });
});

// A pinned `replaces` asks its own question after the sensitive one.
test('a confirmed sensitive value passes again when nothing was sent', () => {
  let now = 0;
  const store = new pii.ConfirmationStore(() => now);
  const memory = { text: 'User card 4111 1111 1111 1111' };
  const screen = (token?: unknown, keep = true) => pii.screenExplicit(memory, true, token, store, keep);
  const asked = screen().notice!;
  now += pii.CONFIRM_TOKEN_MIN_AGE_MS;
  const passed = screen(asked.confirm_token);
  expect(passed.notice).toBeNull();
  // While it is in use, no second call passes on it.
  expect(screen('another token').notice).not.toBeNull();
  passed.putBack!();
  expect(pii.screenExplicit(memory, false, undefined, store, true).notice).not.toBeNull();
  expect(screen(undefined, false).notice).not.toBeNull();
  // Passed and not put back: the value is stored, so it asks again.
  expect(screen('the token of the pinned question').notice).toBeNull();
  expect(screen('the token of the pinned question').notice).not.toBeNull();
});

test('a kept confirmation ends after 30 minutes, and its use is logged without the text', () => {
  let now = 0;
  const store = new pii.ConfirmationStore(() => now);
  const memory = { text: 'User card 4111 1111 1111 1111' };
  const screen = (token?: unknown) => pii.screenExplicit(memory, true, token, store, true);
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const asked = screen().notice!;
  now += pii.CONFIRM_TOKEN_MIN_AGE_MS;
  screen(asked.confirm_token).putBack!();
  log.mockClear();
  now += pii.CONFIRM_TOKEN_TTL_MS - 1;
  const again = screen();
  expect(again.notice).toBeNull();
  expect(log.mock.calls).toEqual([[
    '[pii] remember storing sensitive text on an earlier confirmation (category=payment_card)',
  ]]);
  // Putting it back does not make it live longer.
  again.putBack!();
  now += 1;
  expect(screen().notice).not.toBeNull();
  log.mockRestore();
});

test('the managed handler uses up a confirmation when the memory is stored', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  expect(src).toContain('putBacks.delete(g.item);');
});

describe('follow-up of the debrief check', () => {
  const later = () => advanceClock(pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);
  const narrative = 'User reset the door PIN code';

  test('a value split over the narrative and a list entry asks, and stores after the confirmation', () => {
    const store = new pii.ConfirmationStore();
    const metadata = { key_outcomes: ['4821'], lessons: ['test first'] };
    const first = pii.screenDebrief(narrative, metadata, false, undefined, store).notice!;
    expect(first).toMatchObject({ blocked: 'sensitive', category: 'password' });
    expect(first.next_step).toContain('Sensitive part: text and list entries together.');
    later();
    expect(pii.screenDebrief(narrative, metadata, true, first.confirm_token, store)).toMatchObject({
      notice: null,
      metadata,
    });
    // Without the entry the narrative is stored.
    expect(pii.screenDebrief(narrative, { lessons: ['test first'] }, false).notice).toBeNull();
  });

  test('a value split over two lists asks', () => {
    const metadata = { key_outcomes: ['the PIN code'], lessons: ['4821'] };
    expect(pii.screenDebrief('Planned the trip.', metadata, false).notice)
      .toMatchObject({ blocked: 'sensitive', category: 'password' });
  });

  test('a filter that fails on the text read together with the entries is reported', () => {
    pii._setPiiFilterForTests((text) => {
      if (text.includes('alpha') && text.includes('beta')) throw new Error('no filter');
      return JSON.stringify({ decision: 'allow' });
    });
    // Each part passes alone: the narrative with an entry, two entries of one list, two lists.
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned.', { lessons: ['alpha', 'beta'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned.', { lessons: ['alpha'], open_threads: ['beta'] }, false).failed).toBe(true);
    pii._setPiiFilterForTests(null);
  });

  test('no text read together with the entries is asked twice', () => {
    const asked: string[] = [];
    pii._setPiiFilterForTests((text) => {
      if (!(text.includes('alpha') && text.includes('beta'))) return JSON.stringify({ decision: 'allow' });
      // A second run of one text would fail, and a failed run does not block.
      if (asked.includes(text)) throw new Error('no filter');
      asked.push(text);
      return JSON.stringify({ decision: 'block', category: 'password' });
    });
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).notice).toMatchObject({ blocked: 'sensitive' });
    expect(asked).toEqual(['alpha beta', 'beta alpha']);
    pii._setPiiFilterForTests(null);
  });

  test('a filter that fails on a list is reported, so no half summary is stored', () => {
    pii._setPiiFilterForTests((text) => {
      if (text.includes('boom')) throw new Error('no filter');
      return JSON.stringify({ decision: 'allow' });
    });
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['boom'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['a', 'boom'] }, false).failed).toBe(true);
    expect(pii.screenDebrief('Planned the trip.', { lessons: ['book'] }, false).failed).toBe(false);
    // No lists: the text is stored, as an explicit memory is.
    expect(pii.screenDebrief('boom', {}, false)).toMatchObject({ notice: null, failed: false });
    pii._setPiiFilterForTests(null);
  });
});

describe('the parts of one memory are read together', () => {
  const table = require('../../tests/parity/fixtures/sensitive-join-v1.json') as {
    cases: Array<{ name: string; text: string; reasoning?: string; details?: string[]; entries?: string[]; decision: string }>;
  };

  test.each(table.cases)('$name', (c) => {
    const others = Object.fromEntries((c.details ?? []).map((d, i) => [`detail ${i + 1}`, d]));
    const got = pii.memoryDecision({ text: c.text, reasoning: c.reasoning, others, entries: c.entries });
    expect(got.decision).toBe(c.decision);
  });

  test('with more than 200 parts two neighbours are still read together', () => {
    const entries = Array.from({ length: 210 }, (_, i) => `file-${i}.ts`);
    entries.splice(100, 0, '4821', 'the PIN code');
    expect(pii.memoryDecision({ text: 'Planned the trip.', entries }).decision).toBe('block');
  });

  test('a single text of the summary details is read with the text', () => {
    const got = pii.screenDebrief('My bank PIN code', { session_title: '4821' }, false);
    expect(got.notice).not.toBeNull();
  });

  test('a yes covers the blocked entries and no others', () => {
    let now = 0;
    const store = new pii.ConfirmationStore(() => now);
    const ask = (entries: string[], token?: unknown) =>
      pii.screenDebrief('My bank PIN code', { key_outcomes: entries }, token !== undefined, token, store).notice;
    const token = ask(['4821', '1234'])!.confirm_token;
    now = 60_000;
    expect(ask(['4821', '9999'], token)).not.toBeNull();
  });

  test('a yes covers a pair blocked for another thing than the part inside it', () => {
    let now = 0;
    const store = new pii.ConfirmationStore(() => now);
    const text = 'My passport number is AB1234567, my bank PIN code';
    const ask = (reasoning: string, token?: unknown) =>
      pii.screenExplicit({ text, reasoning }, token !== undefined, token, store).notice;
    const token = ask('4821')!.confirm_token;
    now = 60_000;
    expect(ask('9999', token)).not.toBeNull();
  });

  test('an id is not read with the text', () => {
    expect(pii.memoryDecision({ text: 'My bank PIN code', others: { session_id: '4821' } }).decision).toBe('allow');
  });
});
