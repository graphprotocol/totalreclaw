/**
 * dataedge-retry.test.ts — internal#871.
 *
 * After a DataEdge switch the plugin keeps the old address until its 2-hour
 * billing cache expires. The relay rejects such a write at the sponsor stage
 * (JSON-RPC error, `data.reason == "sponsorship_call_not_allowed"`), before
 * anything is sent. The submit path then re-reads the address once and, when
 * it changed, rebuilds the SAME write (same payloads, same fact ids) against
 * the new target and retries once.
 *
 * Drives the REAL submitFactOnChain / submitFactBatchOnChain against a fetch
 * mock of the relay (bundler JSON-RPC + /v1/billing/status).
 *
 * Run with: npx tsx subgraph/dataedge-retry.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The billing cache path is captured at import time: point CONFIG at a temp
// dir first. (CONFIG, not env vars: this file mocks the network, and the
// scanner flags env reads next to network code.)
const { CONFIG } = await import('../config.js');
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-dataedge-retry-'));
CONFIG.billingCachePath = path.join(tmpHome, 'billing-cache.json');
let envOverride = '';
Object.defineProperty(CONFIG, 'dataEdgeAddress', { get: () => envOverride, configurable: true });

const {
  __resetDeployedAccountsForTests,
  __resetRpcProbeCountForTests,
  __resetDataEdgeRefetchForTests,
  __setWasmForTests,
  __clearWasmForTests,
  submitFactOnChain,
  submitFactBatchOnChain,
} = await import('./subgraph-store.js');
const { BILLING_CACHE_PATH, writeBillingCache, readBillingCache } = await import('../billing/billing-cache.js');
const { getDataEdgeAddressOverride, __resetDataEdgeAddressOverrideForTests } = await import('../config.js');
const core = await import('@totalreclaw/core');

const OLD_EDGE = '0xE7a4D2677B686e13775Ba9092631089e35F0BB91';
const NEW_EDGE = '0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6';
const OLD_BYTES = OLD_EDGE.slice(2).toLowerCase();
const NEW_BYTES = NEW_EDGE.slice(2).toLowerCase();

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.error(`not ok ${n} - ${name}`);
    failed++;
    process.exitCode = 1;
  }
}

interface Ctl {
  /** Sponsor attempts: the callData and whether it was accepted. */
  sponsorCalls: string[];
  billingFetches: number;
  /** Address the relay's billing endpoint reports (null: the fetch fails). */
  billingAddress: string | null;
  billingChainId: number;
  /** Targets (lowercase, no 0x) the sponsor stage still accepts. */
  sponsored: Set<string>;
  sentCallData: string[];
  restore: () => void;
}

function installRelay(sponsored: string[], billingAddress: string | null): Ctl {
  const ctl: Ctl = {
    sponsorCalls: [],
    billingFetches: 0,
    billingAddress,
    billingChainId: 100,
    sponsored: new Set(sponsored.map((a) => a.toLowerCase())),
    sentCallData: [],
    restore: () => {},
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v1/billing/status')) {
      ctl.billingFetches++;
      if (ctl.billingAddress === null) return new Response('down', { status: 503 });
      return new Response(
        JSON.stringify({ tier: 'free', free_writes_used: 1, free_writes_limit: 100, chain_id: ctl.billingChainId, data_edge_address: ctl.billingAddress }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    const reply = (result: unknown, error?: unknown) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result, error }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    switch (parsed.method) {
      case 'eth_getCode':
        return reply('0x1234');
      case 'pimlico_getUserOperationGasPrice':
        return reply({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
      case 'eth_call':
        return reply('0x0');
      case 'eth_estimateUserOperationGas':
        return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
      case 'pm_sponsorUserOperation': {
        const cd = String(parsed.params[0].callData).toLowerCase();
        ctl.sponsorCalls.push(cd);
        const ok = [...ctl.sponsored].some((t) => cd.includes(t));
        if (!ok) {
          return reply(undefined, { code: -32000, message: 'call target not sponsored', data: { reason: 'sponsorship_call_not_allowed' } });
        }
        return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000', paymaster: '0x' + 'f'.repeat(40), paymasterData: '0x' });
      }
      case 'eth_sendUserOperation':
        ctl.sentCallData.push(String(parsed.params[0].callData).toLowerCase());
        return reply('0x' + 'e'.repeat(64));
      case 'eth_getUserOperationReceipt':
        return reply({ success: true, receipt: { transactionHash: '0xabc' } });
      default:
        return reply(null);
    }
  }) as typeof fetch;
  ctl.restore = () => {
    globalThis.fetch = original;
  };
  return ctl;
}

/** A record as the real ones: the owner (field 3), then the given bytes. */
const record = (body: Buffer, owner = '0xaaaa' + 'a'.repeat(36)) => Buffer.concat([Buffer.from([0x1a, owner.length]), Buffer.from(owner), body]);

function makeMockWasm() {
  return {
    deriveEoa: () => ({ private_key: '0x' + 'a'.repeat(64), address: '0xbbbb' + 'b'.repeat(36) }),
    smartAccountAddress: () => '0xaaaa' + 'a'.repeat(36),
    encodeSingleCall: (p: Uint8Array) => core.encodeSingleCall(p),
    encodeSingleCallTo: (p: Uint8Array, addr: string) => core.encodeSingleCallTo(p, addr),
    encodeBatchCall: (j: string) => core.encodeBatchCall(j),
    encodeBatchCallTo: (j: string, addr: string) => core.encodeBatchCallTo(j, addr),
    getEntryPointAddress: () => '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    getDataEdgeAddress: () => core.getDataEdgeAddress(),
    getSimpleAccountFactory: () => '0x9406Cc6185a346906296840746125A0E4493a848',
    hashUserOp: () => '0x' + 'c'.repeat(64),
    signUserOp: () => 'd'.repeat(128),
  };
}

const baseConfig = {
  relayUrl: 'http://dummy-relay',
  mnemonic: 'test test test test test test test test test test test junk',
  walletAddress: '0xaaaa' + 'a'.repeat(36),
  chainId: 100,
  entryPointAddress: '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
  cachePath: '',
  authKeyHex: 'ab'.repeat(32),
  dataEdgeAddress: OLD_EDGE,
};

function seedStaleCache(): void {
  writeBillingCache({ tier: 'free', free_writes_used: 0, free_writes_limit: 100, chain_id: 100, data_edge_address: OLD_EDGE, checked_at: Date.now() });
}

async function scenario(
  name: string,
  opts: { sponsored: string[]; billing: string | null; envOverride?: string; batch?: boolean; reset?: boolean },
  body: (ctl: Ctl, run: () => Promise<{ ok: boolean; error?: string }>) => Promise<void>,
): Promise<void> {
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  if (opts.reset !== false) __resetDataEdgeRefetchForTests();
  __resetDataEdgeAddressOverrideForTests();
  seedStaleCache();
  envOverride = opts.envOverride ?? '';
  const ctl = installRelay(opts.sponsored, opts.billing);
  __setWasmForTests(makeMockWasm());
  try {
    console.log(`# ${name}`);
    await body(ctl, async () => {
      try {
        if (opts.batch) {
          const r = await submitFactBatchOnChain([record(Buffer.from([1])), record(Buffer.from([2]))], baseConfig);
          return { ok: r.success };
        }
        const r = await submitFactOnChain(record(Buffer.from([1, 2, 3])), baseConfig);
        return { ok: r.success };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  } finally {
    ctl.restore();
    __clearWasmForTests();
    envOverride = '';
  }
}

// --- changed address: single write is rebuilt against the new target ---------
await scenario('single write, address changed', { sponsored: [NEW_BYTES], billing: NEW_EDGE }, async (ctl, run) => {
  const r = await run();
  check(r.ok === true, 'single: the write succeeds after the re-fetch');
  check(ctl.billingFetches === 1, 'single: exactly one billing re-fetch');
  check(ctl.sponsorCalls.length === 2, 'single: sponsor stage called twice (rejected, then accepted)');
  check(ctl.sponsorCalls[0].includes(OLD_BYTES) && !ctl.sponsorCalls[0].includes(NEW_BYTES), 'single: first attempt targeted the old DataEdge');
  check(ctl.sponsorCalls[1].includes(NEW_BYTES) && !ctl.sponsorCalls[1].includes(OLD_BYTES), 'single: retry targeted the new DataEdge');
  check(ctl.sentCallData.length === 1 && ctl.sentCallData[0].includes(NEW_BYTES), 'single: exactly one UserOp was sent, to the new DataEdge');
  // Same payload: calldata differs only in the target address.
  check(ctl.sponsorCalls[0].split(OLD_BYTES).join('') === ctl.sponsorCalls[1].split(NEW_BYTES).join(''), 'single: the retried write has the same payload (calldata equal but for the target)');
  check(getDataEdgeAddressOverride() === NEW_EDGE, 'single: the new address is applied to the runtime override');
  check(readBillingCache()?.data_edge_address === NEW_EDGE, 'single: the billing cache holds the new address');
});

// --- changed address: batch -------------------------------------------------
await scenario('batch write, address changed', { sponsored: [NEW_BYTES], billing: NEW_EDGE, batch: true }, async (ctl, run) => {
  const r = await run();
  check(r.ok === true, 'batch: the write succeeds after the re-fetch');
  check(ctl.billingFetches === 1, 'batch: exactly one billing re-fetch');
  check(ctl.sponsorCalls.length === 2, 'batch: sponsor stage called twice');
  check(ctl.sponsorCalls[1].includes(NEW_BYTES) && ctl.sentCallData.length === 1 && ctl.sentCallData[0].includes(NEW_BYTES), 'batch: the single UserOp went to the new DataEdge');
  check(ctl.sponsorCalls[0].split(OLD_BYTES).join('') === ctl.sponsorCalls[1].split(NEW_BYTES).join(''), 'batch: same payloads in the retried write');
});

// --- same address -----------------------------------------------------------
await scenario('single write, relay still reports the same address', { sponsored: [], billing: OLD_EDGE }, async (ctl, run) => {
  const r = await run();
  check(r.ok === false && /RPC pm_sponsorUserOperation/.test(r.error ?? ''), 'same address: the original RPC error is surfaced');
  check(ctl.billingFetches === 1, 'same address: one re-fetch');
  check(ctl.sponsorCalls.length === 1 && ctl.sentCallData.length === 0, 'same address: no retry, nothing sent');
});

// --- failed re-fetch --------------------------------------------------------
await scenario('single write, billing re-fetch fails', { sponsored: [NEW_BYTES], billing: null }, async (ctl, run) => {
  const r = await run();
  check(r.ok === false && /RPC pm_sponsorUserOperation/.test(r.error ?? ''), 'failed re-fetch: the original error is surfaced');
  check(ctl.billingFetches === 1 && ctl.sponsorCalls.length === 1 && ctl.sentCallData.length === 0, 'failed re-fetch: one attempt, no retry, nothing sent');
});

// --- env override -----------------------------------------------------------
await scenario('env override set', { sponsored: [NEW_BYTES], billing: NEW_EDGE, envOverride: OLD_EDGE }, async (ctl, run) => {
  const r = await run();
  check(r.ok === false && /RPC pm_sponsorUserOperation/.test(r.error ?? ''), 'env override: the error is surfaced');
  check(/TOTALRECLAW_DATA_EDGE_ADDRESS/.test(r.error ?? '') && /retired/i.test(r.error ?? ''), 'env override: the error hints that the override may name a retired DataEdge');
  check(ctl.billingFetches === 0, 'env override: no billing re-fetch');
  check(ctl.sponsorCalls.length === 1 && ctl.sentCallData.length === 0, 'env override: no retry');
});

// --- chain id changed: not a DataEdge switch -> no retry --------------------
{
  __resetDeployedAccountsForTests();
  __resetDataEdgeRefetchForTests();
  __resetDataEdgeAddressOverrideForTests();
  seedStaleCache();
  const ctl = installRelay([NEW_BYTES], NEW_EDGE);
  ctl.billingChainId = 84532;
  __setWasmForTests(makeMockWasm());
  try {
    console.log('# re-fetched billing changed chain_id');
    let msg = '';
    try {
      await submitFactOnChain(record(Buffer.from([1, 2, 3])), baseConfig);
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    check(/RPC pm_sponsorUserOperation/.test(msg), 'chain change: the original error is surfaced');
    check(ctl.billingFetches === 1 && ctl.sponsorCalls.length === 1 && ctl.sentCallData.length === 0, 'chain change: one re-fetch, no retry, nothing sent');
  } finally {
    ctl.restore();
    __clearWasmForTests();
  }
}

// --- other errors are not retried -------------------------------------------
{
  __resetDeployedAccountsForTests();
  __resetDataEdgeRefetchForTests();
  const ctl = installRelay([OLD_BYTES], NEW_EDGE);
  __setWasmForTests(makeMockWasm());
  const orig = globalThis.fetch;
  // A rejection WITHOUT the reason must not trigger a re-fetch.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    if (parsed.method === 'pm_sponsorUserOperation') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'quota exceeded', data: { reason: 'quota_exceeded' } } }), { status: 200 });
    }
    return orig(input, init);
  }) as typeof fetch;
  try {
    console.log('# unrelated sponsor rejection');
    let msg = '';
    try {
      await submitFactOnChain(record(Buffer.from([9])), baseConfig);
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    check(/quota exceeded/.test(msg) && ctl.billingFetches === 0, 'a rejection with another reason is not retried and does not re-fetch');
  } finally {
    globalThis.fetch = orig;
    ctl.restore();
    __clearWasmForTests();
  }
}

// --- rate limit: one re-fetch per 60 s per process --------------------------
await scenario('second rejected write within 60 s', { sponsored: [], billing: NEW_EDGE }, async (ctl, run) => {
  const first = await run();
  check(first.ok === false && ctl.billingFetches === 1, 'rate limit: first rejected write re-fetches (relay says new address, but nothing is sponsored)');
  const second = await run();
  check(second.ok === false && /RPC pm_sponsorUserOperation/.test(second.error ?? ''), 'rate limit: second write gets the original error');
  check(ctl.billingFetches === 1, 'rate limit: no second re-fetch within 60 s');
});

// --- one re-fetch per write call --------------------------------------------
await scenario('retry rejected again', { sponsored: [], billing: NEW_EDGE }, async (ctl, run) => {
  const r = await run();
  check(r.ok === false, 'once per call: still rejected after the retry -> error');
  check(ctl.billingFetches === 1 && ctl.sponsorCalls.length === 2, 'once per call: one re-fetch, one retry, no loop');
});

fs.rmSync(tmpHome, { recursive: true, force: true });
console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
