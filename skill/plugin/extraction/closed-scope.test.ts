// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * OpenClaw 2026.12 does not wait for `before_reset` and closes the scope of the
 * command when the command is done. A model call made from such work is refused
 * (`LLM_RUNTIME_LIFECYCLE`), so the plugin calls the model from a context of its own.
 *
 * Run with: `npx tsx extraction/closed-scope.test.ts`
 */

import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-scope-'));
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

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x0' });
  return json({ data: { facts: [] } });
}) as typeof fetch;

// The function OpenClaw 2026.12 has for work that outlives its caller.
const hostRoot = new AsyncResource('host');
(globalThis as { trDetached?: <T>(run: () => T) => T }).trDetached = (run) => hostRoot.runInAsyncScope(run);
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier !== 'openclaw/plugin-sdk/concurrency-runtime') return next(specifier, context);
    return { shortCircuit: true, url: 'data:text/javascript,export const runInDetachedAsyncContext = (run) => globalThis.trDetached(run)' };
  }
`)}`);

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

/** The work of a command or a turn that the host has closed. */
const closed = new AsyncLocalStorage<boolean>();
let answered = 0;
/** True: the host refuses every call, as it does for a plugin it has replaced. */
let retired = false;
let asked = 0;
/** Set: a call waits for it before it is answered. */
let gate: ((prompt: string) => Promise<void> | undefined) | undefined;
let reply = '{"topics":[],"facts":[]}';
async function complete(params: { messages: Array<{ content: string }> }): Promise<{ text: string; stopReason: string }> {
  asked++;
  await gate?.(params.messages[0].content);
  await null;
  if (retired || closed.getStore()) {
    throw Object.assign(new Error('Async work scope is closed'), { name: 'LlmCompleteError', code: 'LLM_RUNTIME_LIFECYCLE' });
  }
  answered++;
  return { text: reply, stopReason: 'stop' };
}

const settings = {
  agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
  models: { providers: { zai: { apiKey: 'test-key', models: [{ id: 'glm-5.1' }] } } },
};
const { default: plugin } = await import('../index.js');
type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
const hooks = new Map<string, Hook>();
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
let service: { stop: () => void } | undefined;
const api = {
  logger: { info: log, warn: log, error: log, debug: noop },
  config: settings,
  pluginConfig: {},
  runtime: {
    agent: { session: { getSessionEntry: () => undefined } },
    config: { current: () => settings },
    llm: { complete },
  },
  registerTool: noop, registerService: (s: { stop: () => void }) => { service = s; }, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0];
plugin.register(api);

const messages = (tag: string, turns = 1) =>
  Array.from({ length: turns }, (_, i) => [
    { role: 'user', content: `${tag}${i} is what I tell you now` },
    { role: 'assistant', content: 'Noted.' },
  ]).flat();
const ctx = (session: string) => ({ sessionKey: `agent:main:test:direct:${session}` });
/** Runs a hook as the host does when the scope is closed before the model is asked. */
async function inClosedScope(hook: string, session: string, turns = 1): Promise<number> {
  answered = 0;
  lines.length = 0;
  await closed.run(true, () => hooks.get(hook)!({ messages: messages(session, turns), success: true, reason: 'new' }, ctx(session)));
  return answered;
}
const notRead = () => lines.some((l) => /not read|extraction failed/.test(l));

assert((await inClosedScope('before_reset', 'reset')) === 1 && !notRead(), 'before_reset reaches the model');
assert((await inClosedScope('before_compaction', 'compaction')) === 1 && !notRead(), 'before_compaction too');
assert((await inClosedScope('agent_end', 'turn', 3)) === 1 && !notRead(), 'and agent_end');
// The session summary after a reset, from 8 messages on.
assert((await inClosedScope('before_reset', 'summary', 4)) === 2, 'and the session summary');

// A hot reload of a changed plugin setting: OpenClaw loads the module anew,
// inside work that is closed afterwards.
const reloaded = await closed.run(true, async () => {
  const anew = (await import('../index.js?reloaded' as string)) as { default: typeof plugin };
  anew.default.register(api);
  return anew.default;
});
assert(reloaded !== plugin, 'the module is loaded a second time');
assert((await inClosedScope('before_reset', 'again')) === 1, 'after a hot reload the model is still reached');
assert((await inClosedScope('agent_end', 'live', 3)) === 1, 'in a live turn too');

// Hosts without the function (2026.6.11, 2026.9.2): the call is made as it was.
const { createDetachedCall } = await import('../llm/host-context.js');
for (const [load, host] of [[async () => ({}), 'a host without the function'], [async () => { throw new Error('no such module'); }, 'a host without the module']] as const) {
  const call = createDetachedCall(load);
  assert((await closed.run(true, () => call(async () => closed.getStore()))) === true, `${host}: called directly`);
}

// More than the hook reads itself: the rest is read after it, in work that is
// closed just the same. A stop then says what has not been read.
const long = (session: string) => Array.from({ length: 7 }, (_, i) => [
  { role: 'user', content: `${session}${i} ${'and more '.repeat(1300)}` },
  { role: 'assistant', content: 'Noted.' },
]).flat();
let release = (): void => {};
// A session seen before: a first read would take the last 6 messages only.
await inClosedScope('agent_end', 'big');
asked = 0;
answered = 0;
lines.length = 0;
// The last part is read after the hook. (The summary holds only the start of the chat.)
const held = new Promise<void>((r) => { release = r; });
gate = (prompt) => (prompt.startsWith('Extract ') && prompt.includes('big6 ') ? held : undefined);
await closed.run(true, () => hooks.get('before_reset')!({ messages: [...messages('big'), ...long('big')], reason: 'new' }, ctx('big')));
service!.stop();
assert(lines.some((l) => /a reset was being read: up to [1-9]\d* messages not read/.test(l)), 'a stop says what a reset has not read');
lines.length = 0;
release();
for (let i = 0; i < 100 && answered < 8; i++) await new Promise((r) => setTimeout(r, 50));
assert(answered === 8 && !notRead(), `the part after the hook reaches the model too (${answered})`);
gate = undefined;
lines.length = 0;
service!.stop();
assert(!lines.some((l) => /a reset was being read/.test(l)), 'and afterwards a stop says nothing of it');

reply = 'I cannot say.';
await inClosedScope('before_reset', 'prose', 4);
assert(lines.some((l) => /session summary: the model's reply could not be read/.test(l)), 'a summary reply that is no JSON is logged');
reply = 'null';
await inClosedScope('before_reset', 'nothing', 4);
assert(!lines.some((l) => /reply could not be read/.test(l) && /summary/.test(l)), 'a reply of null is no summary, and no line');

retired = true;
asked = 0;
await inClosedScope('before_reset', 'retired', 4);
assert(asked === 2, `a refused call is not made a second time (${asked} calls: the part and the summary)`);
assert(lines.some((l) => /before_reset: extraction failed \(reason=llm_error LLM_RUNTIME_LIFECYCLE\); \d+ messages not read/.test(l)), 'a refused call is logged with its code');
assert(lines.some((l) => /Crystal failed: .*code=LLM_RUNTIME_LIFECYCLE/.test(l) && !/network/.test(l)), 'the summary too');

console.log(`1..${passed + failed}`);
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
