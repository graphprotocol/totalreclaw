/** #934 section 4.1: was a UserOp that threw certainly not written? */

import { HttpRequestError, RpcRequestError, TimeoutError, BaseError } from 'viem';
import fs from 'node:fs';
import path from 'node:path';
import { markUserOpSent, submitOutcome } from '../src/forget/submit-outcome';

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

test('both submit paths mark an error raised while waiting for the receipt', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/subgraph/store.ts'), 'utf-8');
  const waits = src.match(/waitForUserOperationReceipt\(/g) ?? [];
  const marked = src.match(/waitForUserOperationReceipt\(\{ hash: userOpHash \}\)\s*\.catch\(\(err: unknown\) => \{\s*throw markUserOpSent\(err\);/g) ?? [];
  expect(waits.length).toBeGreaterThan(0);
  expect(marked.length).toBe(waits.length);
});
