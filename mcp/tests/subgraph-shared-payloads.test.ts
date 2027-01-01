/**
 * Within one store cycle a row's payload is loaded once. The index reads are
 * unchanged and still say which rows count.
 */

import { keyAuth } from './helpers/key-auth';
import { searchSubgraph, sharedPayloads, sharingPayloads } from '../src/subgraph/search';

const RELAY = 'https://relay.test';
const OWNER = '0xabc0000000000000000000000000000000000001';
const OTHER = '0xdef0000000000000000000000000000000000002';

/** The rows the index names now, by tag. */
let index = new Map<string, string[]>();
let loaded: string[] = [];
let indexReads = 0;
const realFetch = globalThis.fetch;

beforeEach(() => {
  index = new Map();
  loaded = [];
  indexReads = 0;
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
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const search = (tag: string, owner = OWNER) => searchSubgraph(owner, [tag], 200, RELAY, keyAuth('key'));

/** 15 facts of one batch over a made-up vault of both id forms, with rows in common. */
async function fifteen() {
  const found = [];
  for (let i = 0; i < 15; i++) found.push(await search(`t${i}`));
  return found;
}

function vault() {
  for (let i = 0; i < 15; i++) {
    index.set(`t${i}`, Array.from({ length: 250 }, (_, j) => {
      const n = (i * 37 + j) % 600;
      return n % 2 ? `${OWNER}:f${n}` : `f${n}`;
    }));
  }
}

it('gives the same rows with one load for each row, and the same index reads', async () => {
  vault();
  const alone = await fifteen();
  const before = { loads: loaded.length, reads: indexReads };
  loaded = [];
  indexReads = 0;
  const together = await sharingPayloads(fifteen);
  expect(together).toEqual(alone);
  expect(indexReads).toBe(before.reads);
  expect(loaded).toHaveLength(new Set(loaded).size);
  expect(loaded.length).toBeLessThan(before.loads / 3);
});

it('does not offer a row the index no longer names, and loads a rewritten one', async () => {
  index.set('t', ['old', 'kept']);
  await sharingPayloads(async () => {
    await search('t');
    index.set('t', ['kept', 'new']);
    expect((await search('t')).map((f) => f.id)).toEqual(['kept', 'new']);
  });
  expect(loaded).toEqual(['old', 'kept', 'new']);
});

it('keeps nothing between cycles or accounts', async () => {
  index.set('t', ['a']);
  await sharingPayloads(() => search('t'));
  await sharingPayloads(() => search('t'));
  await sharingPayloads(async () => {
    await search('t');
    await search('t', OTHER);
  });
  await search('t');
  expect(loaded).toEqual(['a', 'a', 'a', 'a', 'a']);
});

it('shares nothing with work the cycle left running', async () => {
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
  expect(loaded).toEqual(['a', 'a', 'a']);
});

it('has a size limit', async () => {
  index.set('t', ['a', 'b']);
  sharedPayloads.maxRows = 1;
  try {
    await sharingPayloads(async () => {
      await search('t');
      expect((await search('t')).map((f) => f.id)).toEqual(['a', 'b']);
    });
  } finally {
    sharedPayloads.maxRows = 5000;
  }
  expect(loaded).toEqual(['a', 'b', 'b']);
});
