/**
 * internal#573 (M6b): viem-level capture. Drive `submitFactBatchOnChain` with
 * `fetch` mocked until the first JSON-RPC body that carries `callData`
 * (`pm_getPaymasterStubData` or `eth_estimateUserOperationGas`), then scan that
 * body and check the scheme header. Everything before it (the Smart Account
 * address `eth_call`, nonce, code check, gas price) gets canned answers.
 *
 * The second part drives the same store function through the DataEdge re-read
 * (`submitWithDataEdgeRefresh`, the helper every index.ts write uses): the
 * write the relay rejected and the retry after the re-read are both captured.
 */

import { keyAuth } from './helpers/key-auth';
import { submitFactBatchOnChain, encodeRecordKeyed, type SubgraphStoreConfig } from '../src/subgraph/store';
import { submitWithDataEdgeRefresh } from '../src/subgraph/dataedge-refresh';
import type { FetchedChainConfig } from '../src/subgraph/chain-config';
import { deriveSmartAccountAddress } from '../src/smart-account-address';
import { fx, makeFixtureTagger, tombstone } from './helpers/keyed-fixture';

const AUTH = 'cd'.repeat(32);
/** The account that sends: a record must name it. Derived from the test phrase, without a request. */
let SA = '';
beforeAll(async () => { SA = await deriveSmartAccountAddress(fx.meta.mnemonic); });
const ADDR_WORD = '0x' + '00'.repeat(12) + '11'.repeat(20);
const OLD_EDGE = '0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca';
const NEW_EDGE = '0xE7a4D2677B686e13775Ba9092631089e35F0BB91';

// viem lowercases header names, so captured headers are keyed lowercase.
interface Req { url: string; headers: Record<string, string>; body: { method?: string; params?: unknown[]; id?: number } }
const seen: Req[] = [];
const realFetch = globalThis.fetch;

class Stop extends Error {}

function config(): SubgraphStoreConfig {
  return {
    relayUrl: 'https://relay.test', mnemonic: fx.meta.mnemonic, cachePath: '/nonexistent', chainId: 100,
    dataEdgeAddress: OLD_EDGE,
    entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    auth: keyAuth(AUTH), walletAddress: SA,
  };
}

function rpcAnswer(method: string): unknown {
  switch (method) {
    case 'eth_chainId': return '0x64';
    case 'eth_call': return ADDR_WORD;
    case 'eth_getCode': return '0x';
    case 'eth_getTransactionCount': return '0x0';
    case 'pimlico_getUserOperationGasPrice':
      return { slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' }, standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' }, fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } };
    default: return '0x0';
  }
}

/** What the mocked relay answers a JSON-RPC body that carries `callData`. */
type CallDataAnswer = (req: Req) => Response;
/** A JSON-RPC error body; the transport throws it as an error whose `data` is kept. */
function rpcError(req: Req, error: { code: number; message: string; data: { reason: string } }): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.body.id, error }), { status: 200, headers: { 'content-type': 'application/json' } });
}
/** Stop at the first body that carries the payload: it is in `seen`. */
const stopAtCallData: CallDataAnswer = () => { throw new Stop('captured'); };
/** The relay's sponsor policy rejects a call to a retired DataEdge (internal#871). */
const sponsorshipRejected: CallDataAnswer = (req) => rpcError(req, {
  code: -32001,
  message: 'UserOperation not sponsored: only execute/executeBatch calls with value 0 to the TotalReclaw DataEdge',
  data: { reason: 'sponsorship_call_not_allowed' },
});
/** Ends a send at its first payload body with an error the transport does not retry. */
const captured: CallDataAnswer = (req) => rpcError(req, { code: -32000, message: 'captured by the test', data: { reason: 'captured_by_test' } });
/** The `data.reason` of the JSON-RPC error an error chain ends in, if there is one. */
function reasonOf(err: unknown): string | undefined {
  let cur = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const rec = cur as { data?: { reason?: unknown }; cause?: unknown };
    const reason = rec.data?.reason;
    if (typeof reason === 'string') return reason;
    cur = rec.cause;
  }
  return undefined;
}

function installFetch(answerCallData: CallDataAnswer = stopAtCallData) {
  seen.length = 0;
  globalThis.fetch = (async (url: unknown, init: { body?: string; headers?: Record<string, string> }) => {
    const body = JSON.parse(init?.body ?? '{}');
    const calls = Array.isArray(body) ? body : [body];
    const req: Req = { url: String(url), headers: { ...(init?.headers ?? {}) }, body: calls[0] };
    seen.push(req);
    if (JSON.stringify(body).includes('callData')) return answerCallData(req);
    const out = calls.map((c) => ({ jsonrpc: '2.0', id: c.id, result: rpcAnswer(c.method) }));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

beforeEach(() => installFetch());
afterEach(() => { globalThis.fetch = realFetch; });

const withCallData = () => seen.filter((r) => JSON.stringify(r.body).includes('callData'));
const bundlerRequests = () => seen.filter((r) => r.url.endsWith('/v1/bundler'));

describe('first UserOp body (callData) on the bundler transport', () => {
  test('carries the scheme header and no unkeyed value', async () => {
    const tagger = makeFixtureTagger();
    const payloads = [
      encodeRecordKeyed({
        id: 'f-1', timestamp: '2026-11-25T12:00:00.000Z', owner: SA, encryptedBlob: '00ff11ee',
        blindIndices: tagger.factTags('prefers dark mode', fx.lsh.embedding, ['Acme']), decayScore: 1, source: 's',
        contentFp: tagger.contentFp('prefers dark mode'), agentId: 'a',
      }),
      tombstone('f-0', SA),
    ];
    await submitFactBatchOnChain(payloads, config()).catch(() => {});
    const first = seen.find((r) => JSON.stringify(r.body).includes('callData'));
    expect(first).toBeDefined();
    expect(first!.url.endsWith('/v1/bundler')).toBe(true);
    expect(first!.headers['x-totalreclaw-index-scheme']).toBe('1');
    // every request that reached the relay bundler carries it
    for (const r of seen.filter((x) => x.url.endsWith('/v1/bundler'))) {
      expect(r.headers['x-totalreclaw-index-scheme']).toBe('1');
    }
    // the inner payload is in the calldata: scan hex for every legacy value
    const text = JSON.stringify(first!.body).toLowerCase();
    const legacy = [...fx.legacy_sha256.tokens, ...fx.legacy_sha256.stems, ...fx.legacy_sha256.entities, ...fx.legacy_sha256.lsh, fx.legacy_sha256.marker] as string[];
    for (const h of legacy) {
      expect(text.includes(h)).toBe(false);
      expect(text.includes(Buffer.from(h, 'ascii').toString('hex'))).toBe(false);
    }
    // positive control: a keyed tag IS visible in the calldata hex (so the scan can see inside it)
    const keyedTag = tagger.factTags('prefers dark mode', fx.lsh.embedding, ['Acme'])[0];
    expect(text.includes(Buffer.from(keyedTag, 'ascii').toString('hex'))).toBe(true);
  });
});

describe('the write the relay rejects and the retry after a DataEdge re-read (internal#871)', () => {
  /** One write the way index.ts sends it (`submitBatchForState`): real config, real store function. */
  function write(payloads: Buffer[], refetch: () => Promise<FetchedChainConfig>) {
    const state = { dataEdgeAddress: OLD_EDGE, chainId: 100 };
    const run = submitWithDataEdgeRefresh({
      state,
      buildConfig: async () => ({ ...config(), dataEdgeAddress: state.dataEdgeAddress }),
      submit: (c) => submitFactBatchOnChain(payloads, c),
      refetch,
      envOverride: () => undefined,
      sent: () => false,
      limiter: { lastAt: null, inflight: null },
    });
    return { state, run };
  }
  /** A keyed fact and a scheme-1 tombstone, so the batch (executeBatch) path runs. */
  function payloads(): [Buffer, Buffer] {
    const tagger = makeFixtureTagger();
    return [
      tombstone('f-0', SA),
      encodeRecordKeyed({
        id: 'f-1', timestamp: '2026-11-25T12:00:00.000Z', owner: SA, encryptedBlob: '00ff11ee',
        blindIndices: tagger.factTags('prefers dark mode', fx.lsh.embedding, ['Acme']), decayScore: 1, source: 's',
        contentFp: tagger.contentFp('prefers dark mode'), agentId: 'a',
      }),
    ];
  }
  /** An address as the ABI encoder writes it: 64 lowercase hex chars, left-padded. */
  const padded = (address: string) => address.toLowerCase().replace(/^0x/, '').padStart(64, '0');

  test('the retry goes to the new DataEdge with the same payloads and X-TotalReclaw-Index-Scheme: 1', async () => {
    let rejected = true;
    installFetch((req) => (rejected ? sponsorshipRejected(req) : captured(req)));
    const p = payloads();
    const { state, run } = write(p, async () => {
      rejected = false; // from here on the relay ends every send at its first payload body
      return { chainId: 100, dataEdgeAddress: NEW_EDGE, billingResolved: true };
    });
    const outcome = await run.then(() => 'resolved', (e: unknown) => e);
    // The retry was sent: the write ended at the capture, not at the rejection.
    expect(reasonOf(outcome)).toBe('captured_by_test');
    expect(state.dataEdgeAddress).toBe(NEW_EDGE);
    // the rejected send, then the retry: nothing else reached the bundler with a payload
    const bodies = withCallData();
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[0].body).toLowerCase()).toContain(padded(OLD_EDGE));
    expect(JSON.stringify(bodies[1].body).toLowerCase()).toContain(padded(NEW_EDGE));
    for (const b of bodies) {
      const text = JSON.stringify(b.body).toLowerCase();
      expect(text).toContain(p[1].toString('hex')); // the same keyed fact bytes (field 14 = 1 included)
      expect(text).toContain(p[0].toString('hex')); // and the same scheme-1 tombstone
    }
    // every request of both sends to the relay bundler carries the scheme header (at least the two payload bodies)
    expect(bundlerRequests().length).toBeGreaterThanOrEqual(2);
    for (const r of bundlerRequests()) expect(r.headers['x-totalreclaw-index-scheme']).toBe('1');
  });

  test('a changed chain_id is not followed (#903): no retry, one send, the state is unchanged', async () => {
    installFetch(sponsorshipRejected);
    const { state, run } = write(payloads(), async () => ({ chainId: 84532, dataEdgeAddress: NEW_EDGE, billingResolved: true }));
    const outcome = await run.then(() => 'resolved', (e: unknown) => e);
    expect(reasonOf(outcome)).toBe('sponsorship_call_not_allowed'); // the original error comes back
    expect(state.dataEdgeAddress).toBe(OLD_EDGE);
    expect(withCallData()).toHaveLength(1);
    for (const r of bundlerRequests()) expect(r.headers['x-totalreclaw-index-scheme']).toBe('1');
  });
});
