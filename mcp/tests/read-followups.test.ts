/**
 * A large read gets more time, and two failures are said in plain words: a
 * lost relay during a write, and a search model that cannot be downloaded.
 */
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
  await searchSubgraph('0xAbC0000000000000000000000000000000000001', ['t1'], 100, url, 'ab'.repeat(32));
  expect(limits.mock.calls.map((c) => c[0])).toEqual([12_000]);
  limits.mockClear();
  await searchSubgraphBroadened('0xAbC0000000000000000000000000000000000001', 100, url, 'ab'.repeat(32));
  expect(limits.mock.calls.map((c) => c[0])).toEqual([25_000]);
  await new Promise((r) => server.close(r));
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
  await expect(generateEmbedding('tea')).rejects.toThrow(/search model .* could not be downloaded or loaded: fetch failed/);
});
