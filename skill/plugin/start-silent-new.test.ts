// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * A new user while the relay accepts a request and never answers: the hooks and
 * tools end, nothing is read or written over, and the same account is registered
 * with a later use in the same process.
 *
 * Run with: npx tsx start-silent-new.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-silent-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// An install that has run before, so that what was said here is read.
fs.writeFileSync(path.join(dir, 'groups-marks.json'), JSON.stringify({ marks: {}, before: 0, gateSince: 1 }));
const credentialsPath = path.join(dir, 'credentials.json');
// Public BIP-39 test vector.
const mnemonic = 'test test test test test test test test test test test junk';
fs.writeFileSync(credentialsPath, JSON.stringify({ mnemonic }), { mode: 0o600 });
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9',
  TOTALRECLAW_RPC_URL: 'http://127.0.0.1:9/rpc',
  TOTALRECLAW_CREDENTIALS_PATH: credentialsPath,
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  TOTALRECLAW_EXTRACT_INTERVAL: '1',
});

/** The relay takes each request and never answers it. */
let silent = true;
const registrations: string[] = [];
let prompts = 0;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
/** As fetch: without a signal the request never ends. */
const noReply = (signal?: AbortSignal | null) =>
  new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (url.includes('/v1/auth/')) return new Response('{}', { status: 404 });
  if (url.includes('/chat/completions')) {
    prompts++;
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/register')) registrations.push(String(init?.body));
  if (silent) return noReply(init?.signal);
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'free', free_writes_used: 1, free_writes_limit: 250, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  return json({ data: { facts: [], blindIndexes: [] } });
}) as typeof fetch;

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

/** The answer, or 'no answer' after `ms`; and how long it took. */
async function within(ms: number, work: Promise<unknown>): Promise<{ out: string; took: number }> {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('no answer'), ms); });
  const out = JSON.stringify(await Promise.race([work, late])) ?? '';
  clearTimeout(timer);
  return { out, took: Math.round(performance.now() - start) };
}

const { default: plugin } = await import('./index.js');
type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
const hooks = new Map<string, Hook>();
const factories: Array<() => unknown> = [];
const noop = (): void => {};
plugin.register({
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:9/llm', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  registerMemoryCapability: noop,
  // The command line session: a direct chat of the owner.
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: (f: (ctx: unknown) => unknown) => factories.push(() => f({ sessionKey: 'agent:main:main' })),
  registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

const tools = factories.map((f) => f() as Tool);
const call = (name: string, params: unknown) => tools.find((t) => t.name === name)!.execute('c', params);
const UNREACHABLE = 'The memory service cannot be reached now';
const NOT_READ = 'do not say that there are no memories';
const WELCOME = 'TotalReclaw is active';
const session = { sessionKey: 'agent:main:main' };
const turn = (ctx: object = session) => hooks.get('before_prompt_build')!({ prompt: 'what tea do I like to drink', messages: [] }, ctx);

const userId = () => (JSON.parse(fs.readFileSync(credentialsPath, 'utf8')) as { userId?: string; mnemonic?: string });

// A chat without memory gets nothing, and uses up no welcome.
const group = await within(15_000, turn({ sessionKey: 'agent:main:telegram:group:-100123' }));
assert(!group.out.includes(NOT_READ) && !group.out.includes(WELCOME), `a group gets nothing (${group.out.slice(0, 80)})`);
const run1 = { ...session, runId: 'run-1' };
const first = await within(15_000, turn(run1));
assert(first.out.includes(NOT_READ) && first.took < 14_500, `the first turn is told in time (${first.took} ms: ${first.out.slice(0, 80)})`);
assert(first.out.includes(WELCOME), 'with the welcome text');
assert(!/ tier|Upgrade/.test(first.out), 'which names no plan, as none is known');
const rebuilt = await within(15_000, turn(run1));
assert(rebuilt.out.includes(WELCOME), 'a rebuilt prompt of that run keeps it');
const next = await within(15_000, turn({ ...session, runId: 'run-2' }));
assert(next.out.includes(NOT_READ) && !next.out.includes(WELCOME), `the second turn is told, without it (${next.out.slice(0, 80)})`);
ahead += 11_000;
const save = await within(60_000, call('memory_save', { text: 'The user prefers green tea', type: 'preference', importance: 8 }));
assert(save.out.includes(`${UNREACHABLE}, so nothing was saved or changed`), `memory_save says so (${save.took} ms: ${save.out.slice(0, 120)})`);
const history = [{ role: 'user', content: 'a1 is what I tell you now' }, { role: 'assistant', content: 'Noted.' }];
await within(15_000, hooks.get('agent_end')!({ messages: history, success: true }, session));
assert(prompts === 0, 'automatic extraction keeps the turn for later');
assert(userId().userId === undefined && userId().mnemonic === mnemonic, 'the credentials file is as it was');

silent = false;
ahead += 11_000;
const found = await within(20_000, call('memory_search', { query: 'tea' }));
assert(!found.out.includes(UNREACHABLE) && found.out !== '"no answer"', `the memory is read (${found.out.slice(0, 120)})`);
assert(userId().userId === 'u-test' && userId().mnemonic === mnemonic, 'the user is registered and saved');
assert(new Set(registrations).size === 1 && registrations.length >= 2, `one account, sent again (${registrations.length})`);

// Every other request of the client has a limit too.
const unbounded: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!init?.signal) unbounded.push(String(input));
  return new Response(JSON.stringify({ success: true, user_id: 'u' }));
}) as typeof fetch;
const api = (await import('./billing/api-client.js')).createApiClient('http://127.0.0.1:9');
await api.register('a', 's');
await api.store('u', [], 'k');
await api.search('u', [], 1, 'k');
await api.deleteFact('f', 'k');
await api.batchDelete([], 'k');
await api.exportFacts('k');
await api.health();
assert(unbounded.length === 0, `each request has a time limit (${unbounded.join(' ')})`);

console.log(`# pass: ${passed}\n# fail: ${failed}`);
process.exit(failed ? 1 : 0);
