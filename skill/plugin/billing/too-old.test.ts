/**
 * What counts as "this version is too old", and how long.
 * Run with: `npx tsx billing/too-old.test.ts`
 */
import assert from 'node:assert/strict';

import { probeWrites, submitFactOnChain } from '../subgraph/subgraph-store.js';
import { relayFetch, rpcWithRetry } from './relay.js';
import { isDroppedWrite, noteRelayResponse, noteWriteRefused, noteWriteSent, writesDown, readsRefused, relayTooOld, TOO_LARGE, UNREADABLE_WRITE, refusalsSoFar } from './too-old.js';

const answer = (status: number, error_code?: string) => new Response(JSON.stringify({ error_code }), { status });
const bundler = 'https://relay.test/v1/bundler';

await noteRelayResponse(answer(426, 'client_unsupported'), 'https://rpc.gnosischain.com');
await noteRelayResponse(answer(426, 'client_unsupported'), 'https://relay.test/v1/billing/status?wallet_address=0x1');
await noteRelayResponse(answer(426), bundler);
await noteRelayResponse(answer(400, 'payload_too_large'), bundler);
assert.equal(relayTooOld(), false);

await noteRelayResponse(answer(426, 'client_unsupported'), bundler);
assert.equal(relayTooOld(), true);
// A read that passes does not end the refusal of writes; a write that passes does.
await noteRelayResponse(answer(200), 'https://relay.test/v1/subgraph');
assert.equal(relayTooOld(), true);
assert.equal(readsRefused(), false);
// A gas price answer is no write: the refusal stands.
await noteRelayResponse(answer(200), bundler, JSON.stringify({ method: 'pimlico_getUserOperationGasPrice', params: [] }));
assert.equal(relayTooOld(), true);
// Nor does the answer to a write that was sent before the refusal end it.
const write = JSON.stringify({ method: 'pm_sponsorUserOperation', params: [{ callData: '0x' }] });
await noteRelayResponse(answer(200), bundler, write, refusalsSoFar() - 1);
assert.equal(relayTooOld(), true);
await noteRelayResponse(answer(200), bundler, write, refusalsSoFar());
assert.equal(relayTooOld(), false);
// So does an hour.
await noteRelayResponse(answer(426, 'client_unsupported'), bundler);
const now = Date.now;
Date.now = () => now() + 60 * 60 * 1000;
assert.equal(relayTooOld(), false);

// One write the relay cannot take has its own message, and the client works on.
for (const [code, message] of [['payload_too_large', TOO_LARGE], ['payload_undecodable', UNREADABLE_WRITE]]) {
  globalThis.fetch = (async () => answer(400, code)) as typeof fetch;
  await assert.rejects(rpcWithRetry({ url: bundler, headers: {}, method: 'pm_sponsorUserOperation', params: [] }), { message });
}
assert.equal(relayTooOld(), false);
// The same through `relayFetch`: it passes the body on, and when it was sent.
noteWriteSent();
const send = (body: string) => relayFetch({ url: bundler, method: 'POST', body });
const userOp = JSON.stringify({ method: 'eth_sendUserOperation', params: [{ callData: '0x' }] });
await noteRelayResponse(answer(426, 'client_unsupported'), bundler);
assert.equal(relayTooOld(), true);
globalThis.fetch = (async () => answer(200)) as typeof fetch;
await send(userOp);
assert.equal(relayTooOld(), false);
let release = () => {};
globalThis.fetch = (async () => {
  await new Promise<void>((r) => { release = r; });
  return answer(200);
}) as typeof fetch;
const early = send(userOp);
await noteRelayResponse(answer(426, 'client_unsupported'), bundler);
release();
await early;
assert.equal(relayTooOld(), true);
// The question before an import holds no write: a relay that cannot read it
// says nothing about writes.
globalThis.fetch = (async () => answer(400, 'payload_undecodable')) as typeof fetch;
noteWriteSent();
for (let i = 0; i < 2; i++) await probeWrites({ relayUrl: 'https://relay.test' } as never);
assert.equal(writesDown(), false);
// A record no bundler takes is refused before any request.
globalThis.fetch = (async () => { throw new Error('asked the network'); }) as typeof fetch;
await assert.rejects(submitFactOnChain(Buffer.alloc(120_000), { relayUrl: 'https://relay.test' } as never), { message: TOO_LARGE });
// Two refusals in a row: down for an hour. A later single refusal keeps its
// turns unread without a new hour, the next one starts it; a send that lands ends it.
const refusal = new Error(TOO_LARGE);
noteWriteSent();
noteWriteRefused();
assert.equal(isDroppedWrite(refusal), true);
noteWriteRefused();
assert.equal(writesDown(), true);
assert.equal(isDroppedWrite(refusal), false);
const at = Date.now;
Date.now = () => at() + 3 * 60 * 60 * 1000;
noteWriteRefused();
assert.equal(writesDown(), false);
assert.equal(isDroppedWrite(refusal), false);
noteWriteRefused();
assert.equal(writesDown(), true);
noteWriteSent();
assert.equal(writesDown(), false);
assert.equal(isDroppedWrite(refusal), true);
Date.now = at;
console.log('too old flag: ok');
