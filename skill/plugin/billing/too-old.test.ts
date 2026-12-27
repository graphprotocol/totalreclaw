/**
 * What counts as "this version is too old", and how long.
 * Run with: `npx tsx billing/too-old.test.ts`
 */
import assert from 'node:assert/strict';

import { submitFactOnChain } from '../subgraph/subgraph-store.js';
import { rpcWithRetry } from './relay.js';
import { noteRelayResponse, readsRefused, relayTooOld, TOO_LARGE, UNREADABLE_WRITE } from './too-old.js';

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
await noteRelayResponse(answer(200), bundler);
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
// A record no bundler takes is refused before any request.
globalThis.fetch = (async () => { throw new Error('asked the network'); }) as typeof fetch;
await assert.rejects(submitFactOnChain(Buffer.alloc(120_000), { relayUrl: 'https://relay.test' } as never), { message: TOO_LARGE });
console.log('too old flag: ok');
