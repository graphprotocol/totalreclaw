/**
 * Within one store cycle a row's payload is loaded once. The index reads are
 * unchanged and still say which rows count.
 *
 * Run with: npx tsx subgraph/subgraph-shared-payloads.test.ts
 */
import assert from 'node:assert/strict';

// CONFIG, not env vars: this file mocks the network, and the scanner flags env
// reads next to network code.
const { CONFIG } = await import('../config.js');
CONFIG.serverUrl = 'https://relay.test';

const { searchSubgraph, sharedPayloads, sharingPayloads } = await import('./subgraph-search.js');

const OWNER = '0xabc0000000000000000000000000000000000001';
const OTHER = '0xdef0000000000000000000000000000000000002';

/** The rows the index names now, by tag. */
let index = new Map<string, string[]>();
let loaded: string[] = [];
let indexReads = 0;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const { variables: v } = JSON.parse(String(init?.body));
  let data: unknown;
  if (v.ids) {
    loaded.push(...v.ids);
    data = { facts: v.ids.map((id: string) => ({ id, encryptedBlob: `0x${id.length}`, isActive: true })) };
  } else {
    indexReads++;
    const hits = (v.trapdoors as string[]).flatMap((t) => (index.get(t) ?? []).map((id) => ({ id: `${id}-${t}`, fact: { id } })));
    data = { blindIndexes: hits };
  }
  return new Response(JSON.stringify({ data }), { status: 200 });
}) as typeof fetch;

const search = (tag: string, owner = OWNER) => searchSubgraph(owner, [tag], 200, 'key');

/** 15 facts of one batch over a made-up vault of both id forms, with rows in common. */
async function fifteen() {
  const found = [];
  for (let i = 0; i < 15; i++) found.push(await search(`t${i}`));
  return found;
}

let n = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  n++;
  index = new Map();
  loaded = [];
  indexReads = 0;
  try {
    await run();
    console.log(`ok ${n} - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`not ok ${n} - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}

await check('the same rows with one load for each row, and the same index reads', async () => {
  for (let i = 0; i < 15; i++) {
    index.set(`t${i}`, Array.from({ length: 250 }, (_, j) => {
      const row = (i * 37 + j) % 600;
      return row % 2 ? `${OWNER}:f${row}` : `f${row}`;
    }));
  }
  const alone = await fifteen();
  const before = { loads: loaded.length, reads: indexReads };
  loaded = [];
  indexReads = 0;
  const together = await sharingPayloads(fifteen);
  assert.deepEqual(together, alone);
  assert.equal(indexReads, before.reads);
  assert.equal(loaded.length, new Set(loaded).size);
  assert.ok(loaded.length < before.loads / 3);
});

await check('a row the index no longer names is not offered, a rewritten one is loaded', async () => {
  index.set('t', ['old', 'kept']);
  await sharingPayloads(async () => {
    await search('t');
    index.set('t', ['kept', 'new']);
    assert.deepEqual((await search('t')).map((f) => f.id), ['kept', 'new']);
  });
  assert.deepEqual(loaded, ['old', 'kept', 'new']);
});

await check('nothing is kept between cycles or accounts', async () => {
  index.set('t', ['a']);
  await sharingPayloads(() => search('t'));
  await sharingPayloads(() => search('t'));
  await sharingPayloads(async () => {
    await search('t');
    await search('t', OTHER);
  });
  await search('t');
  assert.deepEqual(loaded, ['a', 'a', 'a', 'a', 'a']);
});

await check('work the cycle left running shares nothing', async () => {
  index.set('t', ['a']);
  let later: Promise<unknown> = Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await sharingPayloads(async () => {
    await search('t');
    later = gate.then(async () => {
      await search('t');
      await search('t');
    });
  });
  release();
  await later;
  assert.deepEqual(loaded, ['a', 'a', 'a']);
});

await check('the map has a size limit', async () => {
  index.set('t', ['a', 'b']);
  sharedPayloads.maxRows = 1;
  await sharingPayloads(async () => {
    await search('t');
    assert.deepEqual((await search('t')).map((f) => f.id), ['a', 'b']);
  });
  sharedPayloads.maxRows = 5000;
  assert.deepEqual(loaded, ['a', 'b', 'b']);
});
