// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. It sets env vars before the CLI loads and mocks the network.
/**
 * #1020: `tr forget` and `memory_forget` remove the decision-log rows of what
 * they removed. Drives the real CLI `main()` and the real tool against a mocked
 * relay, subgraph and bundler. No chain writes.
 *
 * Run with: npx tsx cli/tr-cli-forget-log.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-forget-log-'));
process.env.HOME = TMP;
process.env.TOTALRECLAW_STATE_DIR = TMP;
process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(TMP, 'credentials.json');
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
// Public BIP-39 test vector.
const MNEMONIC = 'test test test test test test test test test test test junk';
fs.writeFileSync(process.env.TOTALRECLAW_CREDENTIALS_PATH, JSON.stringify({ mnemonic: MNEMONIC, userId: 'u-test' }));

const { main } = await import('./tr-cli.js');
const { buildNativeForget } = await import('../memory/forget-runtime.js');
const { deriveKeys, encrypt } = await import('../crypto/vault-crypto.js');

const keys = deriveKeys(MNEMONIC);
/** The Smart Account of the test phrase's key. */
const SMART_ACCOUNT = '0xa3abdc7f6334cd3ee466a115f30522377787c024';
const LOG = path.join(TMP, 'decisions.jsonl');
const id = (n: number): string => `0b9f2c1e-1111-4222-8333-4444555566${String(n).padStart(2, '0')}`;

let failures = 0;
let n = 0;
function check(cond: boolean, name: string): void {
  n++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

// -- the mocked network ------------------------------------------------------
const vault = new Map<string, { text: string; isActive: boolean }>();
const row = (factId: string) => ({
  id: factId,
  owner: SMART_ACCOUNT,
  encryptedBlob:
    '0x' +
    Buffer.from(
      encrypt(
        JSON.stringify({ id: factId, text: vault.get(factId)!.text, type: 'claim', source: 'user', created_at: '2026-01-01T00:00:00Z', schema_version: '1.0' }),
        keys.encryptionKey,
      ),
      'base64',
    ).toString('hex'),
  decayScore: '1',
  timestamp: '1780000000',
  createdAt: '1780000000',
  isActive: vault.get(factId)!.isActive,
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20) });
  }
  if (url.includes('/v1/subgraph')) {
    const { query, variables } = JSON.parse(String(init?.body ?? '{}'));
    const active = [...vault.keys()].filter((k) => vault.get(k)!.isActive).sort();
    const sweep = String(query).includes('ForgetSweepRows') && !variables.lastId;
    const facts = variables?.ids ? variables.ids.filter((k: string) => vault.has(k)).map(row) : sweep ? active.map(row) : [];
    return json({ data: { facts } });
  }
  const req = JSON.parse(String(init?.body ?? '{}'));
  const reply = (result: unknown) => json({ jsonrpc: '2.0', id: req.id ?? 1, result });
  if (req.method === 'pimlico_getUserOperationGasPrice') return reply({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
  if (req.method === 'eth_getCode') return reply('0x1234');
  if (req.method === 'eth_call') return reply('0x0');
  if (req.method === 'eth_estimateUserOperationGas') {
    return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
  }
  if (req.method === 'pm_sponsorUserOperation') {
    return reply({
      callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000',
      paymaster: '0x' + '33'.repeat(20), paymasterData: '0x',
      paymasterVerificationGasLimit: '0x10000', paymasterPostOpGasLimit: '0x1000',
    });
  }
  if (req.method === 'eth_sendUserOperation') return reply('0x' + '44'.repeat(32));
  if (req.method === 'eth_getUserOperationReceipt') return reply({ success: true, receipt: { transactionHash: '0x' + '55'.repeat(32) } });
  return reply(null);
}) as typeof fetch;

// -- the decision log ---------------------------------------------------------
const claim = (text: string): string => JSON.stringify({ t: text, c: 'pref' });
const logRow = (loser: string, winner: string, fields: Record<string, unknown>): string =>
  JSON.stringify({ ts: 1, entity_id: 'e', new_claim_id: winner, existing_claim_id: loser, similarity: 0.5, action: 'supersede_existing', mode: 'active', ...fields });
const enc = (text: string, key: Buffer = keys.encryptionKey) => ({ loser_claim_enc: encrypt(claim(text), key) });
const losers = (): string =>
  fs.readFileSync(LOG, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l).existing_claim_id).join();

/** A target with an exact copy, and rows for each rule. */
function arrange(target: string, copy: string): void {
  vault.clear();
  vault.set(target, { text: 'User likes scuba diving', isActive: true });
  vault.set(copy, { text: 'User likes scuba diving', isActive: true });
  fs.writeFileSync(
    LOG,
    [
      logRow(target, 'w1', enc('an older wording')),
      logRow('older-id', target, enc('User likes scuba diving')),
      logRow(copy, 'w2', enc('something else')),
      logRow('kept', target, enc('the memory it replaced')),
      logRow('theirs', 'w3', enc('User likes scuba diving', Buffer.alloc(32, 9))),
      logRow('plain', 'w4', { loser_claim_json: claim('unrelated') }),
    ].map((l) => `${l}\n`).join(''),
  );
}

async function cli(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const r = { stdout: '', stderr: '', exitCode: undefined as number | undefined };
  const saved = { argv: process.argv, exit: process.exit, out: process.stdout.write, err: process.stderr.write };
  process.argv = ['node', 'tr-cli.js', ...argv];
  process.exit = ((code?: number) => { r.exitCode ??= code; throw new Error(`exit ${code}`); }) as typeof process.exit;
  process.stdout.write = ((s: string) => { r.stdout += s; return true; }) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => { r.stderr += s; return true; }) as typeof process.stderr.write;
  try {
    await main();
  } catch {
    // die() exits.
  } finally {
    process.argv = saved.argv;
    process.exit = saved.exit;
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
  return r;
}

// -- tr forget ----------------------------------------------------------------
arrange(id(1), id(2));
const forgot = await cli(['forget', '--json', id(1)]);
const answer = JSON.parse(forgot.stdout.trim().split('\n').pop() || '{}');
check(answer.ok === true && answer.also_removed?.join() === id(2), `cli: the memory and its copy are removed (${forgot.stderr.trim()})`);
check(losers() === 'kept,theirs,plain', 'cli: rows go by id, by copy and by text; the winner keeps its row');
check(answer.decision_log_rows_not_opened === 1, 'cli: the answer counts the rows it could not open');
check(!fs.readFileSync(LOG, 'utf-8').includes('loser_claim_json'), 'cli: old rows are encrypted');

// A replaced memory is not active any more, but its row is still there.
vault.clear();
vault.set(id(3), { text: 'replaced', isActive: false });
fs.writeFileSync(LOG, `${logRow(id(3), 'w', enc('replaced'))}\n${logRow('kept', 'w', enc('other'))}\n`);
const gone = await cli(['forget', id(3)]);
check(gone.exitCode === 1 && losers() === 'kept', 'cli: an inactive memory loses its row');
check(fs.readFileSync(LOG, 'utf-8').includes('"kept"'), 'cli: and no other row');

// -- memory_forget ------------------------------------------------------------
const tool = buildNativeForget({
  ensureInit: async () => {},
  account: () => ({
    owner: SMART_ACCOUNT,
    authKeyHex: keys.authKey.toString('hex'),
    encryptionKey: keys.encryptionKey,
    dedupKey: keys.dedupKey,
    lshHash: () => [],
  }),
});
arrange(id(4), id(5));
const out = await tool(id(4));
check(out.deleted === true && out.also_removed?.join() === id(5), `tool: the memory and its copy are removed (${out.error ?? out.reason ?? ''})`);
check(losers() === 'kept,theirs,plain', 'tool: rows go by id, by copy and by text');
check(out.decision_log_rows_not_opened === 1, 'tool: the answer counts the rows it could not open');

vault.clear();
vault.set(id(6), { text: 'replaced', isActive: false });
fs.writeFileSync(LOG, `${logRow(id(6), 'w', enc('replaced'))}\n`);
const notFound = await tool(id(6));
check(notFound.deleted !== true && losers() === '', 'tool: an inactive memory loses its row');

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n# ${n - failures} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
