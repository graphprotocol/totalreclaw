// scanner-sim: allow (test only; not in the npm package)
/**
 * The real `memory_save` and the real `storeExtractedFacts`, against a fake
 * relay: a forget that runs between the check and the send stops the write
 * (#934). Uses the public BIP-39 test phrase.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'tr-store-'));
process.env.HOME = home;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(home, 'credentials.json');
process.env.TOTALRECLAW_RECOVERY_PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
process.env.TOTALRECLAW_RPC_URL = 'http://rpc.test';

const FACT = 'User wants to get a scuba diving certification';
let onSponsor = (): void => {};
let sends = 0;

globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const rpc = (result: unknown) => json({ jsonrpc: '2.0', id: 1, result });
  const word = `0x${'0'.repeat(24)}${'a'.repeat(40)}`;
  if (url.host === 'rpc.test') {
    return rpc(JSON.parse(String(init?.body)).method === 'eth_getCode' ? '0x60' : word);
  }
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  if (url.pathname === '/v1/register') return json({ success: true, user_id: 'u1' });
  if (url.pathname.startsWith('/v1/billing')) return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100 });
  if (url.pathname === '/v1/bundler') {
    const { method } = JSON.parse(String(init?.body));
    if (method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (method === 'eth_call') return rpc('0x0');
    if (method === 'pm_sponsorUserOperation') {
      onSponsor();
      return rpc({
        callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
        paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x',
        paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
      });
    }
    if (method === 'eth_sendUserOperation') { sends++; return rpc(`0x${'1'.repeat(64)}`); }
    return rpc({ success: true, receipt: { transactionHash: `0x${'2'.repeat(64)}`, status: '0x1' } });
  }
  return json({ data: { facts: [], blindIndexes: [], globalStates: [] } });
}) as typeof fetch;

const { deriveKeys } = await import('../crypto/crypto.js');
const { accountAddress, forgottenListFor } = await import('./forget-write-guard.js');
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

await check('memory_save sends when nothing was forgotten', async () => {
  const out = await run('User drinks oat milk in the morning');
  assert.equal(sends, 1, out);
});

await check('a forget between the check and the send stops the write', async () => {
  const { encryptionKey } = deriveKeys(process.env.TOTALRECLAW_RECOVERY_PHRASE!);
  const list = forgottenListFor(home, accountAddress(process.env.TOTALRECLAW_RECOVERY_PHRASE!), encryptionKey);
  onSponsor = () => list.add({ id: 'gone', text: FACT });
  const out = await run(FACT);
  assert.equal(list.size, 1);
  assert.equal(sends, 1, out);
});

process.exit(failed ? 1 : 0);
