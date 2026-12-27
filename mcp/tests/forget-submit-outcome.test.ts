/** #934 section 4.1: was a UserOp that threw certainly not written? */

import { HttpRequestError, RpcRequestError, TimeoutError, BaseError, createClient, http as viemHttp } from 'viem';
import fs from 'node:fs';
import path from 'node:path';
import { markUserOpSent, submitOutcome, userOpSends } from '../src/forget/submit-outcome';

const rpc = (status?: number) =>
  new RpcRequestError({ body: {}, url: 'http://b', error: { code: -32500, message: 'rejected' }, status });
const http = (status?: number) => new HttpRequestError({ url: 'http://b', status, body: {} });
const wrapped = (cause: Error) => new BaseError('User operation failed', { cause });

test.each([
  ['JSON-RPC error', rpc(), 'refused'],
  ['wrapped JSON-RPC error', wrapped(rpc(200)), 'refused'],
  ['HTTP 403', http(403), 'refused'],
  ['HTTP 429', http(429), 'refused'],
  ['HTTP 408', http(408), 'unknown'],
  ['HTTP 502', http(502), 'unknown'],
  ['HTTP 502 with a JSON-RPC body', rpc(502), 'unknown'],
  ['no HTTP status (lost connection)', http(undefined), 'unknown'],
  ['timeout', wrapped(new TimeoutError({ body: {}, url: 'http://b' })), 'unknown'],
  ['plain error', new Error('boom'), 'unknown'],
  ['refusal after the bundler accepted the op', markUserOpSent(wrapped(rpc())), 'unknown'],
])('%s is %s', (_name, err, want) => {
  expect(submitOutcome(err)).toBe(want);
});

/** viem's own transport against a fake bundler that answers as scripted. */
async function sendThrough(
  answers: Array<'lost' | 'refused'>,
  beforeSend?: () => void,
): Promise<{ outcome: string; requests: number }> {
  const sends = userOpSends(beforeSend);
  let requests = 0;
  const client = createClient({
    transport: viemHttp('http://bundler.invalid', {
      retryDelay: 0,
      onFetchRequest: sends.onFetchRequest,
      fetchFn: async () => {
        const answer = answers[Math.min(requests++, answers.length - 1)];
        if (answer === 'lost') throw new TypeError('fetch failed');
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'AA25 invalid account nonce' } }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      },
    }),
  });
  const request = (client as unknown as { request: (a: unknown) => Promise<unknown> }).request;
  const err = await request({ method: 'eth_sendUserOperation', params: [] })
    .catch((e: unknown) => sends.mark(e));
  return { outcome: submitOutcome(err), requests };
}

test('a refusal of the only send is a refusal', async () => {
  expect(await sendThrough(['refused'])).toEqual({ outcome: 'refused', requests: 1 });
});

test('a refusal that answers a resend is unknown: the first copy may still land', async () => {
  expect(await sendThrough(['lost', 'refused'])).toEqual({ outcome: 'unknown', requests: 2 });
});

test('a lost write is not sent again after its forget, and counts as unknown', async () => {
  let checks = 0;
  const stop = () => {
    if (checks++ > 0) throw new Error('forgotten');
  };
  expect(await sendThrough(['lost', 'refused'], stop)).toEqual({ outcome: 'unknown', requests: 1 });
});

test('stopped right before the first send: nothing leaves, and the error is the one of the check', async () => {
  const stopped = new Error('forgotten');
  const sends = userOpSends(() => {
    throw stopped;
  });
  let requests = 0;
  const client = createClient({
    transport: viemHttp('http://bundler.invalid', {
      retryDelay: 0,
      onFetchRequest: sends.onFetchRequest,
      fetchFn: async () => {
        requests++;
        throw new TypeError('must not be reached');
      },
    }),
  });
  const request = (client as unknown as { request: (a: unknown) => Promise<unknown> }).request;
  const err = await request({ method: 'eth_sendUserOperation', params: [] }).catch((e: unknown) => sends.mark(e));
  expect(err).toBe(stopped);
  expect(requests).toBe(0);
});

test('both submit paths count the sends of the UserOp', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/subgraph/store.ts'), 'utf-8');
  // Each path builds one bundler transport; it always sends headers.
  expect(src.match(/onFetchRequest: sends\.onFetchRequest/g)).toHaveLength(2);
  expect(src.match(/sends\.mark\(err\)/g)).toHaveLength(2);
  expect(src.match(/userOpSends\(config\.beforeSend\)/g)).toHaveLength(2);
});

test('both submit paths mark an error raised while waiting for the receipt', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/subgraph/store.ts'), 'utf-8');
  const waits = src.match(/waitForUserOperationReceipt\(/g) ?? [];
  const marked = src.match(/waitForUserOperationReceipt\(\{ hash: userOpHash \}\)\s*\.catch\(\(err: unknown\) => \{\s*throw markUserOpSent\(err\);/g) ?? [];
  expect(waits.length).toBeGreaterThan(0);
  expect(marked.length).toBe(waits.length);
});
