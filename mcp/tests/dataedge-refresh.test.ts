/**
 * internal#871: after a DataEdge switch a running server keeps the old
 * address and every write is rejected at the sponsor stage with
 * `data.reason == "sponsorship_call_not_allowed"`. The write path re-reads the
 * address once, applies it to the state later writes use, and retries the same
 * payloads once on the new target. These tests drive the helper index.ts
 * composes (`submitWithDataEdgeRefresh`) with the real config builders and the
 * real billing fetch against a stub `fetch`, plus a source scan that every
 * write site uses it.
 */

import { keyAuth } from './helpers/key-auth';
import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_EDGE_REFETCH_MIN_INTERVAL_MS,
  isSponsorshipCallNotAllowed,
  resetDataEdgeRefreshLimiter,
  submitWithDataEdgeRefresh,
  type RefreshLimiter,
} from '../src/subgraph/dataedge-refresh';
import {
  buildSubgraphOverrides,
  fetchChainConfigWithRetry,
  type FetchedChainConfig,
} from '../src/subgraph/chain-config';
import { getSubgraphConfig, type SubgraphStoreConfig } from '../src/subgraph/store';

const OLD = '0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca';
const NEW = '0xE7a4D2677B686e13775Ba9092631089e35F0BB91';
const RELAY = 'https://api-staging.totalreclaw.xyz';
const WALLET = '0x053851fa6014dcb3a295c772abc385231da58331';

/** viem-shaped: a wrapper error whose cause is the JSON-RPC error with `data`. */
function sponsorshipError(): Error {
  const rpc = Object.assign(new Error('UserOperation not sponsored: only execute/executeBatch calls with value 0 to the TotalReclaw DataEdge are supported (target)'), {
    code: -32001,
    data: { reason: 'sponsorship_call_not_allowed' },
  });
  return Object.assign(new Error('Failed to send user operation'), { cause: rpc });
}

interface Harness {
  state: { dataEdgeAddress?: string };
  sent: Array<{ dataEdge: string | undefined; payloads: Buffer[] }>;
  refetchCalls: number;
  logs: string[];
  limiter: RefreshLimiter;
  clock: { t: number };
}

function harness(initial = OLD): Harness {
  return {
    state: { dataEdgeAddress: initial },
    sent: [],
    refetchCalls: 0,
    logs: [],
    limiter: { lastAt: null, inflight: null },
    clock: { t: 1_000_000 },
  };
}

const savedEnv = process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
beforeEach(() => { delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS; });
afterAll(() => {
  if (savedEnv === undefined) delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
  else process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = savedEnv;
});

/**
 * One write the way index.ts does it: config from the state through the real
 * `buildSubgraphOverrides` + `getSubgraphConfig`, relay answers by the address
 * it is sent to (`acceptedEdge`).
 */
function write(
  h: Harness,
  payloads: Buffer[],
  opts: { acceptedEdge: string; refetch: () => Promise<FetchedChainConfig>; env?: string; sent?: () => boolean },
) {
  return submitWithDataEdgeRefresh<SubgraphStoreConfig, { txHash: string }>({
    state: h.state,
    buildConfig: async () =>
      getSubgraphConfig(buildSubgraphOverrides({
        relayUrl: RELAY, mnemonic: 'x', auth: keyAuth('ab'.repeat(32)), walletAddress: WALLET,
        chainId: 100, dataEdgeAddress: h.state.dataEdgeAddress, chainResolved: true,
      })),
    submit: async (config) => {
      h.sent.push({ dataEdge: config.dataEdgeAddress, payloads });
      if (config.dataEdgeAddress?.toLowerCase() !== opts.acceptedEdge.toLowerCase()) throw sponsorshipError();
      return { txHash: '0xok' };
    },
    refetch: async () => { h.refetchCalls++; return opts.refetch(); },
    envOverride: () => opts.env ?? process.env.TOTALRECLAW_DATA_EDGE_ADDRESS,
    log: (l) => h.logs.push(l),
    now: () => h.clock.t,
    limiter: h.limiter,
    sent: opts.sent ?? (() => false),
  });
}

const billing = (addr?: string, resolved = true): FetchedChainConfig =>
  ({ chainId: 100, dataEdgeAddress: addr, billingResolved: resolved });
const payload = (s: string) => Buffer.from(s);

describe('isSponsorshipCallNotAllowed', () => {
  test('matches data.reason anywhere in the cause chain, and the stable message', () => {
    expect(isSponsorshipCallNotAllowed(sponsorshipError())).toBe(true);
    expect(isSponsorshipCallNotAllowed(new Error('x sponsorship_call_not_allowed y'))).toBe(true);
    expect(isSponsorshipCallNotAllowed(new Error('UserOperation not sponsored: only execute/executeBatch calls with value 0 to the TotalReclaw DataEdge are supported (x)'))).toBe(true);
  });
  test('does not match other errors', () => {
    expect(isSponsorshipCallNotAllowed(new Error('quota_exceeded'))).toBe(false);
    expect(isSponsorshipCallNotAllowed(Object.assign(new Error('x'), { data: { reason: 'sponsorship_check_unavailable' } }))).toBe(false);
    expect(isSponsorshipCallNotAllowed(null)).toBe(false);
    expect(isSponsorshipCallNotAllowed('boom')).toBe(false);
  });
});

describe('submitWithDataEdgeRefresh', () => {
  test('changed address: re-fetch once, same payloads to the new target, state updated, one log line', async () => {
    const h = harness();
    const payloads = [payload('tombstone-1'), payload('fact-1')];
    const r = await write(h, payloads, { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(r.txHash).toBe('0xok');
    expect(h.refetchCalls).toBe(1);
    expect(h.sent.map((s) => s.dataEdge)).toEqual([OLD, NEW]);
    expect(h.sent[1].payloads).toBe(payloads); // the same buffers: same ids, same bytes
    expect(h.state.dataEdgeAddress).toBe(NEW);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain(OLD);
    expect(h.logs[0]).toContain(NEW);
  });

  test('later writes use the new address without another re-fetch', async () => {
    const h = harness();
    await write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    await write(h, [payload('b')], { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(h.refetchCalls).toBe(1);
    expect(h.sent.map((s) => s.dataEdge)).toEqual([OLD, NEW, NEW]);
  });

  test('same address: the original error, no loop, one send', async () => {
    const h = harness();
    await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(OLD) }))
      .rejects.toMatchObject({ message: 'Failed to send user operation' });
    expect(h.refetchCalls).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.logs).toHaveLength(0);
    expect(h.state.dataEdgeAddress).toBe(OLD);
  });

  test('same address in another case is the same address', async () => {
    const h = harness();
    await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(OLD.toLowerCase()) })).rejects.toThrow();
    expect(h.sent).toHaveLength(1);
  });

  test('env override: no re-fetch, the error carries the retired-DataEdge hint', async () => {
    process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = OLD;
    const h = harness();
    const err = await write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(NEW) }).catch((e) => e);
    expect(h.refetchCalls).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(err.message).toMatch(/TOTALRECLAW_DATA_EDGE_ADDRESS is set/);
    expect(err.message).toMatch(/retired DataEdge/);
    expect(err.message).not.toContain('\n');
    expect(err.cause).toBeInstanceOf(Error);
  });

  test('re-fetch failure (throws, unresolved, or no address): the original error', async () => {
    for (const refetch of [
      async () => { throw new Error('network down'); },
      async () => billing(undefined, false),
      async () => billing(undefined, true),
    ]) {
      resetDataEdgeRefreshLimiter();
      const h = harness();
      await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch })).rejects.toMatchObject({ message: 'Failed to send user operation' });
      expect(h.refetchCalls).toBe(1);
      expect(h.sent).toHaveLength(1);
      expect(h.state.dataEdgeAddress).toBe(OLD);
    }
  });

  test('a changed chain_id is not followed: original error, no retry, a log line', async () => {
    const h = harness();
    (h.state as { chainId?: number }).chainId = 100;
    await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => ({ chainId: 84532, dataEdgeAddress: NEW, billingResolved: true }) }))
      .rejects.toMatchObject({ message: 'Failed to send user operation' });
    expect(h.sent).toHaveLength(1);
    expect(h.state.dataEdgeAddress).toBe(OLD);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatch(/chain changed/);
  });

  test('the same chain_id still retries', async () => {
    const h = harness();
    (h.state as { chainId?: number }).chainId = 100;
    const r = await write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(r.txHash).toBe('0xok');
  });

  test('a retry that fails again returns its own error: at most one retry', async () => {
    const h = harness();
    // The relay now accepts a third address, so the retry on NEW is rejected too.
    await expect(write(h, [payload('a')], { acceptedEdge: '0x' + '9'.repeat(40), refetch: async () => billing(NEW) })).rejects.toMatchObject({ message: 'Failed to send user operation' });
    expect(h.sent).toHaveLength(2);
    expect(h.refetchCalls).toBe(1);
  });

  test('at most one re-fetch per 60 s per process', async () => {
    const h = harness();
    await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch: async () => billing(OLD) })).rejects.toThrow();
    h.clock.t += DATA_EDGE_REFETCH_MIN_INTERVAL_MS - 1;
    await expect(write(h, [payload('b')], { acceptedEdge: NEW, refetch: async () => billing(NEW) })).rejects.toThrow();
    expect(h.refetchCalls).toBe(1); // second write: no re-fetch, original error
    h.clock.t += 1;
    const r = await write(h, [payload('c')], { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(r.txHash).toBe('0xok');
    expect(h.refetchCalls).toBe(2);
  });

  test('concurrent writes share one re-fetch and both land on the new address', async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const refetch = async () => { await gate; return billing(NEW); };
    const a = write(h, [payload('a')], { acceptedEdge: NEW, refetch });
    const b = write(h, [payload('b')], { acceptedEdge: NEW, refetch });
    await new Promise((r) => setTimeout(r, 5));
    release();
    await expect(Promise.all([a, b])).resolves.toEqual([{ txHash: '0xok' }, { txHash: '0xok' }]);
    expect(h.refetchCalls).toBe(1);
    expect(h.logs).toHaveLength(1);
  });

  test('another error is not retried and nothing is re-fetched', async () => {
    const h = harness();
    const boom = new Error('AA25 invalid account nonce');
    await expect(submitWithDataEdgeRefresh({
      state: h.state,
      buildConfig: async () => ({ dataEdgeAddress: OLD }),
      submit: async () => { throw boom; },
      refetch: async () => { h.refetchCalls++; return billing(NEW); },
      envOverride: () => undefined,
      limiter: h.limiter,
      sent: () => false,
    })).rejects.toBe(boom);
    expect(h.refetchCalls).toBe(0);
  });

  test('batch path: tombstone + fact payloads in one call keep their order and ids on the retry', async () => {
    const h = harness();
    const batch = [payload('tombstone:old-id'), payload('fact:new-id'), payload('fact:other-id')];
    await write(h, batch, { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(h.sent[1].payloads.map(String)).toEqual(['tombstone:old-id', 'fact:new-id', 'fact:other-id']);
  });

  // The relay refuses before any send, at the sponsor. Should it ever refuse the
  // send itself, the rows are marked as sent and a second try could not be stopped.
  test('a refusal after the send: no second try, later writes get the new address', async () => {
    const h = harness();
    await expect(
      write(h, [payload('fact:new-id')], { acceptedEdge: NEW, refetch: async () => billing(NEW), sent: () => true }),
    ).rejects.toThrow('Failed to send user operation');
    expect(h.sent).toHaveLength(1);
    expect(h.state.dataEdgeAddress).toBe(NEW);
    expect(h.logs.join('\n')).toContain('DataEdge changed');
    expect(h.logs.join('\n')).not.toContain('retrying');
  });

  test('single-fact path (forget): same helper, same behaviour', async () => {
    const h = harness();
    const r = await write(h, [payload('tombstone:one')], { acceptedEdge: NEW, refetch: async () => billing(NEW) });
    expect(r.txHash).toBe('0xok');
    expect(h.sent.map((s) => s.payloads.length)).toEqual([1, 1]);
  });
});

describe('re-fetch through the real billing lookup (no cache, no retries)', () => {
  test('one GET of /v1/billing/status; its data_edge_address reaches the next write', async () => {
    const h = harness();
    const fetchImpl = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ tier: 'free', chain_id: 100, data_edge_address: NEW }),
    })) as unknown as typeof fetch;
    const refetch = () => fetchChainConfigWithRetry(
      { serverUrl: RELAY, smartAccountAddress: WALLET, auth: keyAuth('ab'.repeat(32)), fallbackChainId: 100, fetchImpl },
      { attempts: 1, timeoutMs: 8000, backoffMs: [] },
    );
    const r = await write(h, [payload('a')], { acceptedEdge: NEW, refetch });
    expect(r.txHash).toBe('0xok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String((fetchImpl as jest.Mock).mock.calls[0][0])).toContain('/v1/billing/status');
  });

  test('a failing billing call is not retried and the original error comes back', async () => {
    const h = harness();
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    const refetch = () => fetchChainConfigWithRetry(
      { serverUrl: RELAY, smartAccountAddress: WALLET, auth: keyAuth('ab'.repeat(32)), fallbackChainId: 100, fetchImpl, onBillingUnavailable: () => {} },
      { attempts: 1, timeoutMs: 8000, backoffMs: [] },
    );
    await expect(write(h, [payload('a')], { acceptedEdge: NEW, refetch })).rejects.toMatchObject({ message: 'Failed to send user operation' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('index.ts wiring (it boots a server on import, so checked as source)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  test('no write site calls the store submit functions directly', () => {
    const calls = src.match(/\bsubmitFact(Batch)?OnChain\(/g) ?? [];
    // Only the wrapper (submitBatchForState) calls them.
    expect(calls).toHaveLength(1);
    // `sent` is set right before the send, so a re-read never tries a sent write again.
    expect(src).toMatch(/beforeSend: \(\) => \{\s*sent = true;\s*beforeSend\?\.\(\);/);
    expect(src).toContain('sent: () => sent,');
  });
  test('the re-read is one billing attempt, with the env override passed through', () => {
    expect(src).toContain('const DATA_EDGE_REFRESH_RETRY = { attempts: 1');
    expect(src.match(/envOverride: \(\) => process\.env\.TOTALRECLAW_DATA_EDGE_ADDRESS/g)).toHaveLength(1);
  });
});
