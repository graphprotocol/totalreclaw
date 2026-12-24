// scanner-sim: allow — test only, not shipped. It reads a fixture and replaces the network.
/**
 * Key -> owner -> address, equal to core's fixture (read once from the chain),
 * without a network call.
 *
 * Run with: npx tsx subgraph/account-address.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

import { deriveSmartAccountAddress } from './subgraph-store.js';

const fixture = JSON.parse(
  fs.readFileSync(new URL('../../../tests/parity/fixtures/account-address-v1.json', import.meta.url), 'utf8'),
) as { vectors: Array<{ owner: string; smart_account: string }> };
const core = createRequire(import.meta.url)('@totalreclaw/core') as {
  deriveEoa: (phrase: string) => { address: string };
  smartAccountAddress: (owner: string) => string;
};

// Public BIP-39 test vector: the owner of the first fixture row.
const PHRASE = `${'abandon '.repeat(11)}about`;

let requests = 0;
globalThis.fetch = (async () => {
  requests++;
  throw new Error('no network');
}) as typeof fetch;

assert.equal(core.deriveEoa(PHRASE).address.toLowerCase(), fixture.vectors[0].owner.toLowerCase());
assert.equal(await deriveSmartAccountAddress(PHRASE), fixture.vectors[0].smart_account.toLowerCase());
for (const v of fixture.vectors) assert.equal(core.smartAccountAddress(v.owner), v.smart_account.toLowerCase());
assert.equal(requests, 0);
console.log('ok 1 - key, owner and address equal the fixture, without a request');
