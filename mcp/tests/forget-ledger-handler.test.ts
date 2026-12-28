/**
 * @jest-environment node
 *
 * #1075 through the real tool handler: forget in one server, then a second
 * server asks on remember. The relay, the lookup and the submit are stubs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Server = { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
const mockCaptured: { server?: Server } = {};
const mockRows = new Map<string, Record<string, unknown>>();
/** Runs once inside the next embedding, i.e. while a tool call is under way. */
const mockHooks: { duringEmbed?: () => Promise<void>; activator?: { reloadAfterPair(): Promise<void> } } = {};

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Server) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: () => {},
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));
jest.mock('../src/subgraph/store', () => ({
  ...jest.requireActual('../src/subgraph/store'),
  submitFactBatchOnChain: async (_payloads: unknown, config: { beforeSend?: () => void }) => {
    config.beforeSend?.();
    return { txHash: '0xabcdef0123456789', success: true };
  },
}));
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async () => {
    const hook = mockHooks.duringEmbed;
    mockHooks.duringEmbed = undefined;
    await hook?.();
    return [1, ...new Array(639).fill(0)];
  },
}));
jest.mock('../src/credential-activation', () => {
  const actual = jest.requireActual('../src/credential-activation');
  return {
    ...actual,
    createCredentialActivator: (deps: unknown) => (mockHooks.activator = actual.createCredentialActivator(deps)),
  };
});
jest.mock('../src/subgraph/search', () => ({
  ...jest.requireActual('../src/subgraph/search'),
  searchSubgraph: async () => [],
  fetchFactForForget: async (_owner: string, id: string) => mockRows.get(id) ?? null,
  readActiveRowsPage: async () => [...mockRows.values()],
}));
jest.mock('../src/subgraph/confirm-indexed', () => ({
  ...jest.requireActual('../src/subgraph/confirm-indexed'),
  confirmIndexed: async () => ({ indexed: true }),
}));

const PHRASE = `${'abandon '.repeat(11)}about`; // the public test phrase
const FACT = 'User wants to get a scuba diving certification';
const ID = '00000000-0000-4000-8000-000000000001';
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let home: string;

/** A server process of its own: a fresh copy of every module. */
async function start(): Promise<Server> {
  mockCaptured.server = undefined;
  jest.isolateModules(() => { require('../src/index'); });
  for (let i = 0; i < 500 && !mockCaptured.server; i++) await new Promise((r) => setTimeout(r, 20));
  return mockCaptured.server!;
}

const call = async (server: Server, name: string, args: unknown) =>
  JSON.parse((await server.callTool(name, args)).content[0].text);

const ledgerFile = () => fs.readdirSync(home).find((f) => /^forget-ledger-0x[0-9a-f]{40}\.sealed$/.test(f));

beforeAll(() => {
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
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-handler-'));
  process.env.HOME = home;
  // os.homedir() does not follow HOME inside jest: the saved lists go here.
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  process.env.TOTALRECLAW_RECOVERY_PHRASE = PHRASE;
  const { deriveKeys, encrypt } = require('../src/subgraph/crypto');
  const blob = JSON.stringify({ id: ID, text: FACT, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
  mockRows.clear();
  mockRows.set(ID, {
    id: ID,
    encryptedBlob: Buffer.from(encrypt(blob, deriveKeys(PHRASE).encryptionKey), 'base64').toString('hex'),
    encryptedEmbedding: null, createdAt: '1780000000', timestamp: '1780000000', isActive: true,
  });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  jest.restoreAllMocks();
});

test('a forget is saved, and a second server asks before it stores the fact again', async () => {
  const first = await start();
  const forgot = await call(first, 'totalreclaw_forget', { fact_id: ID });
  expect(forgot).toMatchObject({ deleted_count: 1, complete: true });
  expect(forgot.list_saved).toBeUndefined();
  expect(ledgerFile()).toBeDefined();

  mockRows.clear();
  const second = await start();
  const asked = await call(second, 'totalreclaw_remember', { fact: FACT });
  expect(asked.confirmation_required).toBeDefined();
}, 60_000);

test('a list that cannot be saved makes the forget incomplete', async () => {
  const server = await start();
  // Another process holds the lock.
  const { deriveEoa } = require('@totalreclaw/core');
  fs.writeFileSync(path.join(home, `forget-ledger-${deriveEoa(PHRASE).address.toLowerCase()}.sealed.node-lock`), '');
  const forgot = await call(server, 'totalreclaw_forget', { fact_id: ID });
  expect(forgot).toMatchObject({ deleted_count: 1, complete: false, reason: 'ledger', list_saved: false });
  expect(forgot.user_note).toEqual(expect.any(String));
  expect(ledgerFile()).toBeUndefined();
}, 60_000);

test('an older list that was set aside does not make later answers fail', async () => {
  const { deriveEoa } = require('@totalreclaw/core');
  fs.writeFileSync(path.join(home, `forget-ledger-${deriveEoa(PHRASE).address.toLowerCase()}.sealed.unreadable-0000`), '');
  const server = await start();
  const forgot = await call(server, 'totalreclaw_forget', { fact_id: ID });
  expect(forgot).toMatchObject({ complete: true, list_partly_unreadable: true });
  const stored = await call(server, 'totalreclaw_remember', { fact: 'User drinks oat milk in the morning' });
  expect(stored.forgotten_check).toBeUndefined();
}, 60_000);

const OTHER_PHRASE = `${'legal winner thank year wave sausage worth useful '}legal winner thank yellow`;

test('a call that started before an account change asks the list of its own account', async () => {
  const server = await start();
  await call(server, 'totalreclaw_forget', { fact_id: ID });
  mockHooks.duringEmbed = async () => {
    process.env.TOTALRECLAW_RECOVERY_PHRASE = OTHER_PHRASE;
    await mockHooks.activator!.reloadAfterPair();
  };
  const asked = await call(server, 'totalreclaw_remember', { fact: FACT });
  expect(mockHooks.duringEmbed).toBeUndefined();
  expect(asked.confirmation_required).toBeDefined();
}, 60_000);

test.each([
  ['in the fact', { fact: `${FACT} \ud83e` }],
  ['in the reason', { fact: 'User drinks oat milk', reasoning: `${FACT} \ud83e` }],
])('half a character %s does not hide a forgotten statement', async (_where, args) => {
  const server = await start();
  await call(server, 'totalreclaw_forget', { fact_id: ID });
  const asked = await call(server, 'totalreclaw_remember', args);
  expect(asked.confirmation_required).toBeDefined();
}, 60_000);
