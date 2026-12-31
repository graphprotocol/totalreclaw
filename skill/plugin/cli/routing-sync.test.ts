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
const { CONFIG, setDataEdgeAddressOverride, __resetChainIdOverrideForTests } = await import('../config.js');
const { BILLING_CACHE_PATH, readBillingCache, resetBillingCacheReadOnlyForTests } = await import('../billing/billing-cache.js');
const { importRoutingPlan } = await import('../billing/routing.js');
const { __resetDataEdgeRefetchForTests } = await import('../subgraph/subgraph-store.js');
const { deriveKeys, encrypt } = await import('../crypto/crypto.js');
const core = await import('@totalreclaw/core');

const RELAY_EDGE = '0x' + '1234567890'.repeat(4);
const CACHED_EDGE = '0x' + '9999999999'.repeat(4);
const ENV_EDGE = '0x' + 'abcdefabcd'.repeat(4);
const BUILT_IN = core.getDataEdgeAddress().toLowerCase().slice(2);
/** The Smart Account of the test phrase's key. */
const SMART_ACCOUNT = '0xa3abdc7f6334cd3ee466a115f30522377787c024';
const FACT_ID = '0b9f2c1e-1111-4222-8333-444455556666';

let failures = 0;
let n = 0;
function assert(cond: boolean, name: string): void {
  n++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

type Answer = 'throw' | 'stall' | { status: number; body: unknown };
/** A list is answered in order; its last entry repeats. */
type Billing = Answer | Answer[];
interface Run {
  stderr: string;
  exited: boolean;
  exitCode: number | undefined;
  stdout: string;
  /** JSON-RPC methods sent to the bundler. */
  bundler: string[];
  billing: Array<{ url: string; auth: string | undefined }>;
  callData: string;
  /** The callData of every UserOp that asked for sponsorship. */
  sponsored: string[];
}

// A stored fact the curation commands can read, encrypted with the test vector's key.
const keys = deriveKeys(JSON.parse(fs.readFileSync(process.env.TOTALRECLAW_CREDENTIALS_PATH, 'utf-8')).mnemonic);
const storedBlob = (pinned: boolean): string =>
  Buffer.from(
    encrypt(
      JSON.stringify({ id: FACT_ID, text: 'a stored fact', type: 'claim', source: 'user', created_at: '2026-01-01T00:00:00Z', schema_version: '1.0', ...(pinned ? { pin_status: 'pinned' } : {}) }),
      keys.encryptionKey,
    ),
    'base64',
  ).toString('hex');

async function run(argv: string[], billing: Billing, opts: { refuse?: string } = {}): Promise<Run> {
  const pinned = argv[0] === 'unpin';
  setDataEdgeAddressOverride(null);
  __resetChainIdOverrideForTests();
  resetBillingCacheReadOnlyForTests();
  __resetDataEdgeRefetchForTests();
  const r: Run = { stderr: '', stdout: '', exited: false, exitCode: undefined, bundler: [], billing: [], callData: '', sponsored: [] };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // A relay without sign-in.
    if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
    if (url.includes('/v1/billing/status')) {
      r.billing.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
      const answer: Answer = Array.isArray(billing) ? billing[Math.min(r.billing.length, billing.length) - 1] : billing;
      if (answer === 'throw') throw new Error('network down');
      if (answer === 'stall') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        });
      }
      return json(answer.body, answer.status);
    }
    if (url.includes('/v1/subgraph')) {
      const { query, variables } = JSON.parse(String(init?.body ?? '{}'));
      const row = (id: string) => ({ id, owner: variables.owner, encryptedBlob: '0x' + storedBlob(pinned), decayScore: '1', timestamp: '1', createdAt: '1', isActive: true, indexScheme: 1 });
      // `forget` also walks the vault: its one row, then an empty page.
      const sweep = String(query).includes('ForgetSweepRows') && !variables.lastId;
      const facts = variables?.ids ? [row(variables.ids[0])] : sweep ? [row(FACT_ID)] : [];
      return json({ data: { facts } });
    }
    const req = JSON.parse(String(init?.body ?? '{}'));
    const reply = (result: unknown) => json({ jsonrpc: '2.0', id: req.id ?? 1, result });
    r.bundler.push(req.method);
    if (req.method === 'pimlico_getUserOperationGasPrice') return reply({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (req.method === 'eth_getCode') return reply('0x1234');
    if (req.method === 'eth_call') return reply('0x0');
    if (req.method === 'eth_estimateUserOperationGas') {
      return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
    }
    r.callData ||= String(req.params?.[0]?.callData ?? '').toLowerCase();
    r.sponsored.push(String(req.params?.[0]?.callData ?? '').toLowerCase());
    if (opts.refuse) {
      return json({ jsonrpc: '2.0', id: req.id ?? 1, error: { message: opts.refuse, data: { reason: opts.refuse } } });
    }
    return json({ jsonrpc: '2.0', id: req.id ?? 1, error: { message: 'stop here' } });
  }) as typeof fetch;

  const saved = { argv: process.argv, exit: process.exit, out: process.stdout.write, err: process.stderr.write, log: console.error };
  process.stdout.write = ((s: string) => {
    // Test lines go through console.log; keep only what the CLI writes.
    r.stdout += s;
    return true;
  }) as typeof process.stdout.write;
  process.argv = ['node', 'tr-cli.js', ...argv];
  process.exit = ((code?: number) => { r.exitCode ??= code; throw new Error(`exit ${code}`); }) as typeof process.exit;
  process.stderr.write = ((s: string) => { r.stderr += s; return true; }) as typeof process.stderr.write;
  console.error = (...a: unknown[]) => { r.stderr += a.join(' ') + '\n'; };
  try {
    await main();
  } catch {
    r.exited = true;
  } finally {
    process.argv = saved.argv;
    process.exit = saved.exit;
    process.stdout.write = saved.out;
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
      r.exitCode === 1 && r.bundler.length === 0 && r.stderr.includes('TOTALRECLAW_DATA_EDGE_ADDRESS'),
      `${argv[0]}, ${label}: stops before the bundler and names the override`,
    );
  }
}

for (const argv of WRITES) {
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

// ── Answers that cannot route a write ──────────────────────────────────────
const body = (b: unknown): Billing => ({ status: 200, body: b });
const UNUSABLE: Array<[string, Billing]> = [
  ['null body', body(null)],
  ['zero address', ok('0x' + '0'.repeat(40))],
  ['no chain_id', body({ data_edge_address: RELAY_EDGE })],
  ['string chain_id', body({ chain_id: '100', data_edge_address: RELAY_EDGE })],
  ['fractional chain_id', body({ chain_id: 1.5, data_edge_address: RELAY_EDGE })],
  ['chain without an RPC', body({ chain_id: 1, data_edge_address: RELAY_EDGE })],
];
for (const [label, billing] of UNUSABLE) {
  const r = await run(['remember', 'a test fact'], billing);
  assert(r.exitCode === 1 && r.bundler.length === 0 && r.stderr.includes('Nothing was written'), `${label}: stops before the bundler`);
}
{
  await run(['forget', FACT_ID], body({ chain_id: 84532, data_edge_address: RELAY_EDGE }));
  assert(CONFIG.chainId === 84532, 'the chain comes from the billing answer');
}
for (const bad of ['0x1234', '   ', '0x' + '0'.repeat(40)]) {
  process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = bad;
  const r = await run(['forget', FACT_ID], ok(RELAY_EDGE));
  assert(r.exitCode === 1 && r.bundler.length === 0, `override ${JSON.stringify(bad)}: refused`);
}
process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = ENV_EDGE;
{
  const r = await run(['forget', FACT_ID], body({ chain_id: 84532 }));
  assert(r.callData.includes(ENV_EDGE.slice(2)) && CONFIG.chainId === 84532, 'override set, answer without address: its chain_id applies');
  const wrong = await run(['forget', FACT_ID], body({ chain_id: 1 }));
  assert(wrong.exitCode === 1 && wrong.bundler.length === 0, 'override set, unsupported chain_id: refused');
}
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;

// ── A sponsorship rejection never touches the shared cache ─────────────────
{
  fs.writeFileSync(BILLING_CACHE_PATH, staleCache);
  const r = await run(['forget', FACT_ID], ok(RELAY_EDGE), { refuse: 'sponsorship_call_not_allowed' });
  assert(r.billing.length === 2, 'sponsorship rejection: billing is asked again');
  assert(fs.existsSync(BILLING_CACHE_PATH) && fs.readFileSync(BILLING_CACHE_PATH, 'utf-8') === staleCache, 'sponsorship rejection: the billing cache is neither deleted nor written');
}

{
  const NEW_EDGE = '0x' + '5555555555'.repeat(4);
  fs.writeFileSync(BILLING_CACHE_PATH, staleCache);
  const r = await run(['forget', FACT_ID], [ok(RELAY_EDGE), ok(NEW_EDGE)], { refuse: 'sponsorship_call_not_allowed' });
  assert(r.sponsored.length === 2 && r.sponsored[0].includes(RELAY_EDGE.slice(2)) && r.sponsored[1].includes(NEW_EDGE.slice(2)), 'sponsorship rejection: retried once against the new address');
  assert(fs.readFileSync(BILLING_CACHE_PATH, 'utf-8') === staleCache, 'new address in the CLI: the billing cache is as it was');
}

// ── Export needs no write routing ──────────────────────────────────────────
{
  const r = await run(['export', '--json'], 'throw');
  assert(!r.exited && r.billing.length === 0 && r.stdout.includes('"count"'), 'export works with billing down');
}

// ── --json failures ────────────────────────────────────────────────────────
for (const argv of [['remember', '--json', 'a test fact'], ['pin', '--json', FACT_ID], ['forget', '--json']]) {
  const r = await run(argv, 'throw');
  let parsed: { ok?: unknown; error?: unknown } = {};
  try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }
  assert(r.exitCode === 1 && parsed.ok === false && typeof parsed.error === 'string', `${argv[0]} --json: prints {ok:false,error} and exits 1`);
}

// ── A stalled relay ────────────────────────────────────────────────────────
{
  const started = Date.now();
  const r = await Promise.race([
    run(['forget', FACT_ID], 'stall'),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
  ]);
  assert(r !== null && r.exitCode === 1 && Date.now() - started < 7_000, 'stalled billing: gives up after 5 s');
}

// ── `openclaw totalreclaw import` routing ───────────────────────────────────
{
  // The CLI runs above left the cache read-only.
  resetBillingCacheReadOnlyForTests();
  const { setBillingCacheReadOnly, writeBillingCache, invalidateBillingCache } = await import('../billing/billing-cache.js');
  setBillingCacheReadOnly();
  const plan = (billing: Billing) => {
    setDataEdgeAddressOverride(null);
    __resetChainIdOverrideForTests();
    globalThis.fetch = (async () => {
      if (billing === 'throw' || billing === 'stall') throw new Error('network down');
      return new Response(JSON.stringify(billing.body), { status: billing.status });
    }) as typeof fetch;
    if (Array.isArray(billing)) throw new Error('one answer only');
    return importRoutingPlan({ relayUrl: 'http://relay.test', walletAddress: SMART_ACCOUNT, authKeyHex: 'ab'.repeat(32), warn: () => {} });
  };
  fs.writeFileSync(BILLING_CACHE_PATH, staleCache);
  const down = await plan('throw');
  assert(!!down.routingProblem && down.tier === null, 'import, billing down: no routing, even with a warm cache');
  assert(!!(await plan(ok(undefined))).routingProblem, 'import, answer without address: no routing');
  const up = await plan(body({ tier: 'pro', chain_id: 100, data_edge_address: RELAY_EDGE }));
  assert(!up.routingProblem && up.tier === 'pro' && CONFIG.dataEdgeAddress === '', 'import, good answer: tier and routing');
  const { getSubgraphConfig } = await import('../subgraph/subgraph-store.js');
  assert(getSubgraphConfig().dataEdgeAddress === RELAY_EDGE, 'import: writes target the answered contract');
  readBillingCache();
  assert(getSubgraphConfig().dataEdgeAddress === RELAY_EDGE, 'import: a later cache read does not replace the routing');
  writeBillingCache({ tier: 'pro', free_writes_used: 0, free_writes_limit: 1, checked_at: Date.now() });
  invalidateBillingCache();
  assert(fs.readFileSync(BILLING_CACHE_PATH, 'utf-8') === staleCache, 'read-only cache: no write, no delete');
  resetBillingCacheReadOnlyForTests();

  const src = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
  assert(/getImportPlan[\s\S]{0,900}importRoutingPlan\(/.test(src), 'index.ts: the import plan takes its routing from the billing answer');
}

// ── An unknown route blocks the import before it writes ─────────────────────
{
  const { configureImportRuntime, handlePluginImportFrom } = await import('../import/import-runtime.js');
  let stored = 0;
  configureImportRuntime({
    storeExtractedFacts: async (facts) => { stored += facts.length; return facts.length; },
    getImportPlan: async () => ({ managed: true, tier: 'pro', routingProblem: 'billing status returned HTTP 500' }),
  });
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const content = JSON.stringify([{ id: '1', memory: 'the user prefers tea over coffee' }]);
  const r = await handlePluginImportFrom({ source: 'mem0', content }, quiet);
  assert(r.success === false && r.blocked === true && r.reason === 'routing_unknown' && stored === 0, 'import without routing: blocked, nothing stored');
}

// ── The gateway paths (no read-only flag) ──────────────────────────────────
{
  resetBillingCacheReadOnlyForTests();
  setDataEdgeAddressOverride(null);
  __resetChainIdOverrideForTests();
  const { writeBillingCache, cachedPlanTier, setBillingCacheReadOnly } = await import('../billing/billing-cache.js');
  const answer = (chain_id?: number, data_edge_address?: string) =>
    ({ tier: 'pro', free_writes_used: 0, free_writes_limit: 1, chain_id, data_edge_address, checked_at: Date.now() });
  const saved = () => JSON.parse(fs.readFileSync(BILLING_CACHE_PATH, 'utf-8'));
  fs.rmSync(BILLING_CACHE_PATH, { force: true });
  writeBillingCache(answer(84532, RELAY_EDGE));
  assert(CONFIG.chainId === 84532 && CONFIG.dataEdgeAddress === '' && saved().data_edge_address === RELAY_EDGE, 'gateway: a valid pair is taken and saved');
  const { getSubgraphConfig: cfg } = await import('../subgraph/subgraph-store.js');
  const kept = () => cfg().dataEdgeAddress === RELAY_EDGE && CONFIG.chainId === 84532;
  for (const [label, chain, address] of [
    ['zero address', 100, '0x' + '0'.repeat(40)],
    ['no address', 100, undefined],
    ['unsupported chain', 8453, CACHED_EDGE],
    ['no chain', undefined, CACHED_EDGE],
  ] as const) {
    writeBillingCache(answer(chain, address));
    assert(kept(), `gateway, ${label}: the pair from before stays`);
    assert(saved().chain_id === 84532 && saved().data_edge_address === RELAY_EDGE, `gateway, ${label}: the invalid fields are not saved`);
    fs.writeFileSync(BILLING_CACHE_PATH, JSON.stringify(answer(chain, address)));
    readBillingCache();
    assert(kept(), `gateway, ${label} in the cache file: the pair from before stays`);
    fs.writeFileSync(BILLING_CACHE_PATH, JSON.stringify(answer(84532, RELAY_EDGE)));
  }
  // A restart: nothing in memory, the next answer is invalid.
  setDataEdgeAddressOverride(null);
  __resetChainIdOverrideForTests();
  writeBillingCache(answer(100, undefined));
  assert(kept(), 'gateway, invalid answer after a restart: the saved pair applies');
  fs.writeFileSync(BILLING_CACHE_PATH, JSON.stringify(answer(100, CACHED_EDGE)));
  assert(cachedPlanTier() === 'pro' && kept(), 'gateway: the cached plan is read without its routing');
  setBillingCacheReadOnly();
  assert(cachedPlanTier() === null, 'CLI: no plan from the gateway cache');
  resetBillingCacheReadOnlyForTests();
  setDataEdgeAddressOverride(null);
  __resetChainIdOverrideForTests();

  const { refetchDataEdgeAddress } = await import('../billing/dataedge-refresh.js');
  fs.writeFileSync(BILLING_CACHE_PATH, staleCache);
  globalThis.fetch = (async () => new Response(JSON.stringify({ chain_id: 84532, data_edge_address: RELAY_EDGE }))) as typeof fetch;
  const fresh = await refetchDataEdgeAddress({ relayUrl: 'http://relay.test', walletAddress: SMART_ACCOUNT, expectedChainId: 100 });
  assert(fresh?.chainId === 84532 && !fs.existsSync(BILLING_CACHE_PATH), 'gateway: an answer for another chain is not stored');

  for (const [label, bad] of [
    ['null body', null],
    ['zero address', { chain_id: 100, data_edge_address: '0x' + '0'.repeat(40) }],
    ['no chain_id', { data_edge_address: RELAY_EDGE }],
    ['unsupported chain_id', { chain_id: 1, data_edge_address: RELAY_EDGE }],
  ] as const) {
    globalThis.fetch = (async () => new Response(JSON.stringify(bad))) as typeof fetch;
    const got = await refetchDataEdgeAddress({ relayUrl: 'http://relay.test', walletAddress: SMART_ACCOUNT, expectedChainId: 100 });
    assert(got === null && !fs.existsSync(BILLING_CACHE_PATH), `re-read, ${label}: no address, nothing stored`);
  }
  {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
    const started = Date.now();
    const got = await Promise.race([
      refetchDataEdgeAddress({ relayUrl: 'http://relay.test', walletAddress: SMART_ACCOUNT, expectedChainId: 100 }),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 8_000)),
    ]);
    assert(got === null && Date.now() - started < 7_000, 're-read, stalled relay: gives up after 5 s');
  }

  const { getSubgraphConfig, submitFactOnChain, submitFactBatchOnChain } = await import('../subgraph/subgraph-store.js');
  let requests = 0;
  globalThis.fetch = (async () => { requests++; throw new Error('no network'); }) as typeof fetch;
  process.env.TOTALRECLAW_DATA_EDGE_ADDRESS = '0x1234';
  for (const [label, submit] of [
    ['single', () => submitFactOnChain(Buffer.from('x'), getSubgraphConfig())],
    ['batch', () => submitFactBatchOnChain([Buffer.from('x'), Buffer.from('y')], getSubgraphConfig())],
  ] as const) {
    let message = '';
    try { await submit(); } catch (err) { message = String(err); }
    assert(message.includes('TOTALRECLAW_DATA_EDGE_ADDRESS') && requests === 0, `gateway ${label} submit: a bad override stops before any request`);
  }
  delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;

  const index = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
  const billingRequests = index.split('/v1/billing/status?wallet_address=').slice(1);
  assert(billingRequests.length > 0 && billingRequests.every((s) => s.slice(0, 400).includes('AbortSignal.timeout(BILLING_TIMEOUT_MS)')), 'index.ts: every billing request has the 5 s limit');
  assert(!index.includes('deleteFileIfExists(BILLING_CACHE_PATH)'), 'index.ts: the billing cache is deleted only through invalidateBillingCache');
}

for (const argv of [['status', '--json'], ['--help']]) {
  const r = await run(argv, 'throw');
  assert(!r.exited && r.billing.length === 0, `${argv[0]}: does not ask billing`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`# ${n - failures}/${n} passed`);
process.exit(failures > 0 ? 1 : 0);
