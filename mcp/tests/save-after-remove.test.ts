/**
 * @jest-environment node
 *
 * A memory that the user saves again after it was removed is stored, also while
 * the index still lists the removed row. Through the real tool handler and the
 * capture path; `mockRows` is the index, and it never changes by itself.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Server = { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
type Poller = { persistFacts(facts: unknown[]): Promise<unknown> };
const mockCaptured: { server?: Server; poller?: Poller } = {};
let mockSends = 0;
/** Another computer removed what is asked about. */
let mockRemovedElsewhere = false;
const mockRows = new Map<string, Record<string, unknown>>();

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Server) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: (deps: Poller) => { mockCaptured.poller = deps; },
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));
jest.mock('../src/subgraph/store', () => ({
  ...jest.requireActual('../src/subgraph/store'),
  submitFactBatchOnChain: async (_payloads: unknown, config: { beforeSend?: () => void }) => {
    config.beforeSend?.();
    mockSends++;
    return { txHash: '0xabcdef0123456789', success: true };
  },
}));
// Equal texts are equal vectors, others are unrelated.
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async (text: string) => {
    const data = new Array(640).fill(0);
    let n = 2166136261;
    for (const c of text) n = Math.imul(n ^ c.codePointAt(0)!, 16777619) >>> 0;
    data[n % 640] = 1;
    return data;
  },
}));
jest.mock('../src/subgraph/search', () => ({
  ...jest.requireActual('../src/subgraph/search'),
  searchSubgraph: async () => [...mockRows.values()],
  fetchFactForForget: async (_owner: string, id: string) => mockRows.get(id) ?? null,
  readActiveRowsPage: async () => [...mockRows.values()],
  readInactiveIds: async (_owner: string, ids: string[]) => new Set(mockRemovedElsewhere ? ids : []),
  lookupFactById: async (_owner: string, id: string) =>
    mockRows.has(id) ? { state: 'active', fact: mockRows.get(id) } : { state: 'absent' },
  searchSubgraphBroadened: async () => [...mockRows.values()],
}));
jest.mock('../src/subgraph/confirm-indexed', () => ({
  ...jest.requireActual('../src/subgraph/confirm-indexed'),
  confirmIndexed: async () => ({ indexed: true }),
}));

const PHRASE = `${'abandon '.repeat(11)}about`; // the public test phrase
const realFetch = globalThis.fetch;
const realNow = Date.now;
const savedEnv = { ...process.env };
let home: string;
let ahead = 0;
let server: Server;

const call = async (name: string, args: unknown) => JSON.parse((await server.callTool(name, args)).content[0].text);

/** A row of the index, as this or another client wrote it. */
function index(n: number, text: string): string {
  const { deriveKeys, encrypt } = require('../src/subgraph/crypto');
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const blob = JSON.stringify({ id, text, type: 'preference', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
  mockRows.set(id, {
    id,
    encryptedBlob: Buffer.from(encrypt(blob, deriveKeys(PHRASE).encryptionKey), 'base64').toString('hex'),
    encryptedEmbedding: null, createdAt: '1780000000', timestamp: '1780000000', isActive: true,
  });
  return id;
}

/** Remember; when asked for a yes, the user answers a moment later. */
async function rememberWithYes(fact: string) {
  const asked = await call('totalreclaw_remember', { fact });
  expect(asked.confirm_token).toEqual(expect.any(String));
  ahead += 60_000;
  return call('totalreclaw_remember', { fact, confirm_token: asked.confirm_token });
}

/** A server process of its own: a fresh copy of every module. */
async function startServer(): Promise<void> {
  mockCaptured.server = undefined;
  mockCaptured.poller = undefined;
  jest.isolateModules(() => { require('../src/index'); });
  for (let i = 0; i < 500 && !(mockCaptured.server && mockCaptured.poller); i++) await new Promise((r) => setTimeout(r, 20));
  server = mockCaptured.server!;
}

beforeAll(async () => {
  globalThis.fetch = (async (input: unknown) =>
    new Response(
      JSON.stringify(
        String(input).includes('/v1/billing/status')
          ? { tier: 'free', chain_id: 100, data_edge_address: '0x2222222222222222222222222222222222222222' }
          : { success: true },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
  Date.now = () => realNow() + ahead;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-again-'));
  process.env.HOME = home;
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  process.env.TOTALRECLAW_RECOVERY_PHRASE = PHRASE;
  await startServer();
}, 180_000);

beforeEach(() => mockRows.clear());

afterAll(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  process.env = savedEnv;
  fs.rmSync(home, { recursive: true, force: true });
  jest.restoreAllMocks();
});

test('forgotten, then "yes, keep it": stored again', async () => {
  const id = index(1, 'User drinks oat milk in the morning');
  expect(await call('totalreclaw_forget', { fact_id: id })).toMatchObject({ complete: true, deleted_count: 1 });
  const before = mockSends;
  const out = await rememberWithYes('User drinks oat milk in the morning');
  expect([mockSends - before, out]).toEqual([1, expect.anything()]);
});

test('another client stored it again: the yes takes it off the forgotten list', async () => {
  const id = index(2, 'User collects old maps');
  expect(await call('totalreclaw_forget', { fact_id: id })).toMatchObject({ complete: true, deleted_count: 1 });
  mockRows.clear();
  index(3, 'User collects old maps');
  await rememberWithYes('User collects old maps');
  // A later process asks again for what is still on the saved list.
  await startServer();
  expect((await call('totalreclaw_remember', { fact: 'User collects old maps' })).confirm_token).toBeUndefined();
});

test('corrected with replaces and back again: the first text is stored', async () => {
  const rex = index(4, "User's dog is called Rex");
  let before = mockSends;
  await call('totalreclaw_remember', { fact: "User's dog is called Max", replaces: rex });
  expect(mockSends - before).toBe(1);
  before = mockSends;
  const out = await call('totalreclaw_remember', { fact: "User's dog is called Rex" });
  expect([mockSends - before, out]).toEqual([1, expect.anything()]);
});

test('replaced, then captured again automatically: stored', async () => {
  const tea = index(5, 'User prefers green tea after lunch');
  await call('totalreclaw_remember', { fact: 'User prefers black coffee after lunch', replaces: tea });
  const before = mockSends;
  await mockCaptured.poller!.persistFacts([{ text: 'User prefers green tea after lunch', importance: 8, type: 'preference' }]);
  expect(mockSends - before).toBe(1);
});

test('pinned, then the same text saved or captured while the index is late: no second copy', async () => {
  const seat = index(6, 'User prefers aisle seats on planes');
  expect(await call('totalreclaw_pin', { fact_id: seat })).toMatchObject({ success: true });
  const before = mockSends;
  const out = await call('totalreclaw_remember', { fact: 'User prefers aisle seats on planes' });
  await mockCaptured.poller!.persistFacts([{ text: 'User prefers aisle seats on planes', importance: 8, type: 'preference' }]);
  expect([mockSends - before, out]).toEqual([0, expect.anything()]);
});

test('pinned, then removed by another computer: saving it again stores it', async () => {
  const tent = index(7, 'User sleeps in a blue tent');
  expect(await call('totalreclaw_pin', { fact_id: tent })).toMatchObject({ success: true });
  mockRows.clear();
  mockRemovedElsewhere = true;
  const before = mockSends;
  await call('totalreclaw_remember', { fact: 'User sleeps in a blue tent' });
  mockRemovedElsewhere = false;
  expect(mockSends - before).toBe(1);
});

test('forgotten by another program here, then the yes: stored', async () => {
  const fig = index(8, 'User grows figs on the balcony');
  // What the other program did: the same saved list, its own memory of removals.
  const { sharedForgottenList } = require('../src/forget/ledger');
  const { deriveKeys } = require('../src/subgraph/crypto');
  const { mnemonicToAccount } = require('viem/accounts');
  sharedForgottenList(home, mnemonicToAccount(PHRASE).address.toLowerCase(), deriveKeys(PHRASE).encryptionKey, () => require('@totalreclaw/core'))
    .add({ id: fig, text: 'User grows figs on the balcony' });
  await startServer();
  const before = mockSends;
  await rememberWithYes('User grows figs on the balcony');
  expect(mockSends - before).toBe(1);
});
