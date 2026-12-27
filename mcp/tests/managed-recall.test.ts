/**
 * The managed `totalreclaw_recall` handler itself, on an in-memory subgraph:
 * the best match comes first, whoever said it, and a row with an unreadable
 * date stays in the answer without one.
 */
import { buildV1ClaimBlob, memoryUnix } from '../src/claims-helper';
import { encrypt } from '../src/subgraph/crypto';
import { FakeSubgraph } from './helpers/fake-subgraph';
import { indexHandlers, type Handler } from './helpers/index-handlers';

const axis = (n: number) => Array.from({ length: 640 }, (_, i) => (i === n ? 1 : 0));
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async () => Array.from({ length: 640 }, (_, i) => (i === 0 ? 1 : 0)), // the query
}));

const OWNER = '0x00000000000000000000000000000000000000a1';
const KEY = Buffer.alloc(32, 7);
const state = {
  smartAccountAddress: OWNER, serverUrl: 'https://relay.test', authKey: Buffer.alloc(32, 1),
  encryptionKey: KEY, tagger: { queryTrapdoors: () => ['ab'.repeat(32)] },
};
const DAY = Date.UTC(2026, 0, 2) / 1000;

let recall: Handler;
let sg: FakeSubgraph;
beforeAll(() => { recall = indexHandlers('handleRecallSubgraph').handleRecallSubgraph; });
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  sg = new FakeSubgraph('v2');
  sg.install();
});
afterEach(() => { sg.restore(); jest.restoreAllMocks(); });

const add = (payloadId: string, text: string, source: 'user' | 'assistant', more: { timestamp?: string; vector?: number[]; inside?: string; pinned?: boolean } = {}) =>
  sg.add({
    payloadId,
    owner: OWNER,
    encryptedBlob: Buffer.from(encrypt(buildV1ClaimBlob({
      text, type: 'claim', source,
      // Before 2000 is no date of a memory: the record's date is shown.
      createdAt: more.inside ?? '1999-01-01T00:00:00Z',
      ...(more.pinned ? { pinStatus: 'pinned' as const } : {}),
    }), KEY), 'base64').toString('hex'),
    timestamp: more.timestamp ?? String(DAY),
    // A JSON array of numbers is one of the embedding formats every client reads.
    ...(more.vector ? { encryptedEmbedding: encrypt(JSON.stringify(more.vector), KEY) } : {}),
  });

async function ask(query: string, k?: number) {
  const out = await recall(state as never, { query, k });
  const body = JSON.parse(out.content[0].text);
  expect(body.error).toBeUndefined();
  return { memories: body.memories as Array<Record<string, any>>, block: out.content[1].text };
}

test.each([['stored first', false], ['stored last', true]])('the best match by words comes first, also when the assistant said it (%s)', async (_name, last) => {
  const rows = [
    () => add('best', 'Sheraton Grande hotel in Bangkok', 'assistant'),
    () => add('second', 'User wants to visit Bangkok', 'user'),
    () => add('none', 'User plays the cello', 'user'),
  ];
  (last ? rows.reverse() : rows).forEach((row) => row());

  const { memories, block } = await ask('Sheraton hotel Bangkok');
  expect(memories.map((m) => m.fact_id)).toEqual(['best', 'second', 'none']);
  expect(memories[0]).toMatchObject({ memory_id: 'best', source: 'assistant' });
  const scores = memories.map((m) => m.score);
  expect(scores).toEqual([...scores].sort((a, b) => b - a));
  expect(block.indexOf('Sheraton')).toBeLessThan(block.indexOf('wants to visit'));
  expect((await ask('Sheraton hotel Bangkok', 1)).memories.map((m) => m.fact_id)).toEqual(['best']);
});

test('without a common word, the closest meaning comes first', async () => {
  add('far', 'User plays the cello', 'user', { vector: axis(1) });
  add('near', 'Meyer lemons grow outside', 'assistant', { vector: axis(0) });
  const { memories } = await ask('balcony garden');
  expect(memories.map((m) => m.fact_id)).toEqual(['near', 'far']);
  expect(memories[0].cosine_similarity).toBeCloseTo(1);
});

test.each([
  ['text', 'not a date'], ['nothing', ''], ['zero', '0'], ['before 1970', '-5'], ['too large', '9'.repeat(20)],
  ['larger than any number', '9'.repeat(400)], // Infinity: without a check one such row empties the recall
])('a memory whose date is %s stays, without a date', async (_name, timestamp) => {
  add('bad', 'User prefers dark mode', 'user', { timestamp });
  add('good', 'User lives in Lisbon', 'user');
  const { memories, block } = await ask('dark mode');
  expect(memories.map((m) => [m.fact_id, m.date])).toEqual([['bad', ''], ['good', '2026-01-02']]);
  expect(block).toContain('- [claim] User prefers dark mode\n- [claim] (2026-01-02) User lives in Lisbon');
});

describe('which date a memory shows', () => {
  const ageOf = (date: string) => Math.floor((Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);

  test('the day inside the memory, not the day it was written', async () => {
    add('old', 'User moved to Porto', 'user', { inside: '2025-03-01T00:00:00Z' });
    add('kept', 'User prefers dark mode', 'user', { inside: '2025-04-09T00:00:00Z', pinned: true });
    const { memories, block } = await ask('Porto');
    expect(Object.fromEntries(memories.map((m) => [m.fact_id, m.date]))).toEqual({ old: '2025-03-01', kept: '2025-04-09' });
    expect(memories.find((m) => m.fact_id === 'old')!.age_days).toBe(ageOf('2025-03-01'));
    expect(block).toContain('- [claim] (2025-03-01) User moved to Porto');
  });

  test.each([
    ['in the future', '2099-01-01T00:00:00Z'],
    ['before 2000', '1999-12-31T23:59:59Z'],
  ])('a day inside that is %s gives the day of the record', async (_name, inside) => {
    add('a', 'User likes tea', 'user', { inside });
    const { memories } = await ask('tea');
    expect(memories[0]).toMatchObject({ date: '2026-01-02', age_days: ageOf('2026-01-02') });
  });
});

describe('memoryUnix', () => {
  const row = { createdAt: String(DAY), timestamp: String(DAY + 86_400 * 3) };
  const at = (blob: Record<string, unknown>, record: { createdAt?: string; timestamp?: string } = row) =>
    memoryUnix(JSON.stringify({ text: 't', ...blob }), record);
  const march = Date.UTC(2025, 2, 1) / 1000;

  test.each([['created_at'], ['ea']])('reads %s', (key) => {
    expect(at({ [key]: '2025-03-01T00:00:00Z' })).toBe(march);
  });
  test('a createdAt of 0 is no date: the timestamp counts', () => {
    expect(at({}, { createdAt: '0', timestamp: row.timestamp })).toBe(DAY + 86_400 * 3);
  });
  test.each([['T'], [' ']])('a time without a zone is UTC (date and time split by "%s")', (between) => {
    expect(at({ created_at: `2025-03-01${between}23:30:00` })).toBe(march + 23.5 * 3600);
  });
  test.each([['nothing', undefined], ['no date', 'yesterday'], ['a number', '1'], ['no such day', '2025-13-45']])(
    'with %s inside it is the record: createdAt, then timestamp',
    (_name, inside) => {
      expect(at({ created_at: inside })).toBe(DAY);
      expect(at({ created_at: inside }, { timestamp: row.timestamp })).toBe(DAY + 86_400 * 3);
      expect(at({ created_at: inside }, {})).toBeUndefined();
    },
  );
});
