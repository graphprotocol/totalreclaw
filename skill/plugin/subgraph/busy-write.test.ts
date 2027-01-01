/**
 * A busy answer that names a long wait: the write ends at once, marked as not
 * sent, and says how long. An import reads that and waits. No real waiting.
 *
 * Run with: `npx tsx subgraph/busy-write.test.ts`
 */
import assert from 'node:assert/strict';

import { submitOutcome } from '../forget/submit-outcome.js';
import { deriveSmartAccountAddress, encodeFactProtobufKeyed, submitFactBatchOnChain } from './subgraph-store.js';

const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const account = await deriveSmartAccountAddress(phrase);
let busyOn = '';
let asked = 0;
globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
  const body = JSON.parse(String(init?.body));
  const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  if (!String(url).startsWith('https://relay.test')) {
    return rpc(body.method === 'eth_getCode' ? '0x60' : `0x${'0'.repeat(24)}${'a'.repeat(40)}`);
  }
  if (body.method === busyOn) {
    asked++;
    return new Response('{}', { status: 429, headers: { 'Retry-After': '1800' } });
  }
  if (body.method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
  if (body.method === 'eth_call') return rpc('0x0');
  return rpc({
    callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
    paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x', paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
  });
}) as typeof fetch;

const config = { relayUrl: 'https://relay.test', rpcUrl: 'https://rpc.test', mnemonic: phrase, chainId: 100, dataEdgeAddress: `0x${'c'.repeat(40)}` } as never;
const record = (id: string) => encodeFactProtobufKeyed({
  id, timestamp: '2026-01-01T00:00:00.000Z', owner: account, encryptedBlob: 'ab', blindIndices: [], decayScore: 1,
  source: 'x', contentFp: '0'.repeat(64), agentId: 'x',
});
const busyFor = (err: unknown): unknown => {
  for (let e = err as { busyForS?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.busyForS !== undefined) return e.busyForS;
  }
  return undefined;
};
for (const method of ['pimlico_getUserOperationGasPrice', 'eth_sendUserOperation']) {
  for (const batch of [[record('one')], [record('one'), record('two'), record('three')]]) {
    busyOn = method;
    asked = 0;
    const err = await submitFactBatchOnChain(batch, config, { beforeSend: () => {} }).then(() => undefined, (e: unknown) => e);
    assert.equal(busyFor(err), 1800, `${method}, ${batch.length}`);
    assert.equal(submitOutcome(err), 'refused', `${method}, ${batch.length}: nothing was sent`);
    assert.equal(asked, 1, `${method}, ${batch.length}: a long wait is not retried here`);
  }
}
// The same answer while the receipt is awaited: asked once, and the write stays unconfirmed.
for (const batch of [[record('one')], [record('one'), record('two'), record('three')]]) {
  busyOn = 'eth_getUserOperationReceipt';
  asked = 0;
  const out = await submitFactBatchOnChain(batch, config, { beforeSend: () => {} }).then(
    (r) => ({ success: r.success, busy: (r as { busyForS?: number }).busyForS, unsure: r.unsure?.length }),
    (e: unknown) => ({ success: false, busy: busyFor(e), unsure: (e as { unsure?: unknown[] }).unsure?.length }),
  );
  assert.deepEqual([out.success, out.busy, asked], [false, 1800, 1], `${batch.length}`);
  if (batch.length > 1) assert.equal(out.unsure, batch.length);
}
console.log('busy write: ok');
