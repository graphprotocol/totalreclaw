/**
 * A large read gets more time, and two failures are said in plain words: a
 * lost relay during a write, and a search model that cannot be downloaded.
 */
import { keyAuth } from './helpers/key-auth';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { HttpRequestError, TimeoutError } from 'viem';
import { searchSubgraph, searchSubgraphBroadened } from '../src/subgraph/search';
import { shortErrorMessage } from '../src/tools/write-errors';
import { generateEmbedding } from '../src/subgraph/embedding';

jest.mock('@huggingface/transformers', () => ({
  AutoTokenizer: { from_pretrained: async () => { throw new TypeError('fetch failed'); } },
  AutoModel: {},
  env: {},
}));

beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

test('the query for many rows waits 25 s, the others 12 s', async () => {
  delete process.env.TOTALRECLAW_SUBGRAPH_URL;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { blindIndexes: [], facts: [] } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const limits = jest.spyOn(AbortSignal, 'timeout');
  await searchSubgraph('0xAbC0000000000000000000000000000000000001', ['t1'], 100, url, keyAuth('ab'.repeat(32)));
  expect(limits.mock.calls.map((c) => c[0])).toEqual([12_000]);
  limits.mockClear();
  await searchSubgraphBroadened('0xAbC0000000000000000000000000000000000001', 100, url, keyAuth('ab'.repeat(32)));
  expect(limits.mock.calls.map((c) => c[0])).toEqual([25_000]);
  await new Promise((r) => server.close(r));
});

// One silent request of several is not a silent relay: recall still asks for the newest memories.
test('a search that got some answers says so on its failure', async () => {
  delete process.env.TOTALRECLAW_SUBGRAPH_URL;
  let silentFrom = 0;
  let seen = 0;
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    if (++seen > silentFrom) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    // A grouped request is answered alias for alias.
    const { variables } = JSON.parse(String(init?.body));
    const aliases = Object.keys(variables).filter((k) => /^t\d+$/.test(k));
    const data = aliases.length ? Object.fromEntries(aliases.map((_, i) => [`c${i}`, []])) : { blindIndexes: [] };
    return new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
  });
  // 8 chunks: two requests.
  const trapdoors = Array.from({ length: 40 }, (_, i) => `t${i}`);
  const failure = () => searchSubgraph('0xAbC0000000000000000000000000000000000001', trapdoors, 100, 'https://relay.invalid', keyAuth('ab'.repeat(32)))
    .then(() => null, (e: { timedOut: boolean; answered: boolean }) => [e.timedOut, e.answered]);
  expect(await failure()).toEqual([true, false]);
  silentFrom = 1;
  seen = 0;
  expect(await failure()).toEqual([true, true]);
});

const RELAY = 'https://relay.invalid/v1/bundler';

test('a lost relay during a write is said in plain words', () => {
  const closed = new HttpRequestError({ url: RELAY, body: {}, cause: new TypeError('fetch failed') });
  const silent = new TimeoutError({ url: RELAY, body: {} });
  for (const error of [closed, silent, new Error('outer', { cause: closed })]) {
    expect(shortErrorMessage(error)).toBe(
      'The TotalReclaw service could not be reached or did not answer. Check the internet connection.',
    );
  }
  expect(shortErrorMessage(new HttpRequestError({ url: RELAY, body: {}, status: 502 }))).toBe(
    'The TotalReclaw service answered with an error (HTTP 502).',
  );
  // The chain's own endpoint is not the TotalReclaw service.
  expect(shortErrorMessage(new HttpRequestError({ url: 'https://rpc.invalid', body: {} }))).toBe('HTTP request failed.');
});

test('a search model that cannot be downloaded is named', async () => {
  const failure = await generateEmbedding('tea').then(() => null, (e: Error & { cause?: Error }) => e);
  expect(failure?.message).toBe('the search model (about 230 MB, first use only) could not be downloaded or loaded');
  expect(failure?.cause?.message).toBe('fetch failed');
});
