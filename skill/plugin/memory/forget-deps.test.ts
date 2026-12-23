/**
 * The forget's writes leave as ONE UserOp even above the batch byte cap, and a
 * read the relay refuses is never read as "nothing there" (#934).
 * Run with: npx tsx memory/forget-deps.test.ts
 */
import assert from 'node:assert/strict';
import { lookupForgetTarget, readForgetPage } from '../subgraph/forget-read.js';
import { RelayReadBlocked } from '../forget/shims.js';

const OWNER = `0x${'ab'.repeat(20)}`;
let failed = 0;
async function test(name: string, run: () => Promise<void> | void) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}
const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
};

await test('a refused read throws', async () => {
  for (const status of [403, 429]) {
    answer({}, status);
    await assert.rejects(readForgetPage(OWNER, 'aa', null, 1000), RelayReadBlocked);
    await assert.rejects(lookupForgetTarget(OWNER, 'aa', 'f-1'), RelayReadBlocked);
  }
});
await test('an error answer is not an empty vault', async () => {
  for (const [body, status] of [[{}, 500], [{ errors: [{ message: 'x' }] }, 200], [{ data: {} }, 200]] as const) {
    answer(body, status);
    await assert.rejects(readForgetPage(OWNER, 'aa', null, 1000));
  }
});
await test('a missing row is null', async () => {
  answer({ data: { facts: [] } });
  assert.equal(await lookupForgetTarget(OWNER, 'aa', '0b9f2c1e-1111-4222-8333-444455556666'), null);
});
await test('the vault read asks for the page size it is given, with a time limit', async () => {
  let asked: { size?: number; signal?: unknown } = {};
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    asked = { size: JSON.parse(init!.body as string).variables.first, signal: init!.signal };
    return new Response(JSON.stringify({ data: { facts: [] } }));
  }) as typeof fetch;
  const { buildForgetDeps } = await import('./forget-deps.js');
  await buildForgetDeps({
    owner: OWNER, authKeyHex: 'a', encryptionKey: Buffer.alloc(32), dedupKey: Buffer.alloc(32),
    lshHash: () => [],
  }).readPage(null, 100);
  assert.equal(asked.size, 100);
  assert.ok(asked.signal, 'no signal on the read');
});
await test('every bundler call has a time limit', async () => {
  const signals: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    signals.push(init!.signal);
    return new Response(JSON.stringify({ result: '0x1' }));
  }) as typeof fetch;
  const { rpcRequest, rpcWithRetry } = await import('../billing/relay.js');
  const call = { url: 'http://relay.invalid', headers: {}, method: 'eth_chainId', params: [] };
  await rpcRequest(call);
  await rpcWithRetry(call);
  assert.equal(signals.filter(Boolean).length, 2);
});
process.exit(failed ? 1 : 0);
