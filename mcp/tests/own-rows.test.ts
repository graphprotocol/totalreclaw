/**
 * The rows this program wrote and no search has returned yet, and the read that
 * asks the index about them.
 */
import { RecentWrites } from '../src/subgraph/recent-writes';
import { readKnownIds } from '../src/subgraph/search';

const OWNER = '0x1111111111111111111111111111111111111111';
const row = (id: string) => ({ id, encryptedBlob: 'aa', decayScore: 1, timestamp: new Date().toISOString() });
const ask = (cache: RecentWrites, found: Array<{ id: string }>, known: () => Promise<Map<string, boolean>>) =>
  cache.candidates(OWNER, found, { payloadId: (id) => id, forgotten: [], known, failed: () => {} })
    .then((rows) => rows.map((r) => r.id));

describe('own rows', () => {
  test('a row the index has, and the search did not return, still counts', async () => {
    const cache = new RecentWrites();
    cache.recordWrite(OWNER, row('a'));
    const known = async () => new Map([['a', true]]);
    expect(await ask(cache, [], known)).toEqual(['a']);
    expect(await ask(cache, [{ id: 'a' }], known)).toEqual(['a']); // once, from the search
    expect(await ask(cache, [], known)).toEqual([]);
  });

  test('a failed read: the row does not count, and is not asked about again at once', async () => {
    let at = 0;
    const cache = new RecentWrites({ now: () => at });
    cache.recordWrite(OWNER, row('a'));
    const known = jest.fn(async () => { throw new Error('down'); });
    expect(await ask(cache, [], known)).toEqual([]);
    expect(await ask(cache, [], known)).toEqual(['a']);
    at = 30_000;
    await ask(cache, [], known);
    expect(known).toHaveBeenCalledTimes(2);
  });

  test('a row removed during the read does not come back', async () => {
    const cache = new RecentWrites();
    cache.recordWrite(OWNER, row('a'));
    expect(await ask(cache, [], async () => { cache.recordTombstone(OWNER, 'a'); return new Map(); })).toEqual([]);
  });

  test('a batch stored in part: only the removals that landed stay noted', async () => {
    const { submitTracked, TOMBSTONE_BLOB_HEX } = require('../src/subgraph/recent-writes');
    const cache = new RecentWrites();
    await submitTracked({
      cache,
      owner: OWNER,
      records: ['a', 'b'].map((id) => ({ ...row(id), encryptedBlob: TOMBSTONE_BLOB_HEX })),
      submit: async (beforeSend: () => void) => { beforeSend(); return { success: false, stored: [] }; },
      outcome: () => 'unknown',
      landed: () => ['a'],
    });
    expect([cache.mayBeRemoved(OWNER, 'a'), cache.mayBeRemoved(OWNER, 'b')]).toEqual([true, false]);
  });
});

describe('the read of known ids', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const answer = (status: number, body: unknown) => {
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  };

  test('both id forms of one fact: the bare row wins, in either order', async () => {
    const rows = [{ id: 'a', isActive: true }, { id: `${OWNER}:a`, isActive: false }];
    for (const facts of [rows, [...rows].reverse()]) {
      answer(200, { data: { facts } });
      expect(await readKnownIds(OWNER, ['a'], 'http://127.0.0.1:9')).toEqual(new Map([['a', true]]));
    }
  });

  test('a failed read throws', async () => {
    answer(500, {});
    await expect(readKnownIds(OWNER, ['a'], 'http://127.0.0.1:9')).rejects.toThrow();
    answer(200, { errors: [{ message: 'no' }] });
    await expect(readKnownIds(OWNER, ['a'], 'http://127.0.0.1:9')).rejects.toThrow();
  });
});
