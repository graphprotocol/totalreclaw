/**
 * More than 6 groups of chunks. One answers with a full page, one is refused or
 * silent: what is waiting is not sent, and a refused search is an error, also
 * when its rows are already in the shared map.
 */

import { keyAuth } from './helpers/key-auth';
import { searchSubgraph, sharingPayloads } from '../src/subgraph/search';
import { relayAnswers, relayFetch, relayTooOld, resetTooOld } from '../src/subgraph/refused';
import { resetReadBlock } from '../src/subgraph/read-block';

const OWNER = '0xabc0000000000000000000000000000000000001';
const TAGS = Array.from({ length: 200 }, (_, i) => `t${i}`); // 40 chunks, 7 groups
const PAGE = 3;

type Failure = 'silent' | number;
let failure: Failure | undefined;
let groups = 0;
let others: string[] = [];
let loads = 0;
const realFetch = globalThis.fetch;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hits = Array.from({ length: PAGE }, (_, i) => ({ id: `r${i}-t0`, fact: { id: `r${i}` } }));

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
  failure = undefined;
  groups = 0;
  others = [];
  loads = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { variables: v } = JSON.parse(String(init?.body));
    if (v.ids) {
      loads++;
      return reply({ data: { facts: v.ids.map((id: string) => ({ id, encryptedBlob: '0x00', isActive: true })) } });
    }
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
});

const search = () => searchSubgraph(OWNER, TAGS, 100, 'https://relay.test', keyAuth('key'));

it('sends everything when nothing fails', async () => {
  expect(await search()).toHaveLength(PAGE);
  expect(groups).toBe(7);
  expect(others).toContain('page');
});

it('after no answer in time: no more index reads, the rows found are loaded', async () => {
  failure = 'silent';
  expect(await search()).toHaveLength(PAGE);
  expect(groups).toBe(6);
  expect(others).toEqual([]);
  expect(loads).toBe(1);
});

it.each([401, 403, 426, 429])('after HTTP %i: nothing more is sent and the search is an error', async (status) => {
  failure = status;
  await expect(search()).rejects.toThrow();
  expect(groups).toBe(6);
  expect(others).toEqual([]);
  expect(loads).toBe(0);
});

it.each([401, 403, 429])('HTTP %i is an error also with its rows in the shared map', async (status) => {
  await sharingPayloads(async () => {
    await search();
    failure = status;
    groups = 0;
    await expect(search()).rejects.toThrow();
  });
  expect(loads).toBe(1);
});

it('a write accepted before a later 426 does not end it', async () => {
  let n = 0;
  const answers = relayAnswers((async () => {
    const first = ++n === 1;
    await wait(first ? 30 : 5);
    return first ? reply({}) : reply({ error_code: 'client_unsupported' }, 426);
  }) as typeof fetch);
  const send = () => answers.fetch('https://relay.test/v1/bundler', { body: '{"callData":"0x"}' });
  await Promise.all([send(), send()]);
  expect(relayTooOld()).toBe(true);
});

it('nor does an answer to a request sent before it, through relayFetch', async () => {
  let n = 0;
  globalThis.fetch = (async () => {
    const first = ++n === 1;
    await wait(first ? 30 : 5);
    return first ? reply({}) : reply({ error_code: 'client_unsupported' }, 426);
  }) as typeof fetch;
  const send = () => relayFetch('https://relay.test/v1/bundler', { body: '{"callData":"0x"}' });
  await Promise.allSettled([send(), send()]);
  expect(relayTooOld()).toBe(true);
});

it('`data` as an array is not an answer', async () => {
  globalThis.fetch = (async () => reply({ data: [[]] })) as typeof fetch;
  await expect(searchSubgraph(OWNER, ['a'], 10, 'https://relay.test', keyAuth('key'))).rejects.toThrow();
});
