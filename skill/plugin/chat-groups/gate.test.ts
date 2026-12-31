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
import { spawnSync } from 'node:child_process';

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
let logs: string[] = [];
/** What the fake model answers, and what happens while it "reads". */
let reply = '{"topics":[],"facts":[]}';
let during: (() => void) | undefined;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (url.includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  calls.push(url);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    during?.();
    return json({ choices: [{ message: { content: reply } }] });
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
const { createChatGate, sessionEntryReader } = await import('./gate.js');
const hooks = new Map<string, (event: unknown, ctx: unknown) => any>();
type Tool = { name: string; execute: (...args: unknown[]) => Promise<any> };
const factories: Array<(ctx: unknown) => Tool> = [];
let memoryRuntime: any;
const noop = (): void => {};
const log = (line: string): void => { logs.push(line); };
const services: string[] = [];
const commands: string[] = [];
let groupsHandler: ((ctx: object) => Promise<{ text: string }>) | undefined;
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    commands: { ownerAllowFrom: ['telegram:55'] },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: ({ sessionKey }: { sessionKey: string }) => {
    if (unreadable) throw new Error('unreadable');
    return entries[sessionKey];
  } } } },
  registerTool: (factory: (ctx: unknown) => Tool) => factories.push(factory),
  registerMemoryCapability: (c: { runtime: unknown }) => { memoryRuntime = c.runtime; },
  registerService: (s: { id: string }) => services.push(s.id),
  registerCommand: (c: { name: string; handler: typeof groupsHandler }) => {
    commands.push(c.name);
    if (c.name === 'totalreclaw-groups') groupsHandler = c.handler;
  },
  registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

const toolCtx = (sessionKey: string, extra = {}) => ({ sessionKey, messageChannel: 'telegram', ...extra });
const hookCtx = (sessionKey: string, extra = {}) => ({ sessionKey, messageProvider: 'telegram', ...extra });
const answer = async (tool: Tool) => JSON.parse((await tool.execute('call', { query: 'x', text: 'y', path: 'z', factId: 'z' })).content[0].text);
const TURN = [{ role: 'user', content: 'gg is what I tell you now', timestamp: Date.now() }, { role: 'assistant', content: 'Noted.', timestamp: Date.now() }];

// Every tool the plugin registers, also one added later.
const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../openclaw.plugin.json'), 'utf-8'));
const tools = factories.map((f) => f(toolCtx(GROUP)));
assert(tools.map((t) => t.name).sort().join() === [...manifest.contracts.tools].sort().join(), `all tools of the manifest are registered (${tools.map((t) => t.name)})`);
calls = [];
for (const tool of tools) {
  assert((await answer(tool)).error === 'memory_off_in_group', `${tool.name}: off in a group`);
}
assert(calls.length === 0, `no tool call leaves the machine (${calls})`);

// Everything else that runs by itself. A new one fails here until it has the
// group check and a case in this test.
assert([...hooks.keys()].sort().join() === 'agent_end,before_compaction,before_prompt_build,before_reset,before_tool_call,message_received,subagent_spawned', `the hooks (${[...hooks.keys()]})`);
// The service is the trajectory poller; its check is `mayRead`.
assert(services.join() === 'totalreclaw', `the services (${services})`);
// The slash commands give fixed help and status texts; they do not read the vault.
assert(commands.sort().join() === 'totalreclaw,totalreclaw-groups,totalreclaw-restart', `the commands (${commands})`);
// The group command: only the owner in a direct chat or on their own surface.
{
  const run = async (extra: object) => (await groupsHandler!({ args: '', senderId: '55', config: { commands: { ownerAllowFrom: ['telegram:55'] } }, ...extra })).text;
  const inGroup = await run({ channel: 'telegram', from: 'telegram:group:-100', senderIsOwner: true, sessionKey: GROUP });
  assert(inGroup.includes('direct chat') && !inGroup.includes('-100'), 'in a group: one line, no names');
  assert((await run({ channel: 'telegram', from: 'telegram:55', senderIsOwner: true, sessionKey: DIRECT })).includes('Groups need to be allowed'), 'the owner gets the list');
}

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

// A compaction or reset that brings no messages reads the turns kept from
// `agent_end` (#1056). Nothing of a chat without memory is kept there, and
// the kept turns of a group that is blocked are dropped.
{
  const turn = (text: string) => [{ role: 'user', content: text, timestamp: Date.now() }, { role: 'assistant', content: 'ok', timestamp: Date.now() }];
  const allowed = (groups: string[]) => fs.writeFileSync(path.join(dir, 'groups.json'), JSON.stringify({ allowed: groups }));
  for (const name of ['before_compaction', 'before_reset']) {
    // Said in a group that was not allowed.
    await hooks.get('agent_end')!({ messages: turn(`nn said in a group, ${name}`), success: true }, hookCtx(GROUP));
    allowed(['telegram:-100']);
    prompts = [];
    await hooks.get(name)!({ messageCount: 2 }, hookCtx(GROUP));
    assert(prompts.length === 0, `${name}: nothing was kept from a group turn`);
    // Kept while allowed (the model fails), then blocked.
    reply = 'not an answer';
    await hooks.get('agent_end')!({ messages: turn(`oo kept while allowed, ${name}`), success: true }, hookCtx(GROUP));
    reply = '{"topics":[],"facts":[]}';
    allowed([]);
    await hooks.get(name)!({ messageCount: 2 }, hookCtx(GROUP));
    allowed(['telegram:-100']);
    prompts = [];
    await hooks.get(name)!({ messageCount: 2 }, hookCtx(GROUP));
    assert(prompts.length === 0, `${name}: blocking the group dropped the kept turns`);
    allowed([]);
  }
  // The command throws away no kept turns of a chat where memory stays on.
  reply = 'not an answer';
  await hooks.get('agent_end')!({ messages: turn('rr kept in a direct chat'), success: true }, hookCtx('agent:main:telegram:direct:77'));
  reply = '{"topics":[],"facts":[]}';
  const command = { channel: 'telegram', from: 'telegram:55', senderId: '55', senderIsOwner: true, sessionKey: DIRECT };
  for (const args of ['block telegram:-100', 'block jobs']) await groupsHandler!({ ...command, args });
  prompts = [];
  await hooks.get('before_compaction')!({ messageCount: 2 }, hookCtx('agent:main:telegram:direct:77'));
  assert(prompts.join().includes('rr kept'), "a block keeps the direct chat's kept turns");

  // A turn that says it is a heartbeat is one, also when its start was not seen.
  const beat = 'agent:main:telegram:direct:44';
  await hooks.get('before_prompt_build')!({ prompt: 'hello', messages: [] }, hookCtx(beat, { trigger: 'user' }));
  prompts = [];
  await hooks.get('agent_end')!({ messages: turn('hb said by a heartbeat'), success: true }, hookCtx(beat, { trigger: 'heartbeat' }));
  assert(prompts.length === 0, 'a heartbeat without a start hook is not read');

  // Without a session key the chat is not known: kept turns are not read.
  reply = 'not an answer';
  await hooks.get('agent_end')!({ messages: turn('qq kept in a direct chat'), success: true }, hookCtx('agent:main:telegram:direct:66'));
  reply = '{"topics":[],"facts":[]}';
  prompts = [];
  for (const name of ['before_compaction', 'before_reset']) {
    for (const ctx of [{}, { sessionId: 's-only', messageProvider: 'telegram' }]) {
      await hooks.get(name)!({ messageCount: 2 }, ctx);
    }
  }
  assert(prompts.length === 0, 'no session key: nothing is read');
  // The same calls read kept turns where memory is on.
  reply = 'not an answer';
  await hooks.get('agent_end')!({ messages: turn('pp kept in a direct chat'), success: true }, hookCtx('agent:main:telegram:direct:88'));
  reply = '{"topics":[],"facts":[]}';
  prompts = [];
  await hooks.get('before_compaction')!({ messageCount: 2 }, hookCtx('agent:main:telegram:direct:88'));
  assert(prompts.join().includes('pp kept'), 'a direct chat: the kept turns are read');
  calls = [];
  prompts = [];
}

// What was said while a group was off is not read after it is allowed, also when
// the host changed the text so that the read mark is not found.
{
  const allowed = (groups: string[]) => fs.writeFileSync(path.join(dir, 'groups.json'), JSON.stringify({ allowed: groups }));
  const at = (text: string, time: number) => [{ role: 'user', content: text, timestamp: time }, { role: 'assistant', content: 'ok', timestamp: time }];
  const G2 = 'agent:main:telegram:group:-200';
  const said = Date.now() - 1000;
  await hooks.get('agent_end')!({ messages: at('a prefix the host drops later: ss said while off', said), success: true }, hookCtx(G2));
  allowed(['telegram:-200']);
  prompts = [];
  const history = [...at('ss said while off', said), ...at('tt said after allow', Date.now() + 1000)];
  await hooks.get('agent_end')!({ messages: history, success: true }, hookCtx(G2));
  assert(prompts.join().includes('tt said') && !prompts.join().includes('ss said'), 'only what came after');
  for (const name of ['before_compaction', 'before_reset']) {
    prompts = [];
    await hooks.get(name)!({ messages: [...at(`uu said while off, ${name}`, said), ...at('vv', said)] }, hookCtx(G2));
    assert(!prompts.join().includes('uu said'), `${name}: the same`);
  }
  allowed([]);
  calls = [];
  prompts = [];
}

// The one-time notice: asked for in the owner's own direct turn, given only when
// an answer to the owner carries it, and not more than three times.
{
  const fresh = () => fs.writeFileSync(path.join(dir, 'groups-seen.json'), JSON.stringify({ seen: [{ id: 'telegram:-100', name: 'Family', date: '2026-12-01', n: 1 }], next: 2 }));
  const build = async (key: string, run: string, extra = {}) =>
    (await hooks.get('before_prompt_build')!({ prompt: 'hello', messages: [] }, hookCtx(key, { runId: run, senderId: '55', ...extra })))?.prependContext ?? '';
  const end = (key: string, text: string, extra = {}) =>
    hooks.get('agent_end')!({ messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: text }], success: true }, hookCtx(key, { senderId: '55', ...extra }));
  const NEW = 'New: I no longer';
  const NOTICE = 'agent:main:telegram:direct:55';
  fresh();
  assert(!(await build(GROUP, 'n1')).includes(NEW), 'never in a group');
  assert(!(await build(NOTICE, 'n2', { trigger: 'heartbeat' })).includes(NEW), 'never in a heartbeat');
  const other = 'agent:main:telegram:direct:99';
  assert(!(await build(other, 'o1', { senderId: '99' })).includes(NEW), "never in another person's direct chat");
  const asked = await build(NOTICE, 'n3');
  assert(asked.includes('New: I no longer use memory in group chats. You use me in 1 group.'), "in the owner's direct turn");
  assert((await build(NOTICE, 'n3')).includes(NEW), 'the same turn built again');
  const said = /word for word: "([^"]+)"/.exec(asked)![1];
  // Another person's answer that repeats the sentence uses nothing up.
  await end(other, `${said} Hi.`, { senderId: '99' });
  await end(NOTICE, 'Hi.');
  assert((await build(NOTICE, 'n4')).includes(NEW), 'asked again when the answer did not carry it');
  await end(NOTICE, `${said} Hi.`);
  assert(!(await build(NOTICE, 'n5')).includes(NEW), 'once');

  fresh();
  for (const run of ['t1', 't2', 't3']) {
    assert((await build(NOTICE, run)).includes(NEW), `try ${run}`);
    await end(NOTICE, 'Hi.');
  }
  assert(!(await build(NOTICE, 't4')).includes(NEW), 'not a fourth time');

  fresh();
  await groupsHandler!({ args: '', channel: 'telegram', from: 'telegram:55', senderId: '55', senderIsOwner: true, sessionKey: NOTICE });
  assert(!(await build(NOTICE, 'c1')).includes(NEW), 'the owner ran the command: no notice any more');
  calls = [];
  prompts = [];
}

// Unknown things are off.
assert((await answer(factories[0]({}))).error === 'memory_off', 'a tool without a session key');
unreadable = true;
assert((await answer(factories[0](toolCtx(DIRECT)))).error === 'memory_off', 'the session entry cannot be read');
unreadable = false;

// Direct works.
await hooks.get('agent_end')!({ messages: [...TURN], success: true }, hookCtx(DIRECT));
assert(prompts.length === 1, 'a direct turn is extracted');

// Allow, then block, without a restart.
const allow = (groups: string[]) => fs.writeFileSync(path.join(dir, 'groups.json'), JSON.stringify({ allowed: groups, since: Object.fromEntries(groups.map((g) => [g, 0])) }));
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

// Blocking a group also drops what waits for a second try.
const turn = (text: string) => [{ role: 'user', content: text, timestamp: Date.now() }, { role: 'assistant', content: `ok, ${text.slice(0, 2)}`, timestamp: Date.now() }];
allow(['telegram:-100']);
reply = 'not an answer';
prompts = [];
await new Promise((r) => setTimeout(r, 3));
// As on a host: every turn starts with this hook.
await hooks.get('before_prompt_build')!({ prompt: 'jj', messages: [] }, hookCtx(GROUP));
await hooks.get('agent_end')!({ messages: turn('jj waits for a second try'), success: true }, hookCtx(GROUP));
assert(prompts.join().includes('jj waits'), 'the first try ran and failed');
reply = '{"topics":[],"facts":[]}';
allow([]);
await hooks.get('agent_end')!({ messages: turn('jj waits for a second try'), success: true }, hookCtx(GROUP));
allow(['telegram:-100']);
prompts = [];
// The host gives every message a time.
const later = turn('kk comes after').map((m) => ({ ...m, timestamp: Date.now() + 1000 }));
await hooks.get('agent_end')!({ messages: [...turn('jj waits for a second try'), ...later], success: true }, hookCtx(GROUP));
assert(prompts.join().includes('kk comes') && !prompts.join().includes('jj waits'), 'what waited is gone');
allow([]);

// A group message while the model reads: nothing of that read is stored.
reply = JSON.stringify({ topics: [], facts: [{ text: 'Lives in Lisbon', type: 'claim', source: 'user', scope: 'personal', importance: 8, action: 'ADD' }] });
during = () => void hooks.get('message_received')!(
  { from: 'telegram:group:-100', content: 'hello' },
  { channelId: 'telegram', conversationId: 'telegram:-100', sessionKey: MAIN },
);
logs = [];
prompts = [];
// As on a host: every turn starts with this hook.
await hooks.get('before_prompt_build')!({ prompt: 'mm', messages: [] }, hookCtx(MAIN, { chatId: '55' }));
await hooks.get('agent_end')!({ messages: turn('mm I live in Lisbon').map((m) => ({ ...m, timestamp: Date.now() + 1000 })), success: true }, hookCtx(MAIN, { chatId: '55' }));
assert(prompts.length === 1 && !logs.some((l) => /agent_end: stored|storing|extraction failed/i.test(l)), 'not stored');
during = undefined;
reply = '{"topics":[],"facts":[]}';

// A sub-agent takes its parent's mark, and keeps it when the parent is reset.
const CHILD = 'agent:main:subagent:c1';
entries[CHILD] = { spawnedBy: MAIN };
await hooks.get('subagent_spawned')!({ childSessionKey: CHILD }, { childSessionKey: CHILD, requesterSessionKey: MAIN });
assert((await answer(factories[0](toolCtx(CHILD)))).error === 'memory_off_in_group', 'a sub-agent of a marked session');
await hooks.get('before_reset')!({ messages: [] }, hookCtx(MAIN, { chatId: '55' }));
assert((await answer(merged)).error === undefined, 'the parent is reset');
assert((await answer(factories[0](toolCtx(CHILD)))).error === 'memory_off_in_group', 'the sub-agent stays off');

// A sub-agent that a heartbeat starts follows the job rule, also afterwards.
const DAY = 'agent:main:telegram:direct:77';
const NIGHT = 'agent:main:subagent:n1';
entries[NIGHT] = { spawnedBy: DAY };
await hooks.get('before_prompt_build')!({ prompt: 'run', messages: [] }, hookCtx(DAY, { sessionId: 's7', trigger: 'heartbeat' }));
await hooks.get('subagent_spawned')!({ childSessionKey: NIGHT }, { childSessionKey: NIGHT, requesterSessionKey: DAY });
assert((await answer(factories[0](toolCtx(NIGHT)))).error === 'memory_off', 'a sub-agent of a heartbeat');
await hooks.get('before_prompt_build')!({ prompt: 'hi', messages: [] }, hookCtx(DAY, { sessionId: 's8', trigger: 'user' }));
assert((await answer(factories[0](toolCtx(DAY, { sessionId: 's8' })))).error === undefined, 'the parent is direct again');
assert((await answer(factories[0](toolCtx(NIGHT)))).error === 'memory_off', 'the sub-agent stays off');

// No entry of the plugin goes around the gate.
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'), 'utf-8').replace(/^\s*\/\/.*$/gm, '');
assert(!/api\.registerTool\(|api\.registerMemoryCapability\(/.test(source) && source.includes('registerNativeMemory(chatGate.guard(api)'), 'tools are registered through the gate only');
assert(source.includes('mayRead: async (sessionKey) => (await chatGate.chat({ sessionKey })).on') && source.includes('readableAt: (sessionKey) => chatGate.readableAt(sessionKey)'), 'the poller asks the gate');

// A job turn closes only itself: the owner's unread turns before it are read,
// also after a compaction or a reset that follows the job.
for (const name of ['agent_end', 'before_compaction', 'before_reset']) {
  const key = `agent:main:telegram:direct:6${name.length}`;
  let time = Date.now() - 100_000;
  const at = (text: string) => [{ role: 'user', content: text, timestamp: ++time }, { role: 'assistant', content: 'ok', timestamp: ++time }];
  const mine = [...at('a1 I live in Porto'), ...at('a2 I like tea')];
  await hooks.get('before_prompt_build')!({ prompt: 'x', messages: mine }, hookCtx(key, { sessionId: 'b1', trigger: 'heartbeat' }));
  const job = [...mine, { role: 'user', content: 'jobtext from the heartbeat', timestamp: Date.now() }, { role: 'assistant', content: 'jobreply', timestamp: Date.now() }];
  prompts = [];
  await hooks.get('agent_end')!({ messages: job, success: true }, hookCtx(key, { sessionId: 'b1', trigger: 'heartbeat' }));
  assert(prompts.length === 0, `${name}: nothing read in the job turn`);
  await new Promise((r) => setTimeout(r, 5));
  if (name === 'agent_end') await hooks.get('before_prompt_build')!({ prompt: 'x', messages: job }, hookCtx(key, { sessionId: 'b1', trigger: 'user' }));
  const all = name === 'agent_end' ? [...job, { role: 'user', content: 'a3 now', timestamp: Date.now() }, { role: 'assistant', content: 'ok', timestamp: Date.now() }] : job;
  await hooks.get(name)!({ messages: all, success: true }, hookCtx(key, { sessionId: 'b1' }));
  const read = prompts.join();
  assert(read.includes('a1 I live') && !read.includes('jobtext') && !read.includes('jobreply'), `${name}: the owner's turns, not the job's`);
  prompts = [];
}

// A compaction or reset asks again before it stores the summary.
for (const name of ['before_compaction', 'before_reset']) {
  const key = 'agent:main:telegram:group:-300';
  allow(['telegram:-300']);
  const messages = [...turn(`${name} one two three`), ...turn('four five six'), ...turn('seven eight'), ...turn('nine ten')];
  calls = [];
  during = () => allow([]);
  reply = '{"narrative":"crystaltext of the session","key_outcomes":[],"open_threads":[],"lessons":[]}';
  await hooks.get(name)!({ messages }, hookCtx(key));
  assert(!calls.some((c) => c.includes('bundler')), `${name}: blocked while the model read, nothing is written`);
  during = undefined;
  reply = '{"topics":[],"facts":[]}';
  prompts = [];
}

// A heartbeat as the first turn after a restart, or a session entry that cannot
// be read, closes only its own turn in a direct chat.
for (const [name, extra, fail] of [['a heartbeat first', { trigger: 'heartbeat' }, false], ['an entry that cannot be read', {}, true]] as const) {
  const key = fail ? 'agent:main:main' : 'agent:main:telegram:direct:5000';
  let time = Date.now() - 100_000;
  const at = (text: string) => [{ role: 'user', content: text, timestamp: ++time }, { role: 'assistant', content: `ok ${text}`, timestamp: ++time }];
  const mine = [...at(`${name} b1`), ...at(`${name} b2`)];
  const off = [...mine, { role: 'user', content: 'offtext here', timestamp: Date.now() }, { role: 'assistant', content: 'offreply', timestamp: Date.now() }];
  if (fail) entries[key] = undefined as never;
  else delete entries[key];
  const saved = entries['agent:main:main'];
  if (fail) Object.defineProperty(entries, key, { configurable: true, get: () => { throw new Error('unreadable'); } });
  await hooks.get('agent_end')!({ messages: off, success: true }, hookCtx(key, extra));
  if (fail) Object.defineProperty(entries, key, { configurable: true, writable: true, enumerable: true, value: saved ?? { chatType: 'direct', channel: 'telegram' } });
  await new Promise((r) => setTimeout(r, 5));
  await hooks.get('before_prompt_build')!({ prompt: 'x', messages: off }, hookCtx(key, { chatId: '55' }));
  prompts = [];
  await hooks.get('before_compaction')!({ messages: off }, hookCtx(key, { chatId: '55' }));
  const read = prompts.join();
  assert(read.includes(`${name} b1`) && !read.includes('offtext'), `${name}: only its own turn is closed`);
  prompts = [];
}

// On the shape of a host's history (every message has a time): a heartbeat in
// the main session closes only its own turn.
{
  const { hosts } = JSON.parse(
    fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../extraction/fixtures/agent-end-messages.json'), 'utf-8'),
  ) as { hosts: Record<string, Array<Array<{ role: string; timestamp?: number }>>> };
  for (const [host, turns] of Object.entries(hosts)) {
    const key = `agent:main:telegram:direct:${host.replace(/\./g, '')}`;
    const start = Date.now() - 100_000;
    const mine = turns.at(-1)!.map((m, i) => ({ ...m, timestamp: start + i }));
    assert(mine.every((m) => typeof m.timestamp === 'number'), `${host}: the fixture has times`);
    const gate = createChatGate({ dir: path.join(home, '.totalreclaw'), entry: async () => ({ chatType: 'direct' }), log: () => {} });
    const beat = hookCtx(key, { sessionId: 'hb', trigger: 'heartbeat' });
    await gate.beginTurn({ prompt: 'x', messages: mine }, beat);
    const all = [...mine, { role: 'user', content: 'heartbeat text', timestamp: Date.now() }, { role: 'assistant', content: 'done', timestamp: Date.now() }];
    await gate.endTurn(beat, all);
    const read = gate.readable(key, all) as Array<{ role?: string }>;
    assert(read.slice(0, mine.length).every((m) => m.role) && read.slice(mine.length).every((m) => !m.role), `${host}: the owner's turns are read, the heartbeat is not`);
  }
}

// A marks file that is broken does not keep memory off for good.
{
  fs.writeFileSync(path.join(dir, 'groups-marks.json'), '{broken');
  logs = [];
  assert((await answer(factories[0](toolCtx('agent:main:telegram:direct:6000')))).error === undefined, 'a direct chat works again');
  assert(fs.existsSync(path.join(dir, 'groups-marks.json.broken')) && logs.some((l) => /moved aside/.test(l)), 'moved aside, and the log says so');
}

{
  const host = { runtime: { agent: { session: { found: { chatType: 'direct' }, getSessionEntry() { return this.found; } } } } };
  assert((await sessionEntryReader(host)('agent:main:main'))?.chatType === 'direct', 'getSessionEntry is called on its object');
}

// The command line tool does not reach memory from an agent's shell.
for (const cmd of ['remember', 'recall', 'export', 'forget']) {
  const run = spawnSync('npx', ['tsx', path.join(path.dirname(fileURLToPath(import.meta.url)), '../cli/tr-cli.ts'), cmd, 'x'], {
    env: { ...process.env, HOME: home, OPENCLAW_SHELL: 'exec' },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  assert(run.status === 1 && /agent's shell/.test(run.stderr + run.stdout), `tr ${cmd} in an agent's shell is refused`);
}

// A job's own session: what it said before jobs were allowed stays unread.
{
  const d = path.join(home, 'jobs-since');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'groups.json'), JSON.stringify({ allowed: [], jobs: true, jobsSince: Date.now() }));
  const g = createChatGate({ dir: d, entry: async () => undefined, log: noop });
  const [before, after] = [Date.now() - 60_000, Date.now() + 1000].map((t) => new Date(t).toISOString());
  const job = g.readableAt('agent:main:cron:nightly');
  assert(!job(before) && job(after), 'a job session is read from the time jobs were allowed');
  assert(g.readableAt(MAIN)(before), 'the owner\'s chat is not touched by it');
}

// The first start of a plugin with the group rule: text that waits from before is not read.
{
  const d = path.join(home, 'first-start');
  const file = path.join(d, 'groups-marks.json');
  fs.mkdirSync(d);
  // What an older release, or an MCP server beside it, left.
  fs.writeFileSync(path.join(d, 'extract-state.json'), '{}');
  const gate = () => createChatGate({ dir: d, entry: async () => undefined, log: noop });
  const before = () => JSON.parse(fs.readFileSync(file, 'utf-8')).before as number;
  const later = () => new Promise((r) => setTimeout(r, 5));
  const old = new Date(Date.now() - 60_000).toISOString();
  const g = gate();
  g.start();
  await later();
  assert(!g.readableAt(MAIN)(old), 'first start: what was said before is not read');
  assert(g.readableAt(MAIN)(new Date().toISOString()), 'first start: new messages are read');
  const first = before();
  gate().start();
  assert(before() === first, 'a second start changes nothing');
  fs.rmSync(file);
  await later();
  gate().start();
  assert(before() > first, 'the file is gone later: nothing said before now is read');
  fs.writeFileSync(file, 'broken');
  const broken = gate();
  broken.start();
  assert(!broken.readableAt(MAIN)(old), 'a damaged file: old text stays unread');
  // Another reader can create the file, with an older limit and without the plugin's field.
  fs.writeFileSync(file, JSON.stringify({ marks: {}, before: 1000 }));
  gate().start();
  assert(before() > first, 'a file made by another reader: the limit is set at the first start');
  const later2 = Date.now() + 3_600_000;
  fs.writeFileSync(file, JSON.stringify({ marks: {}, before: later2 }));
  gate().start();
  assert(before() === later2, 'the limit is never set earlier');
  // A hook can write before the service starts.
  fs.rmSync(file);
  await gate().message({ from: 'telegram:group:-100' }, { sessionKey: MAIN });
  const at = new Date().toISOString();
  await later();
  gate().start();
  assert(!gate().readableAt(MAIN)(at), 'a file that a hook created: the first start still sets the limit');
}

fs.rmSync(home, { recursive: true, force: true });
console.log(`# ${passed}/${passed + failed} passed`);
process.exit(failed > 0 ? 1 : 0);
