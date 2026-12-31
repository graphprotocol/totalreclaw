/**
 * A tag with many rows shares a query with a rare tag and fills the page. The
 * rare tag's memory must still be found when the candidate pool stops the walk
 * through that chunk.
 */

import { keyAuth } from './helpers/key-auth';
import { searchSubgraph } from '../src/subgraph/search';

const RELAY = 'https://relay.test';
const OWNER = '0xabc0000000000000000000000000000000000001';
const PAGE = 20;
const TAGS = ['common', 'm2', 'm3', 'aaa-rare', 'm5'];

// Newest-first is by row id, which starts with the tag: the rare row is last.
const ROWS = [
  ...Array.from({ length: 100 }, (_, i) => ({ id: `common:${String(i).padStart(3, '0')}`, hash: 'common', fact: `f${i}` })),
  ...Array.from({ length: 10 }, (_, i) => ({ id: `m2:${i}`, hash: 'm2', fact: `g${i}` })),
  { id: 'aaa-rare:x', hash: 'aaa-rare', fact: 'rare' },
];

let asked: string[][] = [];
let failSingle = false;
const realFetch = globalThis.fetch;

beforeAll(() => {
  process.env.TOTALRECLAW_SUBGRAPH_PAGE_SIZE = String(PAGE);
});
afterAll(() => {
  delete process.env.TOTALRECLAW_SUBGRAPH_PAGE_SIZE;
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  asked = [];
  failSingle = false;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { variables: v } = JSON.parse(String(init?.body));
    let data: unknown;
    if (v.ids) {
      data = { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) };
    } else {
    const page = (tags: string[], last?: string) => {
      asked.push(tags);
      const asc = last !== undefined;
      return ROWS.filter((r) => tags.includes(r.hash) && (!asc || r.id > last!))
        .sort((a, b) => (a.id < b.id ? -1 : 1) * (asc ? 1 : -1))
        .slice(0, v.first)
        .map((r) => ({ id: r.id, fact: { id: r.fact } }));
    };
    const parts: string[][] = v.trapdoors ? [v.trapdoors] : Object.keys(v).filter((k) => /^t\d+$/.test(k)).map((k) => v[k]);
    if (failSingle && parts.some((t) => t.length === 1)) return new Response('down', { status: 503 });
    data = v.trapdoors
      ? { blindIndexes: page(v.trapdoors, v.lastId) }
      : Object.fromEntries(parts.map((t, i) => [`c${i}`, page(t)]));
    }
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch;
});

const search = async (tags: string[], pool: number, onPartial?: () => void) =>
  (await searchSubgraph(OWNER, tags, pool, RELAY, keyAuth('key'), onPartial)).map((f) => f.id);
const singles = () => asked.filter((t) => t.length === 1);

it('reads a full chunk one tag at a time when the pool stops the walk', async () => {
  const ids = await search(TAGS, 10);
  expect(ids).toContain('rare');
  expect(singles().map((t) => t[0]).sort()).toEqual([...TAGS].sort());
  // The tag whose own page is full adds nothing: no more payloads to load.
  expect(ids).toHaveLength(PAGE + 1);
});

it('asks nothing extra when the walk reads the whole chunk', async () => {
  expect(await search(TAGS, 1000)).toContain('rare');
  expect(singles()).toHaveLength(0);
});

it('asks nothing extra when no page is full', async () => {
  expect(await search(['aaa-rare', 'm3'], 10)).toEqual(['rare']);
  expect(asked).toHaveLength(1);
});

it('keeps the chunk page and reports a part that failed', async () => {
  failSingle = true;
  const onPartial = jest.fn();
  expect(await search(TAGS, 10, onPartial)).toHaveLength(PAGE);
  expect(onPartial).toHaveBeenCalled();
});
