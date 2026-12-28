/**
 * A kept "yes" for sensitive data (the real server handlers, a fake send):
 * how long it lasts.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pii from '../src/pii';

const OWNER = '0x1111111111111111111111111111111111111111';

interface Captured {
  server?: { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
  poller?: import('../src/trajectory-poller').TrajectoryPollerDeps;
  list?: { add: (entry: { id: string; text: string }) => void };
}
const mockCaptured: Captured = {};
const mockSubmit = jest.fn();
const mockEmbed = jest.fn();
const mockContradictions = jest.fn();

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Captured['server']) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: (deps: Captured['poller']) => { mockCaptured.poller = deps; },
}));
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  deriveSmartAccountAddress: async () => '0x1111111111111111111111111111111111111111',
}));
jest.mock('../src/subgraph/store', () => ({
  ...jest.requireActual('../src/subgraph/store'),
  submitFactBatchOnChain: (payloads: unknown, config: { beforeSend?: () => void }) => {
    // As the real one does: after this the operation may be on its way.
    config.beforeSend?.();
    return mockSubmit(payloads, config);
  },
}));
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: (text: string) => mockEmbed(text),
}));
jest.mock('../src/subgraph/search', () => ({
  ...jest.requireActual('../src/subgraph/search'),
  searchSubgraph: async () => [],
  fetchFactForForget: async () => null,
}));
jest.mock('../src/contradiction-sync', () => ({
  ...jest.requireActual('../src/contradiction-sync'),
  detectAndResolveContradictions: (input: unknown) => mockContradictions(input),
}));
jest.mock('../src/forget/guard', () => {
  const actual = jest.requireActual('../src/forget/guard');
  class ForgottenList extends actual.ForgottenList {
    constructor(...args: unknown[]) {
      super(...args);
      mockCaptured.list = this as unknown as Captured['list'];
    }
  }
  return { ...actual, ForgottenList };
});

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
let home: string;
let clock = 0;
const realNow = Date.now.bind(Date);

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-kept-answer-'));
  process.env.HOME = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.invalid';
  // The public BIP-39 test vector.
  process.env.TOTALRECLAW_RECOVERY_PHRASE = `${'abandon '.repeat(11)}about`;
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
  require('../src/index');
  for (let i = 0; i < 500 && !mockCaptured.server; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}, 60_000);
afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + clock);
  mockSubmit.mockReset().mockResolvedValue({ txHash: '0xabcdef0123456789', success: true });
  mockEmbed.mockReset().mockImplementation(async (text: string) => {
    const v = new Array(640).fill(0);
    v[[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 640] = 1;
    return v;
  });
  mockContradictions.mockReset().mockResolvedValue([]);
});

type Answer = Record<string, any>;
async function remember(args: Record<string, unknown>): Promise<Answer> {
  clock += 6000; // A confirmation token has to be a few seconds old.
  const out = await mockCaptured.server!.callTool('totalreclaw_remember', { type: 'claim', ...args });
  const body = JSON.parse(out.content[0].text) as Answer;
  return body.results?.length === 1 ? body.results[0] : body;
}
async function confirmed(fact: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const asked = await remember({ fact, ...args });
  return remember({ fact, ...args, allow_sensitive: true, confirm_token: asked.confirm_token });
}

test('after a write with no clear answer, the same value asks again', async () => {
  const card = 'My card is 4111 1111 1111 1111';
  mockSubmit.mockRejectedValue(new Error('no receipt'));
  expect(await confirmed(card)).toMatchObject({ success: false, status: 'unconfirmed' });
  mockSubmit.mockReset().mockResolvedValue({ txHash: '0xabcdef0123456789', success: true });
  expect(await remember({ fact: card, allow_sensitive: true })).toMatchObject({ blocked: 'sensitive' });
  expect(mockSubmit).not.toHaveBeenCalled();
});

test('after a write that was not stored, the yes still holds', async () => {
  const card = 'My card is 5555 5555 5555 4444';
  mockSubmit.mockResolvedValue({ txHash: '0xabcdef0123456789', success: false });
  expect(await confirmed(card)).toMatchObject({ success: false });
  mockSubmit.mockResolvedValue({ txHash: '0xabcdef0123456789', success: true });
  expect(await remember({ fact: card, allow_sensitive: true })).toMatchObject({ action: 'created' });
});

test('an exact repeat in one call is one fact, and one yes stores it', async () => {
  const card = { text: 'My card is 4012 8888 8888 1881' };
  const asked = await remember({ facts: [card, card] });
  expect(asked).toMatchObject({ blocked: 'sensitive' });
  const out = await remember({ facts: [card, card], allow_sensitive: true, confirm_token: asked.confirm_token });
  expect(out).toMatchObject({ action: 'created' });
  expect(mockSubmit).toHaveBeenCalledTimes(1);
});

test('a yes for one value of a call stores that one only', async () => {
  const facts = [{ text: 'My card is 4222 2222 2222 2' }, { text: 'My card is 3530 1113 3330 0000' }];
  const asked = await remember({ facts });
  const out = await remember({ facts, allow_sensitive: true, confirm_token: asked.results[0].confirm_token });
  expect(out.results[0]).toMatchObject({ action: 'created' });
  expect(out.results[1]).toMatchObject({ success: false, blocked: 'sensitive' });
  expect(out.complete).toBe(false);
});

test('a second copy in other letter case or spacing asks', async () => {
  const card = 'My card is 6011 1111 1111 1117';
  const facts = [{ text: card }, { text: card.toUpperCase() }, { text: card.replace(/ is /, '  is ') }];
  const asked = await remember({ facts });
  const out = await remember({ facts, allow_sensitive: true, confirm_token: asked.results[0].confirm_token });
  expect(out.results.filter((r: Answer) => r.action === 'created')).toHaveLength(1);
  expect(mockSubmit).toHaveBeenCalledTimes(1);
});

test('two calls at the same time do not both use one yes', async () => {
  const card = 'My card is 3782 822463 10005';
  const asked = await remember({ fact: card });
  const yes = { fact: card, allow_sensitive: true, confirm_token: asked.confirm_token };
  mockSubmit.mockResolvedValueOnce({ txHash: '0xabcdef0123456789', success: false });
  expect(await remember(yes)).toMatchObject({ success: false }); // Not stored: the yes is kept.
  const [a, b] = await Promise.all([remember({ fact: card, allow_sensitive: true }), remember({ fact: card, allow_sensitive: true })]);
  expect([a, b].filter((r) => r.action === 'created')).toHaveLength(1);
  expect([a, b].filter((r) => r.blocked === 'sensitive')).toHaveLength(1);
});

test('an account change forgets every yes and every token', async () => {
  const card = 'My card is 5105 1051 0510 5100';
  const store = new pii.ConfirmationStore();
  const token = store.issue('payment_card', card);
  store.keep('payment_card', card);
  store.clear();
  expect(store.take('payment_card', card)).toBeUndefined();
  expect(store.redeem(token, 'payment_card', card)).toBe('unknown_token');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  const reset = source.slice(source.indexOf('function resetPerAccountState('));
  for (const store of ['confirmations', 'pinConfirmations', 'forgottenConfirmations']) {
    expect(reset.slice(0, reset.indexOf('\n}'))).toContain(` ${store}.clear();`);
  }
});
