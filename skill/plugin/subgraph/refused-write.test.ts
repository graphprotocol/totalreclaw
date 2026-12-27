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
import { deriveSmartAccountAddress, encodeFactProtobufKeyed, submitFactBatchOnChain, submitFactOnChain } from './subgraph-store.js';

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

// Through the real batch path: the write that cannot be taken stays out, the others land.
const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const account = await deriveSmartAccountAddress(phrase);
const landed: string[] = [];
globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
  const body = JSON.parse(String(init?.body));
  const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  if (!String(url).startsWith('https://relay.test')) {
    return rpc(body.method === 'eth_getCode' ? '0x60' : `0x${'0'.repeat(24)}${'a'.repeat(40)}`);
  }
  if (body.method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
  if (body.method === 'eth_call') return rpc('0x0');
  if (body.method === 'pm_sponsorUserOperation') {
    // The relay cannot take any operation that holds this record.
    if (body.params[0].callData.includes(Buffer.from('badrecord').toString('hex'))) {
      return new Response(JSON.stringify({ error_code: 'payload_too_large' }), { status: 400 });
    }
    return rpc({
      callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
      paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x', paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
    });
  }
  if (body.method === 'eth_sendUserOperation') { landed.push(body.params[0].callData); return rpc(`0x${'1'.repeat(64)}`); }
  return rpc({ success: true, receipt: { transactionHash: `0x${'2'.repeat(64)}`, status: '0x1' } });
}) as typeof fetch;
const config = { relayUrl: 'https://relay.test', rpcUrl: 'https://rpc.test', mnemonic: phrase, chainId: 100, dataEdgeAddress: `0x${'c'.repeat(40)}` } as never;
const record = (id: string) => encodeFactProtobufKeyed({
  id, timestamp: '2026-01-01T00:00:00.000Z', owner: account, encryptedBlob: encryptToHex(id, key),
  blindIndices: buckets, decayScore: 1, source: 'x', contentFp: '0'.repeat(64), agentId: 'x',
});
for (const bad of [record('badrecord'), Buffer.concat([record('huge'), Buffer.alloc(120_000)])]) {
  landed.length = 0;
  const batch = [record('first'), bad, record('third')];
  const result = await submitFactBatchOnChain(batch, config, { setAside: true });
  assert.deepEqual(result.stored, [batch[0], batch[2]]);
  assert.ok(result.errors.length === 1 && isRefusedWrite(result.errors[0]), result.errors.join(' | '));
  // With a removal among them nothing is split off: all or nothing.
  landed.length = 0;
  await assert.rejects(submitFactBatchOnChain(batch, config), isRefusedWrite);
  assert.equal(landed.length, 0);
}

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
