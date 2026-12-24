/**
 * An error of the relay API names the status and the error code, never the
 * response body: these messages reach tool results.
 *
 * Run with: npx tsx billing/api-client.test.ts
 */
import assert from 'node:assert/strict';
import { createApiClient } from './api-client.js';

const SECRET = 'SENTINEL-body-text';
let answer: { status: number; body: unknown };
globalThis.fetch = (async () =>
  new Response(JSON.stringify(answer.body), { status: answer.status })) as typeof fetch;

const client = createApiClient('http://relay.invalid');
const messageOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('no error');
};

answer = { status: 500, body: { detail: SECRET } };
let msg = await messageOf(client.search('u', ['t'], 5, 'k'));
assert.equal(msg, 'search: HTTP 500');

// The fixed code stays: callers read it.
answer = { status: 409, body: { error_code: 'USER_EXISTS', error_message: SECRET } };
msg = await messageOf(client.register('h', 's'));
assert.equal(msg, 'register: HTTP 409 (USER_EXISTS)');

// A "code" that is free text is left out.
answer = { status: 500, body: { error_code: `${SECRET} and more` } };
msg = await messageOf(client.store('u', [], 'k'));
assert.equal(msg, 'store: HTTP 500');

answer = { status: 200, body: { success: false, error_code: 'BAD_REQUEST', error_message: SECRET } };
msg = await messageOf(client.search('u', ['t'], 5, 'k'));
assert.equal(msg, 'search: server returned success=false - BAD_REQUEST');

console.log('api-client.test: ok');
