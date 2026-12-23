/**
 * The two rows of a pin go out as one operation (#934): the real pin, forget,
 * core and submit code against a fake relay.
 * Run with: npx tsx memory/forget-curation-unit.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { randomUUID } from 'node:crypto';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p1080-'));
process.env.HOME = TMP; process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test'; process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(TMP, 'credentials.json');
const PHRASE = 'test test test test test test test test test test test junk'; // public test vector
fs.writeFileSync(process.env.TOTALRECLAW_CREDENTIALS_PATH, JSON.stringify({ mnemonic: PHRASE, userId: 'u' }));
const { createForgetOp, guardCuration } = await import('./forget-op.js');
const { RecentWrites } = await import('../forget/recent-writes.js');
const { buildForgetDeps, submitAsOne } = await import('./forget-deps.js');
const { SharedForgottenList } = await import('./forget-ledger.js');
const { hiddenRows } = await import('./forget-write-guard.js');
const { deriveKeys } = await import('../crypto/crypto.js');
const { encryptToHex, decryptFromHex } = await import('../runtime/format-helpers.js');
const { setRecoveryPhraseOverride } = await import('../config.js');
const { getSubgraphConfig } = await import('../subgraph/subgraph-store.js');
const { fetchFactById } = await import('../subgraph/subgraph-search.js') as any;
const { executePinOperation } = await import('./pin.js') as any;
setRecoveryPhraseOverride(PHRASE);
const keys = deriveKeys(PHRASE), OWNER = '0x' + 'a1'.repeat(20);
const realTimeout = globalThis.setTimeout; (globalThis as any).setTimeout = (f: any, ms: number, ...a: any[]) => realTimeout(f, ms >= 60_000 ? ms : Math.min(ms, 1), ...a);
const wait = (ms: number) => new Promise((r) => realTimeout(r, ms));
console.error = () => {};
const T = 'User wants to get a scuba diving certification', OTHER = 'User keeps bees behind the mill';
async function one(v2: boolean, o: { text?: string; pinOther?: boolean; id?: (i: string) => string; beforeSponsor?: 'forget'; duringReceipt?: 'forget'; receipt?: 'ok' | 'none'; send?: 'ok' | 'refuse' | 'lost'; after?: 'forget'; late?: boolean; landsAtReceipt?: boolean; split?: 'quota' | 'ok'; show?: boolean; twoProcesses?: boolean }) {
  const rows = new Map<string, { blob: string; on: boolean }>(), fresh = new Map<string, string>();
  const sg = (id: string) => (v2 ? `${OWNER}:${id}` : id);
  const mk = (id: string, text: string) => encryptToHex(JSON.stringify({ id, text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' }), keys.encryptionKey);
  const target = randomUUID() as string, other = randomUUID() as string; rows.set(target, { blob: mk(target, T), on: true }); rows.set(other, { blob: mk(other, OTHER), on: true });
  const dir = fs.mkdtempSync(path.join(TMP, 'l-')), list = new SharedForgottenList(dir, OWNER, keys.encryptionKey), pinList = o.twoProcesses ? new SharedForgottenList(dir, OWNER, keys.encryptionKey) : list;
  const cache = new RecentWrites(), pinCache = o.twoProcesses ? new RecentWrites() : cache;
  let forgetting: Promise<any> | undefined, sends = 0; const later: Array<() => void> = [];
  const forget = () => (forgetting ??= createForgetOp(undefined, cache)(buildForgetDeps({ owner: OWNER, authKeyHex: 'aa', encryptionKey: keys.encryptionKey, dedupKey: keys.dedupKey, lshHash: () => [], list } as any), target));
  const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
  let atReceipt: (() => void) | undefined, pinning = true, isPinOp = false;
  globalThis.fetch = (async (u: any, init: any) => {
    const q = JSON.parse(String(init?.body ?? '{}')), url = String(u);
    const out = ([id, r]: [string, any]) => ({ id: sg(id), owner: OWNER, encryptedBlob: '0x' + r.blob, encryptedEmbedding: null, createdAt: '1780000000', timestamp: '1780000000', isActive: r.on });
    if (url.includes('/v1/subgraph')) {
      if (q.variables.ids) return j({ data: { facts: [...rows].filter(([i]) => q.variables.ids.includes(sg(i))).map(out) } });
      return j({ data: { facts: [...rows].filter(([, r]) => r.on).map(out).sort((a, b) => (a.id < b.id ? -1 : 1)).filter((r) => !q.variables.lastId || r.id > q.variables.lastId).slice(0, q.variables.first) } });
    }
    const ok = (result: unknown) => j({ jsonrpc: '2.0', id: 1, result }), m = q.method;
    if (m === 'pimlico_getUserOperationGasPrice') return ok({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (m === 'eth_getCode') return ok('0x1234'); if (m === 'eth_call') return ok('0x0');
    if (m === 'pm_sponsorUserOperation') {
      if (pinning && o.beforeSponsor) { void forget(); await wait(60); }
      const raw = String(q.params[0].callData), hasNew = [...fresh.keys()].some((i) => raw.includes(Buffer.from(i).toString('hex'))), hasOld = [...rows.keys()].some((i) => !fresh.has(i) && raw.includes(Buffer.from(i).toString('hex')));
      if (o.split && pinning && hasNew && hasOld) return j({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'UserOperation reverted during simulation with reason: 0x' } });
      if (o.split === 'quota' && pinning && hasNew) return j({ error: 'quota_exceeded', error_code: 'quota_exceeded' }, 403);
      return ok({ callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1', paymaster: OWNER, paymasterData: '0x', paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1' });
    }
    if (m === 'eth_sendUserOperation') {
      const raw = String(q.params[0].callData), has = (i: string) => raw.includes(Buffer.from(i).toString('hex')); isPinOp = [...fresh.keys()].some(has); sends++;
      const land = () => { for (const [i, b] of fresh) if (has(i)) rows.set(i, { blob: b, on: true }); for (const [i, r] of rows) if (has(i) && !fresh.has(i)) r.on = false; };
      if (isPinOp && o.send === 'refuse') return j({ jsonrpc: '2.0', id: 1, error: { code: -32521, message: 'UserOperation reverted' } });
      if (isPinOp && o.send === 'lost') { later.push(land); throw new TypeError('fetch failed'); }
      if (isPinOp && o.landsAtReceipt) atReceipt = land; else if (isPinOp && o.receipt === 'none') later.push(land); else land();
      return ok('0x' + (isPinOp ? 'cd' : 'ab').repeat(32));
    }
    if (m === 'eth_getUserOperationReceipt') {
      const p = String(q.params[0]).startsWith('0xcd');
      if (p && o.duringReceipt && !forgetting) { void forget(); await wait(60); }
      if (p) { atReceipt?.(); atReceipt = undefined; }
      return ok(p && o.receipt === 'none' ? null : { success: true, receipt: { transactionHash: '0x' + 'ef'.repeat(32) } });
    }
    return ok(null);
  }) as any;
  const deps: any = guardCuration({ owner: OWNER, sourceAgent: 'x', fetchFactById: (i: string) => fetchFactById(OWNER, i, 'aa'), decryptBlob: (h: string) => decryptFromHex(h, keys.encryptionKey), encryptBlob: (p: string) => encryptToHex(p, keys.encryptionKey),
    submitBatch: (p: Buffer[], beforeSend?: () => void) => submitAsOne(p, { ...getSubgraphConfig(), authKeyHex: 'aa', walletAddress: OWNER } as any, beforeSend),
    generateIndices: async () => ({ blindIndices: [] }) } as any, pinCache, pinList);
  const s = deps.sending; deps.sending = (r: any[]) => { r.filter((x) => x.decayScore !== 0).forEach((x) => fresh.set(x.id, x.encryptedBlob)); s(r); };
  const victim = o.pinOther ? other : target;
  const pin = await executePinOperation((o.id ?? ((i: string) => i))(victim), 'pinned', deps, undefined, { timeoutMs: 20, intervalMs: 1 }); pinning = false;
  const pendingAfterPin = pinCache.pendingFor(OWNER).length;
  if (o.after) forget(); const f = forgetting ? await forgetting : null; if (o.late !== false) later.forEach((l) => l());
  const live = [...rows].filter(([, r]) => r.on).map(([id, r]) => ({ id: sg(id), plaintext: decryptFromHex(r.blob, keys.encryptionKey) }));
  return { pin: pin.success as boolean, complete: f?.complete as boolean | undefined, texts: live.map((r) => JSON.parse(r.plaintext).text as string).sort() };
}
let failed = 0;
const check = async (name: string, run: () => Promise<void>) => {
  try { await run(); console.log(`ok - ${name}`); } catch (err) { failed++; console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 400) : err}`); }
};
for (const v2 of [false, true]) {
  const form = v2 ? 'V2' : 'V1';
  await check(`${form} a refused second row leaves the memory`, async () => {
    const out = await one(v2, { split: 'quota' });
    assert.equal(out.pin, false);
    assert.deepEqual(out.texts, [T, OTHER].sort());
  });
  await check(`${form} after a refused pin a forget is complete`, async () => {
    const out = await one(v2, { send: 'refuse', after: 'forget' });
    assert.deepEqual([out.pin, out.complete, out.texts], [false, true, [OTHER]]);
  });
  await check(`${form} without a receipt a forget is not complete`, async () => {
    const out = await one(v2, { receipt: 'none', after: 'forget' });
    assert.equal(out.complete, false);
  });
}
process.exit(failed ? 1 : 0);
