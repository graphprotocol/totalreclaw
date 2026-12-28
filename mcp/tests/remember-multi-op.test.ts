/**
 * `handleRememberSubgraph` and the poller's `persistFacts`, run for real with
 * a call that needs more than one operation. index.ts starts a server when it
 * is imported, so the stdio entry and the poller are replaced by stubs that
 * hand over what index.ts gave them. No network and no model.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markUserOpSent } from '../src/forget/submit-outcome';
import { RelayBusyError } from '../src/subgraph/relay-busy';

const OWNER = '0x1111111111111111111111111111111111111111';

interface Captured {
  server?: { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
  poller?: import('../src/trajectory-poller').TrajectoryPollerDeps;
  list?: { add: (entry: { id: string; text: string }) => void };
}
const mockCaptured: Captured = {};
const mockSubmit = jest.fn();
const mockEmbed = jest.fn();
const mockContradictions = jest.fn();

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Captured['server']) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: (deps: Captured['poller']) => { mockCaptured.poller = deps; },
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));
jest.mock('../src/subgraph/store', () => ({
  ...jest.requireActual('../src/subgraph/store'),
  submitFactBatchOnChain: (payloads: unknown, config: { beforeSend?: () => void }) => {
    // As the real one does: after this the operation may be on its way.
    config.beforeSend?.();
    return mockSubmit(payloads, config);
  },
}));
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: (text: string) => mockEmbed(text),
}));
jest.mock('../src/subgraph/search', () => ({
  ...jest.requireActual('../src/subgraph/search'),
  searchSubgraph: async () => [],
  fetchFactForForget: async () => null,
}));
jest.mock('../src/contradiction-sync', () => ({
  ...jest.requireActual('../src/contradiction-sync'),
  detectAndResolveContradictions: (input: unknown) => mockContradictions(input),
}));
jest.mock('../src/forget/guard', () => {
  const actual = jest.requireActual('../src/forget/guard');
  class ForgottenList extends actual.ForgottenList {
    constructor(...args: unknown[]) {
      super(...args);
      mockCaptured.list = this as unknown as Captured['list'];
    }
  }
  return { ...actual, ForgottenList };
});

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let home: string;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-multi-op-'));
  process.env.HOME = home;
  // os.homedir() does not follow HOME inside jest: the saved lists go here.
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  // The public BIP-39 test vector.
  process.env.TOTALRECLAW_RECOVERY_PHRASE = `${'abandon '.repeat(11)}about`;
  // These mocks are a relay without the login routes.
  globalThis.fetch = (async (input: unknown) =>
    String(input).includes('/v1/auth/') ? new Response('', { status: 404 }) : new Response(
      JSON.stringify(
        String(input).includes('/v1/billing/status')
          ? { tier: 'free', chain_id: 100, data_edge_address: '0x2222222222222222222222222222222222222222' }
          : { success: true },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  require('../src/index');
  for (let i = 0; i < 500 && !(mockCaptured.server && mockCaptured.poller); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}, 60_000);

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

/** A unit vector of its own for each text, so that no two facts are near each other. */
/** One slot per distinct text: two different facts are never near duplicates. */
const slots = new Map<string, number>();
function vector(text: string): number[] {
  if (!slots.has(text)) slots.set(text, slots.size);
  const out = new Array(640).fill(0);
  out[slots.get(text)! % 640] = 1;
  return out;
}

beforeEach(() => {
  mockSubmit.mockReset().mockResolvedValue({ txHash: '0xabcdef0123456789', success: true });
  mockEmbed.mockReset().mockImplementation(async (text: string) => vector(text));
  mockContradictions.mockReset().mockResolvedValue([]);
});

let run = 0;
/** Facts long enough that a few of them need several operations. */
function facts(count: number, words = 150) {
  run++;
  return Array.from({ length: count }, (_v, n) => ({
    text: `fact ${run} ${n} ${Array.from({ length: words }, (_w, i) => `w${run}x${n}x${i}`).join(' ')}`,
    importance: 8,
    type: 'claim',
  }));
}

async function remember(input: Array<{ text: string }>) {
  const res = await mockCaptured.server!.callTool('totalreclaw_remember', { facts: input });
  return JSON.parse(res.content[0].text);
}

/** How many of the facts, by input place, operation `call` (from 0) carried. */
function carried(call: number, answer: { results: Array<{ fact_id: string }> }): number[] {
  const payloads = (mockSubmit.mock.calls[call][0] as Buffer[]).map((p) => p.toString('latin1'));
  return answer.results.flatMap((r, i) => (r.fact_id && payloads.some((p) => p.includes(r.fact_id)) ? [i] : []));
}

/** The error `persistFacts` throws, from the poller module index.ts loaded. */
async function notStored(input: Array<{ text: string }>) {
  const error = await mockCaptured.poller!.persistFacts(input).then(
    () => { throw new Error('nothing was thrown'); },
    (e: unknown) => e as import('../src/trajectory-poller').FactsNotStoredError,
  );
  expect(error.name).toBe('FactsNotStoredError');
  return error;
}

const failOn = (call: number, error: Error) => {
  let n = 0;
  mockSubmit.mockImplementation(async () => {
    if (n++ === call) throw error;
    return { txHash: '0xabcdef0123456789', success: true };
  });
};
const refusal = (details = 'no') => Object.assign(new Error(details), { name: 'HttpRequestError', status: 403, details });
const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

test('a call over the size limit goes out in several operations, results in call order', async () => {
  const input = facts(6);
  const answer = await remember(input);
  expect(mockSubmit.mock.calls.length).toBeGreaterThan(2);
  expect(answer).toMatchObject({ success: true, created: 6, total: 6 });
  expect(answer).not.toHaveProperty('complete');
  expect(mockSubmit.mock.calls.flatMap((_c, i) => carried(i, answer))).toEqual([0, 1, 2, 3, 4, 5]);
});

test('a refused second operation: the poller keeps exactly the facts from it on', async () => {
  const input = facts(6);
  const answer = await remember(input);
  const first = carried(0, answer).length;
  mockSubmit.mockReset();
  failOn(1, refusal());
  const again = facts(6);
  const error = await notStored(again);
  expect(error.remaining).toEqual(again.slice(first).map((f) => expect.objectContaining({ text: f.text })));
  expect(error.failure).toEqual({ why: 'refused' });
  expect(error.unconfirmed.size).toBe(0);
});

test('the write says whether something of it is stored, and the forget guard is asked again', async () => {
  failOn(0, refusal());
  expect((await notStored(facts(6))).someStored).toBe(false);

  mockSubmit.mockReset();
  failOn(1, refusal());
  const error = await notStored(facts(6));
  expect(error.someStored).toBe(true);

  // Forgotten while it waited: the repeat leaves it out.
  mockSubmit.mockReset().mockResolvedValue({ txHash: '0xabcdef0123456789', success: true });
  mockCaptured.list!.add({ id: 'gone-2', text: (error.remaining[0] as { text: string }).text });
  await expect(mockCaptured.poller!.persistFacts(error.remaining)).resolves.toBe(error.remaining.length - 1);
});

test('a fact dropped as forgotten counts as settled: after a restart the window is not extracted again', async () => {
  const input = facts(3);
  mockCaptured.list!.add({ id: 'gone-3', text: input[0].text });
  failOn(0, refusal());
  const error = await notStored(input);
  expect(error.remaining).toEqual(input.slice(1));
  expect(error.someStored).toBe(true);
});

test('a spent allowance after a stored operation: incomplete, and nothing says to send now', async () => {
  failOn(1, refusal('quota_exceeded'));
  const answer = await remember(facts(6));
  expect(answer).toMatchObject({ success: true, complete: false, error: 'quota_exceeded' });
  expect(answer.created).toBeGreaterThan(0);
  expect(answer.created).toBeLessThan(6);
  expect(answer.message).toContain('send them after the limit resets');
  const open = answer.results.filter((r: { success: boolean }) => !r.success);
  expect(open.map((r: { status: string }) => r.status)).toEqual(Array(open.length).fill('not_stored'));
  expect(open.map((r: { index: number }) => r.index)).toEqual(
    Array.from({ length: open.length }, (_v, i) => answer.created + i),
  );

  failOn(1, refusal('quota_exceeded'));
  const error = await notStored(facts(6));
  expect(error.failure).toEqual({ why: 'quota' });
});

test.each([
  ['a 429 before the send', () => new RelayBusyError(3600, 'http://relay.invalid'), 'Nothing more was sent.'],
  [
    'a 503 on the send',
    () => markUserOpSent(new RelayBusyError(3600, 'http://relay.invalid', 503)) as Error,
    'the write was not confirmed.',
  ],
])('busy at the second operation, %s: never "Nothing was sent"', async (_what, error, says) => {
  failOn(1, error());
  const answer = await remember(facts(6));
  expect(answer.created).toBeGreaterThan(0);
  expect(answer.error).toContain(says);
  expect(JSON.stringify(answer)).not.toContain('Nothing was sent');
});

test('a second operation without a receipt: its facts are unconfirmed, under their own ids', async () => {
  failOn(1, timeout());
  const input = facts(6);
  const error = await notStored(input);
  const sent = (mockSubmit.mock.calls[1][0] as Buffer[]).map((p) => p.toString('latin1'));
  expect(error.unconfirmed.size).toBeGreaterThan(0);
  expect(error.unconfirmed.size).toBeLessThan(error.remaining.length);
  for (const [fact, id] of error.unconfirmed) {
    expect(error.remaining).toContain(fact);
    expect(sent.some((p) => p.includes(id))).toBe(true);
  }
  expect(error.failure).toEqual({ why: 'other' });
});

test('a fact forgotten while the first operation is sent is left out of the second', async () => {
  const input = facts(6);
  let n = 0;
  mockSubmit.mockImplementation(async () => {
    if (n++ === 0) mockCaptured.list!.add({ id: 'gone', text: input[5].text });
    return { txHash: '0xabcdef0123456789', success: true };
  });
  // Stored or refused for good: nothing for the poller to keep.
  await expect(mockCaptured.poller!.persistFacts(input)).resolves.toBe(5);
});

test('a fact that cannot be prepared is not stored, and says so', async () => {
  const input = facts(3, 5);
  mockEmbed.mockImplementation(async (text: string) => {
    if (text === input[1].text) throw new Error('model not loaded');
    return vector(text);
  });
  const answer = await remember(input);
  expect(answer).toMatchObject({ success: true, complete: false, created: 2 });
  expect(answer.results.map((r: { success: boolean }) => r.success)).toEqual([true, false, true]);
  expect(answer.results[1]).toMatchObject({
    status: 'not_stored',
    index: 1,
    error: 'Could not prepare this fact (model not loaded). Not stored; send it again.',
  });

  const next = facts(3, 5);
  mockEmbed.mockImplementation(async (text: string) => {
    if (text === next[2].text) throw new Error('model not loaded');
    return vector(text);
  });
  const error = await notStored(next);
  expect(error.remaining).toEqual([expect.objectContaining({ text: next[2].text })]);
});

test('when no fact can be prepared the poller keeps them all', async () => {
  mockEmbed.mockRejectedValue(new Error('model not loaded'));
  const input = facts(3, 5);
  const error = await notStored(input);
  expect(error.remaining).toHaveLength(3);
  expect(mockSubmit).not.toHaveBeenCalled();
});

describe('a tombstone goes out only with the fact that replaces it', () => {
  const supersede = { action: 'supersede_existing', existingFactId: 'old-memory-0001', similarity: 0.7, entityId: 'e' };
  const skip = { action: 'skip_new', reason: 'existing_wins', existingFactId: 'old-memory-0002', similarity: 0.7, entityId: 'e' };
  const sentText = () => mockSubmit.mock.calls.flatMap((c) => (c[0] as Buffer[]).map((p) => p.toString('latin1'))).join();

  test('another decision says skip: the old memory stays', async () => {
    const input = facts(2, 5);
    mockContradictions.mockResolvedValueOnce([supersede, skip]);
    const answer = await remember(input);
    expect(answer.results[0].action).toBe('skipped_contradiction');
    expect(sentText()).not.toContain('old-memory-0001');
  });

  test('the new fact is stored: the old memory goes with it', async () => {
    mockContradictions.mockResolvedValueOnce([supersede]);
    await remember(facts(1, 5));
    expect(sentText()).toContain('old-memory-0001');
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });
});
