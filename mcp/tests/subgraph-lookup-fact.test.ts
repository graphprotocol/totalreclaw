import { lookupFactById, fetchFactById } from '../src/subgraph/search';

const OWNER = '0xabc0000000000000000000000000000000000001';
const realFetch = global.fetch;

function stub(body: unknown, ok = true, status = 200) {
  global.fetch = jest.fn(async () => ({
    ok, status, json: async () => body, text: async () => JSON.stringify(body),
  })) as unknown as typeof fetch;
}
const fact = (extra: Record<string, unknown> = {}) => ({
  id: 'f1', owner: OWNER, encryptedBlob: 'aa', encryptedEmbedding: null,
  decayScore: '1', timestamp: '1', isActive: true, ...extra,
});
const facts = (...rows: unknown[]) => ({ data: { facts: rows } });

beforeEach(() => { delete process.env.TOTALRECLAW_SUBGRAPH_URL; });
afterEach(() => { global.fetch = realFetch; });

describe('lookupFactById', () => {
  const call = () => lookupFactById(OWNER, 'f1', 'https://relay.test');
  test('no row is absent', async () => {
    stub(facts());
    expect(await call()).toEqual({ state: 'absent' });
  });
  test('inactive fact of the owner is inactive', async () => {
    stub(facts(fact({ isActive: false })));
    expect(await call()).toEqual({ state: 'inactive' });
  });
  test('another owner is absent', async () => {
    stub(facts(fact({ owner: '0x0000000000000000000000000000000000000009' })));
    expect(await call()).toEqual({ state: 'absent' });
  });
  test('active fact, owner compared case-insensitively', async () => {
    stub(facts(fact({ owner: OWNER.toUpperCase().replace('0X', '0x') })));
    const r = await call();
    expect(r.state).toBe('active');
    if (r.state === 'active') expect(r.fact.id).toBe('f1');
  });
  test('HTTP 500 is a failed read, not an absent fact', async () => {
    stub({}, false, 500);
    await expect(call()).rejects.toThrow('HTTP 500');
  });
  test('an unreadable answer is absent, never a row', async () => {
    stub({ data: { facts: [{ id: 'f1' }] } });
    expect(await call()).toEqual({ state: 'absent' });
  });
  test('fetchFactById keeps its behaviour', async () => {
    stub(facts(fact()));
    expect((await fetchFactById(OWNER, 'f1', 'https://relay.test'))?.id).toBe('f1');
    stub(facts(fact({ isActive: false })));
    expect(await fetchFactById(OWNER, 'f1', 'https://relay.test')).toBeNull();
  });
});
