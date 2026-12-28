/**
 * Every kind of write through the real tools, store and reads, against a fake
 * relay with sign-in: the access token stops working in the middle. Nothing is
 * stored twice, nothing is lost, and the automatic capture waits while a
 * sign-in gets no answer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFunctionData, parseAbi } from 'viem';
import { entryPoint07Address } from 'viem/account-abstraction';
import { FakeSubgraph } from './helpers/fake-subgraph';

type Server = { callTool: (name: string, args: unknown) => Promise<{ content: Array<{ text: string }> }> };
type Poller = { persistFacts(facts: unknown[]): Promise<unknown> };
const mockCaptured: { server?: Server; poller?: Poller } = {};

jest.mock('../src/server-setup', () => ({
  serveTotalReclawStdio: (deps: Server) => { mockCaptured.server = deps; },
}));
jest.mock('../src/trajectory-poller', () => ({
  ...jest.requireActual('../src/trajectory-poller'),
  startTrajectoryPoller: (deps: Poller) => { mockCaptured.poller = deps; },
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

const PHRASE = `${'abandon '.repeat(11)}about`; // the public test phrase
const EXECUTE = parseAbi([
  'function execute(address dest, uint256 value, bytes func)',
  'function executeBatch(address[] dest, uint256[] value, bytes[] func)',
]);

const vault = new FakeSubgraph('v1');
const graph = vault.confirmPoster();
// The rows a forget and an import walk over, in one page.
vault.override = (query) => (query.includes('ForgetSweepRows')
  ? { facts: query.includes('id_gt') ? [] : vault.facts.filter((f) => f.isActive).map((f) => ({ id: f.payloadId, owner: f.owner.toLowerCase(), encryptedBlob: f.encryptedBlob, isActive: true, timestamp: '1700000000', createdAt: '1700000000' })) }
  : undefined);
/** Payload id of every record that reached the bundler; a removal has a `-` before it. */
const stored: string[] = [];
let logins = 0;
let token = '';
/** The next request of this kind finds its token expired. */
let dies: 'send' | 'read' | undefined;
let died = 0;
let loginDown = false;
/** The code the login route refuses with. */
let refuse: string | undefined;

function record(data: Buffer): { id: string; owner: string; blob: string; tags: string[]; removed: boolean } {
  let i = 0;
  const varint = () => { let n = 0; let by = 1; let b: number; do { b = data[i++]!; n += (b & 127) * by; by *= 128; } while (b & 128); return n; };
  const out = { id: '', owner: '', blob: '', tags: [] as string[], removed: false };
  while (i < data.length) {
    const tag = varint();
    if ((tag & 7) === 0) { varint(); continue; }
    const length = (tag & 7) === 1 ? 8 : varint();
    const field = data.subarray(i, i + length);
    if (tag >> 3 === 1) out.id = field.toString();
    if (tag >> 3 === 3) out.owner = field.toString();
    if (tag >> 3 === 4) out.blob = field.toString('hex');
    if (tag >> 3 === 5) out.tags.push(field.toString());
    i += length;
  }
  // A tombstone holds no encrypted memory, only a short marker.
  out.removed = out.blob.length < 40;
  return out;
}

function apply(callData: `0x${string}`): void {
  const { functionName, args } = decodeFunctionData({ abi: EXECUTE, data: callData });
  const payloads = (functionName === 'execute' ? [args![2]] : args![2]) as `0x${string}`[];
  for (const payload of payloads) {
    const r = record(Buffer.from(payload.slice(2), 'hex'));
    stored.push(r.removed ? `-${r.id}` : r.id);
    const old = vault.facts.find((f) => f.payloadId === r.id);
    if (r.removed) { if (old) old.isActive = false; }
    else vault.add({ payloadId: r.id, owner: r.owner, encryptedBlob: r.blob, hashes: r.tags, indexScheme: 1 });
  }
}

function rpc(method: string, params: any[]): unknown {
  const price = { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' };
  const gas = { callGasLimit: '0x30000', verificationGasLimit: '0x40000', preVerificationGas: '0x10000', paymasterVerificationGasLimit: '0x20000', paymasterPostOpGasLimit: '0x1000' };
  const paymaster = { paymaster: `0x${'22'.repeat(20)}`, paymasterData: '0x01' };
  switch (method) {
    case 'eth_chainId': return '0x64';
    case 'eth_getCode': return '0x6001';
    case 'eth_call': return `0x${'0'.repeat(64)}`;
    case 'pimlico_getUserOperationGasPrice': return { slow: price, standard: price, fast: price };
    case 'pm_getPaymasterStubData':
    case 'pm_getPaymasterData': return { ...paymaster, ...gas };
    case 'eth_estimateUserOperationGas': return gas;
    case 'eth_sendUserOperation': apply(params[0].callData); return `0x${'ab'.repeat(32)}`;
    case 'eth_getUserOperationReceipt': return {
      userOpHash: params[0], success: true, sender: params[0].slice(0, 42), nonce: '0x0', actualGasCost: '0x1', actualGasUsed: '0x1',
      entryPoint: entryPoint07Address, logs: [], receipt: { transactionHash: `0x${'cd'.repeat(32)}`, status: '0x1', logs: [] },
    };
    default: throw new Error(`fake relay: ${method}`);
  }
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

async function relay(input: unknown, init: any = {}): Promise<Response> {
  const url = String((input as { url?: string }).url ?? input);
  if (url.endsWith('/v1/auth/challenge')) {
    if (loginDown) throw new TypeError('fetch failed');
    return json({ nonce: `0x${'ab'.repeat(32)}`, domain: 'relay.test', chain_id: 100, expiry: 1893456000 });
  }
  if (url.endsWith('/v1/auth/login')) {
    if (refuse) return json({ error_code: refuse }, 401);
    token = `T${++logins}`;
    return json({ access_token: token, expires_in: 86400 });
  }
  if (url.endsWith('/v1/auth/logout')) return json({ success: true });
  const headers = new Headers(init.headers);
  const body = typeof init.body === 'string' ? init.body : '';
  if (url.includes('/v1/') && headers.get('authorization') !== `Bearer ${token}`) return json({ error_code: 'token_unknown' }, 401);
  const kind = body.includes('"eth_sendUserOperation"') ? 'send' : url.endsWith('/v1/subgraph') ? 'read' : undefined;
  if (dies && kind === dies) {
    dies = undefined;
    died++;
    token = '';
    return json({ error_code: 'token_expired' }, 401);
  }
  if (url.includes('/v1/billing/status')) return json({ tier: 'pro', chain_id: 100, data_edge_address: `0x${'33'.repeat(20)}`, free_writes_used: 0, free_writes_limit: 3000 });
  if (url.endsWith('/v1/subgraph')) {
    const forced = vault.override?.(JSON.parse(body).query);
    const answered = forced !== undefined ? JSON.stringify({ data: forced }) : await (await graph(url, body)).text();
    return new Response(answered);
  }
  if (body.includes('jsonrpc')) {
    const req = JSON.parse(body);
    const answer = (r: any) => ({ jsonrpc: '2.0', id: r.id, result: rpc(r.method, r.params) });
    return json(Array.isArray(req) ? req.map(answer) : answer(req));
  }
  return json({ success: true });
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
const savedEnv = { ...process.env };
let home: string;
let ahead = 0;

const call = async (name: string, args: unknown) => JSON.parse((await mockCaptured.server!.callTool(name, args)).content[0].text);
/** What `work` added to the chain. */
async function added(work: () => Promise<unknown>): Promise<string[]> {
  const from = stored.length;
  await work();
  return stored.slice(from);
}
const texts = () => stored.filter((id) => !id.startsWith('-')).length;

beforeAll(async () => {
  globalThis.fetch = relay as typeof fetch;
  Date.now = () => realNow() + ahead;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-writes-'));
  process.env.HOME = home;
  process.env.TOTALRECLAW_STATE_DIR = home;
  process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
  process.env.TOTALRECLAW_RECOVERY_PHRASE = PHRASE;
  require('../src/index');
  for (let i = 0; i < 500 && !(mockCaptured.server && mockCaptured.poller); i++) await new Promise((r) => setTimeout(r, 20));
}, 180_000);

afterAll(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  process.env = savedEnv;
  fs.rmSync(home, { recursive: true, force: true });
  jest.restoreAllMocks();
});

/** One run of `work` with the token expiring at the first request of `kind`. */
async function expiring(kind: 'send' | 'read', work: () => Promise<unknown>): Promise<string[]> {
  const [before, signIns] = [died, logins];
  dies = kind;
  const out = await added(work);
  expect([died - before, logins - signIns]).toEqual([1, 1]);
  return out;
}

describe.each(['send', 'read'] as const)('the token expires at a %s', (kind) => {
  const n = kind === 'send' ? 1 : 2;

  test('remember', async () => {
    const out = await expiring(kind, async () => expect(await call('totalreclaw_remember', { fact: `User waters the ${n} ferns on Mondays` })).toMatchObject({ success: true }));
    expect(out).toHaveLength(1);
  });

  test('remember, several facts', async () => {
    const out = await expiring(kind, async () => expect(await call('totalreclaw_remember', {
      facts: [{ text: `User parks on level ${n}` }, { text: `User rows on lake number ${n}` }, { text: `User bakes rye loaf ${n}` }],
    })).toMatchObject({ success: true, created: 3 }));
    expect(new Set(out).size).toBe(3);
    expect(out).toHaveLength(3);
  });

  test('pin', async () => {
    const id = (await added(() => call('totalreclaw_remember', { fact: `User keeps spare key ${n} at the neighbour` })))[0]!;
    const out = await expiring(kind, async () => expect(await call('totalreclaw_pin', { fact_id: id })).toMatchObject({ success: true }));
    // The removal of the old row and the pinned copy, once each.
    expect(out).toContain(`-${id}`);
    expect(out).toHaveLength(2);
  });

  test('forget', async () => {
    const id = (await added(() => call('totalreclaw_remember', { fact: `User sold bicycle number ${n}` })))[0]!;
    const out = await expiring(kind, async () => expect(await call('totalreclaw_forget', { fact_id: id })).toMatchObject({ complete: true }));
    expect(out).toContain(`-${id}`);
    expect(out.filter((x) => !x.startsWith('-'))).toEqual([]);
    expect(out).toHaveLength(new Set(out).size);
  });

  test('import', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-export-')), 'export.json');
    fs.writeFileSync(file, JSON.stringify({ format: 'totalreclaw-export', version: 1, facts: [1, 2].map((i) => ({
      id: `00000000-0000-4000-8000-0000000000${n}${i}`, text: `User stores crate ${n}${i} in the shed`, type: 'claim',
      importance: 6, created_at: '2025-03-01T10:00:00.000Z', source: 'user',
    })) }));
    const preview = await call('totalreclaw_import', { path: file });
    expect(preview.confirm_token).toEqual(expect.any(String));
    ahead += 61_000;
    const out = await expiring(kind, () => call('totalreclaw_import', { path: file, confirm_token: preview.confirm_token }));
    expect(out).toHaveLength(2);
    expect(new Set(out).size).toBe(2);
  });

  test('automatic capture', async () => {
    const out = await expiring(kind, () => mockCaptured.poller!.persistFacts([{ text: `User jogs ${n} times a week`, importance: 8, type: 'preference' }]));
    expect(out).toHaveLength(1);
  });
});

test('the automatic capture waits while a sign-in gets no answer, and stores once', async () => {
  const fact = [{ text: 'User takes the night train to Porto', importance: 8, type: 'preference' }];
  const before = texts();
  token = ''; // the session is gone at the relay
  loginDown = true;
  await expect(mockCaptured.poller!.persistFacts(fact)).rejects.toBeDefined();
  expect(texts()).toBe(before);
  loginDown = false;
  ahead += 120_000;
  await new Promise((r) => setTimeout(r, 2500)); // the pause between sign-in tries
  await mockCaptured.poller!.persistFacts(fact);
  expect(texts()).toBe(before + 1);
});

const failureOf = async (text: string) => {
  const error = await mockCaptured.poller!.persistFacts([{ text, importance: 8, type: 'preference' }]).then(() => null, (e) => e);
  return (error as { failure?: { why: string } } | null)?.failure?.why;
};

// The chain is already known here, so the refusal is met at the write itself.
test.each([
  ['bad_signature', 'did not accept the signature', 'other'],
  ['legacy_auth_disabled', 'too old', 'too_old'],
] as const)('refused in mid-session (%s): the reason is said, nothing is sent, capture does not count it', async (code, words, why) => {
  const before = texts();
  token = '';
  refuse = code;
  ahead += 120_000;
  const said = await call('totalreclaw_remember', { fact: `User keeps ${code} notes` });
  expect(JSON.stringify(said)).toContain(words);
  expect(JSON.stringify(said)).not.toContain('unconfirmed');
  ahead += 120_000;
  expect(await failureOf(`User cycles to work, ${code}`)).toBe(why);
  refuse = undefined;
  ahead += 3_700_000;
  await new Promise((r) => setTimeout(r, 2500));
  expect(texts()).toBe(before);
});

test('a sign-in that cannot reach the relay at the send: the write is reported as not sent', async () => {
  await call('totalreclaw_remember', { fact: 'User likes oat porridge' });
  const before = texts();
  token = '';
  loginDown = true;
  ahead += 120_000;
  const said = await call('totalreclaw_remember', { fact: 'User likes barley soup' });
  expect(JSON.stringify(said)).toContain('could not sign in');
  expect(JSON.stringify(said)).toContain('not_stored');
  loginDown = false;
  expect(texts()).toBe(before);
});

test('a refused sign-in that works again, then a send with no usable answer: perhaps stored, not "not sent"', async () => {
  const { relayAnswers } = require('../src/subgraph/refused');
  const { SignInFailed } = require('../src/relay-login');
  const answers = [
    async () => { throw new SignInFailed('Sign-in failed (HTTP 500).'); },
    async () => new Response('{}'),
    async () => new Response('<html>timeout</html>', { status: 524 }),
  ];
  const answered = relayAnswers((async () => answers.shift()!()) as typeof fetch);
  const send = (method: string) => answered.fetch('http://relay.test/v1/bundler', { method: 'POST', body: JSON.stringify({ method }) });
  await expect(send('pimlico_getUserOperationGasPrice')).rejects.toBeInstanceOf(SignInFailed);
  await send('pimlico_getUserOperationGasPrice'); // viem tries again, and it works
  await send('eth_sendUserOperation');
  const lost = Object.assign(new Error('HTTP 524'), { userOpSent: true });
  expect(answered.errorFor(lost)).toBe(lost);
});
