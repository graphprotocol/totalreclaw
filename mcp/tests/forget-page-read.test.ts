/** #934: the page read of a forget. */

import { readActiveRowsPage, fetchFactForForget } from '../src/subgraph/search';
import { RelayReadBlocked, clearReadBlock } from '../src/subgraph/read-block';

const OWNER = '0xABCDEF7890abcdef1234567890abcdef12345678';

describe('readActiveRowsPage', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    clearReadBlock(OWNER);
  });

  test('asks for the owner in lower case, with a time limit', async () => {
    let init: RequestInit | undefined;
    global.fetch = (async (_url: unknown, i?: RequestInit) => {
      init = i;
      return new Response(JSON.stringify({ data: { facts: [] } }));
    }) as typeof fetch;
    await readActiveRowsPage(OWNER, null, 1000, 'http://relay.invalid');
    expect(JSON.parse(String(init!.body)).variables.owner).toBe(OWNER.toLowerCase());
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  test('the by-id read has a time limit', async () => {
    let init: RequestInit | undefined;
    global.fetch = (async (_url: unknown, i?: RequestInit) => {
      init = i;
      return new Response(JSON.stringify({ data: { facts: [] } }));
    }) as typeof fetch;
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    await fetchFactForForget(OWNER, '11111111-1111-4111-8111-111111111111', 'http://relay.invalid');
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(init!.signal).toBe(timeout.mock.results[0].value);
    timeout.mockRestore();
  });

  test('the by-id read keeps the retry time of a relay refusal', async () => {
    global.fetch = (async () =>
      new Response(JSON.stringify({ error_code: 'rate_limited' }), {
        status: 429,
        headers: { 'Retry-After': '90' },
      })) as typeof fetch;
    const err = await fetchFactForForget(OWNER, '11111111-1111-4111-8111-111111111111', 'http://relay.invalid').catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RelayReadBlocked);
    expect((err as RelayReadBlocked).retryAfterS).toBe(90);
  });
});
