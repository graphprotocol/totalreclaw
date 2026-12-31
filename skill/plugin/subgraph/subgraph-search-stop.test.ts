/**
 * More than 6 groups of chunks. One answers with a full page, one is refused or
 * silent: what is waiting is not sent, and a refused search is an error, also
 * when its rows are already in the shared map.
 *
 * Run with: npx tsx subgraph/subgraph-search-stop.test.ts
 */
import assert from 'node:assert/strict';

// CONFIG, not env vars: this file mocks the network, and the scanner flags env
// reads next to network code.
const { CONFIG } = await import('../config.js');
CONFIG.pageSize = 3;
CONFIG.trapdoorBatchSize = 5;
CONFIG.serverUrl = 'https://relay.test';

const { searchSubgraph, sharingPayloads } = await import('./subgraph-search.js');

const OWNER = '0xabc0000000000000000000000000000000000001';
const TAGS = Array.from({ length: 200 }, (_, i) => `t${i}`); // 40 chunks, 7 groups
const hits = Array.from({ length: 3 }, (_, i) => ({ id: `r${i}-t0`, fact: { id: `r${i}` } }));

type Failure = 'silent' | number;
let failure: Failure | undefined;
let groups = 0;
let others: string[] = [];
let loads = 0;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const { variables: v } = JSON.parse(String(init?.body));
  if (v.ids) {
    loads++;
    return reply({ data: { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) } });
  }
  // The first query, with every tag, is full: the chunks are asked next.
  if (v.trapdoors?.length === TAGS.length) return reply({ data: { blindIndexes: hits } });
  if (!v.t0) {
    others.push(v.lastId === undefined ? 'single' : 'page');
    return reply({ data: { blindIndexes: [] } });
  }
  const nth = ++groups;
  await wait(nth === 2 ? 5 : 20);
  if (nth === 2 && failure !== undefined) {
    if (failure === 'silent') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    return reply({ error_code: failure === 426 ? 'client_unsupported' : 'refused' }, failure);
  }
  const n = Object.keys(v).filter((k) => /^t\d+$/.test(k)).length;
  return reply({ data: Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, nth === 1 && i === 0 ? hits : []])) });
}) as typeof fetch;

const search = () => searchSubgraph(OWNER, TAGS, 100, 'key');

let n = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  n++;
  failure = undefined;
  groups = 0;
  others = [];
  loads = 0;
  try {
    await run();
    console.log(`ok ${n} - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`not ok ${n} - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}

await check('everything is sent when nothing fails', async () => {
  assert.equal((await search()).length, 3);
  assert.equal(groups, 7);
  assert.ok(others.includes('page'));
});

await check('no answer in time: no more index reads, the rows found are loaded', async () => {
  failure = 'silent';
  assert.equal((await search()).length, 3);
  assert.equal(groups, 6);
  assert.deepEqual(others, []);
  assert.equal(loads, 1);
});

for (const status of [401, 403, 429]) {
  await check(`HTTP ${status} is an error also with its rows in the shared map`, async () => {
    await sharingPayloads(async () => {
      await search();
      failure = status;
      groups = 0;
      await assert.rejects(search());
    });
    assert.equal(loads, 1);
  });
}

await check('`data` as an array is not an answer', async () => {
  const inner = globalThis.fetch;
  globalThis.fetch = (async () => reply({ data: [[]] })) as typeof fetch;
  try {
    await assert.rejects(searchSubgraph(OWNER, ['a'], 10, 'key'));
  } finally {
    globalThis.fetch = inner;
  }
});

// 426 last: the client keeps it for a while.
for (const status of [401, 403, 429, 426]) {
  await check(`HTTP ${status}: nothing more is sent and the search is an error`, async () => {
    failure = status;
    await assert.rejects(search());
    assert.equal(groups, 6);
    assert.deepEqual(others, []);
    assert.equal(loads, 0);
  });
}
