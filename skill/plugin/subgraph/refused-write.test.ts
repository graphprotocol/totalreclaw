/**
 * A record that no bundler takes: refused here, marked as not sent. And the
 * real tag function, with names that are empty or blank.
 *
 * Run with: `npx tsx subgraph/refused-write.test.ts`
 */
import assert from 'node:assert/strict';

import { isRefusedWrite, TOO_LARGE } from '../billing/too-old.js';
import { searchTags } from '../crypto/vault-crypto.js';
import { encryptToHex } from '../runtime/format-helpers.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { encodeFactProtobufKeyed, submitFactOnChain } from './subgraph-store.js';

globalThis.fetch = (async () => { throw new Error('asked the network'); }) as typeof fetch;
const err = await submitFactOnChain(Buffer.alloc(120_000), { relayUrl: 'https://relay.test' } as never).catch((e: unknown) => e);
assert.equal((err as Error).message, TOO_LARGE);
assert.ok(isRefusedWrite(err));
assert.equal(submitOutcome(err), 'refused');

const key = Buffer.alloc(32, 7);
const buckets = ['ab'.repeat(32)];
const named = searchTags('billing service', buckets, ['Initech'], key);
assert.ok(named.includes(buckets[0]) && named.length === searchTags('billing service', buckets, [], key).length + 1);
assert.equal(searchTags('billing service', [], ['Initech'], key).length, named.length - 1);
for (const name of ['', '   ']) searchTags('billing service', buckets, [name, 'Initech'], key);

// How many different words one memory can hold (keyed tags, one 640d vector).
const size = (words: number) => {
  const text = Array.from({ length: words }, (_, i) => `w${i.toString(36).padStart(5, 'x')}`).join(' ');
  return encodeFactProtobufKeyed({
    id: '00000000-0000-4000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', owner: '0x' + '1'.repeat(40),
    encryptedBlob: encryptToHex(JSON.stringify({ text }), key), blindIndices: searchTags(text, Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, '0')), [], key),
    decayScore: 1, source: 'x', contentFp: '0'.repeat(64), agentId: 'x', encryptedEmbedding: 'ab'.repeat(3450),
  }).length;
};
let words = 100;
while (size(words + 50) <= 110_000) words += 50;
console.log(`refused write: ok (${words} different words fit in one memory)`);
