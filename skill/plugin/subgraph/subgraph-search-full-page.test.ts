/**
 * A tag with many rows shares a query with a rare tag and fills the page. The
 * rare tag's memory must still be found when the candidate pool stops the walk
 * through that chunk.
 *
 * Run with: npx tsx subgraph/subgraph-search-full-page.test.ts
 */

// CONFIG, not env vars: this file mocks the network, and the scanner flags env
// reads next to network code.
const { CONFIG } = await import('../config.js');
CONFIG.pageSize = 20;
CONFIG.trapdoorBatchSize = 5;
CONFIG.serverUrl = 'https://relay.test';

const { searchSubgraph } = await import('./subgraph-search.js');

let n = 0;
function check(cond: boolean, name: string): void {
  n++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
  if (!cond) process.exitCode = 1;
}

const OWNER = '0xabc0000000000000000000000000000000000001';
const TAGS = ['common', 'm2', 'm3', 'aaa-rare', 'm5'];

// Newest-first is by row id, which starts with the tag: the rare row is last.
const ROWS = [
  ...Array.from({ length: 100 }, (_, i) => ({ id: `common:${String(i).padStart(3, '0')}`, hash: 'common', fact: `f${i}` })),
  { id: 'aaa-rare:x', hash: 'aaa-rare', fact: 'rare' },
];

let asked: string[][] = [];
let failSingle = false;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const { variables: v } = JSON.parse(String(init?.body));
  let data: unknown;
  if (v.ids) {
    data = { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) };
  } else {
    asked.push(v.trapdoors);
    if (failSingle && v.trapdoors.length === 1) return new Response('down', { status: 503 });
    const asc = v.lastId !== undefined;
    const hit = ROWS.filter((r) => v.trapdoors.includes(r.hash) && (!asc || r.id > v.lastId))
      .sort((a, b) => (a.id < b.id ? -1 : 1) * (asc ? 1 : -1))
      .slice(0, v.first);
    data = { blindIndexes: hit.map((r) => ({ id: r.id, fact: { id: r.fact } })) };
  }
  return new Response(JSON.stringify({ data }), { status: 200 });
}) as typeof fetch;

async function search(tags: string[], pool: number, onPartial?: () => void): Promise<string[]> {
  asked = [];
  return (await searchSubgraph(OWNER, tags, pool, undefined, 'key', onPartial)).map((f) => f.id);
}
const singles = () => asked.filter((t) => t.length === 1).map((t) => t[0]);

let ids = await search(TAGS, 10);
check(ids.includes('rare'), 'a full chunk the pool stopped is read one tag at a time');
check(singles().sort().join() === [...TAGS].sort().join(), 'one query for each tag of the chunk');
check(ids.length === 21, 'the tag whose own page is full adds nothing');

ids = await search(TAGS, 1000);
check(ids.includes('rare') && singles().length === 0, 'no extra query when the walk reads the whole chunk');

ids = await search(['aaa-rare', 'm2'], 10);
check(ids.join() === 'rare' && asked.length === 1, 'no extra query when no page is full');

failSingle = true;
let partial = false;
ids = await search(TAGS, 10, () => { partial = true; });
check(ids.length === 20 && partial, 'a failed part keeps the chunk page and reports a partial result');
