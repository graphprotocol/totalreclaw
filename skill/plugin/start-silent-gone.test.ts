// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * The credentials file is deleted while a new user's registration waits: the
 * late answer does not write it, with the phrase, again.
 *
 * Run with: npx tsx start-silent-gone.test.ts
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

await within(15_000, turn());
fs.rmSync(credentialsPath);
silent = false;
ahead += 11_000;
await within(20_000, call('memory_search', { query: 'tea' }));
assert(registrations.length >= 2, `the registration is sent again (${registrations.length})`);
assert(!fs.existsSync(credentialsPath), 'the deleted credentials file is not written again');

console.log(`# pass: ${passed}\n# fail: ${failed}`);
process.exit(failed ? 1 : 0);
