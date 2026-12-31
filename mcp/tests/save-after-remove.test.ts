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
let mockModelDown = false;
/** Whether each search ran inside a store cycle. */
let mockInCycle = 0;
const mockSearches: boolean[] = [];
/** Another computer removed what is asked about. */
let mockRemovedElsewhere = false;
let mockRefuse = false;
/** The send gets no answer, and nothing lands. */
let mockLost = false;
/** The search gets no answer; every other read works. */
let mockSearchDown = false;
/** The index cannot be asked about single rows either. */
let mockKnownDown = false;
/** Every record that went through. */
const mockSent: Buffer[] = [];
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
  submitFactBatchOnChain: async (payloads: Buffer[], config: { beforeSend?: () => void }) => {
    config.beforeSend?.();
    if (mockLost) throw new Error('HTTP 502');
    // Reverted: a transaction, and nothing of it stored.
    if (mockRefuse) return { txHash: '0xabcdef0123456789', success: false };
    mockSends++;
    mockSent.push(...payloads);
    return { txHash: '0xabcdef0123456789', success: true };
  },
}));
// Equal texts are equal vectors, others are unrelated.
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async (text: string) => {
    if (mockModelDown) throw new Error('no model');
    const data = new Array(640).fill(0);
    let n = 2166136261;
    for (const c of text) n = Math.imul(n ^ c.codePointAt(0)!, 16777619) >>> 0;
    data[n % 640] = 1;
    return data;
  },
}));
jest.mock('../src/subgraph/search', () => {
  // Loaded here: the error class of the same module registry as the server.
  const { RelayReadFailed } = jest.requireActual('../src/subgraph/read-block');
  return {
  ...jest.requireActual('../src/subgraph/search'),
  sharingPayloads: async (store: () => Promise<unknown>) => {
    mockInCycle++;
    try {
      return await store();
    } finally {
      mockInCycle--;
    }
  },
  searchSubgraph: async () => {
    mockSearches.push(mockInCycle > 0);
    if (mockSearchDown) throw new RelayReadFailed('TotalReclaw relay read failed (HTTP 502)');
    return [...mockRows.values()];
  },
  fetchFactForForget: async (_owner: string, id: string) => mockRows.get(id) ?? null,
  readActiveRowsPage: async () => [...mockRows.values()],
  readKnownIds: async (_owner: string, ids: string[]) => {
    if (mockKnownDown) throw new RelayReadFailed('TotalReclaw relay read failed (HTTP 502)');
    return new Map(mockRemovedElsewhere ? ids.map((id) => [id, false]) : []);
  },
  lookupFactIndexScheme: async () => 1,
  lookupFactById: async (_owner: string, id: string) =>
    mockRows.has(id) ? { state: 'active', fact: mockRows.get(id) } : { state: 'absent' },
  searchSubgraphBroadened: async () => [...mockRows.values()],
  };
});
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

/** The id and the encrypted blob (hex) of one protobuf record. */
function record(data: Buffer): { id: string; blob: string; strings: Array<[number, string]> } {
  let i = 0;
  const varint = () => { let n = 0; let by = 1; let b: number; do { b = data[i++]; n += (b & 127) * by; by *= 128; } while (b & 128); return n; };
  const out = { id: '', blob: '', strings: [] as Array<[number, string]> };
  while (i < data.length) {
    const tag = varint();
    if ((tag & 7) === 0) { varint(); continue; }
    const length = (tag & 7) === 1 ? 8 : varint();
    if (tag >> 3 === 1) out.id = data.subarray(i, i + length).toString();
    if (tag >> 3 === 4) out.blob = data.subarray(i, i + length).toString('hex');
    if ((tag & 7) === 2) out.strings.push([tag >> 3, data.subarray(i, i + length).toString('latin1')]);
    i += length;
  }
  return out;
}

/** What the chain holds after the writes since `from`: the rows of the index, then every write. */
function live(from: number): string[] {
  const { deriveKeys, decrypt } = require('../src/subgraph/crypto');
  const { readClaimFromBlob } = require('../src/claims-helper');
  const key = deriveKeys(PHRASE).encryptionKey;
  const vault = new Map<string, string>();
  const rows = [...mockRows.values()].map((r) => ({ id: r.id as string, blob: r.encryptedBlob as string }));
  for (const { id, blob } of [...rows, ...mockSent.slice(from).map(record)]) {
    try {
      vault.set(id, readClaimFromBlob(decrypt(Buffer.from(blob, 'hex').toString('base64'), key)).text);
    } catch {
      vault.delete(id); // a removal
    }
  }
  return [...vault.values()].sort();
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
  // These mocks are a relay without the login routes.
  globalThis.fetch = (async (input: unknown) =>
    String(input).includes('/v1/auth/') ? new Response('', { status: 404 }) : new Response(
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
  const from0 = mockSent.length;
  const first = await call('totalreclaw_remember', { fact: "User's dog is called Max", replaces: rex });
  expect(live(from0)).toEqual(["User's dog is called Max"]);
  // Back again, naming the row that the index does not show yet.
  const max = mockSent.slice(from0).map(record).find((r) => r.id !== rex)!.id;
  await call('totalreclaw_remember', { fact: "User's dog is called Rex", replaces: max });
  expect([live(from0), first]).toEqual([["User's dog is called Rex"], expect.anything()]);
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

test.each(['totalreclaw_pin', 'totalreclaw_retype'])('%s without the model keeps the stored vector and its search tags', async (tool) => {
  const from = mockSent.length;
  await call('totalreclaw_remember', { fact: `User rows on the river on ${tool} days` });
  const first = record(mockSent[from]);
  const tags = first.strings.filter(([f]) => f === 5).map(([, v]) => v);
  // The stored vector is the long base64 string that is not a tag.
  const vector = first.strings.filter(([f]) => f !== 4).map(([, v]) => v).find((v) => v.length > 1000)!;
  // Word tags and one similarity tag for each of the 20 tables.
  expect(tags.length).toBeGreaterThan(20);
  mockRows.set(first.id, {
    id: first.id, encryptedBlob: first.blob, encryptedEmbedding: vector,
    createdAt: '1780000000', timestamp: '1780000000', isActive: true,
  });
  const before = mockSent.length;
  mockModelDown = true;
  try {
    expect(await call(tool, { fact_id: first.id, new_type: 'directive' })).toMatchObject({ success: true });
  } finally {
    mockModelDown = false;
  }
  const written = mockSent.slice(before).map(record).find((r) => r.id !== first.id)!;
  expect(written.strings.filter(([f]) => f === 5).map(([, v]) => v)).toEqual(tags);
  expect(written.strings.map(([, v]) => v)).toContain(vector);
});

test('the duplicate checks of a batch run in one store cycle, a recall in none', async () => {
  mockSearches.length = 0;
  await call('totalreclaw_remember', { facts: [{ text: 'User grows figs' }, { text: 'User repairs clocks' }] });
  expect(mockSearches).toEqual([true, true]);
  mockSearches.length = 0;
  await call('totalreclaw_recall', { query: 'figs' });
  expect(mockSearches).toEqual([false]);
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

test('control: an untouched memory is still "already stored"', async () => {
  index(9, 'User reads on the night train');
  const before = mockSends;
  const out = await call('totalreclaw_remember', { fact: 'User reads on the night train' });
  expect([mockSends - before, JSON.stringify(out)]).toEqual([0, expect.stringContaining('already')]);
});

test('a refused correction, then the first text again: one row', async () => {
  const cat = index(10, "User's cat is called Tom");
  const from = mockSent.length;
  mockRefuse = true;
  await call('totalreclaw_remember', { fact: "User's cat is called Sam", replaces: cat });
  mockRefuse = false;
  await call('totalreclaw_remember', { fact: "User's cat is called Tom" });
  expect(live(from)).toEqual(["User's cat is called Tom"]);
});

test('a refused forget leaves the memory: saving it again stores no copy', async () => {
  const kite = index(11, 'User flies a red kite');
  const from = mockSent.length;
  mockRefuse = true;
  await call('totalreclaw_forget', { fact_id: kite });
  mockRefuse = false;
  await call('totalreclaw_remember', { fact: 'User flies a red kite' });
  expect(live(from)).toEqual(['User flies a red kite']);
});

test.each([
  ['totalreclaw_pin', 12, 'User keeps bees'],
  ['totalreclaw_forget', 13, 'User keeps hens'],
])('%s with no answer, and nothing landed: recall still finds the memory', async (tool, n, text) => {
  const id = index(n, text);
  mockLost = true;
  await call(tool, { fact_id: id }).catch(() => {});
  mockLost = false;
  expect(JSON.stringify(await call('totalreclaw_recall', { query: text }))).toContain(text);
});

test('a copy of a forgotten memory in the index is no stored memory', async () => {
  const first = index(14, 'User drinks oat milk');
  index(15, 'User drinks oat milk');
  await call('totalreclaw_forget', { fact_id: first });
  await startServer(); // the notes of the forget are gone, the list stays
  const before = mockSends;
  await rememberWithYes('User drinks oat milk');
  expect(mockSends - before).toBe(1);
});

// The index does not list the first write yet, and the search fails: the second is still compared with it.
describe('the same text twice while the search fails: one copy', () => {
  afterEach(() => { mockSearchDown = false; mockKnownDown = false; });

  test('totalreclaw_remember', async () => {
    const from = mockSent.length;
    await call('totalreclaw_remember', { fact: 'User keeps the spare key under the flower pot' });
    mockSearchDown = true;
    const out = await call('totalreclaw_remember', { fact: 'User keeps the spare key under the flower pot' });
    expect([mockSent.length - from, out.results[0].action]).toEqual([1, 'already_stored']);
  });

  // It cannot be asked whether the first one was removed, so it is not counted.
  test('no read works at all: stored again, and marked as not checked', async () => {
    const from = mockSent.length;
    await call('totalreclaw_remember', { fact: 'User waters the plants on Fridays' });
    mockSearchDown = true;
    mockKnownDown = true;
    const out = await call('totalreclaw_remember', { fact: 'User waters the plants on Fridays' });
    expect([mockSent.length - from, out.duplicate_check]).toEqual([2, 'not_done']);
  });

  test('automatic capture', async () => {
    const fact = { text: 'User prefers window seats on night trains', type: 'preference', importance: 8 };
    const from = mockSent.length;
    await mockCaptured.poller!.persistFacts([fact]);
    expect(mockSent.length - from).toBe(1);
    mockSearchDown = true;
    await mockCaptured.poller!.persistFacts([fact]);
    expect(mockSent.length - from).toBe(1);
  });
});
