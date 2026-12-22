// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. It sets env vars before the CLI loads and mocks the network.
/**
 * #642: the standalone CLI must route writes by a fresh billing answer and
 * fail closed. A write must never fall through to the DataEdge address that is
 * built into the WASM core.
 *
 * Drives the real CLI `main()` with a mocked network. No chain writes: the
 * mock refuses sponsorship, so the test reads the target from the callData.
 *
 * Run with: npx tsx cli/routing-sync.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-routing-'));
process.env.HOME = TMP;
process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(TMP, 'credentials.json');
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
// Public BIP-39 test vector.
fs.writeFileSync(
  process.env.TOTALRECLAW_CREDENTIALS_PATH,
  JSON.stringify({ mnemonic: 'test test test test test test test test test test test junk', userId: 'u-test' }),
);

const { main } = await import('./tr-cli.js');
const { setDataEdgeAddressOverride } = await import('../config.js');
const { BILLING_CACHE_PATH } = await import('../billing/billing-cache.js');
const core = await import('@totalreclaw/core');

const RELAY_EDGE = '0x' + '1234567890'.repeat(4);
const CACHED_EDGE = '0x' + '9999999999'.repeat(4);
const ENV_EDGE = '0x' + 'abcdefabcd'.repeat(4);
const BUILT_IN = core.getDataEdgeAddress().toLowerCase().slice(2);
const SMART_ACCOUNT = '0x' + 'a1'.repeat(20);
const FACT_ID = '0b9f2c1e-1111-4222-8333-444455556666';

let failures = 0;
let n = 0;
function assert(cond: boolean, name: string): void {
  n++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

type Billing = 'throw' | { status: number; body: unknown };
interface Run {
  stderr: string;
  exited: boolean;
  /** JSON-RPC methods sent to the bundler. */
  bundler: string[];
  billing: Array<{ url: string; auth: string | undefined }>;
  callData: string;
}

async function run(argv: string[], billing: Billing): Promise<Run> {
  setDataEdgeAddressOverride(null);
  const r: Run = { stderr: '', exited: false, bundler: [], billing: [], callData: '' };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v1/billing/status')) {
      r.billing.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
      if (billing === 'throw') throw new Error('network down');
      return json(billing.body, billing.status);
    }
    const req = JSON.parse(String(init?.body ?? '{}'));
    const reply = (result: unknown) => json({ jsonrpc: '2.0', id: req.id ?? 1, result });
    // Smart Account derivation: a read against the public chain RPC.
    if (req.params?.[0]?.data?.startsWith('0x8cb84e18')) return reply('0x' + '0'.repeat(24) + SMART_ACCOUNT.slice(2));
    r.bundler.push(req.method);
    if (req.method === 'pimlico_getUserOperationGasPrice') return reply({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (req.method === 'eth_getCode') return reply('0x1234');
    if (req.method === 'eth_call') return reply('0x0');
    if (req.method === 'eth_estimateUserOperationGas') {
      return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
    }
    r.callData ||= String(req.params?.[0]?.callData ?? '').toLowerCase();
    return json({ jsonrpc: '2.0', id: req.id ?? 1, error: { message: 'stop here' } });
  }) as typeof fetch;

  const saved = { argv: process.argv, exit: process.exit, err: process.stderr.write, log: console.error };
  process.argv = ['node', 'tr-cli.js', ...argv];
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  process.stderr.write = ((s: string) => { r.stderr += s; return true; }) as typeof process.stderr.write;
  console.error = (...a: unknown[]) => { r.stderr += a.join(' ') + '\n'; };
  try {
    await main();
  } catch {
    r.exited = true;
  } finally {
    process.argv = saved.argv;
    process.exit = saved.exit;
    process.stderr.write = saved.err;
    console.error = saved.log;
  }
  return r;
}

const ok = (address: unknown): Billing => ({ status: 200, body: { tier: 'free', chain_id: 100, data_edge_address: address } });

const BROKEN: Array<[string, Billing]> = [
  ['network error', 'throw'],
  ['HTTP 500', { status: 500, body: {} }],
  ['no data_edge_address', ok(undefined)],
  ['malformed data_edge_address', ok('0x1234')],
];
const WRITES: string[][] = [
  ['remember', 'a test fact'],
  ['forget', FACT_ID],
  ['pin', FACT_ID],
  ['unpin', FACT_ID],
  ['retype', FACT_ID, 'preference'],
  ['set_scope', FACT_ID, 'work'],
];

// A warm cache from another environment must not route a write.
fs.mkdirSync(path.dirname(BILLING_CACHE_PATH), { recursive: true });
const staleCache = JSON.stringify({ tier: 'free', data_edge_address: CACHED_EDGE, chain_id: 100, checked_at: Date.now() });
fs.writeFileSync(BILLING_CACHE_PATH, staleCache);

for (const [label, billing] of BROKEN) {
  for (const argv of WRITES) {
    const r = await run(argv, billing);
    assert(
      r.exited && r.bundler.length === 0 && r.stderr.includes('TOTALRECLAW_DATA_EDGE_ADDRESS'),
      `${argv[0]}, ${label}: stops before the bundler and names the override`,
    );
  }
}

for (const argv of WRITES.slice(0, 2)) {
  const r = await run(argv, ok(RELAY_EDGE));
  assert(
    r.callData.includes(RELAY_EDGE.slice(2)) && !r.callData.includes(BUILT_IN) && !r.callData.includes(CACHED_EDGE.slice(2)),
    `${argv[0]}: targets the address from the fresh billing answer`,
  );
  assert(
    r.billing.length === 1 &&
      r.billing[0].url === `http://relay.test/v1/billing/status?wallet_address=${SMART_ACCOUNT}` &&
      /^Bearer [0-9a-f]{64}$/.test(r.billing[0].auth ?? ''),
    `${argv[0]}: one authenticated billing request for the Smart Account`,
  );
}
assert(fs.readFileSync(BILLING_CACHE_PATH, 'utf-8') === staleCache, 'the CLI leaves the billing cache as it was');

process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = ENV_EDGE;
{
  const down = await run(['forget', FACT_ID], 'throw');
  assert(down.callData.includes(ENV_EDGE.slice(2)), 'override set, billing down: writes to the override');
  assert(/warning/i.test(down.stderr), 'override set, billing down: warns');
  const up = await run(['forget', FACT_ID], ok(RELAY_EDGE));
  assert(up.callData.includes(ENV_EDGE.slice(2)), 'override set, billing up: the override still wins');
}
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;

for (const argv of [['status', '--json'], ['--help']]) {
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  const r = await run(argv, 'throw');
  process.stdout.write = write;
  assert(!r.exited && r.billing.length === 0, `${argv[0]}: does not ask billing`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`# ${n - failures}/${n} passed`);
process.exit(failures > 0 ? 1 : 0);
