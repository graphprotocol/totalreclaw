/**
 * A read that failed is not an empty vault: closed port, 429, 503, a hung
 * relay. A real empty vault still answers with no rows.
 */
import { keyAuth } from './helpers/key-auth';
import * as http from 'http';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createTotalReclawServer } from '../src/server-setup';
import type { AddressInfo } from 'net';
import {
  searchSubgraph,
  searchSubgraphBroadened,
  lookupFactById,
  getOwnerFactCount,
  RelayReadError,
  RelayReadBlocked,
} from '../src/subgraph/search';
import { gateExplicitItem } from '../src/subgraph/explicit-remember';
import { executePinOperation, type PinOpDeps } from '../src/tools/pin';
import { handlePair } from '../src/tools/pair';
import { createCredentialActivator } from '../src/credential-activation';
import { assertDataEdgeResolvable } from '../src/subgraph/chain-config';
import { resetReadBlock, setReadBlockLogger, recallFailurePayload } from '../src/subgraph/read-block';

const SA = '0xAbC0000000000000000000000000000000000001';
const AUTH = 'deadbeef'.repeat(8);

let server: http.Server;
let url: string;
let closedUrl: string;
let answer: (body: string) => { status: number; body: unknown };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const a = answer(body);
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  closedUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  await new Promise((r) => probe.close(r));
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  delete process.env.TOTALRECLAW_SUBGRAPH_URL;
  resetReadBlock();
  setReadBlockLogger(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const reads = (relay: string) => [
  () => searchSubgraph(SA, ['t1'], 100, relay, keyAuth(AUTH)),
  () => searchSubgraphBroadened(SA, 100, relay, keyAuth(AUTH)),
  () => lookupFactById(SA, 'f1', relay, keyAuth(AUTH)),
  () => getOwnerFactCount(SA, relay, keyAuth(AUTH)),
];

async function allFail(relay: string): Promise<void> {
  for (const read of reads(relay)) {
    resetReadBlock();
    setReadBlockLogger(() => {});
    await expect(read()).rejects.toBeInstanceOf(RelayReadError);
  }
}

test('closed port: every read fails', () => allFail(closedUrl));

test.each([403, 503])('HTTP %i: every read fails', async (status) => {
  answer = () => ({ status, body: { error: 'nope' } });
  await allFail(url);
});

test('429: every read fails as a denial', async () => {
  answer = () => ({ status: 429, body: { error_code: 'rate_limited', retry_after: 60 } });
  await expect(searchSubgraph(SA, ['t1'], 100, url, keyAuth(AUTH))).rejects.toBeInstanceOf(RelayReadBlocked);
});

test('errors with an empty field are a failed read', async () => {
  answer = () => ({ status: 200, body: { data: { blindIndexes: null, facts: null }, errors: [{ message: 'x' }] } });
  await allFail(url);
});

test('the memory resource waits for the start', async () => {
  let done!: () => void;
  let configured = false;
  const ready = new Promise<void>((r) => (done = r));
  const [client, server] = InMemoryTransport.createLinkedPair();
  const answers: string[] = [];
  client.onmessage = (m) => answers.push(JSON.stringify(m));
  const mcp = createTotalReclawServer({
    callTool: async () => ({ content: [] }),
    isManagedMode: () => configured,
    ready: () => ready,
  });
  await mcp.connect(server);
  await client.start();
  await client.send({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'memory://context/summary' } });
  await new Promise((r) => setImmediate(r));
  expect(answers).toEqual([]);
  configured = true;
  done();
  await new Promise((r) => setTimeout(r, 20));
  expect(answers.join()).toContain('not available with the managed service');
  await mcp.close();
});

test('an answer without data is a failed read', async () => {
  answer = () => ({ status: 200, body: { errors: [{ message: 'indexing_error' }] } });
  await allFail(url);
});

test('a real empty vault is empty, not an error', async () => {
  answer = () => ({ status: 200, body: { data: { blindIndexes: [], facts: [] } } });
  await expect(searchSubgraph(SA, ['t1'], 100, url, keyAuth(AUTH))).resolves.toEqual([]);
  await expect(searchSubgraphBroadened(SA, 100, url, keyAuth(AUTH))).resolves.toEqual([]);
  await expect(lookupFactById(SA, 'f1', url, keyAuth(AUTH))).resolves.toEqual({ state: 'absent' });
  await expect(getOwnerFactCount(SA, url, keyAuth(AUTH))).resolves.toBe(0);
});

const tenTrapdoors = Array.from({ length: 10 }, (_v, i) => `t${i}`);
const oneChunkFails = (hit: boolean) => (body: string) =>
  body.includes('"t0"')
    ? { status: 503, body: {} }
    : { status: 200, body: { data: { blindIndexes: hit ? [{ id: 'b', fact: { id: 'f1' } }] : [], facts: [{ id: 'f1', isActive: true }] } } };

test('one failed query and no hit is a failed read, not an empty answer', async () => {
  answer = oneChunkFails(false);
  await expect(searchSubgraph(SA, tenTrapdoors, 100, url, keyAuth(AUTH))).rejects.toBeInstanceOf(RelayReadError);
});

test('one failed query with hits returns them and reports the gap', async () => {
  answer = oneChunkFails(true);
  const partial = jest.fn();
  await expect(searchSubgraph(SA, tenTrapdoors, 100, url, keyAuth(AUTH), partial)).resolves.toHaveLength(1);
  expect(partial).toHaveBeenCalled();
});

test('the recall answer for a failed read says so and has no list', async () => {
  const err = await searchSubgraph(SA, ['t1'], 100, closedUrl, keyAuth(AUTH)).catch((e) => e);
  const body = recallFailurePayload(err);
  expect(body).not.toHaveProperty('memories');
  expect(body).not.toHaveProperty('count');
  expect(body.error_code).toBe('memory_unreadable');
  expect(body.error).toBe('TotalReclaw cannot reach the memory service now; do not say that there are no memories.');
  expect(body.cause).toContain('could not be reached');
  expect(body.instruction).toContain('Do NOT say they have no memories');
  expect(JSON.stringify(body)).not.toMatch(/127\.0\.0\.1|TOTALRECLAW_|DataEdge/);
});

test('a duplicate check that could not read says so', async () => {
  const outcome = await gateExplicitItem(
    { loadCandidates: () => Promise.reject(new Error('down')) } as never,
    { text: 'User likes tea', embedding: [], force: false },
    undefined,
    0.85,
  );
  expect(outcome).toEqual({ kind: 'proceed', unchecked: true });
});

test('pin says the memory could not be read, not that it does not exist', async () => {
  const err = await searchSubgraph(SA, ['t1'], 100, closedUrl, keyAuth(AUTH)).catch((e) => e);
  const result = await executePinOperation(
    'f1', 'pinned', { owner: SA, fetchFactById: () => Promise.reject(err) } as unknown as PinOpDeps,
  );
  expect(result.success).toBe(false);
  expect(result.error).toContain('could not be read');
  expect(result.error).not.toContain('not found');
});

test('the pair tool does not choose between a new and an existing phrase', async () => {
  const openSession = jest.fn();
  const res = await handlePair({} as never, {}, { credentialsPath: '/nonexistent/credentials.json', openSession } as never);
  expect(JSON.parse(res.content[0].text).error).toBe('mode_required');
  expect(openSession).not.toHaveBeenCalled();
});

test('a bundle account that cannot reach the relay at start stays up and tries again', async () => {
  let clock = 0;
  let unusable: { reason: string } | undefined;
  let fail = true;
  let state: { a: string } | null = null;
  const activator = createCredentialActivator<{ a: string }>({
    credentialsPath: __filename,
    resolveCredential: () => ({ kind: 'bundle', bundle: {} as never }) as never,
    initFromBundle: async () => {
      if (fail) assertDataEdgeResolvable({ billingResolved: false, envDataEdgeOverride: undefined, serverUrl: 'http://x' });
      return { a: '0x1' };
    },
    initFromMnemonic: async () => ({ a: '0x1' }),
    isUsableMnemonic: () => true,
    ownerAddress: (s) => s.a,
    getState: () => state,
    commit: (next) => { state = next; },
    getUnusable: () => unusable as never,
    setUnusable: (u) => { unusable = u; },
    log: () => {},
    now: () => clock,
  });
  await activator.activate('startup');
  expect(unusable?.reason).toBe('activation_failed');
  fail = false;
  clock = 60_000;
  await activator.tryReload();
  expect(state).toEqual({ a: '0x1' });
});
