/**
 * The chunks of a search go out several to a request. The rows, their order
 * and the page and pool rules are those of one request for each chunk, and a
 * request that answers in part is never an empty result.
 *
 * Run with: npx tsx subgraph/subgraph-search-grouped.test.ts
 */
import assert from 'node:assert/strict';

// CONFIG, not env vars: this file mocks the network, and the scanner flags env
// reads next to network code.
const { CONFIG } = await import('../config.js');
CONFIG.pageSize = 20;
CONFIG.trapdoorBatchSize = 5;
CONFIG.serverUrl = 'https://relay.test';

const { searchGrouping, searchSubgraph } = await import('./subgraph-search.js');

const OWNER = '0xabc0000000000000000000000000000000000001';
const PAGE = 20;

interface Row { id: string; hash: string; fact: string }

/** 300 memories; `both` puts every second one under the `<owner>:<id>` form. */
function vault(prefix: (i: number) => string): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 300; i++) {
    const fact = `${prefix(i)}f${(i * 7919) % 1000}-${i}`;
    for (const hash of [i % 2 ? 'common' : `w${i % 40}`, `w${i % 60}`, ...(i % 3 ? [] : ['often'])]) {
      rows.push({ id: `${fact}-${hash}`, hash, fact });
    }
  }
  return rows;
}
const VAULTS: Array<[string, Row[]]> = [
  ['bare ids', vault(() => '')],
  ['owner ids', vault(() => `${OWNER}:`)],
  ['both id forms', vault((i) => (i % 2 ? `${OWNER}:` : ''))],
];
const TAGS = ['common', 'often', ...Array.from({ length: 58 }, (_, i) => `w${i}`)];

type Fault = (body: { query: string; variables: Record<string, any> }) => Response | 'silent' | undefined;
let rows: Row[] = [];
let sent: Array<{ query: string; variables: Record<string, any> }> = [];
let fault: Fault | undefined;

const page = (tags: string[], first: number, lastId?: string) => {
  const asc = lastId !== undefined;
  return rows
    .filter((r) => tags.includes(r.hash) && (!asc || r.id > lastId!))
    .sort((a, b) => (a.id < b.id ? -1 : 1) * (asc ? 1 : -1))
    .slice(0, first)
    .map((r) => ({ id: r.id, fact: { id: r.fact } }));
};
const aliases = (v: Record<string, any>) => Object.keys(v).filter((k) => /^t\d+$/.test(k)).length;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  const v = body.variables;
  if (v.ids) {
    return reply({ data: { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) } });
  }
  sent.push(body);
  if (new Headers(init?.headers as Record<string, string>).get('X-TotalReclaw-Index-Scheme') !== '1') return reply({}, 426);
  const broken = fault?.(body);
  if (broken === 'silent') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  if (broken) return broken;
  if (v.trapdoors) return reply({ data: { blindIndexes: page(v.trapdoors, v.first, v.lastId) } });
  const data: Record<string, unknown> = {};
  for (let i = 0; i < aliases(v); i++) data[`c${i}`] = page(v[`t${i}`], v.first);
  return reply({ data });
}) as typeof fetch;

async function search(pool: number, perRequest = 6) {
  searchGrouping.perRequest = perRequest;
  sent = [];
  let partial = false;
  const result = await searchSubgraph(OWNER, TAGS, pool, 'key', () => { partial = true; });
  return { result, partial, requests: sent.length };
}
const grouped = () => sent.filter((b) => b.variables.t0);

let n = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  n++;
  fault = undefined;
  rows = VAULTS[0][1];
  try {
    await run();
    console.log(`ok ${n} - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.log(`not ok ${n} - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}

for (const [name, vaultRows] of VAULTS) {
  for (const pool of [10, 150, 100_000]) {
    await check(`${name}, pool ${pool}: the same rows in the same order`, async () => {
      rows = vaultRows;
      const alone = await search(pool, 1);
      const together = await search(pool);
      assert.deepEqual(together.result, alone.result);
      assert.ok(together.result.length > PAGE);
      assert.ok(together.requests < alone.requests, `${together.requests} < ${alone.requests}`);
      assert.ok(grouped().every((b) => b.variables.first === PAGE && (b.query.match(/isActive: true/g) ?? []).length === aliases(b.variables)));
    });
  }
}

const allEmpty = (v: Record<string, any>) => Object.fromEntries(Array.from({ length: aliases(v) }, (_, i) => [`c${i}`, []]));
const PARTIAL: Array<[string, Fault]> = [
  ['errors next to whole data', (b) => (b.variables.t0 ? reply({ data: allEmpty(b.variables), errors: [{ message: 'x' }] }) : undefined)],
  ['one alias missing', (b) => (b.variables.t0 ? reply({ data: { c0: [] } }) : undefined)],
  ['one alias null', (b) => (b.variables.t0 ? reply({ data: { c0: null, c1: [] }, errors: [{ message: 'x' }] }) : undefined)],
  ['HTTP 502', (b) => (b.variables.t0 ? reply({}, 502) : undefined)],
];
for (const [name, broken] of PARTIAL) {
  await check(`a group with ${name} is asked again one chunk at a time`, async () => {
    const whole = await search(150);
    fault = broken;
    const again = await search(150);
    assert.deepEqual(again.result, whole.result);
    assert.equal(again.partial, false);
  });
}

await check('a failure of every request is an error, not an empty result', async () => {
  fault = () => reply({}, 502);
  await assert.rejects(search(150), /HTTP 502/);
});

const FINAL: Array<[string, Fault]> = [
  ['no answer in time', () => 'silent'],
  ['HTTP 401', () => reply({ error_code: 'session_ended' }, 401)],
  ['HTTP 429', () => reply({ error_code: 'rate_limited' }, 429)],
  // Last: the client keeps a 426 for a while.
  ['HTTP 426', () => reply({ error_code: 'client_unsupported' }, 426)],
];
for (const [name, broken] of FINAL) {
  await check(`${name}: the group is not asked again`, async () => {
    // The first query, with every tag, is answered.
    fault = (b) => (b.variables.t0 ? broken(b) : undefined);
    const got = await search(150);
    assert.equal(got.partial, true);
    assert.equal(sent.length, 1 + grouped().length);
  });
}
