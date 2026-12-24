// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * A start with TOTALRECLAW_RECOVERY_PHRASE set, against the credentials file
 * that is already there.
 *
 * Run with: npx tsx start-credentials.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-start-credentials-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
const file = path.join(dir, 'credentials.json');
// Public BIP-39 test vectors.
const VARIABLE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const OTHER = 'test test test test test test test test test test test junk';
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9',
  TOTALRECLAW_RPC_URL: 'http://127.0.0.1:9/rpc',
  TOTALRECLAW_CREDENTIALS_PATH: file,
  TOTALRECLAW_RECOVERY_PHRASE: VARIABLE,
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
});

const relay: string[] = [];
let registerFails = 0;
let duringRegister: (() => void) | null = null;
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const salts: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (body.params?.[0]?.data?.startsWith('0x8cb84e18')) {
    return json({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + 'a1'.repeat(20) });
  }
  relay.push(`${url} ${init?.body ?? ''}`);
  if (url.includes('/v1/register')) salts.push(String(body.salt));
  if (url.includes('/v1/billing/status')) return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100 });
  if (url.includes('/v1/register') && registerFails-- > 0) return json({}, 503);
  if (url.includes('/v1/register')) duringRegister?.();
  if (url.includes('/v1/register')) return json({ user_id: 'u-new', success: true });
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

const { default: plugin, __resetForTesting } = await import('./index.js');
type Hook = (event: unknown) => Promise<unknown>;
type Tool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
const hooks = new Map<string, Hook>();
const factories: Array<() => unknown> = [];
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: { agents: { defaults: { model: {} } }, models: { providers: {} } },
  pluginConfig: {},
  registerMemoryCapability: noop,
  // The command line session: a direct chat of the owner.
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: (f: (ctx: unknown) => unknown) => factories.push(() => f({ sessionKey: 'agent:main:main' })),
  registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => {
    hooks.set(name, (event, ctx) => fn(event, ctx ?? { sessionKey: 'agent:main:main' }));
  },
} as unknown as Parameters<typeof plugin.register>[0]);
const searchTool = factories.map((f) => f() as Tool).find((t) => t.name === 'memory_search')!;

/** Start the plugin over `content` (null: no file). Returns the search result. */
async function start(content: string | null): Promise<string> {
  __resetForTesting();
  fs.rmSync(file, { force: true });
  if (content !== null) fs.writeFileSync(file, content, { mode: 0o600 });
  relay.length = 0;
  lines.length = 0;
  salts.length = 0;
  return JSON.stringify(await searchTool.execute('c', { query: 'tea' }));
}

const salt = Buffer.alloc(32, 7).toString('base64');
const others: Record<string, string> = {
  'another phrase': JSON.stringify({ mnemonic: OTHER }),
  'another phrase with its user id': JSON.stringify({ mnemonic: OTHER, userId: 'u-theirs', salt }),
  'a keychain marker': JSON.stringify({ mnemonic: '__keychain__:v1:0xabc' }),
  'a key bundle': JSON.stringify({ version: 2, schema: 'derived-bundle-v1', account: { smart_account: '0x1' }, vault: {}, signing: {} }),
  'text that is not JSON': '{"mnemonic": ',
};
for (const [name, content] of Object.entries(others)) {
  const result = await start(content);
  assert(fs.readFileSync(file, 'utf8') === content, `${name}: the file is left as it is`);
  assert(!result.includes('unavailable\\":true') && relay.some((r) => r.includes('/v1/register')), `${name}: the variable's phrase works`);
  assert(!lines.join('\n').includes('u-theirs') && !relay.join().includes('u-theirs'), `${name}: nothing of the file is used`);
  assert(lines.filter((l) => l.includes('is left as it is')).length === 1, `${name}: one log line`);
  assert(![...VARIABLE.split(' '), 'junk', '0xabc'].some((w) => lines.some((l) => new RegExp(`\\b${w}\\b`).test(l) && l.includes('left as it is'))), `${name}: no phrase in it`);
  const gate = await hooks.get('before_tool_call')!({ toolName: 'memory_search' });
  assert(gate === undefined, `${name}: the memory tools are not blocked`);
}

await start(null);
assert(JSON.parse(fs.readFileSync(file, 'utf8')).userId === 'u-new', 'no file: it is written');
await start(JSON.stringify({ mnemonic: VARIABLE, someOtherField: 'kept' }));
const own = JSON.parse(fs.readFileSync(file, 'utf8'));
assert(own.userId === 'u-new' && own.mnemonic === VARIABLE && own.someOtherField === 'kept', 'the same phrase: the user id is added, the rest stays');

// A keychain marker names the key address of its phrase.
const { accountAddress } = await import('./memory/forget-write-guard.js');
for (const [whose, phrase] of [['this', VARIABLE], ['another', OTHER]] as const) {
  const content = JSON.stringify({ mnemonic: `__keychain__:v1:${accountAddress(phrase)}`, userId: 'u-marker', salt });
  await start(content);
  assert(fs.readFileSync(file, 'utf8') === content, `a marker of ${whose} phrase: the file is left as it is`);
  const used = lines.some((l) => l.includes('Authenticated as user u-marker'));
  assert(used === (whose === 'this'), `a marker of ${whose} phrase: its user id is ${whose === 'this' ? '' : 'not '}used`);
  assert(salts.length > 0 && salts.every((s) => s !== Buffer.from(salt, 'base64').toString('hex')), `a marker of ${whose} phrase: the salt of the phrase is used, not of the file`);
}

// A saved address is not written into a file that a pairing replaced meanwhile.
const { saveScopeAddress } = await import('./fs-helpers.js');
const paired = JSON.stringify({ mnemonic: OTHER });
fs.writeFileSync(file, paired);
saveScopeAddress(file, VARIABLE, accountAddress(VARIABLE), '0x' + 'a1'.repeat(20));
assert(fs.readFileSync(file, 'utf8') === paired, 'no address is added to the file of another phrase');

// A file that appears while the first registration is under way.
const late = JSON.stringify({ mnemonic: OTHER });
duringRegister = () => fs.writeFileSync(file, late);
await start(null);
duringRegister = null;
assert(fs.readFileSync(file, 'utf8') === late, 'a file of another account that appears meanwhile is left as it is');

// A first registration that fails is tried again, after a short pause.
registerFails = 1;
const registrations = (): number => relay.filter((r) => r.includes('/v1/register')).length;
assert((await start(null)).includes('unavailable\\":true'), 'a failed registration: search says unavailable');
await searchTool.execute('c', { query: 'tea' });
assert(registrations() === 1, `no second try within the pause (${registrations()})`);
await Promise.all([searchTool.execute('c', { query: 'tea' }), searchTool.execute('c', { query: 'tea' })]);
await hooks.get('before_compaction')!({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] });
await hooks.get('before_reset')!({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] });
assert(registrations() === 1, `calls and hooks inside the pause do not try again (${registrations()})`);
ahead += 11_000;
const again = JSON.stringify(await searchTool.execute('c', { query: 'tea' }));
assert(!again.includes('unavailable\\":true') && registrations() === 2, `then it works, without a restart (${again.slice(0, 160)})`);

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
