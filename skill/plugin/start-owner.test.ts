// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * The managed service without a Smart Account address: the chain RPC is down
 * when the plugin starts. The real tools and hooks from `register()`.
 *
 * Run with: npx tsx start-owner.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-start-owner-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// An install that has run before, so that what was said here is read.
fs.writeFileSync(path.join(dir, 'groups-marks.json'), JSON.stringify({ marks: {}, before: 0, gateSince: 1 }));
const SA = '0x' + 'a1'.repeat(20);
// Public BIP-39 test vector. The saved address is not this phrase's: it must not be used.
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

let rpc: 'down' | 'hang' | 'zero' | 'short' | 'up' = 'down';
let addressCalls = 0;
let prompts: string[] = [];
/** Every request that is not for the model or the address lookup. */
const relay: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (body.params?.[0]?.data?.startsWith('0x8cb84e18')) {
    addressCalls++;
    if (rpc === 'hang') await new Promise(() => {});
    if (rpc === 'zero' || rpc === 'short') return json({ jsonrpc: '2.0', id: 1, result: rpc === 'zero' ? '0x' + '0'.repeat(64) : '0x01' });
    return rpc === 'down' ? json({}, 503) : json({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + 'a1'.repeat(20) });
  }
  relay.push(`${url} ${init?.body ?? ''}`);
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  return json({ data: { facts: [], blindIndexes: [] } });
}) as typeof fetch;

/** The clock of the plugin, moved forward to get past the retry pause. */
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;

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

// --- The address lookup fails ---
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
assert(addressCalls === 1, `one lookup, not one per tool call (${addressCalls})`);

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

// --- A lookup that never answers holds a tool only shortly ---
rpc = 'hang';
ahead += 31_000;
const before = realNow();
const slow = await call('memory_search', { query: 'tea' });
assert(slow.includes(UNREACHABLE) && realNow() - before < 15_000, `a hanging lookup is given up (${realNow() - before} ms)`);
assert(addressCalls === 2, `tried again after the pause (${addressCalls})`);
ahead += 31_000;
await Promise.all([call('memory_search', { query: 'tea' }), call('memory_search', { query: 'tea' })]);
assert(addressCalls === 3, `a lookup that never answered does not block the next one, and two callers share it (${addressCalls})`);

// --- A new process state, and the RPC comes back ---
const { __resetForTesting } = await import('./index.js');
__resetForTesting();
rpc = 'down';
await call('memory_search', { query: 'tea' });
rpc = 'up';
const calls = addressCalls;
assert((await call('memory_search', { query: 'tea' })).includes(UNREACHABLE) && addressCalls === calls, 'no new try within the pause');
ahead += 31_000;
relay.length = 0;
const found = await call('memory_search', { query: 'tea' });
assert(!found.includes(UNREACHABLE), `after the pause the address is there (${found.slice(0, 160)})`);
const queries = relay.filter((r) => r.includes('/v1/subgraph'));
const owned = queries.filter((q) => q.includes('\\"owner\\":') || q.includes('"owner":'));
assert(owned.length > 0 && owned.every((q) => q.includes(SA)) && !queries.join().includes('u-test'), 'the queries are for the Smart Account');
history.push({ role: 'user', content: 'a2 is what I tell you now' }, { role: 'assistant', content: 'Noted.' });
prompts = [];
await hooks.get('agent_end')!({ messages: [...history], success: true }, session);
assert(prompts.join().includes('a1 is what') && prompts.join().includes('a2 is what'), 'the turn from the outage is read later');

// --- The address found once is kept with the phrase it belongs to ---
const file = path.join(dir, 'credentials.json');
const bound = JSON.parse(fs.readFileSync(file, 'utf8'));
assert(bound.scope_address === SA && bound.scope_address_eoa === '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266', 'the address is saved with the phrase it belongs to');
__resetForTesting();
rpc = 'down';
ahead += 31_000;
let lookups = addressCalls;
assert(!(await call('memory_search', { query: 'tea' })).includes(UNREACHABLE) && addressCalls === lookups + 1, 'the saved address is used when the chain cannot be asked');
__resetForTesting();
rpc = 'up';
fs.writeFileSync(file, JSON.stringify({ ...bound, scope_address: '0x' + 'd4'.repeat(20) }));
relay.length = 0;
await call('memory_search', { query: 'tea' });
assert(JSON.parse(fs.readFileSync(file, 'utf8')).scope_address === SA && !relay.join().includes('d4'.repeat(20)), 'a wrongly saved address is repaired at the next start');
rpc = 'down';
__resetForTesting();
fs.writeFileSync(file, JSON.stringify({ ...bound, scope_address_eoa: '0x' + 'c3'.repeat(20) }));
lookups = addressCalls;
assert((await call('memory_search', { query: 'tea' })).includes(UNREACHABLE) && addressCalls === lookups + 1, 'an address of another phrase is not');

// --- An answer that is not an address is not taken, saved or used ---
for (const answer of ['zero', 'short'] as const) {
  __resetForTesting();
  fs.writeFileSync(file, JSON.stringify({ mnemonic: bound.mnemonic, userId: 'u-test' }));
  rpc = answer;
  assert((await call('memory_search', { query: 'tea' })).includes(UNREACHABLE) && !JSON.parse(fs.readFileSync(file, 'utf8')).scope_address, `${answer} answer: no address`);
}
__resetForTesting();
rpc = 'down';
fs.writeFileSync(file, JSON.stringify({ ...bound, scope_address: '0x' + '0'.repeat(40) }));
assert((await call('memory_search', { query: 'tea' })).includes(UNREACHABLE), 'a saved zero address is not used');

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
rpc = 'down';
service!.start();
await new Promise((r) => setTimeout(r, 1_000));
assert(readImportState('imp-start')!.status === 'running', 'no address: the import waits');
rpc = 'up';
ahead += 31_000;
await call('memory_search', { query: 'tea' });
await new Promise((r) => setTimeout(r, 1_000));
assert(readImportState('imp-start')!.status === 'failed', 'with the address it is taken up again (here: its file is gone)');
service!.stop();

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
