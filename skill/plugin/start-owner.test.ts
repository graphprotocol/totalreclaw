// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * The Smart Account address is computed from the key of the phrase: no network
 * call, never a saved address, and not held by the relay. Without it (here: core made to fail) nothing
 * is saved or searched. The real tools and hooks from `register()`.
 *
 * Run with: npx tsx start-owner.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-start-owner-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// An install that has run before, so that what was said here is read.
fs.writeFileSync(path.join(dir, 'groups-marks.json'), JSON.stringify({ marks: {}, before: 0, gateSince: 1 }));
/** The Smart Account of the test phrase's key. */
const SA = '0xa3abdc7f6334cd3ee466a115f30522377787c024';
// Public BIP-39 test vector. The saved address is not this account's: it must not be used.
fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
  mnemonic: 'test test test test test test test test test test test junk',
  userId: 'u-test',
  salt: Buffer.alloc(32, 1).toString('base64'),
  scope_address: '0x' + 'b2'.repeat(20),
}), { mode: 0o600 });
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9',
  TOTALRECLAW_RPC_URL: 'http://127.0.0.1:9/rpc',
  TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  TOTALRECLAW_EXTRACT_INTERVAL: '1',
});

/** `false`: core cannot compute an address. */
let computes = false;
const core = createRequire(import.meta.url)('@totalreclaw/core') as { smartAccountAddress: (owner: string) => string };
const compute = core.smartAccountAddress;
core.smartAccountAddress = (owner) => {
  if (!computes) throw new Error('cannot compute');
  return compute(owner);
};
let prompts: string[] = [];
/** Every request that is not for the model. */
const relay: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (url.includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  relay.push(`${url} ${init?.body ?? ''}`);
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  return json({ data: { facts: [], blindIndexes: [] } });
}) as typeof fetch;

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const { default: plugin } = await import('./index.js');
type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
const hooks = new Map<string, Hook>();
const factories: Array<() => unknown> = [];
let service: { start: () => void; stop: () => void } | undefined;
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/llm', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  registerMemoryCapability: noop,
  // The command line session: a direct chat of the owner.
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: (f: (ctx: unknown) => unknown) => factories.push(() => f({ sessionKey: 'agent:main:main' })),
  registerService: (s: typeof service) => { service = s; },
  registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

const tools = factories.map((f) => f() as Tool);
const call = async (name: string, params: unknown): Promise<string> =>
  JSON.stringify(await tools.find((t) => t.name === name)!.execute('c', params));
const FACT_ID = '11111111-2222-4333-8444-555555555555';
const UNREACHABLE = 'The memory service cannot be reached now';

// --- The address cannot be computed ---
const [search, save] = await Promise.all([
  call('memory_search', { query: 'tea' }),
  call('memory_save', { text: 'The user prefers green tea', type: 'preference', importance: 8 }),
]);
assert(search.includes('unavailable\\":true') && search.includes(UNREACHABLE), `memory_search says unavailable (${search.slice(0, 160)})`);
assert(save.includes(`${UNREACHABLE}, so nothing was saved or changed`), `memory_save says nothing was saved (${save.slice(0, 160)})`);
for (const [name, params] of [
  ['memory_get', { path: FACT_ID }],
  ['memory_pin', { fact_id: FACT_ID }],
  ['memory_forget', { memory_id: FACT_ID }],
] as const) {
  const out = await call(name, params);
  assert(out.includes(UNREACHABLE), `${name} says so too (${out.slice(0, 160)})`);
}

const session = { sessionKey: 'agent:main:main' };
const history = [
  { role: 'user', content: 'a1 is what I tell you now' },
  { role: 'assistant', content: 'Noted.' },
];
await hooks.get('agent_end')!({ messages: [...history], success: true }, session);
assert(prompts.length === 0, 'automatic extraction does not read the turn');
// The other readers must not move past a turn that the hook only holds (#929).
assert(fs.readFileSync(path.join(dir, 'extract-hook.active'), 'utf8') === 'read', 'the hook says that it cannot store');
await hooks.get('before_compaction')!({ messages: [...history] }, session);
await hooks.get('before_reset')!({ messages: [...history] }, { sessionKey: 'agent:main:test:direct:two' });
assert(prompts.length === 0, 'compaction and reset do not read it either');
const told = JSON.stringify(await hooks.get('before_prompt_build')!({ prompt: 'what tea do I like to drink', messages: [] }, session));
assert(told.includes('do not say that there are no memories'), `the model is told that memory cannot be reached (${told?.slice(0, 160)})`);
const { withoutInjectedBlocks } = await import('./extraction/injected-blocks.js');
assert(withoutInjectedBlocks(`${JSON.parse(told || '{}').prependContext}\nmy question`).trim() === 'my question', 'and the line is not captured');

// The reader of the session files leaves its mark where it is.
const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
fs.mkdirSync(sessions, { recursive: true });
const trajectory = path.join(sessions, 's.trajectory.jsonl');
fs.writeFileSync(trajectory, [
  { type: 'prompt.submitted', data: { prompt: 'p1 is what I tell you now' } },
  { type: 'model.completed', data: { assistantTexts: ['Noted.'] } },
].map((e) => JSON.stringify(e)).join('\n') + '\n');
const stateFile = path.join(dir, 'extract-state.json');
const mark = JSON.stringify({ [trajectory]: { offset: 0, turnsAccum: 0 } });
fs.writeFileSync(stateFile, mark);
service!.start();
await new Promise((r) => setTimeout(r, 6_000)); // its first poll comes after 5 s
assert(prompts.length === 0 && fs.readFileSync(stateFile, 'utf8') === mark, 'the session file reader did not move');
service!.stop();

assert(!relay.some((r) => /billing|subgraph|bundler/.test(r)), `no billing call, query or write (${relay.join(' | ').slice(0, 200)})`);

// --- A new process state, and computing works again ---
const { __resetForTesting } = await import('./index.js');
__resetForTesting();
await call('memory_search', { query: 'tea' });
computes = true;
relay.length = 0;
const found = await call('memory_search', { query: 'tea' });
assert(!found.includes(UNREACHABLE), `the next call computes it (${found.slice(0, 160)})`);
const queries = relay.filter((r) => r.includes('/v1/subgraph'));
const owned = queries.filter((q) => q.includes('\\"owner\\":') || q.includes('"owner":'));
assert(owned.length > 0 && owned.every((q) => q.includes(SA)) && !queries.join().includes('u-test'), 'the queries are for the Smart Account');
history.push({ role: 'user', content: 'a2 is what I tell you now' }, { role: 'assistant', content: 'Noted.' });
prompts = [];
await hooks.get('agent_end')!({ messages: [...history], success: true }, session);
assert(prompts.join().includes('a1 is what') && prompts.join().includes('a2 is what'), 'the turn from the outage is read later');

// --- A saved address is never used ---
const file = path.join(dir, 'credentials.json');
const bound = JSON.parse(fs.readFileSync(file, 'utf8'));
assert(bound.scope_address === SA && bound.scope_address_eoa === '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', 'the address is saved with the phrase it belongs to');
const wrong = JSON.stringify({ ...bound, scope_address: '0x' + 'd4'.repeat(20) });
__resetForTesting();
computes = false;
fs.writeFileSync(file, wrong);
assert((await call('memory_search', { query: 'tea' })).includes(UNREACHABLE), 'a saved address does not stand in');
__resetForTesting();
computes = true;
relay.length = 0;
await call('memory_search', { query: 'tea' });
assert(JSON.parse(fs.readFileSync(file, 'utf8')).scope_address === SA && !relay.join().includes('d4'.repeat(20)), 'a wrongly saved address is not asked about, and is overwritten');

// --- An interrupted import goes on when the address arrives ---
const { writeImportState, readImportState } = await import('./import/import-state-manager.js');
const now = new Date().toISOString();
writeImportState({
  import_id: 'imp-start', source: 'chatgpt', status: 'running', started_at: now, last_updated: now,
  total_chunks: 1, total_messages: 1, batch_done: 0, batch_total: 1, facts_stored: 0, facts_extracted: 0,
  dups_skipped: 0, errors: [], file_path: path.join(home, 'gone.json'), estimated_total_facts: 1,
  estimated_minutes: 1, estimated_completion_iso: now,
});
__resetForTesting();
fs.writeFileSync(file, JSON.stringify({ mnemonic: bound.mnemonic, userId: 'u-test' }));
computes = false;
service!.start();
await new Promise((r) => setTimeout(r, 1_000));
assert(readImportState('imp-start')!.status === 'running', 'no address: the import waits');
computes = true;
await call('memory_search', { query: 'tea' });
await new Promise((r) => setTimeout(r, 1_000));
assert(readImportState('imp-start')!.status === 'failed', 'with the address it is taken up again (here: its file is gone)');
service!.stop();

// --- The phrase changes while the gateway runs (the file removed, another paired) ---
__resetForTesting();
fs.writeFileSync(file, JSON.stringify({ mnemonic: bound.mnemonic, userId: 'u-test' }));
await call('memory_search', { query: 'tea' });
const { setRecoveryPhraseOverride } = await import('./config.js');
setRecoveryPhraseOverride(`${'abandon '.repeat(11)}about`); // what the pairing does
relay.length = 0;
const refused = await call('memory_save', { text: 'The user drinks oolong tea', type: 'preference', importance: 8 });
assert(refused.includes('Restart the gateway'), `the save says to restart (${refused.slice(0, 200)})`);
assert(!relay.join().includes('eth_sendUserOperation'), 'nothing is sent');
setRecoveryPhraseOverride(bound.mnemonic);

// --- The relay is down, or never answers: the address does not wait for it ---
const offline = globalThis.fetch;
for (const [name, answer, saved] of [
  ['refuses, known install', () => Promise.reject(new Error('refused')), { mnemonic: bound.mnemonic, userId: 'u-test' }],
  ['never answers, known install', () => new Promise<Response>(() => {}), { mnemonic: bound.mnemonic, userId: 'u-test' }],
  ['refuses, a file with only the phrase', () => Promise.reject(new Error('refused')), { mnemonic: bound.mnemonic }],
  ['never answers, a file with only the phrase', () => new Promise<Response>(() => {}), { mnemonic: bound.mnemonic }],
] as const) {
  __resetForTesting();
  fs.writeFileSync(file, JSON.stringify(saved));
  globalThis.fetch = answer as typeof fetch;
  lines.length = 0;
  void call('memory_search', { query: 'tea' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1_000));
  assert(lines.some((l) => l.includes(`Subgraph owner (Smart Account): ${SA}`)), `the relay ${name}: the address is there`);
  assert(JSON.parse(fs.readFileSync(file, 'utf8')).scope_address === SA, `the relay ${name}: it is saved`);
}
globalThis.fetch = offline;

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
