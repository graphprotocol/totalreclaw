/**
 * internal#573: a relay that refuses this version, or one write. Every case runs
 * against a fake `fetch`.
 */

import { keyAuth } from './helpers/key-auth';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ClientTooOld, TOO_OLD, WriteRejected, relayFetch, relayTooOld, resetTooOld, withTooOldNotice,
} from '../src/subgraph/refused';
import { fetchFactForForget, lookupFactIndexScheme, searchSubgraph } from '../src/subgraph/search';
import { submitFactBatchOnChain, submitFactOnChain, type SubgraphStoreConfig } from '../src/subgraph/store';
import { getReadBlock, readBlockPayload, resetReadBlock } from '../src/subgraph/read-block';
import { forgetBusyFields } from '../src/subgraph/relay-busy';
import { batchFailure, writeFailure } from '../src/forget/write-path';
import { shortErrorMessage } from '../src/tools/write-errors';
import { submitOutcome } from '../src/forget/submit-outcome';
import { startTrajectoryPoller, type TrajectoryPollerDeps } from '../src/trajectory-poller';
import { deriveSmartAccountAddress } from '../src/smart-account-address';
import { encodeFactProtobufKeyed, fx, makeFixtureTagger } from './helpers/keyed-fixture';

const RELAY = 'https://relay.test';
const AUTH = 'cd'.repeat(32);
const TAGS = ['ab'.repeat(32)];
let SA = '';

const realFetch = globalThis.fetch;
let calls: string[] = [];
let answer: (url: string, body: { id?: number; method?: string }) => Response;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tooOld = () => json(426, { error_code: 'client_unsupported', message: 'Update TotalReclaw.' });
const found = () => json(200, { data: { blindIndexes: [], facts: [] } });

beforeAll(async () => { SA = await deriveSmartAccountAddress(fx.meta.mnemonic); });
beforeEach(() => {
  calls = [];
  answer = tooOld;
  resetTooOld();
  resetReadBlock();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  globalThis.fetch = (async (url: unknown, init: { body?: string }) => {
    calls.push(String(url));
    return answer(String(url), JSON.parse(init?.body ?? '{}'));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const search = () => searchSubgraph(SA, TAGS, 10, RELAY, keyAuth(AUTH));

describe('426 client_unsupported', () => {
  test('a search fails with the update message, never as an empty result', async () => {
    const error = await search().then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ClientTooOld);
    const payload = readBlockPayload(error as ClientTooOld);
    expect(payload.error).toBe(TOO_OLD);
    expect(payload).not.toHaveProperty('memories');
    expect(payload).not.toHaveProperty('count');
    // no read pause of the quota or rate limit kind
    expect(getReadBlock(SA)).toBeNull();
  });

  test('the lookups of forget and pin fail with it too', async () => {
    await expect(fetchFactForForget(SA, '11111111-1111-4111-8111-111111111111', RELAY, keyAuth(AUTH))).rejects.toThrow(TOO_OLD);
    await expect(lookupFactIndexScheme(SA, '11111111-1111-4111-8111-111111111111', RELAY, keyAuth(AUTH))).rejects.toThrow(TOO_OLD);
  });

  test('for an hour nothing more is sent; then the relay is asked again', async () => {
    jest.useFakeTimers({ now: 0 });
    await expect(search()).rejects.toThrow(TOO_OLD);
    const sent = calls.length;
    await expect(search()).rejects.toThrow(TOO_OLD);
    expect(calls).toHaveLength(sent);
    jest.setSystemTime(60 * 60 * 1000 + 1);
    expect(relayTooOld()).toBe(false);
    answer = found;
    await expect(search()).resolves.toEqual([]);
    expect(calls.length).toBeGreaterThan(sent);
  });

  test('a request that passes ends the state', async () => {
    await expect(search()).rejects.toThrow(TOO_OLD);
    jest.useFakeTimers({ now: Date.now() + 60 * 60 * 1000 + 1 });
    answer = found;
    await search();
    jest.useRealTimers();
    expect(relayTooOld()).toBe(false);
  });

  test('after the hour, many searches at once ask only once', async () => {
    jest.useFakeTimers({ now: 0 });
    await expect(search()).rejects.toThrow(TOO_OLD);
    const sent = calls.length;
    jest.setSystemTime(60 * 60 * 1000 + 1);
    const all = await Promise.allSettled([search(), search(), search(), search()]);
    expect(all.every((r) => r.status === 'rejected')).toBe(true);
    expect(calls).toHaveLength(sent + 1);
  });

  test('after the hour, searches sent together all pass once the relay accepts', async () => {
    jest.useFakeTimers({ now: 0 });
    await expect(search()).rejects.toThrow(TOO_OLD);
    jest.setSystemTime(60 * 60 * 1000 + 1);
    answer = found;
    const all = await Promise.allSettled([search(), search(), search(), search()]);
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  });

  test('a search that passes does not end a refusal of writes', async () => {
    answer = bundler(tooOld);
    await expect(submitFactOnChain(record('f-1'), config())).rejects.toThrow(TOO_OLD);
    answer = found;
    await search();
    expect(relayTooOld()).toBe(true);
    const sent = calls.length;
    await expect(submitFactOnChain(record('f-1'), config())).rejects.toThrow(TOO_OLD);
    expect(calls).toHaveLength(sent);
  });

  test.each([
    ['without the code', () => json(426, { message: 'upgrade' }), `${RELAY}/v1/subgraph`],
    ['from another path', tooOld, `${RELAY}/v1/billing/status`],
  ])('a 426 %s is not this', async (_label, response, url) => {
    answer = response;
    await expect(relayFetch(url, {})).resolves.toHaveProperty('status', 426);
    expect(relayTooOld()).toBe(false);
  });

  test('status carries the message while it holds', async () => {
    const status = { content: [{ type: 'text', text: JSON.stringify({ formatted: 'Plan: free' }) }] };
    expect(withTooOldNotice(status)).toBe(status);
    await expect(search()).rejects.toThrow(TOO_OLD);
    expect(JSON.parse(withTooOldNotice(status).content[0].text).memory.error).toBe(TOO_OLD);
  });

  test('a forget whose removal was refused says to update', async () => {
    await expect(search()).rejects.toThrow(TOO_OLD);
    expect(forgetBusyFields('write_failed', undefined)).toEqual({ error: 'client_unsupported', message: TOO_OLD });
  });

  test('the automatic capture reads nothing and moves no mark', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-old-'));
    const stateFile = path.join(home, 'extract-state.json');
    const ensureInitialized = jest.fn(async () => {});
    const deps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized,
      isRefused: () => true,
      isPairingPending: () => false,
    } as unknown as TrajectoryPollerDeps;
    const poller = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    try {
      await poller.pollOnce();
      expect(ensureInitialized).not.toHaveBeenCalled();
      expect(fs.existsSync(stateFile)).toBe(false);
    } finally {
      poller.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

/** The relay's answers up to the UserOp itself, then `last`. */
function bundler(last: () => Response) {
  return (_url: string, body: { id?: number; method?: string }) => {
    if (JSON.stringify(body).includes('callData')) return last();
    const result = body.method === 'eth_chainId' ? '0x64'
      : body.method === 'pimlico_getUserOperationGasPrice'
        ? { slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' }, standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' }, fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } }
        : body.method === 'eth_getCode' ? '0x' : body.method === 'eth_call' ? '0x' + '00'.repeat(12) + '11'.repeat(20) : '0x0';
    return json(200, { jsonrpc: '2.0', id: body.id, result });
  };
}

const config = (): SubgraphStoreConfig => ({
  relayUrl: RELAY, mnemonic: fx.meta.mnemonic, cachePath: '/nonexistent', chainId: 100,
  dataEdgeAddress: '0xE7a4D2677B686e13775Ba9092631089e35F0BB91',
  entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  auth: keyAuth(AUTH), walletAddress: SA,
});

const record = (id: string) => encodeFactProtobufKeyed({
  id, timestamp: '2026-11-25T12:00:00.000Z', owner: SA, encryptedBlob: '00ff', blindIndices: makeFixtureTagger().factTags('tea'),
  decayScore: 1, source: 's', contentFp: makeFixtureTagger().contentFp('tea'), agentId: 'a',
});

describe.each([
  ['one record', () => submitFactOnChain(record('f-1'), config())],
  ['a batch', () => submitFactBatchOnChain([record('f-1'), record('f-2')], config())],
])('a save of %s', (_label, save) => {
  const fail = () => save().then(() => undefined, (e: unknown) => e);

  test('refused as too old: said so, not sent', async () => {
    answer = bundler(tooOld);
    const error = await fail();
    expect(error).toBeInstanceOf(ClientTooOld);
    expect(shortErrorMessage(error)).toBe(TOO_OLD);
    expect(submitOutcome(error)).toBe('refused');
    expect(writeFailure(error)).toEqual({ why: 'too_old' });
    const sent = calls.length;
    await fail();
    expect(calls).toHaveLength(sent);
  });

  test.each([
    ['payload_too_large', /too large/],
    ['payload_undecodable', /could not read/],
  ])('a 400 %s is that write only, not "too old"', async (code, words) => {
    answer = bundler(() => json(400, { error_code: code }));
    const error = await fail();
    expect(error).toBeInstanceOf(WriteRejected);
    expect(shortErrorMessage(error)).toMatch(words);
    expect(shortErrorMessage(error)).not.toBe(TOO_OLD);
    expect(writeFailure(error)).toEqual({ why: 'rejected' });
    // the write certainly did not leave: a forget reports it as not done, not as unknown
    expect(submitOutcome(error)).toBe('refused');
    expect(relayTooOld()).toBe(false);
  });
});

test('a refused batch answer does not ask to send it again', () => {
  const report = {
    results: [{ success: false, fact_id: 'f-1', tx_hash: undefined }],
    failed: { stored: 0, notStored: 1, unconfirmed: 0 },
  } as never;
  const answerFor = batchFailure(new WriteRejected('payload_too_large'), report, () => 'quota');
  expect(answerFor.error).toMatch(/too large/);
  expect(answerFor.error).not.toMatch(/again/i);
  expect(batchFailure(new ClientTooOld(), report, () => 'quota')).toEqual({ error: 'client_unsupported', message: TOO_OLD });
});
