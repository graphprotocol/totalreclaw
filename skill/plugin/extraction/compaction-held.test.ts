// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * #1056: a compaction or a reset that comes without messages (OpenClaw sends
 * only counts) reads the turns that `agent_end` saw and has not extracted yet.
 *
 * Run with: `npx tsx extraction/compaction-held.test.ts`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-held-'));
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
  TOTALRECLAW_EXTRACT_INTERVAL: '5',
});

/** What the extraction model does, and the prompts it got. */
/** The two forms in which the relay refuses a write. */
let refusal: 'http' | 'rpc' = 'http';
let model: 'empty' | 'fact' | 'down' | 'cut' | 'unfinished' = 'empty';
let prompts: string[] = [];
/** Set to hold the next model call until it is called. */
let hold: ((release: () => void) => void) | null = null;
/** Holds the model call whose prompt has `text`. */
let gate: { text: string; open: Promise<void> } | null = null;
const FACT = JSON.stringify({
  topics: ['friends'],
  facts: [{ text: 'My friend Ana lives in Faro', type: 'claim', source: 'user', scope: 'personal', importance: 8, action: 'ADD' }],
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    if (hold) {
      const taken = hold;
      hold = null;
      await new Promise<void>(taken);
    }
    if (gate && prompts.at(-1)!.includes(gate.text)) await gate.open;
    if (model === 'down') return json({}, 401);
    if (model === 'unfinished') return json({ choices: [{ message: { content: '{"topics":["a}"],"facts":[' } }] });
    if (model === 'cut') return json({ choices: [{ message: { content: '{"topics":[' }, finish_reason: 'length' }] });
    return json({ choices: [{ message: { content: model === 'fact' ? FACT : '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (url.startsWith('http://relay.test/v1/bundler')) {
    // The monthly allowance is used up.
    if (body.method === 'pm_sponsorUserOperation') {
      return refusal === 'http'
        ? json({ error: 'quota_exceeded' }, 403)
        : json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'quota exceeded', data: { reason: 'quota_exceeded' } } });
    }
    const result = body.method === 'pimlico_getUserOperationGasPrice'
      ? { fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } }
      : body.method === 'eth_estimateUserOperationGas'
        ? { callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' }
        : body.method === 'eth_getCode' ? '0x1234' : '0x0';
    return json({ jsonrpc: '2.0', id: 1, result });
  }
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x0' });
  return json({ data: { facts: [] } });
}) as typeof fetch;

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

/** True: the settings of OpenClaw cannot be read. */
let unreadable = false;
const settings = {
  agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
  models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
};
const { default: plugin } = await import('../index.js');
// A direct chat: memory is on.
const direct = (session: string): string => `agent:main:test:direct:${session}`;
const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: settings,
  pluginConfig: {},
  runtime: {
    agent: { session: { getSessionEntry: () => undefined } },
    config: { current: () => { if (unreadable) throw new Error('not now'); return settings; } },
  },
  registerTool: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

type Message = { role: string; content: string };
const history = new Map<string, Message[]>();
/** One turn of a session: the user's line, a reply, then `agent_end`. */
async function turn(session: string, tag: string, reply = 'Noted.'): Promise<string[]> {
  const messages = history.get(session) ?? [];
  history.set(session, messages);
  messages.push({ role: 'user', content: `${tag} is what I tell you now` }, { role: 'assistant', content: reply });
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...messages], success: true }, { sessionKey: direct(session) });
  return prompts;
}
/** Every turn tag that went to the model. */
const read = () => prompts.filter((p) => p.startsWith('Extract ')).flatMap((p) => [...p.matchAll(/\b([a-z]\d+) is what/g)].map((m) => m[1]));
const counts = { messageCount: 4, compactingCount: 4, tokenCount: 1000 };
async function compact(session: string, hook = 'before_compaction', event: unknown = counts): Promise<string> {
  prompts = [];
  await hooks.get(hook)!(event, { sessionKey: direct(session) });
  return read().join();
}

for (const [session, n] of [['a', 1], ['b', 2], ['c', 3]] as const) {
  for (let i = 1; i <= n; i++) await turn(session, `${session}${i}`);
  const got = await compact(session);
  const want = Array.from({ length: n }, (_, i) => `${session}${i + 1}`).join();
  assert(got === want, `counts only after ${n} turn(s): all of them are read (${got})`);
  assert((await compact(session)) === '', 'and not a second time');
}

// Two sessions keep their own turns.
await turn('d', 'd1');
await turn('e', 'e1');
await turn('d', 'd2');
assert((await compact('d')) === 'd1,d2' && (await compact('e')) === 'e1', 'each session reads its own turns');

// A compaction while the extraction of that session runs: no part twice.
for (let i = 1; i <= 4; i++) await turn('f', `f${i}`);
await compact('f');
for (let i = 1; i <= 4; i++) await turn('f', `g${i}`);
let release!: () => void;
hold = (r) => { release = r; };
const running = turn('f', 'g5');
while (hold) await new Promise((r) => setTimeout(r, 10));
const during = hooks.get('before_compaction')!(counts, { sessionKey: direct('f') });
await new Promise((r) => setTimeout(r, 100));
release();
await Promise.all([running, during]);
assert(read().filter((t) => t === 'g5').length === 1, `a compaction during agent_end reads nothing twice (${read()})`);

// A reset without messages reads them once, and the next conversation starts clean.
await turn('h', 'h1');
assert((await compact('h', 'before_reset', { reason: 'new' })) === 'h1', 'a reset without messages reads the unread turns');
assert((await compact('h', 'before_reset', { reason: 'new' })) === '', 'nothing is kept after a reset');

// The settings become unreadable while a compaction waits: nothing is marked as read.
for (let i = 1; i <= 4; i++) await turn('w', `w${i}`);
hold = (r) => { release = r; };
const busy = turn('w', 'w5');
while (hold) await new Promise((r) => setTimeout(r, 10));
const later = [...history.get(direct('w').split(':').at(-1)!)!, { role: 'user', content: 'w6 is what I tell you now' }, { role: 'assistant', content: 'Noted.' }];
const waiting = hooks.get('before_compaction')!({ ...counts, messages: later }, { sessionKey: direct('w') });
await new Promise((r) => setTimeout(r, 100));
unreadable = true;
release();
await Promise.all([busy, waiting]);
unreadable = false;
const again = await compact('w', 'before_compaction', { ...counts, messages: later });
assert(again.includes('w6'), `turns not read for want of a model are read later (${again})`);

// Kept turns are only role and text: the date line still knows when they were said (#1056).
for (const hook of ['before_compaction', 'before_reset']) {
  const said = { timestamp: Date.parse('2024-03-10T12:00:00Z') };
  const session = hook === 'before_reset' ? 'u' : 't';
  await hooks.get('agent_end')!(
    { messages: [{ role: 'user', content: 't1 is what I tell you now', ...said }, { role: 'assistant', content: 'Noted.', ...said }], success: true },
    { sessionKey: direct(session) },
  );
  await compact(session, hook, hook === 'before_reset' ? { reason: 'new' } : counts);
  assert(prompts.some((p) => p.includes('took place on Sunday, 10 March 2024')), `${hook} on kept turns: the date of the conversation`);
}

// A session the plugin never saw: nothing to read.
assert((await compact('never')) === '', 'an unknown session: no model call');

fs.rmSync(home, { recursive: true, force: true });
console.log(`# ${passed}/${passed + failed} passed`);
process.exit(failed > 0 ? 1 : 0);
