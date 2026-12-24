/**
 * PRD-04 DEP-4 — MCP adapter for the core PII / credential filter.
 *
 * Covers `src/pii.ts` against the live `@totalreclaw/core` binding, the
 * self-hosted `handleRemember` call site (block-and-tell, confirmation
 * token, batch, log redaction) and the trajectory poller's allow-only gate.
 * The managed-mode handler in `src/index.ts` uses the same `screenExplicit`.
 *
 * Sensitive values are public test vectors (PSP test card) or fake-shaped.
 *
 * Run with: npx jest tests/pii.test.ts --no-cache
 */

export {};

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.mock('@totalreclaw/client', () => ({
  TotalReclaw: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pii = require('../src/pii') as typeof import('../src/pii');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleRemember } = require('../src/tools/remember') as typeof import('../src/tools/remember');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startTrajectoryPoller } = require('../src/trajectory-poller') as typeof import('../src/trajectory-poller');

const CARD = '4111 1111 1111 1111';
const CARD_TEXT = `My card number is ${CARD}`;
const CLEAN_TEXT = 'My doctor is Dr. Ana Sousa';

const mockRecall = jest.fn();
const mockRemember = jest.fn();
const mockForget = jest.fn();
const client = { recall: mockRecall, remember: mockRemember, forget: mockForget, isReady: () => true };
const ctx = { client } as never;

function parse(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

let errorSpy: jest.SpyInstance;
let nowSpy: jest.SpyInstance | null = null;

beforeEach(() => {
  jest.clearAllMocks();
  pii._setPiiFilterForTests(null);
  mockRecall.mockResolvedValue([]);
  mockRemember.mockResolvedValue('new-fact-id');
  mockForget.mockResolvedValue(undefined);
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

describe('handleRemember (self-hosted) block-and-tell', () => {
  test('a credential is blocked with the approved message and a token; nothing stored', async () => {
    const out = parse(await handleRemember(ctx, { fact: CARD_TEXT }));
    expect(out).toMatchObject({ stored: false, blocked: 'sensitive', category: 'payment_card', override: 'allow_sensitive' });
    expect(out.message).toBe(pii.piiDecision(CARD_TEXT).message);
    expect(typeof out.confirm_token).toBe('string');
    expect(mockRemember).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain(CARD);
  });

  test('allow_sensitive without a token is ignored', async () => {
    const out = parse(await handleRemember(ctx, { fact: CARD_TEXT, allow_sensitive: true }));
    expect(out.blocked).toBe('sensitive');
    expect(mockRemember).not.toHaveBeenCalled();
  });

  test('a retry in the same turn is rejected, a later confirmed retry stores it', async () => {
    const first = parse(await handleRemember(ctx, { fact: CARD_TEXT }));
    const token = first.confirm_token as string;

    const same = parse(await handleRemember(ctx, { fact: CARD_TEXT, allow_sensitive: true, confirm_token: token }));
    expect(same.blocked).toBe('sensitive');
    expect(mockRemember).not.toHaveBeenCalled();

    // The rejected retry issued a fresh token; use the one it returned, later.
    advanceClock(pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);
    const later = parse(
      await handleRemember(ctx, { fact: CARD_TEXT, allow_sensitive: true, confirm_token: first.confirm_token }),
    );
    expect(later).toMatchObject({ success: true, action: 'created' });
    expect(mockRemember).toHaveBeenCalledTimes(1);
    expect(loggedText()).not.toContain(CARD);

    // Single use.
    const reuse = parse(
      await handleRemember(ctx, { fact: CARD_TEXT, allow_sensitive: true, confirm_token: first.confirm_token }),
    );
    expect(reuse.blocked).toBe('sensitive');
    expect(mockRemember).toHaveBeenCalledTimes(1);
  });

  test('clean text is stored normally', async () => {
    const out = parse(await handleRemember(ctx, { fact: CLEAN_TEXT }));
    expect(out).toMatchObject({ success: true, action: 'created' });
    expect(mockRemember).toHaveBeenCalledTimes(1);
  });

  test('batch: the blocked fact is reported, the rest are stored', async () => {
    const out = parse(await handleRemember(ctx, { facts: [{ text: CLEAN_TEXT }, { text: CARD_TEXT }] }));
    const results = out.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ success: true, action: 'created' });
    expect(results[1]).toMatchObject({ success: false, stored: false, blocked: 'sensitive', category: 'payment_card' });
    expect(typeof results[1].confirm_token).toBe('string');
    expect(mockRemember).toHaveBeenCalledTimes(1);
    expect(mockRemember.mock.calls[0][0]).toBe(CLEAN_TEXT);
    expect(loggedText()).not.toContain(CARD);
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
    for (const [text, reasoning] of [['Set a new PIN code for the phone', '4821'], ['4821', 'my PIN code']]) {
      expect(pii.piiDecision(`${text} ${reasoning}`).decision).toBe('allow');
      expect(pii.memoryDecision({ text, reasoning }).decision).toBe('allow');
    }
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

  test.each([
    ['reasoning', { fact: REASON_TEXT, reasoning: REASON }],
    ['reasoning', { fact: REASON_TEXT, metadata: { reasoning: REASON } }],
    ['type', { fact: REASON_TEXT, metadata: { type: CARD } }],
    ['scope', { fact: REASON_TEXT, scope: CARD }],
  ])('explicit save asks, then stores after the confirmation (%s)', async (name, args) => {
    const first = parse(await handleRemember(ctx, args));
    expect(first).toMatchObject({ stored: false, blocked: 'sensitive', category: 'payment_card' });
    expect(String(first.next_step).endsWith(pii.fieldsNextStep([name]))).toBe(true);
    expect(mockRemember).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain(CARD);
    later();
    const out = parse(await handleRemember(ctx, { ...args, allow_sensitive: true, confirm_token: first.confirm_token }));
    expect(out).toMatchObject({ success: true, action: 'created' });
  });

  test('batch: the fact with the blocked reason is reported, the rest are stored', async () => {
    const out = parse(await handleRemember(ctx, { facts: [{ text: REASON_TEXT, reasoning: REASON }, { text: CLEAN_TEXT }] }));
    const results = out.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ success: false, blocked: 'sensitive', category: 'payment_card' });
    expect(mockRemember.mock.calls.map((c) => c[0])).toEqual([CLEAN_TEXT]);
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
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { handleDebrief } = require('../src/tools/debrief') as typeof import('../src/tools/debrief');
  const later = () => advanceClock(pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);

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

  test('a sensitive narrative asks, names this tool, and is stored after the confirmation', async () => {
    const args = { crystal: { narrative: `Paid the trip with ${CARD}` } };
    const first = parse(await handleDebrief(ctx, args));
    expect(first).toMatchObject({ success: false, stored: false, blocked: 'sensitive', category: 'payment_card' });
    expect(first.next_step).toContain('call totalreclaw_debrief again');
    expect(mockRemember).not.toHaveBeenCalled();
    later();
    const out = parse(await handleDebrief(ctx, { ...args, allow_sensitive: true, confirm_token: first.confirm_token }));
    expect(out).toMatchObject({ success: true, stored: 1 });
  });

  test('facts[]: the sensitive item is reported with its place, the others are stored', async () => {
    const out = parse(await handleDebrief(ctx, { facts: [{ text: 'no' }, { text: CARD_TEXT }, { text: CLEAN_TEXT }] }));
    const results = out.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ success: false, index: 1, blocked: 'sensitive', category: 'payment_card' });
    expect(results[0].next_step).toContain('Send only this item in facts.');
    expect(out).toMatchObject({ success: true, stored: 1 });
    expect(mockRemember.mock.calls.map((c) => c[0])).toEqual([CLEAN_TEXT]);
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
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { handleDebrief } = require('../src/tools/debrief') as typeof import('../src/tools/debrief');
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

  test('the text read together with the entries is checked once', () => {
    let joined = 0;
    pii._setPiiFilterForTests((text) => {
      if (!(text.includes('alpha') && text.includes('beta'))) return JSON.stringify({ decision: 'allow' });
      // A second run would fail, and a failed run does not block.
      if (joined++ > 0) throw new Error('no filter');
      return JSON.stringify({ decision: 'block', category: 'password' });
    });
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).notice).toMatchObject({ blocked: 'sensitive' });
    expect(joined).toBe(1);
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
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { handleDebrief } = require('../src/tools/debrief') as typeof import('../src/tools/debrief');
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

  test('the text read together with the entries is checked once', () => {
    let joined = 0;
    pii._setPiiFilterForTests((text) => {
      if (!(text.includes('alpha') && text.includes('beta'))) return JSON.stringify({ decision: 'allow' });
      // A second run would fail, and a failed run does not block.
      if (joined++ > 0) throw new Error('no filter');
      return JSON.stringify({ decision: 'block', category: 'password' });
    });
    expect(pii.screenDebrief('alpha', { lessons: ['beta'] }, false).notice).toMatchObject({ blocked: 'sensitive' });
    expect(joined).toBe(1);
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
