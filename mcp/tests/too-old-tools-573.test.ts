/**
 * @jest-environment node
 *
 * internal#573: while reads are refused as too old, the tools that change a
 * memory say so. Through the real tool handlers; only `fetch` is faked.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Server = { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
const mockCaptured: { server?: Server } = {};

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Server) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: () => {},
}));
// The search model is not downloaded in this test.
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async () => new Array(640).fill(0).map((_, i) => (i === 1 ? 1 : 0)),
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));

const PHRASE = `${'abandon '.repeat(11)}about`; // the public test phrase
const ID = '00000000-0000-4000-8000-000000000001';
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let home: string;

beforeAll(async () => {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/v1/auth/')) return json({}, 404); // These mocks are a relay without the login routes.
    if (url.includes('/v1/subgraph')) return json({ error_code: 'client_unsupported' }, 426);
    if (url.includes('/v1/billing/status')) {
      return json({ tier: 'free', chain_id: 100, data_edge_address: '0x2222222222222222222222222222222222222222' });
    }
    return json({ success: true });
  }) as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-old-'));
  process.env.HOME = home;
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  process.env.TOTALRECLAW_RECOVERY_PHRASE = PHRASE;
  jest.isolateModules(() => { require('../src/index'); });
  for (let i = 0; i < 500 && !mockCaptured.server; i++) await new Promise((r) => setTimeout(r, 20));
}, 180_000);

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  fs.rmSync(home, { recursive: true, force: true });
  jest.restoreAllMocks();
});

test.each([
  ['totalreclaw_forget', { fact_id: ID }],
  ['totalreclaw_pin', { fact_id: ID }],
  ['totalreclaw_unpin', { fact_id: ID }],
  ['totalreclaw_retype', { memory_id: ID, new_type: 'directive' }],
  ['totalreclaw_set_scope', { memory_id: ID, scope: 'work' }],
  ['totalreclaw_recall', { query: 'oat milk' }],
])('%s says to update', async (name, args) => {
  const out = (await mockCaptured.server!.callTool(name, args)).content[0].text;
  expect(out).toContain('This version of TotalReclaw is too old');
  expect(out).not.toMatch(/HTTP 426|[Tt]ry again/);
});
