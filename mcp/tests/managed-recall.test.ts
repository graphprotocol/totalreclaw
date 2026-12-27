/**
 * The managed `totalreclaw_recall` handler itself, on an in-memory subgraph:
 * the best match comes first, whoever said it, and a row with an unreadable
 * date stays in the answer without one.
 */
import { buildV1ClaimBlob } from '../src/claims-helper';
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

const add = (payloadId: string, text: string, source: 'user' | 'assistant', more: { timestamp?: string; vector?: number[] } = {}) =>
  sg.add({
    payloadId,
    owner: OWNER,
    encryptedBlob: Buffer.from(encrypt(buildV1ClaimBlob({ text, type: 'claim', source }), KEY), 'base64').toString('hex'),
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
