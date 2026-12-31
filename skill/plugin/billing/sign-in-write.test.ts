// scanner-sim: allow (test only; not in the npm package)
// scanner-sim: allow (test only; not in the npm package)
/**
 * The real memory tools against a relay with sign-in: what each request
 * carries, and what a write becomes when the session is lost on the way. Uses
 * the public BIP-39 test phrase.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'tr-signin-'));
process.env.HOME = home;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(home, 'credentials.json');
process.env.TOTALRECLAW_RECOVERY_PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
process.env.TOTALRECLAW_SERVER_URL = 'https://relay.test';
process.env.TOTALRECLAW_RPC_URL = 'http://rpc.test';

// What the relay takes: the token of the last sign-in, until a case ends it.
let tokens = 0;
let valid = '';
let signInDown: Response | 'network' | undefined;
let endSessionOn = '';
let atChallenge = (): void => {};
let atSend = (): void => {};
let atRead = async (): Promise<void> => {};
let sends = 0;
const paths: string[] = [];
const bearers = new Set<string>();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const rpc = (result: unknown) => json({ jsonrpc: '2.0', id: 1, result });

// The receipt poll waits 2 s between its 60 tries: not here.
const timer = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number) => timer(fn, ms === 2000 ? 10 : ms)) as typeof setTimeout;

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const word = `0x${'0'.repeat(24)}${'a'.repeat(40)}`;
  if (url.host === 'rpc.test') {
    return rpc(JSON.parse(String(init?.body)).method === 'eth_getCode' ? '0x60' : word);
  }
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  paths.push(url.pathname);
  if (url.pathname.startsWith('/v1/auth/')) {
    if (url.pathname.endsWith('/logout')) return json({});
    if (signInDown === 'network') throw new TypeError('fetch failed');
    if (signInDown) return signInDown.clone();
    if (url.pathname.endsWith('/challenge')) {
      atChallenge();
      return json({ domain: 'relay.test', chain_id: 100, nonce: `0x${'ab'.repeat(32)}`, expiry: Math.floor(Date.now() / 1000) + 300 });
    }
    valid = `token-${++tokens}`;
    return json({ access_token: valid, expires_in: 86_400 });
  }
  const bearer = new Headers(init?.headers).get('authorization') ?? '';
  bearers.add(bearer.replace(/token-\d+/, 'token'));
  const method = url.pathname === '/v1/bundler' ? String(JSON.parse(String(init?.body)).method) : '';
  if (method && method === endSessionOn) {
    endSessionOn = '';
    valid = '';
  }
  if (bearer !== `Bearer ${valid}`) return json({ error_code: 'token_revoked' }, 401);
  if (url.pathname.startsWith('/v1/billing')) return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100 });
  if (url.pathname === '/v1/bundler') {
    if (method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (method === 'eth_call') return rpc('0x0');
    if (method === 'pm_sponsorUserOperation') {
      return rpc({
        callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
        paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x',
        paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
      });
    }
    if (method === 'eth_sendUserOperation') { sends++; atSend(); return rpc(`0x${'1'.repeat(64)}`); }
    return rpc({ success: true, receipt: { transactionHash: `0x${'2'.repeat(64)}`, status: '0x1' } });
  }
  await atRead();
  return json({ data: { facts: [], blindIndexes: [], globalStates: [] } });
}) as typeof fetch;

const { deriveKeys } = await import('../crypto/crypto.js');
const { accountAddress, forgottenListFor } = await import('../memory/forget-write-guard.js');
const { closeSignIns, startSignIns } = await import('./sign-in.js');
const { relayFetch } = await import('./relay.js');
const { default: plugin } = await import('../index.js');

interface Tool { name: string; execute: (id: string, params: unknown) => Promise<unknown> }
const tools: Tool[] = [];
const noop = () => {};
const warnings: string[] = [];
plugin.register(new Proxy(
  {
    logger: { info: noop, warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m), debug: noop },
    config: {},
    pluginConfig: {},
    // The command line session: a direct chat of the owner.
    runtime: { agent: { session: { getSessionEntry: () => undefined } } },
    on: noop,
    registerTool: (t: Tool | ((ctx: unknown) => Tool)) => tools.push(typeof t === 'function' ? t({ sessionKey: 'agent:main:main' }) : t),
  } as Record<string, unknown>,
  { get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined) },
) as never);
const save = tools.find((t) => t.name === 'memory_save')!;
const run = async (text: string) => JSON.stringify(await save.execute('c1', { text }));
const search = tools.find((t) => t.name === 'memory_search')!;

let failed = 0;
const check = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${String(err).slice(0, 300)} ${warnings.join(' | ').slice(0, 600)}`);
  }
};

/** After a failed sign-in the next one waits a moment. */
const phrase = () => process.env.TOTALRECLAW_RECOVERY_PHRASE!;
const pause = () => new Promise((r) => setTimeout(r, 2600));

await check('a save signs in, sends the token only, and does not register', async () => {
  const out = await run('User drinks oat milk in the morning');
  assert.equal(sends, 1, out);
  assert.deepEqual([...bearers], ['Bearer token']);
  assert.equal(paths.includes('/v1/register'), false);
});

await check('a session that ends at the send: one new sign-in, one send', async () => {
  sends = 0;
  const before = tokens;
  endSessionOn = 'eth_sendUserOperation';
  const out = await run('User rides a red bicycle to work');
  assert.equal(sends, 1, out);
  assert.equal(tokens, before + 1, out);
  assert.match(out, /"ok\\?":true|stored\\?":1/);
});

await check('no sign-in at the send: nothing is sent, and the answer says why', async () => {
  sends = 0;
  endSessionOn = 'eth_sendUserOperation';
  signInDown = 'network';
  const out = await run('User is allergic to walnuts');
  assert.equal(sends, 0, out);
  assert.match(out, /could not sign in/, out);
  assert.doesNotMatch(out, /may (have been|be) (stored|saved)/i, out);
  signInDown = undefined;
  await pause();
});

await check('no sign-in after the send: not reported as not stored, and not sent twice', async () => {
  await search.execute('c0', { query: 'bicycle' }); // signed in again
  sends = 0;
  endSessionOn = 'eth_getUserOperationReceipt';
  signInDown = json({ error_code: 'bad_signature' }, 401);
  const out = await run('User plays the cello on Sundays');
  assert.equal(sends, 1, `${sends} sends: ${out}`);
  assert.doesNotMatch(out, /nothing was (stored|saved|sent)/i, out);
  console.log(`# answer: ${out.slice(0, 300)}`);
});

await check('a refused sign-in: a search says why and is not an empty vault', async () => {
  const out = JSON.stringify(await search.execute('c2', { query: 'cello' }));
  assert.match(out, /did not accept the signature/, out);
});

await check('a forget during the new sign-in stops the second send', async () => {
  signInDown = undefined;
  await pause();
  await search.execute('c3', { query: 'cello' }); // signed in again
  const list = forgottenListFor(home, accountAddress(phrase()), deriveKeys(phrase()).encryptionKey);
  const text = 'User keeps a tortoise called Fred';
  atChallenge = () => list.add({ id: 'gone', text });
  endSessionOn = 'eth_sendUserOperation';
  sends = 0;
  const out = await run(text);
  atChallenge = () => {};
  assert.equal(list.size, 1);
  assert.equal(sends, 0, out);
});

await check('after the gateway stops, one save signs in once', async () => {
  signInDown = undefined;
  await pause();
  await closeSignIns();
  const before = tokens;
  paths.length = 0;
  const out = await run('User waters the ferns on Fridays');
  assert.match(out, /stored/, out);
  assert.equal(tokens - before, 1, `${tokens - before} sign-ins: ${paths.join(' ')}`);
  assert.equal(paths.filter((p) => p === '/v1/auth/logout').length, 1, paths.join(' '));
});

await check('a stop in the middle of a save: it goes on with one sign-in, then signs out', async () => {
  signInDown = undefined;
  await pause();
  startSignIns();
  await search.execute('c5', { query: 'ferns' }); // signed in again
  const before = tokens;
  paths.length = 0;
  sends = 0;
  let stop: Promise<void> | undefined;
  atSend = () => { stop = closeSignIns(); };
  const out = await run('User bakes rye bread on Saturdays');
  atSend = () => {};
  await stop;
  assert.match(out, /stored/, out);
  assert.equal(sends, 1, out);
  assert.equal(tokens - before, 0, `${tokens - before} new sign-ins: ${paths.join(' ')}`);
  assert.equal(paths.filter((p) => p === '/v1/auth/logout').length, 1, paths.join(' '));
});

// A tool call holds the sessions open; a request outside one (automatic recall) does not.
await check('a stop in the middle of a request: the sign-out waits for its answer', async () => {
  signInDown = undefined;
  await pause();
  startSignIns();
  await search.execute('c6', { query: 'ferns' }); // signed in
  let release = () => {};
  let arrived = () => {};
  const under = new Promise<void>((r) => { arrived = r; });
  atRead = () => new Promise<void>((r) => { release = r; arrived(); });
  paths.length = 0;
  const request = relayFetch({
    url: 'https://relay.test/v1/subgraph',
    method: 'POST',
    headers: { Authorization: `Bearer ${deriveKeys(phrase()).authKey.toString('hex')}` },
    body: '{}',
  });
  await under;
  atRead = async () => {};
  const stop = closeSignIns();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(paths, ['/v1/subgraph'], 'no sign-out while the request runs');
  release();
  assert.equal((await request).status, 200);
  await stop;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(paths.filter((p) => p === '/v1/auth/logout').length, 1, paths.join(' '));
});

process.exit(failed ? 1 : 0);
