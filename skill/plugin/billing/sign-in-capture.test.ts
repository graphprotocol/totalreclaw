// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * Automatic capture while the sign-in is refused or the relay gives no answer:
 * no model call, nothing given up, and the turns are read once it is back.
 */
import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-capture-'));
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
  TOTALRECLAW_SERVER_URL: 'https://relay.test',
  TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  TOTALRECLAW_EXTRACT_INTERVAL: '1',
});

/** What the extraction model does, and the prompts it got. */
/** The two forms in which the relay refuses a write. */
let refusal: 'http' | 'rpc' | 'none' = 'none';
/** What the relay does. */
let relay: 'up' | 'refused' | 'down' = 'refused';
let model: 'empty' | 'fact' | 'down' | 'cut' | 'unfinished' = 'fact';
/** How many facts an answer of the model holds. */
let perAnswer = 1;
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
/** Each store is of another memory: the same words are stored only once. */
let facts = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith('https://relay.test') && relay === 'down') throw new TypeError('fetch failed');
  if (url.includes('/v1/auth/')) {
    authCalls.push(new URL(url).pathname);
    if (relay === 'refused') return json({ error_code: 'bad_signature' }, 401);
    if (url.endsWith('/challenge')) {
      return json({ domain: 'relay.test', chain_id: 100, nonce: `0x${'ab'.repeat(32)}`, expiry: Math.floor(Date.now() / 1000) + 300 });
    }
    return json({ access_token: 'token-1', expires_in: 86_400 });
  }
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
    if (model !== 'fact') return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
    const answer = JSON.parse(FACT);
    answer.facts = Array.from({ length: perAnswer }, () => ({ ...answer.facts[0], text: `My friend Ana lives in Faro, note ${++facts}` }));
    return json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  }
  if (revoked && url.includes('/v1/subgraph')) return json({ error_code: 'token_revoked' }, 401);
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (url.startsWith('https://relay.test/v1/bundler')) {
    if (broken) return new Response('<html>bad gateway</html>', { status: 502 });
    // The monthly allowance is used up.
    if (body.method === 'pm_sponsorUserOperation') {
      sponsored++;
      if (refusal === 'none') {
        return json({ jsonrpc: '2.0', id: 1, result: {
          paymaster: '0x' + '3'.repeat(40), paymasterData: '0x', paymasterVerificationGasLimit: '0x10000',
          paymasterPostOpGasLimit: '0x10000', callGasLimit: '0x30000', verificationGasLimit: '0x30000', preVerificationGas: '0x10000',
        } });
      }
      return refusal === 'http'
        ? json({ error: 'quota_exceeded' }, 403)
        : json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'quota exceeded', data: { reason: 'quota_exceeded' } } });
    }
    if (body.method === 'eth_sendUserOperation') {
      sends++;
      atSend();
      return json({ jsonrpc: '2.0', id: 1, result: '0x' + 'ab'.repeat(32) });
    }
    if (body.method === 'eth_getUserOperationReceipt') {
      if (receipt) await receipt;
      return json({ jsonrpc: '2.0', id: 1, result: { success: true, receipt: { transactionHash: '0x' + 'ef'.repeat(32) } } });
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

const authCalls: string[] = [];
let atSend = (): void => {};
/** The relay no longer takes the session. */
let revoked = false;
/** The relay answers every write request with a 502. */
let broken = false;
/** Writes the relay was asked to sponsor, and operations it got. */
let sponsored = 0;
let sends = 0;
/** Holds the receipt of a sent operation until it resolves. */
let receipt: Promise<void> | null = null;

const { hookMarker, hookSays } = await import('../forget/capture-state.js');
const { default: plugin } = await import('../index.js');
const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
/** The handlers as registered, for a session that is not a direct chat. */
const raw = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
const lines: string[] = [];
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  // Each test session is a direct chat; the key form is what the host gives for one.
  on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
    raw.set(name, fn);
    hooks.set(name, (event, ctx) => {
      const c = ctx as { sessionKey?: string; sessionId?: string };
      const session = c.sessionKey || c.sessionId || 'default';
      return fn(event, { sessionKey: `agent:main:test:direct:${session}` });
    });
  },
} as unknown as Parameters<typeof plugin.register>[0]);

type Message = { role: string; content: string };
const history = new Map<string, Message[]>();
/** One turn of a session: the user's line, a reply, then `agent_end`. */
async function turn(session: string, tag: string, reply = 'Noted.'): Promise<string[]> {
  const messages = history.get(session) ?? [];
  history.set(session, messages);
  messages.push({ role: 'user', content: `${tag} is what I tell you now` }, { role: 'assistant', content: reply });
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...messages], success: true }, { sessionKey: session });
  return prompts;
}

// Time is moved, not waited for.
const clock = performance.now.bind(performance);
let skipped = 0;
performance.now = () => clock() + skipped;
const later = () => { skipped += 31 * 60_000; };

let calls = 0;
const turns = async (session: string, tags: string[]) => {
  for (const tag of tags) calls += (await turn(session, tag)).length;
};
const eight = (name: string) => Array.from({ length: 8 }, (_, i) => `${name}${i}`);
const givenUp = () => lines.filter((l) => /giving up|given up/.test(l));

await turns('a', eight('refused'));
assert.equal(calls, 0, lines.slice(-5).join('\n'));
assert.deepEqual(givenUp(), []);
console.log('ok - sign-in refused: no model call, nothing given up');

// The readers of the session files leave these turns in place, also a gateway
// that starts again during the outage.
assert.equal(hookMarker(), 'hold');
assert.equal(hookSays().moves(), false);
console.log('ok - the marker says that the turns are not read, also to a restarted gateway');

await hooks.get('before_reset')!({ messages: history.get('a'), reason: 'new' }, { sessionKey: 'a' });
assert.equal(prompts.length, 0);
console.log('ok - sign-in refused: a reset asks no model either');

relay = 'up';
later();
await turns('b', ['first']);
assert.equal(calls, 1, lines.slice(-5).join('\n'));
assert.equal(sends, 1, lines.slice(-8).join('\n'));
assert.ok(prompts[0].includes('first'));
console.log('ok - sign-in back: read and stored');

// The session is good, then nothing answers: one call finds it out.
relay = 'down';
calls = 0;
await turns('c', eight('down'));
assert.equal(calls, 1, lines.slice(-5).join('\n'));
assert.deepEqual(givenUp(), []);
console.log('ok - no answer: one model call, then none, nothing given up');
assert.notEqual(hookMarker(), 'capture');

// Still down after the pause: asked without a model, and the pause grows.
later();
await turns('c', ['still']);
assert.equal(calls, 1);
relay = 'up';
later();
sends = 0;
await turns('c', ['back']);
assert.ok(prompts[0].includes('down0') && prompts[0].includes('back'), prompts[0].slice(0, 400));
assert.equal(sends, 1);
console.log('ok - back: the turns that waited are read');

// The word is written at the start of a turn. Session a was left unread too.
await turns('a', ['goes on']);
await turns('c', ['next']);
assert.equal(hookMarker(), 'capture');
console.log('ok - a store that works gives the word back');

// Two chats talk while nothing answers, and only one of them goes on after it.
relay = 'down';
await turns('e', ['lost-e']);
await turns('f', ['lost-f']);
relay = 'up';
later();
await turns('e', ['on', 'more']);
assert.notEqual(hookMarker(), 'capture');
console.log('ok - another chat stores: the turns of the quiet one are still marked unread');
await turns('f', ['on', 'more']);
assert.equal(hookMarker(), 'capture');
console.log('ok - read once it goes on: the word is given back');

// Two facts in one answer go out as one batch.
relay = 'down';
perAnswer = 2;
calls = 0;
await turns('d', eight('batch'));
assert.equal(calls, 1, lines.slice(-6).join('\n'));
assert.deepEqual(givenUp(), []);
console.log('ok - no answer for a batch of two: one model call, nothing given up');

// A 502 with a good token is an outage too.
perAnswer = 1;
relay = 'up';
later();
await turns('d', ['recovered']);
broken = true;
calls = 0;
await turns('g', eight('gateway'));
assert.equal(calls, 1, lines.slice(-6).join('\n'));
assert.deepEqual(givenUp(), []);
assert.equal(hookMarker(), 'hold');
console.log('ok - 502: one model call, nothing given up');
broken = false;
later();
assert.ok((await turn('g', 'healed'))[0]?.includes('gateway0'), 'the turns of the outage are read');
await turns('g', ['healed2']);
assert.ok(prompts[0] === undefined || !prompts[0].includes('gateway0'));

// Silent while the sign-in is good: the recall at the start of a turn is the
// first to notice, before any turn is due to be stored (#1035 readers).
later();
await turns('g', ['healed3']);
assert.equal(hookMarker(), 'capture');
relay = 'down';
await hooks.get('before_prompt_build')!({ prompt: 'what do you know about my friend Ana?', messages: [] }, { sessionKey: 'i' });
assert.equal(hookMarker(), 'hold', lines.slice(-8).join('\n'));
console.log('ok - a recall with no answer tells the readers at once');
relay = 'up';
later();
await turns('g', ['healed4', 'healed5']);
assert.equal(hookMarker(), 'capture');

revoked = true;
relay = 'refused';
await hooks.get('before_prompt_build')!({ prompt: 'where does my friend Ana live now?', messages: [] }, { sessionKey: 'j' });
assert.equal(hookMarker(), 'hold', lines.slice(-8).join('\n'));
console.log('ok - a recall that cannot sign in again tells the readers at once');
revoked = false;
relay = 'up';
later();
await turns('g', ['healed6', 'healed7']);
assert.equal(hookMarker(), 'capture');

// An outage that a compaction finds out: no session summary is asked for.
relay = 'down';
prompts = [];
await hooks.get('before_compaction')!(
  // A session summary needs eight messages.
  { messages: Array.from({ length: 5 }, (_, i) => [{ role: 'user', content: `compacted ${i} is what I tell you now` }, { role: 'assistant', content: 'Noted.' }]).flat() },
  { sessionKey: 'h' },
);
assert.equal(prompts.length, 1, lines.slice(-8).join('\n'));
console.log('ok - a compaction that finds the outage asks for no summary');

const { isNoService } = await import('./reach.js');
const late = Object.assign(new Error('no answer'), { name: 'TimeoutError' });
assert.equal(isNoService(late), true);
assert.equal(isNoService(Object.assign(new Error('sent'), { userOpSent: true, cause: late })), false);
assert.equal(isNoService(Object.assign(new TypeError('fetch failed'), { userOpSent: true })), false);
console.log('ok - no answer after a send is a failed try, not an outage');

// A store from a hook holds its sign-in: a gateway stop in the middle of it
// adds no second one, and the sign-out comes once, at the end.
const { closeSignIns } = await import('./sign-in.js');
relay = 'up';
later();
await turns('z', ['before-the-stop']);
authCalls.length = 0;
sends = 0;
let stopping: Promise<void> | undefined;
atSend = () => { stopping ??= closeSignIns(); };
await turns('z', ['at-the-stop']);
await stopping;
assert.equal(sends, 1, lines.slice(-8).join('\n'));
assert.deepEqual(authCalls, ['/v1/auth/logout']);
console.log('ok - a stop in the middle of a store from a hook: one sign-out, no new sign-in');

console.log('ALL TESTS PASSED');
process.exit(0);
