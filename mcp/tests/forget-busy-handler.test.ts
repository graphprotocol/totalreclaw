/**
 * What `totalreclaw_forget` answers when the sweep met a busy service. The
 * handler is run for real; the stdio entry, the poller, the lookup and the
 * sweep are stubs. index.ts starts a server when it is imported.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type CallTool = (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }>;
const mockCaptured: { callTool?: CallTool } = {};
const mockForget = jest.fn();

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: { callTool: CallTool }) => { mockCaptured.callTool = deps.callTool; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: () => {},
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));
jest.mock('../src/subgraph/fact-lookup', () => ({
  ...jest.requireActual('../src/subgraph/fact-lookup'),
  createForgetLookup: () => async () => ({ isActive: true, encryptedBlob: 'aa' }),
}));
jest.mock('../src/forget/sweep', () => ({
  ...jest.requireActual('../src/forget/sweep'),
  completeForget: () => mockForget(),
}));

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let home: string;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-forget-busy-'));
  process.env.HOME = home;
  // os.homedir() does not follow HOME inside jest: the saved lists go here.
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  // The public BIP-39 test vector.
  process.env.TOTALRECLAW_RECOVERY_PHRASE = `${'abandon '.repeat(11)}about`;
  globalThis.fetch = (async (input: unknown) =>
    new Response(
      JSON.stringify(
        String(input).includes('/v1/billing/status')
          ? { tier: 'free', chain_id: 100, data_edge_address: '0x2222222222222222222222222222222222222222' }
          : { success: true },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  require('../src/index');
  for (let i = 0; i < 500 && !mockCaptured.callTool; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}, 60_000);

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

test.each([
  ['write_failed', 'The service is busy. Nothing was sent. Try again in about 60 minutes.'],
  ['write_unknown', 'The service is busy and the write was not confirmed. Check again in about 60 minutes.'],
])('%s with retry_after: service_busy', async (reason, message) => {
  mockForget.mockResolvedValue({ deleted: false, complete: false, reason, retry_after: 3600, tombstonedTarget: false, also_removed: [] });
  const res = await mockCaptured.callTool!('totalreclaw_forget', { fact_id: '00000000-0000-4000-8000-000000000001' });
  expect(mockForget).toHaveBeenCalled();
  expect(JSON.parse(res.content[0].text)).toMatchObject({
    deleted_count: 0,
    reason,
    retry_after: 3600,
    error: 'service_busy',
    message,
  });
});
