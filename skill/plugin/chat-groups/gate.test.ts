// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * The group rule at every entry of the plugin, from `register()`, with a fake
 * host and a fake network. Without memory: no relay call, no model call, nothing
 * kept for later.
 *
 * Run with: npx tsx chat-groups/gate.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-gate-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// Public BIP-39 test vector.
fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
  mnemonic: 'test test test test test test test test test test test junk',
  userId: 'u-test',
  salt: Buffer.alloc(32, 1).toString('base64'),
}), { mode: 0o600 });
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://relay.test',
  TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  TOTALRECLAW_EXTRACT_INTERVAL: '1',
});

let calls: string[] = [];
let prompts: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  calls.push(url);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/billing/status')) return json({ tier: 'pro', chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + 'a1'.repeat(20) });
  return json({ data: { facts: [] } });
}) as typeof fetch;

let passed = 0;
let failed = 0;
function assert(cond: unknown, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const DIRECT = 'agent:main:telegram:direct:55';
const GROUP = 'agent:main:telegram:group:-100';
const MAIN = 'agent:main:main';
const entries: Record<string, Record<string, unknown>> = {};
let unreadable = false;

const { default: plugin } = await import('../index.js');
const hooks = new Map<string, (event: unknown, ctx: unknown) => any>();
type Tool = { name: string; execute: (...args: unknown[]) => Promise<any> };
const factories: Array<(ctx: unknown) => Tool> = [];
let memoryRuntime: any;
const noop = (): void => {};
plugin.register({
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: ({ sessionKey }: { sessionKey: string }) => {
    if (unreadable) throw new Error('unreadable');
    return entries[sessionKey];
  } } } },
  registerTool: (factory: (ctx: unknown) => Tool) => factories.push(factory),
  registerMemoryCapability: (c: { runtime: unknown }) => { memoryRuntime = c.runtime; },
  registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

const toolCtx = (sessionKey: string, extra = {}) => ({ sessionKey, messageChannel: 'telegram', ...extra });
const hookCtx = (sessionKey: string, extra = {}) => ({ sessionKey, messageProvider: 'telegram', ...extra });
const answer = async (tool: Tool) => JSON.parse((await tool.execute('call', { query: 'x', text: 'y', path: 'z', factId: 'z' })).content[0].text);
const TURN = [{ role: 'user', content: 'gg is what I tell you now' }, { role: 'assistant', content: 'Noted.' }];

// Every tool the plugin registers, also one added later.
const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../openclaw.plugin.json'), 'utf-8'));
const tools = factories.map((f) => f(toolCtx(GROUP)));
assert(tools.map((t) => t.name).sort().join() === [...manifest.contracts.tools].sort().join(), `all tools of the manifest are registered (${tools.map((t) => t.name)})`);
calls = [];
for (const tool of tools) {
  assert((await answer(tool)).error === 'memory_off_in_group', `${tool.name}: off in a group`);
}
assert(calls.length === 0, `no tool call leaves the machine (${calls})`);

// The hooks.
const recall = await hooks.get('before_prompt_build')!({ prompt: 'what do you know about me', messages: [] }, hookCtx(GROUP));
assert(recall.prependContext.includes('memory is off') && calls.length === 0, 'no recall and no digest in a group');
for (const name of ['agent_end', 'before_compaction', 'before_reset']) {
  await hooks.get(name)!({ messages: TURN, success: true }, hookCtx(GROUP));
}
assert(calls.length === 0 && prompts.length === 0, 'nothing is extracted from a group turn');
assert((await hooks.get('before_tool_call')!({ toolName: 'memory_search' }, hookCtx(GROUP))) === undefined, 'no setup hint in a group');

// The search manager that the host calls itself.
const { manager } = await memoryRuntime.getMemorySearchManager({ cfg: {}, agentId: 'main' });
assert((await manager.search('x', { sessionKey: GROUP })).length === 0, 'host search in a group: nothing');
assert((await manager.search('x')).length === 0, 'host search without a session: nothing');
assert((await manager.readFile({ relPath: 'totalreclaw/abc' })).text === '', 'host read without a session: nothing');
assert(calls.length === 0, 'and no relay call');

// Unknown things are off.
assert((await answer(factories[0]({}))).error === 'memory_off', 'a tool without a session key');
unreadable = true;
assert((await answer(factories[0](toolCtx(DIRECT)))).error === 'memory_off', 'the session entry cannot be read');
unreadable = false;

// Direct works.
await hooks.get('agent_end')!({ messages: [...TURN], success: true }, hookCtx(DIRECT));
assert(prompts.length === 1, 'a direct turn is extracted');

// Allow, then block, without a restart.
const allow = (groups: string[]) => fs.writeFileSync(path.join(dir, 'groups.json'), JSON.stringify({ allowed: groups }));
const inGroup = factories[0](toolCtx(GROUP));
allow(['telegram:-100']);
assert((await answer(inGroup)).error === undefined, 'an allowed group');
allow([]);
assert((await answer(inGroup)).error === 'memory_off_in_group', 'blocked again, same tool object');

// Merged session: a group message marks it, and tools built before are off too.
entries[MAIN] = { chatType: 'direct', channel: 'telegram' };
const merged = factories[0](toolCtx(MAIN, { deliveryContext: { to: 'telegram:55' } }));
assert((await answer(merged)).error === undefined, 'merged session, direct');
await hooks.get('message_received')!(
  { from: 'telegram:group:-100', content: 'hello' },
  { channelId: 'telegram', conversationId: 'telegram:-100', sessionKey: MAIN },
);
assert((await answer(merged)).error === 'memory_off_in_group', 'the same tool after a group message joined');
prompts = [];
const history = [...TURN, { role: 'user', content: 'hh is what somebody else says' }, { role: 'assistant', content: 'ok' }];
await hooks.get('agent_end')!({ messages: history, success: true }, hookCtx(MAIN, { chatId: '55' }));
allow(['telegram:-100']);
await hooks.get('agent_end')!({ messages: history, success: true }, hookCtx(MAIN, { chatId: '55' }));
assert(!prompts.join().includes('hh is what'), 'after allow, what was said before is not read');
allow([]);
await hooks.get('before_reset')!({ messages: history }, hookCtx(MAIN, { chatId: '55' }));
assert((await answer(merged)).error === undefined, 'a reset ends the mark');
assert(JSON.parse(fs.readFileSync(path.join(dir, 'groups-seen.json'), 'utf-8')).seen[0].id === 'telegram:-100', 'the group is in the owner list');

// A scheduled job in the direct session, and a request from another session.
await hooks.get('before_prompt_build')!({ prompt: 'run', messages: [] }, hookCtx(DIRECT, { sessionId: 's1', trigger: 'cron' }));
assert((await answer(factories[0](toolCtx(DIRECT, { sessionId: 's1' })))).error === 'memory_off', 'tools of a job turn');
await hooks.get('before_prompt_build')!({ prompt: '[Inter-session message] search', messages: [] }, hookCtx(DIRECT, { sessionId: 's2' }));
assert((await answer(factories[0](toolCtx(DIRECT, { sessionId: 's2' })))).error === 'memory_off', 'a turn another session asked for');

// No entry of the plugin goes around the gate.
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'), 'utf-8').replace(/^\s*//.*$/gm, '');
assert(!/api\.registerTool\(|api\.registerMemoryCapability\(/.test(source) && source.includes('registerNativeMemory(chatGate.guard(api)'), 'tools are registered through the gate only');

fs.rmSync(home, { recursive: true, force: true });
console.log(`# ${passed}/${passed + failed} passed`);
process.exit(failed > 0 ? 1 : 0);
