// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. It sets an env var and mocks the network.
/**
 * The forget through the real adapter and submit code, against a fake relay
 * with a paged subgraph (#934).
 * Run with: npx tsx memory/forget-submit.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveKeys } from '../crypto/vault-crypto.js';
import { encryptToHex } from '../runtime/format-helpers.js';
import { PAGE_SIZE } from '../forget/sweep.js';
import { setRecoveryPhraseOverride } from '../config.js';
import { buildForgetDeps } from './forget-deps.js';
import { createForgetOp, recentWrites } from './forget-op.js';

const PHRASE = 'test test test test test test test test test test test junk';
// A forget also cleans the decision log: never the developer's own one.
process.env.TOTALRECLAW_STATE_DIR = mkdtempSync(join(tmpdir(), 'tr-forget-test-'));
setRecoveryPhraseOverride(PHRASE);
const keys = deriveKeys(PHRASE);
// The Smart Account of PHRASE's key: records name it, and it sends.
const OWNER = '0xa3abdc7f6334cd3ee466a115f30522377787c024';
const SCUBA = 'User wants to get a scuba diving certification';
const id = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4222-8333-444455556666`;

// The submit code waits for a receipt in real time; do not. Its limit on the
// whole wait (minutes) stays real, or it would end every wait at once.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number) =>
  realTimeout(fn, (ms ?? 0) >= 120_000 ? ms : 0)) as typeof setTimeout;

type Mode = 'ok' | 'no receipt' | 'revert' | 'quota' | 'too big' | 'send lost' | 'send refused';

function relay() {
  const rows = new Map<string, { blob: string; active: boolean }>();
  const state = { mode: 'ok' as Mode, sends: [] as string[][], pages: 0 };
  const add = (n: number, text: string) => {
    const blob = JSON.stringify({ id: id(n), text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
    rows.set(id(n), { blob: encryptToHex(blob, keys.encryptionKey), active: true });
    return id(n);
  };
  const row = (i: string) => ({ id: i, owner: OWNER, encryptedBlob: '0x' + rows.get(i)!.blob, createdAt: '1780000000', isActive: rows.get(i)!.active });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const inOp = (callData: string) => [...rows.keys()].filter((i) => callData.includes(Buffer.from(i).toString('hex')));
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const request = JSON.parse(String(init?.body ?? '{}'));
    if (String(input).includes('/v1/subgraph')) {
      const { ids, lastId, first } = request.variables;
      if (ids) return json({ data: { facts: [...rows.keys()].filter((i) => ids.includes(i)).map(row) } });
      state.pages++;
      const page = [...rows.keys()].filter((i) => rows.get(i)!.active && i > (lastId ?? '')).sort().slice(0, first);
      return json({ data: { facts: page.map(row) } });
    }
    const ok = (result: unknown) => json({ jsonrpc: '2.0', id: 1, result });
    switch (request.method) {
      case 'pimlico_getUserOperationGasPrice': return ok({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
      case 'eth_getCode': return ok('0x1234');
      case 'eth_call': return ok('0x0');
      case 'pm_sponsorUserOperation':
        if (state.mode === 'quota') return json({ error: 'quota_exceeded', error_code: 'quota_exceeded' }, 403);
        if (state.mode === 'too big' && inOp(request.params[0].callData).length > 1) {
          return json({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'reverted during simulation' } });
        }
        return ok({ callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1', paymaster: OWNER, paymasterData: '0x', paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1' });
      case 'eth_sendUserOperation': {
        const ids = inOp(request.params[0].callData);
        state.sends.push(ids);
        if (state.mode === 'send lost') return json({}, 502);
        if (state.mode === 'send refused' && ids.length > 1) {
          return json({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'rejected by the bundler' } });
        }
        if (state.mode === 'ok' || state.mode === 'too big' || state.mode === 'send refused') ids.forEach((i) => { rows.get(i)!.active = false; });
        return ok('0x' + 'cd'.repeat(32));
      }
      case 'eth_getUserOperationReceipt':
        return ok(state.mode === 'no receipt' ? null : { success: state.mode !== 'revert', receipt: { transactionHash: '0x' + 'ef'.repeat(32) } });
      default: return ok(null);
    }
  }) as typeof fetch;
  return { rows, state, add, active: (i: string) => rows.get(i)!.active };
}

const forget = (target: string) => {
  recentWrites.clear();
  const deps = buildForgetDeps({ owner: OWNER, authKeyHex: 'aa', encryptionKey: keys.encryptionKey, dedupKey: keys.dedupKey, lshHash: () => [] });
  deps.crypto.embed = async () => { throw new Error('no model'); };
  return createForgetOp()(deps, target);
};

let failed = 0;
async function test(name: string, run: () => Promise<void>) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 400) : err}`);
  }
}

await test('a vault of more than one page is read to the end', async () => {
  const r = relay();
  const n = PAGE_SIZE + 200;
  for (let i = 0; i < n; i++) r.add(i, i === 10 || i === n - 5 ? SCUBA : `Unrelated note number ${i} about topic ${i * 7}`);
  const out = await forget(id(n - 5)); // the target is on the last page
  assert.equal(out.complete, true, JSON.stringify(out));
  assert.equal(r.active(id(10)), false);
  assert.ok(r.state.pages > 1);
});

const two = (mode: Mode) => {
  const r = relay();
  const target = r.add(1, SCUBA);
  r.add(2, `${SCUBA}.`);
  r.state.mode = mode;
  return { r, target };
};

for (const mode of ['no receipt', 'send lost'] as const) {
  await test(`${mode}: could not confirm, and the target is not sent again`, async () => {
    const { r, target } = two(mode);
    const out = await forget(target);
    assert.equal(out.reason, 'write_unknown', JSON.stringify(out));
    assert.equal(r.state.sends.length, 1);
  });
}
await test('a revert is a refusal: the target is then tried alone', async () => {
  const { r, target } = two('revert');
  const out = await forget(target);
  assert.equal(out.reason, 'write_failed', JSON.stringify(out));
  assert.deepEqual(r.state.sends.map((s) => s.length), [2, 1]);
});
await test('a batch refused before the send: the target goes alone', async () => {
  const { r, target } = two('too big');
  const out = await forget(target);
  assert.equal(out.deleted, true, JSON.stringify(out));
  assert.equal(r.active(target), false);
});
await test('a send that the bundler refuses: the target goes alone', async () => {
  const { r, target } = two('send refused');
  const out = await forget(target);
  assert.equal(out.deleted, true, JSON.stringify(out));
  assert.deepEqual(r.state.sends.map((s) => s.length), [2, 1]);
});
await test('a used-up allowance is named', async () => {
  const { r, target } = two('quota');
  const out = await forget(target);
  assert.equal(out.reason, 'quota', JSON.stringify(out));
  assert.equal(r.state.sends.length, 0);
});

process.exit(failed ? 1 : 0);
