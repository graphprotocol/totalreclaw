/**
 * The chunks of a search go out several to a request. The rows, their order
 * and the page and pool rules are those of one request for each chunk, and a
 * request that answers in part is never an empty result.
 */

import { keyAuth } from './helpers/key-auth';
import { searchGrouping, searchSubgraph, readActiveRowsPage, readKnownIds } from '../src/subgraph/search';
import { resetTooOld } from '../src/subgraph/refused';
import { SIGN_IN_HEADER, SIGN_IN_UNREACHABLE, SignInFailed } from '../src/relay-login';
import { RelayRateLimited, getReadBlock, resetReadBlock, setReadBlock } from '../src/subgraph/read-block';
import { clearReadBlock } from '../src/subgraph/read-block';

const RELAY = 'https://relay.test';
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
const realFetch = globalThis.fetch;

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

beforeAll(() => {
  process.env.TOTALRECLAW_SUBGRAPH_PAGE_SIZE = String(PAGE);
});
afterAll(() => {
  delete process.env.TOTALRECLAW_SUBGRAPH_PAGE_SIZE;
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  resetTooOld();
  resetReadBlock();
  rows = VAULTS[0][1];
  sent = [];
  fault = undefined;
  searchGrouping.perRequest = 6;
  clearReadBlock(OWNER);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const v = body.variables;
    if (v.ids) {
      return reply({ data: { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) } });
    }
    sent.push(body);
    if (new Headers(init?.headers).get('X-TotalReclaw-Index-Scheme') !== '1') return reply({}, 426);
    const broken = fault?.(body);
    if (broken === 'silent') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (broken) return broken;
    if (v.trapdoors) return reply({ data: { blindIndexes: page(v.trapdoors, v.first, v.lastId) } });
    const data: Record<string, unknown> = {};
    for (let i = 0; i < aliases(v); i++) data[`c${i}`] = page(v[`t${i}`], v.first);
    return reply({ data });
  }) as typeof fetch;
});

async function search(pool: number, perRequest = 6) {
  searchGrouping.perRequest = perRequest;
  sent = [];
  clearReadBlock(OWNER);
  const partial = jest.fn();
  const result = await searchSubgraph(OWNER, TAGS, pool, RELAY, keyAuth('key'), partial);
  return { result, partial, requests: sent.length };
}
const grouped = () => sent.filter((b) => b.variables.t0);

describe.each(VAULTS)('%s', (_name, vaultRows) => {
  it.each([10, 150, 100_000])('gives the same rows in the same order, pool %i', async (pool) => {
    rows = vaultRows;
    const alone = await search(pool, 1);
    const together = await search(pool);
    expect(together.result).toEqual(alone.result);
    expect(together.result.length).toBeGreaterThan(PAGE);
    expect(together.requests).toBeLessThan(alone.requests);
    // Grouped or not, each chunk is asked for the same page with the same filter.
    expect(grouped().every((b) => b.variables.first === PAGE && (b.query.match(/isActive: true/g) ?? []).length === aliases(b.variables))).toBe(true);
  });
});

const PARTIAL: Array<[string, Fault]> = [
  ['errors next to whole data', (b) => (b.variables.t0 ? reply({ data: Object.fromEntries(Array.from({ length: aliases(b.variables) }, (_, i) => [`c${i}`, []])), errors: [{ message: 'x' }] }) : undefined)],
  ['one alias missing', (b) => (b.variables.t0 ? reply({ data: { c0: [] } }) : undefined)],
  ['one alias null', (b) => (b.variables.t0 ? reply({ data: Object.fromEntries(Array.from({ length: aliases(b.variables) }, (_, i) => [`c${i}`, i === 1 ? null : []])) }) : undefined)],
  ['a wrong alias name', (b) => (b.variables.t0 ? reply({ data: Object.fromEntries(Array.from({ length: aliases(b.variables) }, (_, i) => [i === 1 ? 'extra' : `c${i}`, []])) }) : undefined)],
  ['HTTP 502', (b) => (b.variables.t0 ? reply({}, 502) : undefined)],
];

it.each(PARTIAL)('a group with %s is asked again one chunk at a time', async (_name, broken) => {
  const whole = await search(150);
  fault = broken;
  const again = await search(150);
  expect(again.result).toEqual(whole.result);
  expect(again.partial).not.toHaveBeenCalled();
});

it('a sign-in that stands in the way: the groups are not asked again in parts', async () => {
  searchGrouping.perRequest = 6;
  const auth = { fetch: jest.fn(async () => { throw new SignInFailed(SIGN_IN_UNREACHABLE); }) };
  await expect(searchSubgraph(OWNER, TAGS, 150, RELAY, auth)).rejects.toThrow();
  // The 12 chunks are two groups, both on their way before the first failure.
  expect(auth.fetch.mock.calls.length).toBeLessThanOrEqual(2);
});

it('the same when the sign-in answers in place of the request', async () => {
  searchGrouping.perRequest = 6;
  const auth = { fetch: jest.fn(async () => new Response('{}', { status: 502, headers: { [SIGN_IN_HEADER]: '1' } })) };
  await expect(searchSubgraph(OWNER, TAGS, 150, RELAY, auth)).rejects.toThrow();
  expect(auth.fetch.mock.calls.length).toBeLessThanOrEqual(2);
});

it('a failure of every request is an error, not an empty result', async () => {
  fault = () => reply({}, 502);
  await expect(search(150)).rejects.toThrow('HTTP 502');
});

const FINAL: Array<[string, Fault]> = [
  ['no answer in time', () => 'silent'],
  ['HTTP 426', () => reply({ error_code: 'client_unsupported' }, 426)],
  ['HTTP 401', () => reply({ error_code: 'session_ended' }, 401)],
  ['HTTP 429', () => reply({ error_code: 'rate_limited' }, 429)],
  ['HTTP 403', () => reply({ error_code: 'forbidden' }, 403)],
];

it.each(FINAL)('%s: the group is not asked again', async (_name, broken) => {
  fault = broken;
  await expect(search(150)).rejects.toThrow();
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBe(grouped().length);
});

it('a single read with `errors` next to an empty list is a failed read', async () => {
  fault = () => reply({ data: { blindIndexes: [], ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`c${i}`, []])) }, errors: [{ message: 'x' }] });
  await expect(search(150)).rejects.toThrow();
});

it('asks at most 6 at once when every group fails', async () => {
  const inner = globalThis.fetch;
  let now = 0;
  let most = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      return await inner(url as string, init);
    } finally {
      now--;
    }
  }) as typeof fetch;
  fault = (b) => (b.variables.t0 ? reply({}, 502) : undefined);
  try {
    await search(150);
  } finally {
    globalThis.fetch = inner;
  }
  expect(most).toBeLessThanOrEqual(6);
});

it('a good answer that was already on its way does not end the pause of a later refusal', async () => {
  const inner = globalThis.fetch;
  let groups = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const { variables } = JSON.parse(String(init?.body));
    if (!variables.t0) return inner(url as string, init);
    const first = ++groups === 1;
    await new Promise((resolve) => setTimeout(resolve, first ? 5 : 40));
    return first ? reply({ error_code: 'rate_limited', retry_after: 60 }, 429) : inner(url as string, init);
  }) as typeof fetch;
  try {
    await expect(search(150)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(getReadBlock(OWNER)).not.toBeNull();
  } finally {
    globalThis.fetch = inner;
  }
});

it.each([
  ['readKnownIds', () => readKnownIds(OWNER, ['a'], 'https://relay.test', keyAuth('key'))],
  ['readActiveRowsPage', () => readActiveRowsPage(OWNER, null, 10, 'https://relay.test', keyAuth('key'))],
] as Array<[string, () => Promise<unknown>]>)('%s: an older good answer does not end a later pause', async (_name, read) => {
  const inner = globalThis.fetch;
  globalThis.fetch = (async () => {
    // The refusal arrives while this answer is on its way.
    setReadBlock(new RelayRateLimited(429, { retryAfterS: 60 }), OWNER);
    return reply({ data: { facts: [] } });
  }) as typeof fetch;
  try {
    await read();
    expect(getReadBlock(OWNER)).not.toBeNull();
  } finally {
    globalThis.fetch = inner;
  }
});
