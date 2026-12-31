// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * #929: the real `agent_end` handler, from `register()`, with a fake network.
 *
 * Run with: npx tsx extraction/agent-end.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-agent-end-'));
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

/** What the extraction model does, and the prompts it got. */
/** The two forms in which the relay refuses a write. */
let refusal: 'http' | 'rpc' | 'none' = 'http';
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
/** Each store is of another memory: the same words are stored only once. */
let facts = 0;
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
    return json({ choices: [{ message: { content: model === 'fact' ? FACT.replace('Faro', `Faro, note ${++facts}`) : '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (url.startsWith('http://relay.test/v1/bundler')) {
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

/** Writes the relay was asked to sponsor, and operations it got. */
let sponsored = 0;
let sends = 0;
/** Holds the receipt of a sent operation until it resolves. */
let receipt: Promise<void> | null = null;

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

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
/** The turn tags in the first prompt of a run. */
const tags = (p: string[]) => (p[0]?.match(/\b[a-z]\d+ is what/g) ?? []).map((t) => t.split(' ')[0]).join();

// One mark and one gate per session.
assert(tags(await turn('one', 'a1')) === 'a1', 'the first run reads the turn');
assert(tags(await turn('two', 'b1')) === 'b1', 'another session has its own mark');
assert(tags(await turn('one', 'a2')) === 'a2', 'after a success: only what is new');

// A run that is still going holds back its own session only.
let release!: () => void;
hold = (r) => { release = r; };
const slow = turn('slow', 's1');
while (hold) await new Promise((r) => setTimeout(r, 10));
assert(tags(await turn('other', 'o1')) === 'o1', 'another session is extracted while one is still running');
assert((await turn('slow', 's2')).length === 0, 'the busy session waits');
release();
await slow;
assert(tags(prompts) === 's2', `and reads what arrived meanwhile, without a new turn (${tags(prompts)})`);
assert(tags(await turn('slow', 's3')) === 's3', 'the next turn reads only itself');

// A failure keeps the messages, and the next try waits longer each time.
model = 'down';
const calls: number[] = [];
for (let i = 1; i <= 15; i++) calls.push((await turn('one', `c${i}`)).length);
assert(calls.map((n, i) => (n ? i + 1 : 0)).filter(Boolean).join() === '1,2,4,8', `tries after 1, 2 and 4 cycles (${calls.join('')})`);
lines.length = 0;
const fifth = await turn('one', 'c16');
assert(fifth.length === 1 && tags(fifth).startsWith('c1,c2,'), 'the fifth try still reads from the first unread turn');
const gaveUp = lines.filter((l) => l.includes('giving up'));
assert(gaveUp.length === 1 && /on \d+ messages \(\d+ characters\) after 5 tries, reason=http_401/.test(gaveUp[0]), `one line with counts and the reason (${gaveUp[0]})`);
assert(!gaveUp[0].includes('is what'), 'and no text');
model = 'empty';
assert(tags(await turn('one', 'd1')) === 'd1', 'after giving up the mark has moved');
// The counter starts again after a success.
model = 'down';
await turn('one', 'e1');
model = 'empty';
assert(tags(await turn('one', 'e2')) === 'e1,e2', 'one failure: the next cycle tries again');
model = 'down';
assert((await turn('one', 'e3')).length === 1 && (await turn('one', 'e4')).length === 1, 'after a success the count starts at one again');
model = 'empty';
await turn('one', 'e5');
await turn('one', 'e6');

// 30 turns with long replies: the unread rest stays small.
let read = '';
for (let i = 1; i <= 30; i++) read += `${tags(await turn('long', `f${i}`, 'r'.repeat(4000)))},`;
assert(Array.from({ length: 30 }, (_, i) => `f${i + 1}`).every((t) => read.split(',').includes(t)), 'long replies: every user line is read, in its own cycle');
assert(!prompts[0].includes('r'.repeat(2001)), 'a long reply is shortened');

// One huge message does not block the mark.
const huge = history.get('long')!;
huge.push({ role: 'user', content: 'g1 is what ' + 'h'.repeat(12_500) }, { role: 'assistant', content: 'ok then' });
lines.length = 0;
prompts = [];
await hooks.get('agent_end')!({ messages: [...huge], success: true }, { sessionKey: 'long' });
assert(tags(prompts) === 'g1' && lines.some((l) => l.includes('read the first 12000 of')), 'a huge user message is read in part and logged');
const after = await turn('long', 'g2');
const later = await turn('long', 'g3');
assert(`${tags(after)},${tags(later)}`.includes('g2') && tags(later).includes('g3'), `the next turns are read (${tags(after)} | ${tags(later)})`);

// Giving up drops only the part that was tried, not what is behind it.
await turn('part', 'p1');
const backlog = history.get('part')!;
for (let i = 2; i <= 9; i++) backlog.push({ role: 'user', content: `p${i} is what ${'y'.repeat(4000)}` }, { role: 'assistant', content: 'ok then' });
model = 'down';
lines.length = 0;
for (let i = 0; i < 16 && !lines.some((l) => l.includes('giving up')); i++) {
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...backlog], success: true }, { sessionKey: 'part' });
}
model = 'empty';
prompts = [];
await hooks.get('agent_end')!({ messages: [...backlog], success: true }, { sessionKey: 'part' });
assert(tags(prompts).startsWith('p4,'), `the part behind the given-up one is read next (${tags(prompts)})`);
const firstPart = tags(prompts).split(',');
prompts = [];
await hooks.get('agent_end')!({ messages: [...backlog], success: true }, { sessionKey: 'part' });
const next = Number(firstPart.at(-1)!.slice(1)) + 1;
assert(next <= 9 && tags(prompts).startsWith(`p${next},`), `after a success the rest is read, from where it stopped (${tags(prompts)})`);

// A failed extraction before a compaction does not break the hook.
model = 'down';
lines.length = 0;
await hooks.get('before_compaction')!({ messages: [...huge] }, {});
assert(lines.some((l) => l.startsWith('before_compaction: ')) && !lines.some((l) => l.includes('before_compaction extraction failed') || l.includes('before_compaction failed')), 'before_compaction handles a failed extraction');

// Before a compaction or a reset, everything unread is read, in parts.
for (const [hook, key] of [['before_compaction', 'lag1'], ['before_reset', 'lag2']] as const) {
  model = 'empty';
  await turn(key, 'h1');
  const lag = history.get(key)!;
  for (let i = 2; i <= 7; i++) lag.push({ role: 'user', content: `h${i} is what ${'z'.repeat(5000)}` }, { role: 'assistant', content: 'ok then' });
  prompts = [];
  await hooks.get(hook)!({ messages: [...lag] }, { sessionKey: key });
  const seen = prompts.filter((p) => p.startsWith('Extract ')).flatMap((p) => tags([p]).split(','));
  assert([2, 3, 4, 5, 6, 7].every((i) => seen.includes(`h${i}`)) && !seen.includes('h1'), `${hook}: all unread turns, nothing read before (${seen})`);
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...lag], success: true }, { sessionKey: key });
  assert(!tags(prompts).includes('h'), `${hook}: they count as read (${tags(prompts)})`);
}

// A reset hands the messages over with extra fields: nothing is read twice.
model = 'empty';
await turn('reset', 'k1');
await turn('reset', 'k2');
prompts = [];
await hooks.get('before_reset')!(
  { messages: history.get('reset')!.map((m, i) => ({ ...m, __openclaw: { id: `i${i}`, seq: i } })) },
  { sessionKey: 'reset' },
);
assert(!prompts.some((p) => p.startsWith('Extract ') && tags([p])), 'before_reset: read turns are not read again');

// The host's array grows while the hook runs: the new messages stay unread.
await turn('live', 'm1');
const live = history.get('live')!;
live.push({ role: 'user', content: 'm2 is what I tell you now' }, { role: 'assistant', content: 'ok then' });
hold = (r) => { release = r; };
const hook = hooks.get('before_compaction')!({ messages: live }, { sessionKey: 'live' });
while (hold) await new Promise((r) => setTimeout(r, 10));
live.push({ role: 'user', content: 'm3 is what I tell you now' }, { role: 'assistant', content: 'ok then' });
release();
await hook;
assert(tags(await turn('live', 'm4')) === 'm3,m4', `what arrived during the hook is read later (${tags(prompts)})`);

// A hook reads at most 5 parts and says what it left.
await turn('capped', 'n1');
const long = history.get('capped')!;
for (let i = 2; i <= 16; i++) long.push({ role: 'user', content: `n${i} is what ${'w'.repeat(5000)}` }, { role: 'assistant', content: 'ok then' });
lines.length = 0;
prompts = [];
await hooks.get('before_compaction')!({ messages: [...long] }, { sessionKey: 'capped' });
assert(prompts.filter((p) => p.startsWith('Extract ')).length === 5 && lines.some((l) => /read 5 parts; \d+ messages left/.test(l)), 'before_compaction: 5 parts, and the rest is logged');
prompts = [];
await hooks.get('agent_end')!({ messages: [...long], success: true }, { sessionKey: 'capped' });
assert(tags(prompts).startsWith('n12'), `the next run goes on from there (${tags(prompts)})`);

// After a reset the rest is read in the background: the hook does not wait for it.
/** A session with one read turn and `n` unread ones of 5,000 characters after it. */
const old = async (session: string, tag: string, n: number): Promise<Message[]> => {
  await turn(session, `${tag}0`);
  const messages = history.get(session)!;
  for (let i = 1; i <= n; i++) messages.push({ role: 'user', content: `${tag}${i} is what ${'v'.repeat(5000)}` }, { role: 'assistant', content: 'ok then' });
  return [...messages];
};
const parts = () => prompts.filter((p) => p.startsWith('Extract '));
const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
let open!: () => void;
const bg = await old('bg', 'r', 24);
gate = { text: 'r13 is what', open: new Promise<void>((r) => { open = r; }) };
prompts = [];
let returned = false;
const resetting = hooks.get('before_reset')!({ messages: bg }, { sessionKey: 'bg' }).then(() => { returned = true; });
await until(() => returned);
assert(returned, 'before_reset: the hook returns while later parts are still being read');
open();
await resetting;
await until(() => parts().length === 12);
assert(parts().length === 12 && tags([parts().at(-1)!]) === 'r23,r24', `before_reset: the rest is read after the hook (${parts().length} parts)`);
gate = null;
const bg2 = await old('bg2', 't', 50);
lines.length = 0;
prompts = [];
await hooks.get('before_reset')!({ messages: bg2 }, { sessionKey: 'bg2' });
await until(() => lines.some((l) => l.includes('read 20 parts')));
assert(parts().length === 20 && lines.filter((l) => l.includes('before_reset: read 20 parts; 20 messages not read')).length === 1, `before_reset: 20 parts in all, and the rest is logged (${parts().length})`);

// The read place is found again when older messages appear in front of it.
model = 'empty';
await turn('moved', 'u1');
await turn('moved', 'u2');
prompts = [];
await hooks.get('before_reset')!(
  { messages: [{ role: 'user', content: 'e1 is what came before' }, { role: 'assistant', content: 'ok then' }, ...history.get('moved')!, { role: 'user', content: 'u3 is what I tell you now' }, { role: 'assistant', content: 'ok then' }] },
  { sessionKey: 'moved' },
);
assert(tags(parts()) === 'u3', `before_reset: only the new turns, after older ones in front (${tags(parts())})`);

// A reply that is always cut off is given up after two tries.
await turn('cut', 'x0');
model = 'cut';
lines.length = 0;
const tried: number[] = [];
for (let i = 1; i <= 3; i++) tried.push((await turn('cut', `x${i}`)).length ? 1 : 0);
assert(lines.filter((l) => /giving up on .* after 2 tries, reason=cut_off/.test(l)).length === 1 && tried.join('') === '111', `two tries, one line, then what is new (${tried.join('')})`);
assert(tags(prompts) === 'x3', `the given up part is not read again (${tags(prompts)})`);

// A reset during the running extraction of the last turn waits for it: nothing is read twice.
model = 'empty';
await turn('over', 'v1');
prompts = [];
hold = (r) => { release = r; };
const running = turn('over', 'v2');
while (hold) await new Promise((r) => setTimeout(r, 10));
const reset = hooks.get('before_reset')!({ messages: [...history.get('over')!] }, { sessionKey: 'over' });
await new Promise((r) => setTimeout(r, 100));
release();
await Promise.all([running, reset]);
assert(parts().filter((p) => p.includes('v2 is what')).length === 1, `one extraction of the last turn (${parts().length} prompts)`);

// A turn that ends while a hook reads waits for it: nothing is read twice.
await turn('over2', 'y0');
const over2 = history.get('over2')!;
over2.push({ role: 'user', content: 'y1 is what I tell you now' }, { role: 'assistant', content: 'ok then' });
prompts = [];
const sent: string[] = [];
hold = (r) => { release = r; };
const compacting = hooks.get('before_compaction')!({ messages: [...over2] }, { sessionKey: 'over2' });
while (hold) await new Promise((r) => setTimeout(r, 10));
sent.push(...prompts);
const next2 = turn('over2', 'y2');
await new Promise((r) => setTimeout(r, 100));
release();
await compacting;
await next2;
// The queued run goes on by itself.
while (!prompts.some((p) => p.includes('y2 is what'))) await new Promise((r) => setTimeout(r, 10));
await new Promise((r) => setTimeout(r, 100));
sent.push(...prompts);
const extracted = sent.filter((p) => p.startsWith('Extract '));
assert(extracted.filter((p) => p.includes('y1 is what')).length === 1 && extracted.some((p) => p.includes('y2 is what')), `a hook holds the session's extraction (${extracted.map((p) => tags([p])).join(' / ')})`);
assert(extracted.every((p) => /Return at most \d+ memories/.test(p)), 'the model is asked for no more facts than are stored');

// A host that names no session: its first words do, so nothing is read less.
const anonymous = [{ role: 'user', content: 'n0 is what I tell you now' }, { role: 'assistant', content: 'ok then' }];
const unnamed = async () => {
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...anonymous], success: true }, {});
};
await unnamed();
for (let i = 1; i <= 5; i++) anonymous.push({ role: 'user', content: `n${i} is what I tell you now` }, { role: 'assistant', content: 'ok then' });
prompts = [];
await hooks.get('before_compaction')!({ messages: [...anonymous] }, {});
const all = prompts.filter((p) => p.startsWith('Extract ')).join(' ');
assert([1, 2, 3, 4, 5].every((i) => all.includes(`n${i} is what`)) && !all.includes('n0 is what'), `no session name: a compaction reads all that is unread (${tags([all])})`);

// Two sessions keep their own marks (with the group rule, a session without a
// key has no memory, so the id only stands for the key here).
const byId = async (sessionId: string, messages: unknown[]) => {
  prompts = [];
  await hooks.get('agent_end')!({ messages, success: true }, { sessionKey: '', sessionId });
  return prompts.filter((p) => p.startsWith('Extract ')).join(' ');
};
const said = (tag: string) => [{ role: 'user', content: `${tag} is what I tell you now` }, { role: 'assistant', content: 'ok then' }];
await byId('id-a', said('q1'));
await byId('id-b', said('q2'));
const again = await byId('id-a', [...said('q1'), ...said('q3')]);
assert(again.includes('q3 is what') && !again.includes('q1 is what'), `two sessions keep their own marks (${tags([again])})`);

// OpenClaw puts its metadata blocks on the newest user message only; a turn
// later the history holds it without them (seen on 2026.6.11).
const blocks = (id: number) => `Conversation info (untrusted metadata):\n\`\`\`json\n{\n  "message_id": "${id}"\n}\n\`\`\`\n\nSender (untrusted metadata):\n\`\`\`json\n{\n  "name": "Ann"\n}\n\`\`\`\n\n`;
const host: Array<{ role: string; content: string }> = [];
const hostTurn = async (tag: string, id: number) => {
  const said = { role: 'user', content: `${tag} is what I tell you now` };
  host.push({ role: 'user', content: blocks(id) + said.content }, { role: 'assistant', content: 'ok then' });
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...host], success: true }, { sessionKey: 'host' });
  host.splice(-2, 1, said);
  return tags(prompts);
};
await hostTurn('m1', 1);
await hostTurn('m2', 2);
assert((await hostTurn('m3', 3)) === 'm3', 'metadata blocks of the host do not move the read mark');

// A part does not end between a prompt and its reply.
await turn('pair', 'w0');
const pair = history.get('pair')!;
for (let i = 1; i <= 3; i++) pair.push({ role: 'user', content: `w${i} is what ${'p'.repeat(5000)}` }, { role: 'assistant', content: `reply to w${i} ${'r'.repeat(1900)}` });
prompts = [];
await hooks.get('before_compaction')!({ messages: [...pair] }, { sessionKey: 'pair' });
assert(parts().every((p) => [...p.matchAll(/\b(w\d) is what/g)].every((m) => p.includes(`reply to ${m[1]} `))), `every prompt in a part has its reply (${parts().map((p) => tags([p])).join(' / ')})`);

// The same without a stop reason: the reply starts like JSON and does not end.
await turn('silent', 's0');
model = 'unfinished';
lines.length = 0;
for (let i = 1; i <= 2; i++) await turn('silent', `t${i}`);
assert(lines.filter((l) => /giving up on .* after 2 tries, reason=cut_off/.test(l)).length === 1, 'no stop reason, unfinished JSON: cut off');

// A run that never ends gives up its session after the limit (#1104).
const { RUN_LIMIT } = await import('./session-gate.js');
// The limit's timers do not hold the process; in the gateway the server does.
setInterval(() => {}, 1000);
/** Longer than `until`: the first store loads the embedder. The script's timeout guards it. */
const when = async (done: () => boolean, ms = 600_000) => { for (let i = 0; i < ms / 10 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
const logged = (line: string) => when(() => lines.some((l) => l.includes(line)), 20_000);
const LATE = 'the answer came after the run limit';
/** Starts a run with a short limit and holds its model call. */
async function hang(run: () => Promise<unknown>): Promise<{ done: Promise<unknown>; answer: () => void }> {
  let answer!: () => void;
  const full = RUN_LIMIT.ms;
  RUN_LIMIT.ms = 1000;
  hold = (r) => { answer = r; };
  const done = run();
  while (hold) await new Promise((r) => setTimeout(r, 10));
  RUN_LIMIT.ms = full;
  return { done, answer };
}

model = 'empty';
await turn('hang', 'g0');
let held = await hang(() => turn('hang', 'g1'));
assert((await turn('hang', 'g2')).length === 0, 'while a run goes on, the session waits');
lines.length = 0;
await held.done;
assert(lines.some((l) => l.includes('ExtractionRunLimit')), 'after the limit the run ends, with a line');
assert(tags(await turn('hang', 'g3')) === 'g1,g2,g3', `the next run starts and reads what waited (${tags(prompts)})`);
// The model answers late with a fact: nothing is stored and the mark stays.
model = 'fact';
sponsored = 0;
lines.length = 0;
held.answer();
await logged(LATE);
model = 'empty';
assert(sponsored === 0, 'the given up run stores nothing');
assert(tags(await turn('hang', 'g4')) === 'g4', `and does not move the mark (${tags(prompts)})`);

// A late error counts no failure and moves nothing.
held = await hang(() => turn('hang', 'g5'));
await held.done;
assert(tags(await turn('hang', 'g6')) === 'g5,g6', 'after the limit: read by the next run');
model = 'down';
lines.length = 0;
held.answer();
await logged('after the run limit');
model = 'empty';
assert(tags(await turn('hang', 'g7')) === 'g7', `a late error leaves no wait (${tags(prompts)})`);

// A store that had started when the limit passed is waited for: sent once.
await turn('slowstore', 'j0');
refusal = 'none';
model = 'fact';
sends = 0;
let arrive!: () => void;
receipt = new Promise<void>((r) => { arrive = r; });
const fullLimit = RUN_LIMIT.ms;
RUN_LIMIT.ms = 1000;
const storing = turn('slowstore', 'j1');
await when(() => sends === 1);
RUN_LIMIT.ms = fullLimit;
await storing;
const second = turn('slowstore', 'j2');
await new Promise((r) => setTimeout(r, 300));
model = 'empty';
arrive();
receipt = null;
assert(tags(await second) === 'j2' && sends === 1, `the next run waits, and the stored turn counts as read (${sends} sends, ${tags(prompts)})`);
refusal = 'http';

// A run that hit the limit is a failed try, so the plugin counts as "cannot store" (#929).
model = 'empty';
await turn('hang4', 'k0');
for (const n of ['k1', 'k2']) await (await hang(() => turn('hang4', n))).done;
lines.length = 0;
assert((await turn('hang4', 'k3')).length === 0 && lines.some((l) => l.includes('waiting after a failed extraction')), 'two runs in a row hit the limit: the next one waits');

// A reset that reads all that is left ends the chat's failures.
await turn('rs1', 'r0');
model = 'down';
for (const n of ['r1', 'r2']) await turn('rs1', n);
model = 'empty';
await hooks.get('before_reset')!({ messages: [...history.get('rs1')!] }, { sessionKey: 'rs1' });
lines.length = 0;
await turn('rs1', 'r3');
assert(!lines.some((l) => l.includes('waiting after a failed extraction')), 'after a full read at a reset nothing waits for the chat');

// The same for a compaction, which would else wait for ever.
for (const [hook, session] of [['before_compaction', 'hang2'], ['before_reset', 'hang3']] as const) {
  await turn(session, 'i0');
  const at = history.get(session)!;
  at.push({ role: 'user', content: 'i1 is what I tell you now' }, { role: 'assistant', content: 'ok then' });
  held = await hang(() => hooks.get(hook)!({ messages: [...at] }, { sessionKey: session }) as Promise<unknown>);
  await held.done;
  model = 'fact';
  sponsored = 0;
  lines.length = 0;
  held.answer();
  await logged(LATE);
  model = 'empty';
  assert(sponsored === 0, `${hook}: returns after the limit, and the late fact is not stored`);
  assert(tags(await turn(session, 'i2')) === 'i1,i2', `${hook}: its part is read again (${tags(prompts)})`);
}

// A compaction behind a hung `agent_end` gets the session after the limit.
await turn('behind', 'o0');
held = await hang(() => turn('behind', 'o1'));
prompts = [];
await hooks.get('before_compaction')!({ messages: [...history.get('behind')!] }, { sessionKey: 'behind' });
await held.done;
assert(prompts.some((p) => p.includes('o1 is what')), 'the hook behind a hung run reads its turns');
held.answer();

// A hung background read of one reset does not hold up the next one's.
const full = RUN_LIMIT.ms;
RUN_LIMIT.ms = 1500;
const slowPrompt = 'r6 is what';
let openGate!: () => void;
gate = { text: slowPrompt, open: new Promise<void>((r) => { openGate = r; }) };
const many = (tag: string) => Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: `${tag}${i} is what ${'m'.repeat(11_000)}` }));
prompts = [];
await hooks.get('before_reset')!({ messages: many('r') }, { sessionKey: 'hung-reset' });
await hooks.get('before_reset')!({ messages: many('t') }, { sessionKey: 'next-reset' });
await when(() => prompts.some((p) => p.includes('t7 is what')), 10_000);
assert(prompts.some((p) => p.includes('t7 is what')), 'the next reset reads after the limit');
openGate();
gate = null;
RUN_LIMIT.ms = full;

// Unread turns that a compaction cuts off the history are read by the next one (#1104).
await turn('kept', 'l0');
model = 'down';
await turn('kept', 'l1');
await turn('kept', 'l2');
// The host cuts the front; the model works again.
history.set('kept', [{ role: 'user', content: 'sum is what a summary says' }, { role: 'assistant', content: 'ok then' }]);
model = 'empty';
await turn('kept', 'l3');
const compact = async () => {
  prompts = [];
  await hooks.get('before_compaction')!({ messages: [...history.get('kept')!] }, { sessionKey: 'kept' });
  return parts().join(' ');
};
model = 'down';
assert((await compact()).includes('l1 is what'), 'before_compaction: the turns cut off the history come first');
model = 'empty';
const came = await compact();
assert(came.includes('l1 is what') && came.includes('l2 is what') && !came.includes('l0 is what'), `not read: they are kept for the next one (${tags([came])})`);
assert(!(await compact()).includes('l1 is what'), 'read: they are dropped');

// The same for a reset, when no turn came after the cut.
await turn('kept2', 'h0');
model = 'down';
await turn('kept2', 'h1');
model = 'empty';
prompts = [];
await hooks.get('before_reset')!(
  { messages: [{ role: 'user', content: 'h2 is what I tell you now' }, { role: 'assistant', content: 'ok then' }] },
  { sessionKey: 'kept2' },
);
assert(parts().join(' ').includes('h1 is what') && parts().join(' ').includes('h2 is what'), `before_reset: the cut off turns and the history (${tags(parts())})`);

// Kept turns whose store outlives the run limit are not read twice.
await turn('kept3', 'e0');
model = 'down';
await turn('kept3', 'e1');
history.set('kept3', [{ role: 'user', content: 'sum is what a summary says' }, { role: 'assistant', content: 'ok then' }]);
model = 'empty';
await turn('kept3', 'e2');
const compact3 = () => hooks.get('before_compaction')!({ messages: [...history.get('kept3')!] }, { sessionKey: 'kept3' }) as Promise<unknown>;
refusal = 'none';
model = 'fact';
sends = 0;
receipt = new Promise<void>((r) => { arrive = r; });
RUN_LIMIT.ms = 1000;
const slowHook = compact3();
await when(() => sends === 1);
RUN_LIMIT.ms = fullLimit;
await slowHook;
model = 'empty';
prompts = [];
const nextCompact = compact3();
await new Promise((r) => setTimeout(r, 300));
arrive();
receipt = null;
await nextCompact;
assert(!parts().join(' ').includes('e1 is what') && sends === 1, `the kept turns are dropped once their store succeeded (${sends} sends)`);
refusal = 'http';

// A reset with kept turns and a long history reads both (#1104).
const big = (tag: string, n: number) => Array.from({ length: n }, (_, i) => ({ role: 'user', content: `${tag}${i} is what ${'m'.repeat(11_000)}` }));
const keptTurns = async (session: string, tag: string, n: number) => {
  await turn(session, `${tag}-first`);
  model = 'down';
  history.get(session)!.push(...big(tag, n));
  await turn(session, `${tag}-more`);
  history.set(session, [{ role: 'user', content: 'sum is what a summary says' }, { role: 'assistant', content: 'ok then' }]);
  await turn(session, `${tag}-after`);
  model = 'empty';
};
const seen = (tag: string) => prompts.flatMap((p) => [...p.matchAll(new RegExp(`\\b${tag}(\\d+) is what`, 'g'))].map((m) => Number(m[1])));
const resetWith = (session: string, messages: unknown[]) => hooks.get('before_reset')!({ messages }, { sessionKey: session }) as Promise<unknown>;
const compactWith = (session: string) => hooks.get('before_compaction')!({ messages: [...history.get(session)!] }, { sessionKey: session }) as Promise<unknown>;
/** Waits until no more model calls come. */
const settled = async () => { for (let n = -1; n !== prompts.length;) { n = prompts.length; await new Promise((r) => setTimeout(r, 300)); } };
await keptTurns('full', 'u', 14);
prompts = [];
await resetWith('full', [...history.get('full')!, ...big('v', 8)]);
await settled();
// (The session summary reads the history once more.)
const distinct = (tag: string) => new Set(seen(tag)).size;
assert(distinct('u') === 14 && distinct('v') === 8, `the newest turns are read too (${distinct('u')} kept, ${distinct('v')} of the history)`);

// A second reset while the first still reads takes none of its turns, and a failed read keeps them.
await keptTurns('twice', 'w', 7);
let free!: () => void;
gate = { text: 'w6 is what', open: new Promise<void>((r) => { free = r; }) };
prompts = [];
await resetWith('twice', [...history.get('twice')!, ...big('x', 2)]);
await when(() => seen('w').includes(6), 20_000);
await resetWith('twice', big('y', 1));
assert(seen('w').filter((i) => i === 6).length === 1 && seen('x').length === 0, 'turns that a background read has are not read by another');
model = 'down';
free();
gate = null;
await settled();
model = 'empty';
prompts = [];
await compactWith('twice');
assert(seen('w').join() === '6' && seen('x').join() === '0,1', `not read in the background: kept (w ${seen('w')}, x ${seen('x')})`);

// A store of the background read that outlives the run limit is not repeated.
await keptTurns('late', 'z', 6);
gate = { text: 'z5 is what', open: new Promise<void>((r) => { free = r; }) };
prompts = [];
RUN_LIMIT.ms = 1000;
await resetWith('late', [...history.get('late')!]);
await when(() => seen('z').includes(5), 20_000);
refusal = 'none';
model = 'fact';
sends = 0;
receipt = new Promise<void>((r) => { arrive = r; });
free();
gate = null;
await when(() => sends === 1);
await new Promise((r) => setTimeout(r, 1500));
RUN_LIMIT.ms = fullLimit;
model = 'empty';
prompts = [];
await compactWith('late');
assert(!seen('z').includes(5), `its part is not read again (${seen('z')})`);
arrive();
receipt = null;
refusal = 'http';

// A cut that leaves more than one part unread: what `agent_end` does not read stays kept.
await turn('leftout', 'n-first');
model = 'down';
const half = (tag: string) => ({ role: 'user', content: `${tag} is what ${'m'.repeat(5_000)}` });
history.get('leftout')!.push(...Array.from({ length: 12 }, (_, i) => half(`n${i}`)));
await turn('leftout', 'n-more');
history.set('leftout', [{ role: 'user', content: 'sum is what a summary says' }, ...history.get('leftout')!.slice(-9)]);
model = 'empty';
prompts = [];
await turn('leftout', 'n-after');
await resetWith('leftout', [...history.get('leftout')!]);
await settled();
const lost = Array.from({ length: 12 }, (_, i) => i).filter((i) => !seen('n').includes(i));
assert(lost.length === 0, `no turn that was left out is dropped (lost ${lost})`);

// A used-up allowance: the model is not called.
model = 'fact';
assert((await turn('quota', 'q1')).length > 0, 'the write that meets the limit');
assert((await turn('quota', 'q2')).length === 0 && (await turn('quota', 'q3')).length === 0, 'while used up: no model call');
prompts = [];
await hooks.get('before_compaction')!({ messages: [...huge] }, {});
assert(prompts.length === 0, 'before_compaction: no model call either');
const realNow = Date.now;
Date.now = () => realNow() + 61 * 60 * 1000;
model = 'empty';
assert(tags(await turn('quota', 'q4')) === 'q1,q2,q3,q4', 'an hour later it tries again and reads what waited');

// The other form of the refusal stops the model calls too.
refusal = 'rpc';
Date.now = () => realNow() + 2 * 61 * 60 * 1000;
model = 'fact';
assert((await turn('rpc', 'y1')).length > 0 && (await turn('rpc', 'y2')).length === 0, 'JSON-RPC refusal: while used up, no model call');
refusal = 'http';
Date.now = realNow;

// Refusals are no failures of the part: it is never given up.
model = 'fact';
lines.length = 0;
for (let i = 1; i <= 7; i++) {
  Date.now = () => realNow() + (i + 1) * 61 * 60 * 1000;
  await turn('refused', `z${i}`);
}
assert(!lines.some((l) => l.includes('giving up')) && tags(prompts).startsWith('z1,'), `seven refusals: nothing is given up (${tags(prompts)})`);
Date.now = realNow;

// Without a model nothing is read and nothing counts as read.
const { initLLMClient } = await import('../llm/llm-client.js');
model = 'empty';
// Past the used-up allowance of the tests above.
Date.now = () => realNow() + 30 * 61 * 60 * 1000;
await turn('nomodel', 'f0');
initLLMClient({}); // no provider at all
lines.length = 0;
await turn('nomodel', 'f1');
await hooks.get('before_compaction')!({ messages: [...history.get('nomodel')!] }, { sessionKey: 'nomodel' });
assert(prompts.length === 0 && lines.some((l) => l.includes('agent_end: no model')) && lines.some((l) => l.includes('before_compaction: no model')), 'no model: nothing is read');
initLLMClient({ primaryModel: 'zai/glm-5.1', openclawProviders: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } } as Parameters<typeof initLLMClient>[0]);
assert(tags(await turn('nomodel', 'f2')) === 'f1,f2', `what came without a model is read with one (${tags(prompts)})`);
// An agent with a model of another provider than the default model is not read.
const zai = { openclawProviders: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } };
initLLMClient({ ...zai, agents: { defaults: { model: 'zai/glm-5.1' }, list: [{ id: 'boss', default: true }, { id: 'main', model: 'openai/gpt-5' }] } } as Parameters<typeof initLLMClient>[0]);
lines.length = 0;
const own = await turn('own-agent', 'g1');
await hooks.get('before_compaction')!({ messages: [...history.get('own-agent')!] }, { sessionKey: 'own-agent' });
await hooks.get('before_reset')!({ messages: [...history.get('own-agent')!] }, { sessionKey: 'own-agent' });
assert(own.length === 0 && prompts.length === 0, 'agent with another provider: nothing is read, by any hook');
assert(['agent_end', 'before_compaction', 'before_reset'].every((hook) => lines.some((l) => l.includes(`${hook}: Automatic memory is off for agent "main"`))), 'and the log says why');

// OpenClaw lists CLI commands by registering without a runtime: reading it throws (2026.12.18).
let commands = 0;
lines.length = 0;
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {}, pluginConfig: {}, registrationMode: 'cli-metadata',
  get runtime(): never { throw new Error('runtime is intentionally unavailable'); },
  registerTool: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, on: noop,
  registerCli: () => { commands++; },
} as unknown as Parameters<typeof plugin.register>[0]);
assert(commands > 0 && !lines.some((l) => l.includes('extraction LLM')), `without a runtime the CLI commands are still registered (${commands})`);

Date.now = realNow;

// --- While an import runs: the group bookkeeping still runs, and the mark stays ---
{
  const { isImportInProgress, setImportInProgress } = await import('../import/import-runtime.js');
  const group = 'agent:main:telegram:group:-100';
  const marks = path.join(dir, 'groups-marks.json');
  const closed = () => fs.existsSync(marks) && JSON.parse(fs.readFileSync(marks, 'utf8')).closed?.[group];
  setImportInProgress(true);
  prompts = [];
  await raw.get('agent_end')!({ messages: [{ role: 'user', content: 'said in a group' }, { role: 'assistant', content: 'Noted.' }], success: true }, { sessionKey: group });
  assert(!!closed(), 'what a group said during an import is closed');
  await hooks.get('agent_end')!({ messages: [{ role: 'user', content: 'said in another chat' }, { role: 'assistant', content: 'Noted.' }], success: true }, { sessionKey: 'agent:main:other' });
  assert(isImportInProgress() && prompts.length === 0, 'the end of a turn does not clear the import mark');
  setImportInProgress(false);
}

// The hold ends with any write that succeeds, and an old failure holds no one.
const marker = () => fs.readFileSync(path.join(dir, 'extract-hook.active'), 'utf8');
const hoursOn = (hours: number) => { Date.now = () => realNow() + hours * 61 * 60 * 1000; };
// First end what the tests above left: a model for every agent, and a write that works.
initLLMClient({ primaryModel: 'zai/glm-5.1', openclawProviders: zai.openclawProviders } as Parameters<typeof initLLMClient>[0]);
model = 'fact';
refusal = 'none';
hoursOn(198);
await turn('pre', 'g1');
model = 'down';
hoursOn(199);
await turn('back', 'm1');
model = 'empty';
for (let i = 2; i <= 3; i++) await turn('back', `m${i}`);
assert(marker() === '', `a read to the end, with nothing to store, ends the plugin's own hold (${marker()})`);
model = 'down';
hoursOn(200);
await turn('gone', 'h1');
model = 'empty';
hoursOn(202);
await turn('qh', 'i1');
assert(marker() === '', `a session that failed an hour ago and never came back holds nothing (${marker()})`);
model = 'fact';
refusal = 'http';
await turn('qh', 'i2');
await turn('qh', 'i3');
assert(marker() === 'hold', 'a refused write holds');
// A read that stores nothing does not show that writes work again.
model = 'empty';
hoursOn(203);
await turn('qr', 'l1');
await turn('qr', 'l2');
assert(marker() === 'hold', `a read without a write keeps an allowance hold (${marker()})`);
refusal = 'none';
model = 'fact';
hoursOn(204);
await hooks.get('before_compaction')!({ messages: [{ role: 'user', content: 'j1 is what I tell you now' }, { role: 'assistant', content: 'Noted.' }] }, { sessionKey: 'qc' });
model = 'empty';
await turn('qh2', 'k1');
assert(marker() === '', `a write by another path ends the hold (${marker()})`);
Date.now = realNow;

// Switched off by the user: what is said then is read by no hook, also later.
// Last in this file: from here on a message without a time counts as older.
const say = async (tag: string, at: number) => {
  const messages = history.get('off') ?? [];
  history.set('off', messages);
  messages.push({ role: 'user', content: `${tag} is what I tell you now`, timestamp: at }, { role: 'assistant', content: 'Noted.', timestamp: at });
  prompts = [];
  await hooks.get('agent_end')!({ messages: [...messages], success: true }, { sessionKey: 'off' });
};
const model5 = () => initLLMClient({ primaryModel: 'zai/glm-5.1', openclawProviders: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } } as Parameters<typeof initLLMClient>[0]);
model = 'empty';
Date.now = () => realNow() + 1000 * 60 * 60 * 1000;
model5();
await say('o1', Date.now());
initLLMClient({ pluginConfig: { extraction: { enabled: false } } });
await say('o2', Date.now() + 1000);
const onAgain = realNow() + 1001 * 60 * 60 * 1000;
Date.now = () => onAgain;
model5();
// The next turn begins, and ends after some seconds, before any poll: its
// message is older than the first finished turn that sees the switch on.
await hooks.get('before_prompt_build')!({ prompt: 'hi', messages: [] }, { sessionKey: 'off' });
Date.now = () => onAgain + 30_000;
const offPrompts: string[] = [];
await say('o3', onAgain + 1000);
offPrompts.push(...prompts);
await hooks.get('before_compaction')!({ messages: [...history.get('off')!] }, { sessionKey: 'off' });
await resetWith('off', [...history.get('off')!]);
await settled();
offPrompts.push(...prompts);
assert(offPrompts.some((p) => p.includes('o3 is what')) && !offPrompts.some((p) => p.includes('o2 is what')), 'switched off: that turn is never read');
Date.now = realNow;

// A command loads the plugin in its own process while extraction is off: it does
// not know since when, so it writes nothing.
for (const name of ['extract-off', 'extract-off-closed.json']) fs.rmSync(path.join(dir, name), { force: true });
plugin.register({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {}, pluginConfig: { extraction: { enabled: false } },
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop, on: noop,
} as unknown as Parameters<typeof plugin.register>[0]);
assert(!fs.existsSync(path.join(dir, 'extract-off')), 'switched off: loading the plugin notes nothing');

fs.rmSync(home, { recursive: true, force: true });
console.log(`# ${passed}/${passed + failed} passed`);
process.exit(failed > 0 ? 1 : 0);
