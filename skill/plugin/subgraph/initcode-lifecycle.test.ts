// scanner-sim: allow
/**
 * Tests for the initCode lifecycle (AA10 "sender already constructed" fix).
 *
 * Root cause this test locks in: after the first successful on-chain
 * submission deploys the counterfactual Smart Account via initCode, every
 * subsequent submission for the SAME sender MUST omit `factory` /
 * `factoryData`. If initCode is present on a UserOp whose sender is
 * already constructed, the EntryPoint rejects with AA10.
 *
 * The previous implementation cached "deployed" in a module-level Set.
 * That cache was the only thing preventing AA10 across submissions within
 * a session, and it was fragile:
 *   - A process restart emptied the cache → the next submission relied on
 *     a single eth_getCode that could return stale `0x` from a lagging
 *     RPC node → initCode was re-added → AA10.
 *   - A receipt poll that timed out (success undetected) left the cache
 *     empty → same staleness path.
 *
 * The fix: `getInitCode` re-checks `eth_getCode` on EVERY call — no
 * session cache. This test exercises the resulting contract by mocking
 * the RPC layer (`rpcRequest` via the relay module's fetch site) and
 * driving the real `getInitCode` through both states (undeployed →
 * deployed).
 *
 * The test also asserts the cache reset helper is a no-op-safe seam and
 * that repeated calls all hit the RPC layer (proving no caching).
 *
 * Run with: npx tsx initcode-lifecycle.test.ts
 */

import assert from 'node:assert/strict';
import {
  __resetDeployedAccountsForTests,
  __getInitCodeForTests,
  __getRpcProbeCountForTests,
  __resetRpcProbeCountForTests,
  __setWasmForTests,
  __clearWasmForTests,
} from './subgraph-store.js';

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

// ---------------------------------------------------------------------------
// RPC probe instrumentation
// ---------------------------------------------------------------------------
//
// The production `getInitCode` calls `rpcRequest({ method: 'eth_getCode', ... })`
// on every invocation. To observe (and control) those calls without pulling
// in the live network, we monkey-patch global fetch. The probe counter is
// exported test-only from subgraph-store.ts so we can assert how many RPC
// reads happened across a sequence of getInitCode calls.
//
// `rpcRequest` POSTs a JSON-RPC envelope and reads `res.json()`. We decode
// the request body to find the method + params, then return the canned
// `eth_getCode` result the caller configured.

interface FetchController {
  codeResponses: string[];   // queued eth_getCode results (consumed in order)
  requests: Array<{ method: string; params: unknown[] }>;
  // Extended for Scenario 5: map of method → queued responses
  responseQueue: Map<string, Array<{ result?: any; error?: { message: string } }>>;
}

let controller: FetchController | null = null;

function installFetchMock(): FetchController {
  const ctl: FetchController = { codeResponses: [], requests: [], responseQueue: new Map() };
  controller = ctl;
  const original = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const bodyStr = typeof init?.body === 'string' ? init.body : '';
    let parsed: any = {};
    try { parsed = JSON.parse(bodyStr); } catch { /* not JSON-RPC */ }
    if (parsed.method) {
      ctl.requests.push({ method: parsed.method, params: parsed.params ?? [] });
    }
    // Look for an eth_getCode call and drain the next queued response (legacy path for Scenarios 1-4).
    if (parsed.method === 'eth_getCode') {
      // Check responseQueue first (Scenario 5), fall back to codeResponses (Scenarios 1-4)
      const methodQueue = ctl.responseQueue.get('eth_getCode');
      if (methodQueue && methodQueue.length > 0) {
        const response = methodQueue.shift()!;
        const responseBody = JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: response.result, error: response.error });
        return new Response(responseBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }) as any;
      }
      const code = ctl.codeResponses.shift() ?? '0x';
      const responseBody = JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: code });
      return new Response(responseBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }) as any;
    }
    // Check responseQueue for other methods (Scenario 5)
    if (parsed.method && ctl.responseQueue.has(parsed.method)) {
      const methodQueue = ctl.responseQueue.get(parsed.method)!;
      if (methodQueue.length > 0) {
        const response = methodQueue.shift()!;
        const responseBody = JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: response.result, error: response.error });
        return new Response(responseBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }) as any;
      }
    }
    // Default: empty success envelope for any other method.
    const responseBody = JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: null });
    return new Response(responseBody, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }) as any;
  }) as typeof globalThis.fetch;

  // Attach a restore for teardown.
  (ctl as any)._restore = () => { globalThis.fetch = original; };
  return ctl;
}

function restoreFetch(ctl: FetchController): void {
  (ctl as any)._restore?.();
  controller = null;
}

// ---------------------------------------------------------------------------
// Scenario 1: undeployed → deployed transition omits initCode on the 2nd call
// ---------------------------------------------------------------------------
//
// First call  : eth_getCode → '0x'      → factory + factoryData returned.
// Second call : eth_getCode → '0x1234'  → factory + factoryData are NULL.
// This is the exact AA10 regression: if the second call still returned
// initCode, the entrypoint would reject with "sender already constructed".

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  // Queue two eth_getCode responses: first undeployed, second deployed.
  ctl.codeResponses.push('0x');            // 1st call: SA not yet on-chain
  ctl.codeResponses.push('0x1234abcd');    // 2nd call: SA constructed

  const sender = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const eoa    = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const rpcUrl = 'http://localhost:0/rpc';

  const first = await __getInitCodeForTests(sender, eoa, rpcUrl);
  check(
    first.factory !== null && first.factoryData !== null,
    '1st call (undeployed): returns factory + factoryData (initCode present)',
  );
  check(
    typeof first.factory === 'string' && first.factory.startsWith('0x'),
    '1st call: factory is a hex string',
  );
  check(
    typeof first.factoryData === 'string' && first.factoryData.startsWith('0x'),
    '1st call: factoryData is a hex string',
  );

  const second = await __getInitCodeForTests(sender, eoa, rpcUrl);
  check(
    second.factory === null && second.factoryData === null,
    '2nd call (deployed): returns null factory + factoryData (no initCode → no AA10)',
  );

  restoreFetch(ctl);
}

// ---------------------------------------------------------------------------
// Scenario 2: getInitCode re-checks eth_getCode on EVERY call (no caching)
// ---------------------------------------------------------------------------
//
// The session-cache optimization used to skip the RPC after a "deployed"
// result. That meant a process restart (empty cache) fell back to a single
// stale eth_getCode. After the fix, every call MUST hit eth_getCode — we
// assert this via the RPC probe counter.

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  // All deployed.
  ctl.codeResponses.push('0xdeadbeef', '0xdeadbeef', '0xdeadbeef');

  const sender = '0xcccccccccccccccccccccccccccccccccccccccc';
  const eoa    = '0xdddddddddddddddddddddddddddddddddddddddd';
  const rpcUrl = 'http://localhost:0/rpc';

  const probesBefore = __getRpcProbeCountForTests();
  check(probesBefore === 0, `probe counter starts at 0 (got ${probesBefore})`);

  await __getInitCodeForTests(sender, eoa, rpcUrl);
  await __getInitCodeForTests(sender, eoa, rpcUrl);
  await __getInitCodeForTests(sender, eoa, rpcUrl);

  const probesAfter = __getRpcProbeCountForTests();
  check(
    probesAfter === 3,
    `3 getInitCode calls → 3 eth_getCode RPC reads (no caching) (got ${probesAfter})`,
  );

  restoreFetch(ctl);
}

// ---------------------------------------------------------------------------
// Scenario 3: a stale-then-fresh sequence converges to "no initCode"
// ---------------------------------------------------------------------------
//
// Mirrors the field failure mode: receipt poll times out on the deploying
// UserOp, so the cache never gets marked. The next submission calls
// eth_getCode, which on a lagging node may STILL return '0x' once, then
// '0x<code>' once the node catches up. With the cache removed, the
// per-submission re-check self-heals as soon as the node reflects the
// deployment. This test asserts the second call returns no initCode even
// when the first call (post-deployment) saw stale empty code.

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  ctl.codeResponses.push('0x');          // stale: node hasn't seen the deploy tx
  ctl.codeResponses.push('0xcafe');      // fresh: node caught up

  const sender = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const eoa    = '0xffffffffffffffffffffffffffffffffffffffff';
  const rpcUrl = 'http://localhost:0/rpc';

  const stale = await __getInitCodeForTests(sender, eoa, rpcUrl);
  // Stale read legitimately returns initCode (the plugin can't know better).
  check(
    stale.factory !== null,
    'stale eth_getCode=0x still returns initCode (plugin cannot detect staleness)',
  );

  const fresh = await __getInitCodeForTests(sender, eoa, rpcUrl);
  check(
    fresh.factory === null && fresh.factoryData === null,
    'fresh eth_getCode=0xcafe → no initCode (self-heals once node catches up)',
  );

  restoreFetch(ctl);
}

// ---------------------------------------------------------------------------
// Scenario 4: factory address is the canonical SimpleAccountFactory
// ---------------------------------------------------------------------------
//
// When initCode IS returned, the factory field must be the address the
// EntryPoint expects (from @totalreclaw/core getSimpleAccountFactory).
// We assert it is a 20-byte hex address — not the EOA, not the sender.

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  ctl.codeResponses.push('0x');

  const sender = '0x1111111111111111111111111111111111111111';
  const eoa    = '0x2222222222222222222222222222222222222222';
  const rpcUrl = 'http://localhost:0/rpc';

  const { factory, factoryData } = await __getInitCodeForTests(sender, eoa, rpcUrl);

  check(factory !== null && factory!.length === 42, 'factory is a 0x + 20-byte address');
  check(
    factory!.toLowerCase() !== sender.toLowerCase() &&
      factory!.toLowerCase() !== eoa.toLowerCase(),
    'factory is neither the sender nor the EOA',
  );
  check(
    factoryData !== null && factoryData!.length > 10,
    'factoryData is non-empty calldata',
  );
  // createAccount(address,uint256) selector is 0x5fbfb9cf — first 10 chars.
  check(
    factoryData!.toLowerCase().startsWith('0x5fbfb9cf'),
    'factoryData encodes createAccount(address,uint256) selector',
  );

  restoreFetch(ctl);
}

// ---------------------------------------------------------------------------
// Scenario 5: AA10 'sender already constructed' at pm_sponsorUserOperation → retry succeeds
/** A record as the real ones: the owner (field 3), then the given bytes. */
const record = (body: Buffer, owner = '0xaaaa' + 'a'.repeat(36)) => Buffer.concat([Buffer.from([0x1a, owner.length]), Buffer.from(owner), body]);

// ---------------------------------------------------------------------------
//
// This test drives the REAL submitFactBatchOnChain through a simulated AA10
// failure at the pm_sponsorUserOperation RPC call. The root cause being fixed:
//   - eth_getCode returns stale '0x' (Smart Account already deployed but RPC hasn't caught up)
//   - getInitCode returns factory + factoryData
//   - pm_sponsorUserOperation is called WITH initCode on a deployed sender
//   - Bundler simulation rejects with AA10 "sender already constructed"
//   - Current code: NO retry (pm_sponsorUserOperation is outside the AA10 try/catch)
//   - Fixed code: wrap pm_sponsorUserOperation in retry, force-deploy sender, rebuild UserOp without initCode
//
// This test:
//   1. Mocks WASM (deriveEoa, encodeBatchCall, hashUserOp, signUserOp, getEntryPointAddress)
//   2. Mocks global fetch to record all RPC calls and return staged responses
//   3. Calls submitFactBatchOnChain with a real mnemonic
//   4. First pm_sponsorUserOperation returns AA10 error
//   5. Second pm_sponsorUserOperation succeeds (initCode omitted)
//   6. Asserts: result.success===true, exactly 2 pm_sponsorUserOperation calls, 2nd UserOp has no factory field

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();

  // Install fetch mock to record all RPC requests and return staged responses
  const ctl = installFetchMock();

  // Mock WASM module with minimal stubs
  const mockWasm = {
    deriveEoa: () => ({ private_key: '0x' + 'a'.repeat(64), address: '0xbbbb' + 'b'.repeat(36) }),
    smartAccountAddress: () => '0xaaaa' + 'a'.repeat(36),
    encodeBatchCall: () => new Uint8Array([1, 2, 3]), // dummy batch calldata
    // #460: submit path now targets the resolved DataEdge via the `*To` encoder
    // when config.dataEdgeAddress is set (it is, below). Dummy calldata — these
    // scenarios assert on retry/initCode behavior, not the target address.
    encodeBatchCallTo: () => new Uint8Array([1, 2, 3]),
    getEntryPointAddress: () => '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    hashUserOp: () => '0x' + 'c'.repeat(64),
    signUserOp: () => 'd'.repeat(128),
    getSimpleAccountFactory: () => '0x9406Cc6185a346906296840746125A0E4493a848',
    getDataEdgeAddress: () => '0x' + 'e'.repeat(40),
  };

  // Inject mock WASM
  __setWasmForTests(mockWasm);

  // Helper to stage a response for a specific RPC method
  function stageResponse(method: string, result: any, error?: { message: string }) {
    if (!ctl.responseQueue.has(method)) {
      ctl.responseQueue.set(method, []);
    }
    ctl.responseQueue.get(method)!.push({ result, error });
  }

  // First eth_getCode: stale '0x' (SA deployed but RPC hasn't caught up)
  stageResponse('eth_getCode', '0x');

  // Gas price
  stageResponse('pimlico_getUserOperationGasPrice', { fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });

  // eth_call for nonce
  stageResponse('eth_call', '0x0');

  // eth_estimateUserOperationGas (batch estimation)
  stageResponse('eth_estimateUserOperationGas', { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });

  // First pm_sponsorUserOperation: AA10 error (sender already constructed)
  stageResponse('pm_sponsorUserOperation', null, { message: 'AA10 sender already constructed' });

  // Second eth_getCode (retry path): now returns deployed code
  stageResponse('eth_getCode', '0x1234');

  // Second pm_sponsorUserOperation: success (no AA10 because initCode is omitted)
  stageResponse('pm_sponsorUserOperation', { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000', paymaster: '0x' + 'f'.repeat(40), paymasterData: '0x' });

  // eth_call for nonce (retry)
  stageResponse('eth_call', '0x0');

  // eth_sendUserOperation
  stageResponse('eth_sendUserOperation', '0x' + 'g'.repeat(64));

  // eth_getUserOperationReceipt
  stageResponse('eth_getUserOperationReceipt', { success: true, receipt: { transactionHash: '0xabc' } });

  // Import submitFactBatchOnChain and call it
  const { submitFactBatchOnChain } = await import('./subgraph-store.js');

  const config = {
    relayUrl: 'http://dummy-relay/v1',
    mnemonic: 'test test test test test test test test test test test junk',
    walletAddress: '0xaaaa' + 'a'.repeat(36),
    chainId: 100,
    entryPointAddress: '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    cachePath: '',
    dataEdgeAddress: '0x' + 'e'.repeat(40),
  };

  const payloads = [record(Buffer.from([1])), record(Buffer.from([2]))];

  try {
    const result = await submitFactBatchOnChain(payloads, config);

    // Assert success
    check(result.success === true, 'AA10 retry path: batch submission succeeds after retry');

    // Assert exactly 2 pm_sponsorUserOperation calls (first AA10, second success)
    const sponsorCalls = ctl.requests.filter(r => r.method === 'pm_sponsorUserOperation');
    check(sponsorCalls.length === 2, `AA10 retry path: 2 pm_sponsorUserOperation calls (got ${sponsorCalls.length})`);

    // Assert second pm_sponsorUserOperation UserOp has NO factory field (initCode omitted)
    if (sponsorCalls.length >= 2) {
      const secondUserOp = sponsorCalls[1].params?.[0];
      const hasFactory = secondUserOp && 'factory' in secondUserOp && secondUserOp.factory !== null;
      check(!hasFactory, 'AA10 retry path: 2nd pm_sponsorUserOperation UserOp has NO factory field');
    } else {
      check(false, 'AA10 retry path: need 2 sponsor calls to check factory field');
    }
  } catch (err: any) {
    // Current code will fail here — expected before fix
    check(false, `AA10 retry path: should succeed after retry, got error: ${err.message}`);
  } finally {
    // Cleanup
    restoreFetch(ctl);
    __clearWasmForTests();
  }
}

// ---------------------------------------------------------------------------
// Scenario 6: getInitCode — RPC error envelope is NOT "not deployed" (#402)
// ---------------------------------------------------------------------------
//
// A rate-limited public RPC can return a JSON-RPC error envelope (or a
// non-string result) for eth_getCode. The old code read `.result` as
// undefined and fell through to "account not deployed" → attached initCode to
// a possibly-deployed sender → guaranteed AA10 at the sponsor. The fix: any
// error envelope / non-string result THROWS `eth_getCode failed: ...`. Only a
// literal '0x'/'0x0' result means not-deployed.

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  // eth_getCode returns an error envelope (rate-limited public RPC).
  ctl.responseQueue.set('eth_getCode', [{ error: { message: 'rate limited' } }]);

  const sender = '0x3333333333333333333333333333333333333333';
  const eoa    = '0x4444444444444444444444444444444444444444';
  const rpcUrl = 'http://localhost:0/rpc';

  let threw = false;
  let errMsg = '';
  try {
    await __getInitCodeForTests(sender, eoa, rpcUrl);
  } catch (e: any) {
    threw = true;
    errMsg = e?.message || '';
  }
  check(threw, 'getInitCode: RPC error envelope → throws (NOT treated as undeployed)');
  check(
    /eth_getCode failed/i.test(errMsg),
    `getInitCode: thrown message says "eth_getCode failed" (got: ${errMsg})`,
  );

  restoreFetch(ctl);
}

{
  // A non-string result (no error field) also throws — never fabricate initCode.
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  ctl.responseQueue.set('eth_getCode', [{ result: null }]);

  const sender = '0x5555555555555555555555555555555555555555';
  const eoa    = '0x6666666666666666666666666666666666666666';
  const rpcUrl = 'http://localhost:0/rpc';

  let threw = false;
  try {
    await __getInitCodeForTests(sender, eoa, rpcUrl);
  } catch {
    threw = true;
  }
  check(threw, 'getInitCode: null result (no error) → throws (never fabricate initCode)');

  restoreFetch(ctl);
}

{
  // Sanity: a literal '0x' result still means "not deployed" → factory returned.
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();
  const ctl = installFetchMock();
  ctl.codeResponses.push('0x');

  const first = await __getInitCodeForTests(
    '0x7777777777777777777777777777777777777777',
    '0x8888888888888888888888888888888888888888',
    'http://localhost:0/rpc',
  );
  check(first.factory !== null, "getInitCode: literal '0x' → factory returned (not-deployed)");

  restoreFetch(ctl);
}

// ---------------------------------------------------------------------------
// Scenario 7: retry budget exhausted (2× AA25) → REJECTS, no receipt poll (#402)
// ---------------------------------------------------------------------------
//
// When every attempt in the submit retry loop fails with a retryable error
// (AA25 here), the old loop exited silently with `userOpHash` undefined, then
// ran the 120s receipt poll against undefined and surfaced a misleading
// 'On-chain batch submission failed (tx=…)'. The fix captures the last error
// and, if no userOpHash was produced, throws it after the loop — so the caller
// gets the real AA25 error immediately, with NO receipt polling.

{
  __resetDeployedAccountsForTests();
  __resetRpcProbeCountForTests();

  // Make the 15s retry sleeps + 2s receipt-poll sleeps instant so the test is
  // fast and deterministic. Restore in finally.
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any) => origSetTimeout(fn, 0)) as any;

  const ctl = installFetchMock();

  const mockWasm = {
    deriveEoa: () => ({ private_key: '0x' + 'a'.repeat(64), address: '0xbbbb' + 'b'.repeat(36) }),
    smartAccountAddress: () => '0xaaaa' + 'a'.repeat(36),
    encodeBatchCall: () => new Uint8Array([1, 2, 3]),
    encodeBatchCallTo: () => new Uint8Array([1, 2, 3]), // #460: `*To` path (dataEdgeAddress set below)
    getEntryPointAddress: () => '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    hashUserOp: () => '0x' + 'c'.repeat(64),
    signUserOp: () => 'd'.repeat(128),
    getSimpleAccountFactory: () => '0x9406Cc6185a346906296840746125A0E4493a848',
    getDataEdgeAddress: () => '0x' + 'e'.repeat(40),
  };
  __setWasmForTests(mockWasm);

  function stage(method: string, result: any, error?: { message: string }) {
    if (!ctl.responseQueue.has(method)) ctl.responseQueue.set(method, []);
    ctl.responseQueue.get(method)!.push({ result, error });
  }

  // gas price (once, before the loop)
  stage('pimlico_getUserOperationGasPrice', { fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
  // Two full attempts: deployed sender (no initCode), nonce, gas estimate, sponsor OK, send → AA25.
  for (let i = 0; i < 2; i++) {
    stage('eth_getCode', '0x1234'); // deployed → no initCode
    stage('eth_call', '0x0'); // nonce
    stage('eth_estimateUserOperationGas', { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
    stage('pm_sponsorUserOperation', { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000', paymaster: '0x' + 'f'.repeat(40), paymasterData: '0x' });
    stage('eth_sendUserOperation', null, { message: 'AA25 invalid account nonce' });
  }
  // If the (buggy) code polls for a receipt, it would drain these — the fix must NOT reach here.
  stage('eth_getUserOperationReceipt', null);

  const { submitFactBatchOnChain } = await import('./subgraph-store.js');
  const config = {
    relayUrl: 'http://dummy-relay/v1',
    mnemonic: 'test test test test test test test test test test test junk',
    walletAddress: '0xaaaa' + 'a'.repeat(36),
    chainId: 100,
    entryPointAddress: '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    cachePath: '',
    dataEdgeAddress: '0x' + 'e'.repeat(40),
  };
  const payloads = [record(Buffer.from([1])), record(Buffer.from([2]))];

  let threw = false;
  let errMsg = '';
  try {
    await submitFactBatchOnChain(payloads, config);
  } catch (e: any) {
    threw = true;
    errMsg = e?.message || '';
  } finally {
    globalThis.setTimeout = origSetTimeout;
    restoreFetch(ctl);
    __clearWasmForTests();
  }

  check(threw, 'retry exhausted (2× AA25): submitFactBatchOnChain REJECTS (does not resolve)');
  check(/AA25/i.test(errMsg), `retry exhausted: thrown error preserves AA25 message (got: ${errMsg})`);
  const sendCalls = ctl.requests.filter(r => r.method === 'eth_sendUserOperation').length;
  check(sendCalls === 2, `retry exhausted: exactly 2 eth_sendUserOperation attempts (got ${sendCalls})`);
  const receiptCalls = ctl.requests.filter(r => r.method === 'eth_getUserOperationReceipt').length;
  check(receiptCalls === 0, `retry exhausted: NO receipt polling after throw (got ${receiptCalls})`);
}

// ---------------------------------------------------------------------------
// Scenario 8: a refused large batch is checked again before its parts are sent
// ---------------------------------------------------------------------------

{
  const ctl = installFetchMock();
  const address = '0xaaaa' + 'a'.repeat(36);
  __setWasmForTests({
    deriveEoa: () => ({ private_key: '0x' + 'a'.repeat(64), address: '0xbbbb' + 'b'.repeat(36) }),
    smartAccountAddress: () => address,
    encodeBatchCall: () => new Uint8Array([1]),
    encodeBatchCallTo: () => new Uint8Array([1]),
    encodeSingleCall: () => new Uint8Array([1]),
    encodeSingleCallTo: () => new Uint8Array([1]),
    getEntryPointAddress: () => '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    hashUserOp: () => '0x' + 'c'.repeat(64),
    signUserOp: () => 'd'.repeat(128),
    getSimpleAccountFactory: () => '0x9406Cc6185a346906296840746125A0E4493a848',
    getDataEdgeAddress: () => '0x' + 'e'.repeat(40),
  });
  const stage = (method: string, result: unknown, error?: { message: string }) => {
    ctl.responseQueue.set(method, [...(ctl.responseQueue.get(method) ?? []), { result, error }]);
  };
  const gas = { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' };
  for (let i = 0; i < 4; i++) {
    stage('eth_getCode', '0x1234');
    stage('pimlico_getUserOperationGasPrice', { fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    stage('eth_call', '0x0');
    stage('eth_estimateUserOperationGas', gas);
  }
  // The batch of two is refused for its size; its halves would be accepted.
  stage('pm_sponsorUserOperation', null, { message: 'UserOperation reverted during simulation' });
  for (let i = 0; i < 3; i++) stage('pm_sponsorUserOperation', { ...gas, paymaster: '0x' + 'f'.repeat(40), paymasterData: '0x' });

  const { submitFactBatchOnChain } = await import('./subgraph-store.js');
  // Something was forgotten while the batch was refused.
  let asked = 0;
  const beforeSend = () => {
    asked++;
    throw new Error('forgotten meanwhile');
  };
  const large = { refused: false };
  try {
    await assert.rejects(submitFactBatchOnChain([record(Buffer.from([1])), record(Buffer.from([2]))], {
      relayUrl: 'http://dummy-relay/v1', mnemonic: 'test test test test test test test test test test test junk',
      walletAddress: address, chainId: 100, entryPointAddress: '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
      cachePath: '', dataEdgeAddress: '0x' + 'e'.repeat(40),
    }, { setAside: true, beforeSend, large }));
    const sends = ctl.requests.filter((r) => r.method === 'eth_sendUserOperation').length;
    check(large.refused, 'refused large batch: the large size is given up');
    check(asked > 0 && sends === 0, `refused large batch: each part is checked before it is sent (asked ${asked}, sent ${sends})`);
  } finally {
    restoreFetch(ctl);
    __clearWasmForTests();
  }
}

// ---------------------------------------------------------------------------
// Scenario 9: the bundler refuses a send: the batch error says nothing left
// ---------------------------------------------------------------------------

{
  const ctl = installFetchMock();
  const address = '0xaaaa' + 'a'.repeat(36);
  __setWasmForTests({
    deriveEoa: () => ({ private_key: '0x' + 'a'.repeat(64), address: '0xbbbb' + 'b'.repeat(36) }),
    smartAccountAddress: () => address,
    encodeBatchCall: () => new Uint8Array([1]),
    encodeBatchCallTo: () => new Uint8Array([1]),
    encodeSingleCall: () => new Uint8Array([1]),
    encodeSingleCallTo: () => new Uint8Array([1]),
    getEntryPointAddress: () => '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
    hashUserOp: () => '0x' + 'c'.repeat(64),
    signUserOp: () => 'd'.repeat(128),
    getSimpleAccountFactory: () => '0x9406Cc6185a346906296840746125A0E4493a848',
    getDataEdgeAddress: () => '0x' + 'e'.repeat(40),
  });
  const stage = (method: string, result: unknown, error?: { message: string }) => {
    ctl.responseQueue.set(method, [...(ctl.responseQueue.get(method) ?? []), { result, error }]);
  };
  const gas = { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' };
  for (let i = 0; i < 4; i++) {
    stage('eth_getCode', '0x1234');
    stage('pimlico_getUserOperationGasPrice', { fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    stage('eth_call', '0x0');
    stage('eth_estimateUserOperationGas', gas);
  }
  stage('eth_sendUserOperation', null, { message: 'paymaster rejected the operation', code: -32000 } as { message: string });
  for (let i = 0; i < 1; i++) stage('pm_sponsorUserOperation', { ...gas, paymaster: '0x' + 'f'.repeat(40), paymasterData: '0x' });

  const { submitFactBatchOnChain } = await import('./subgraph-store.js');
  try {
    const err = await submitFactBatchOnChain([record(Buffer.from([1])), record(Buffer.from([2]))], {
      relayUrl: 'http://dummy-relay/v1', mnemonic: 'test test test test test test test test test test test junk',
      walletAddress: address, chainId: 100, entryPointAddress: '0x5FF137D4b0FD9490299197e9fB6f7936EF32a416',
      cachePath: '', dataEdgeAddress: '0x' + 'e'.repeat(40),
    }, { setAside: true, beforeSend: () => {} }).then(() => null, (e: Error & { userOpNotSent?: boolean; unsure?: unknown[] }) => e);
    check(err?.userOpNotSent === true && err.unsure?.length === 0, `refused send: the error says nothing left (${err?.message})`);
  } finally {
    restoreFetch(ctl);
    __clearWasmForTests();
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`# fail: ${failed}`);
console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.log('SOME TESTS FAILED');
  process.exit(1);
}
console.log('ALL TESTS PASSED');
