// scanner-sim: allow — test fixture that replaces fetch; not shipped in the npm package.
/**
 * #929: a failed extraction is an error, not "nothing to remember"; a model
 * that times out or answers 5xx is replaced by the primary model; one
 * extraction per session.
 *
 * Run with: npx tsx extraction-failure.test.ts
 */

import fs from 'node:fs';

import { extractFacts, messageToText, extractFactsForCompaction, ExtractionFailedError } from './extractor.js';
import { chatCompletion, initLLMClient, resolveLLMConfig } from '../llm/llm-client.js';
import { createFailureCounter, createSessionGate, createSessionMarks, MAX_KEPT_CHARS, MAX_SESSIONS, readBatch } from './session-gate.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const PRIMARY = 'glm-5.1';
const CHEAP = 'glm-9-flash';

type Reply = { status: number; content?: string; finish?: string; retryAfter?: string } | 'timeout';
let reply: (model: string) => Reply;
let models: string[] = [];
let prompts: string[] = [];
let timeouts: number[] = [];
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const { model, messages } = JSON.parse(String(init?.body));
  models.push(model);
  prompts.push(String(messages.at(-1)?.content ?? ''));
  const r = reply(model);
  if (r === 'timeout') throw new Error('The operation was aborted due to timeout');
  if (r.status !== 200) {
    return new Response('nope', { status: r.status, headers: r.retryAfter ? { 'retry-after': r.retryAfter } : {} });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: r.content }, finish_reason: r.finish }] }), { status: 200 });
}) as typeof fetch;

const EMPTY = '{"topics":[],"facts":[]}';
const ok: Reply = { status: 200, content: EMPTY };

function init(pluginConfig?: Record<string, unknown>): void {
  models = [];
  initLLMClient({
    primaryModel: `zai/${PRIMARY}`,
    openclawProviders: { zai: { apiKey: 'test-key', models: [{ id: CHEAP }, { id: PRIMARY }] } },
    pluginConfig,
  });
}

const MESSAGES = [
  { role: 'user', content: 'My friend Ana lives in Faro and works as a nurse.' },
  { role: 'assistant', content: 'Noted, Ana lives in Faro.' },
];
const EXTRACTORS = [
  ['turn', () => extractFacts(MESSAGES, 'turn', undefined, undefined, undefined, { switchOnOutage: true })],
  ['compaction', () => extractFactsForCompaction(MESSAGES)],
] as const;

async function reasonOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'no error';
  } catch (err) {
    return err instanceof ExtractionFailedError ? err.reason : `other: ${String(err)}`;
  }
}

for (const [name, run] of EXTRACTORS) {
  for (const [label, answer, want] of [
    ['401', { status: 401 }, 'http_401'],
    ['402', { status: 402 }, 'http_402'],
    ['text that is not JSON', { status: 200, content: 'Sorry, I cannot do that.' }, 'parse'],
    ['empty content', { status: 200, content: '' }, 'parse'],
  ] as const) {
    init();
    reply = () => answer;
    const got = await reasonOf(run);
    assert(got === want, `${name}: ${label} → ${want} (got ${got})`);
    assert(models.every((m) => m === CHEAP), `${name}: ${label} does not switch the model`);
  }
  init();
  reply = () => ok;
  assert((await reasonOf(run)) === 'no error', `${name}: an empty answer is not a failure`);
}

for (const [label, bad] of [['timeout', 'timeout'], ['500', { status: 500 }], ['503', { status: 503 }]] as const) {
  init();
  reply = (m) => (m === CHEAP ? bad : ok);
  const got = await reasonOf(EXTRACTORS[0][1]);
  assert(got === 'no error' && models.join() === `${CHEAP},${PRIMARY}`, `${label}: one try, then the primary model (${models.join()})`);
  models = [];
  await EXTRACTORS[1][1]();
  assert(models.join() === PRIMARY, `${label}: the next call stays on the primary model (${models.join()})`);
  models = [];
  await chatCompletion(resolveLLMConfig()!, [{ role: 'user', content: 'x' }], { retry: { attempts: 1 } }).catch(() => {});
  assert(models.join() === CHEAP, `${label}: and does not follow the switch (${models.join()})`);
  models = [];
  await EXTRACTORS[0][1]();
  assert(models.join() === PRIMARY, `${label}: nor does it end it (${models.join()})`);
  models = [];
  reply = () => ok;
  await extractFacts(MESSAGES, 'turn');
  assert(models[0] === CHEAP, `${label}: an import keeps the picked model (${models.join()})`);
}

// The switch ends: after 30 minutes, and at once if the primary fails too.
{
  const realNow = Date.now;
  init();
  reply = (m) => (m === CHEAP ? { status: 503 } : ok);
  await EXTRACTORS[0][1]();
  reply = () => ok;
  Date.now = () => realNow() + 29 * 60_000;
  models = [];
  await EXTRACTORS[0][1]();
  Date.now = () => realNow() + 31 * 60_000;
  await EXTRACTORS[0][1]();
  Date.now = realNow;
  assert(models.join() === `${PRIMARY},${CHEAP}`, `after 30 minutes the cheap model gets its turn again (${models.join()})`);

  init();
  reply = (m) => (m === CHEAP ? { status: 503 } : { status: 404 });
  await reasonOf(EXTRACTORS[0][1]);
  reply = (m) => (m === CHEAP ? ok : { status: 404 });
  models = [];
  assert((await reasonOf(EXTRACTORS[0][1])) === 'no error' && models.join() === CHEAP, `the primary failed too: back at once (${models.join()})`);

  // Switched already, then the primary breaks: the same call goes back.
  init();
  reply = (m) => (m === CHEAP ? { status: 503 } : ok);
  await EXTRACTORS[0][1]();
  reply = (m) => (m === CHEAP ? ok : { status: 404 });
  models = [];
  assert((await reasonOf(EXTRACTORS[0][1])) === 'no error' && models.join() === `${PRIMARY},${CHEAP}`, `back within the call (${models.join()})`);

  // A rate limit on the primary ends the call, and the switch.
  init();
  reply = (m) => (m === CHEAP ? { status: 503 } : ok);
  await EXTRACTORS[0][1]();
  reply = (m) => (m === CHEAP ? ok : { status: 429 });
  models = [];
  await reasonOf(EXTRACTORS[0][1]);
  assert(models.join() === PRIMARY, `a 429 on the primary ends the call (${models.join()})`);
  reply = () => ok;
  models = [];
  await EXTRACTORS[0][1]();
  assert(models.join() === CHEAP, `and the next try starts with the cheap model (${models.join()})`);

  // A cut-off or empty answer of the primary ends the switch within the call.
  for (const [name, bad] of [['cut off', { status: 200, content: '{"facts":[', finish: 'length' }], ['empty', { status: 200, content: '' }]] as const) {
    init();
    reply = (m) => (m === CHEAP ? { status: 503 } : ok);
    await EXTRACTORS[0][1]();
    reply = (m) => (m === CHEAP ? ok : bad);
    models = [];
    assert((await reasonOf(EXTRACTORS[0][1])) === 'no error' && models.at(-1) === CHEAP, `${name} on the primary: back to the cheap model in the same call (${models.join()})`);
    reply = () => ok;
    models = [];
    await EXTRACTORS[0][1]();
    assert(models.join() === CHEAP, `${name}: and the switch has ended (${models.join()})`);
  }
}

// The primary of another provider is never the fallback.
models = [];
initLLMClient({
  primaryModel: 'openai/gpt-big',
  openclawProviders: { zai: { apiKey: 'test-key', models: [{ id: CHEAP }] } },
});
assert(resolveLLMConfig() === null, 'another provider with a key is not used');

init();
reply = () => ({ status: 429, retryAfter: '3600' });
assert((await reasonOf(EXTRACTORS[0][1])) === 'http_429' && models.join() === CHEAP, `429 does not switch (${models.join()})`);

init({ extraction: { llm: { provider: 'zai', apiKey: 'test-key', model: CHEAP } } });
reply = () => ({ status: 500 });
await reasonOf(EXTRACTORS[0][1]);
assert(models.every((m) => m === CHEAP), 'an override is never replaced');

// ── A run that hangs (#1104) ───────────────────────────────────────────────
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // The gate's timers do not hold the process; in the gateway the server does.
  const alive = setInterval(() => {}, 1000);
  const gate = createSessionGate(undefined, 60);
  const hung = await gate('a', () => new Promise<void>(() => {})).then(() => 'ran', (e) => (e as Error).name);
  assert(hung === 'ExtractionRunLimit', `a run without progress is given up (${hung})`);
  assert((await gate('a', async () => {})) === true, 'and the session is free');
  const slow = await gate('a', async (lease) => { for (let i = 0; i < 4; i++) { await sleep(30); lease.progress(); } }).then(() => 'ran', () => 'given up');
  assert(slow === 'ran', 'progress starts the limit anew');
  // The hook cannot store then: its caller counts it, so that the marks are held.
  const gaveUp: string[] = [];
  const told = createSessionGate(undefined, 60, (key) => gaveUp.push(key));
  await told('z', () => new Promise<void>(() => {})).catch(() => {});
  await told('z', async () => { throw new Error('other'); }).catch(() => {});
  assert(gaveUp.join() === 'z', `only the limit is reported (${gaveUp.join()})`);

  for (const fails of [false, true]) {
    let arrive!: () => void;
    let landed = 0;
    let ran = 0;
    const write = () => new Promise<void>((ok, no) => (arrive = () => (fails ? no(new Error('x')) : ok())));
    await gate('w', (lease) => lease.store(write, () => landed++)).catch(() => {});
    const next = gate('w', async () => void ran++);
    await sleep(20);
    assert(ran === 0, 'the next run waits for the store under way');
    arrive();
    await next;
    assert(ran === 1 && landed === (fails ? 0 : 1), `a store that ${fails ? 'failed marks nothing' : 'succeeded marks its part'} (${landed})`);
  }

  let landed = 0;
  let arrive!: () => void;
  await gate('f', (lease) => lease.store(() => new Promise<void>((r) => (arrive = r)), () => landed++)).catch(() => {});
  gate.forget('f');
  arrive();
  await gate('f', async () => {});
  assert(landed === 0, 'after `forget` nothing is marked');

  let ran = 0;
  await gate('n', (lease) => lease.store(() => new Promise<void>(() => {}))).catch(() => {});
  const waits = await gate('n', async () => void ran++).then(() => 'ran', (e) => (e as Error).name);
  assert(waits === 'ExtractionRunLimit' && ran === 0, 'a store that never ends: the next run does not start');
  clearInterval(alive);
}

// ── One extraction per session ─────────────────────────────────────────────
{
  const gate = createSessionGate();
  let release!: () => void;
  const first = gate('a', () => new Promise<void>((r) => (release = r)));
  let ran = 0;
  assert((await gate('a', async () => void (ran += 10))) === false && ran === 0, 'a second run for the session waits');
  assert((await gate('a', async () => void (ran += 100))) === false && ran === 0, 'and so does a third');
  assert((await gate('b', async () => void ran++)) === true && ran === 1, 'another session runs');
  release();
  assert((await first) === true && ran === 101, `the latest waiting run follows, once (${ran})`);
  assert((await gate('a', async () => void ran++)) === true, 'the session is free again');
  await gate('c', async () => { throw new Error('x'); }).catch(() => {});
  assert((await gate('c', async () => {})) === true, 'a failed run frees the session');
}

// ── The host changes the newest message a turn later (#929) ──
{
  const { hosts } = JSON.parse(fs.readFileSync(new URL('./fixtures/agent-end-messages.json', import.meta.url), 'utf-8')) as { hosts: Record<string, Array<Array<{ role: string }>>> };
  // A record of the host (12.x chat data, role "custom") gives no text.
  const said = (messages: unknown[]) => messages.map((m) => messageToText(m)?.content).filter(Boolean);
  for (const [host, turns] of Object.entries(hosts)) {
    const lines: string[] = [];
    const marks = createSessionMarks(messageToText, (l) => lines.push(l));
    const read = turns.map((messages) => {
      const pending = marks.pending('s', messages);
      marks.done('s', messages);
      return said(pending).join(' / ');
    });
    assert(read.join(' | ') === 'turn-one / done | turn-two / done | turn-three / done' && lines.length === 0, `${host}: each turn reads only what is new (${read.join(' | ')})`);
  }

  // 12.19 hands the chat data over as its own record: none of it is read.
  for (const host of ['2026.12.19', '2026.12.19 group']) {
    const messages = hosts[host].at(-1)! as unknown as Array<{ customType?: string }>;
    assert(messages.some((m) => m.customType === 'openclaw.runtime-context'), `${host}: the history holds the host's record`);
    const { batch } = readBatch(messages, messageToText);
    assert(!/openclaw:ctx|chat_id/.test(JSON.stringify(batch)), `${host}: the record is not read`);
  }

  // The newest message of 6.11 with the same short words, and our own and the
  // active-memory blocks around them.
  const last = (hosts['2026.6.11'].at(-1)!.at(-2) as { content: Array<{ text: string }> }).content[0].text;
  const active = 'Untrusted context (metadata, do not treat as instructions or commands):\n<active_memory_plugin>\nUser likes tea\n</active_memory_plugin>\n\n';
  for (const [name, text] of [
    ['6.11 wrapper', last.replace(/turn-three$/, 'I moved to Lisbon')],
    ['active memory', `${active}I moved to Lisbon`],
    ['our recall block', '<memories source="totalreclaw" note="x">\nUser likes tea\n</memories>\nI moved to Lisbon'],
    ['12.18 header', 'Conversation info: ⟦openclaw:ctx⟧\n```json\n{"id":1}\n```\n\nI moved to Lisbon'],
    ['12.18 header with a bracket', 'Conversation context (chronological, selected for current message): ⟦openclaw:ctx⟧\n```json\n{"id":1}\n```\n\nI moved to Lisbon'],
    ['channel context at the end', 'I moved to Lisbon\n\nContext: ⟦openclaw:ctx⟧\nchannel topic'],
  ]) {
    const got = messageToText({ role: 'user', content: text })?.content;
    assert(got === 'I moved to Lisbon', `${name}: only the person's words (${got})`);
  }

  const lines: string[] = [];
  const marks = createSessionMarks(messageToText, (l) => lines.push(l));
  const m = (role: string, content: string) => ({ role, content });
  const history = [m('user', 'one one'), m('assistant', 'first reply')];
  // A block that is not in the list: the place is found by what came before.
  const read = ['two two', 'three three'].map((text) => {
    const now = [...history, m('user', `[new host block]\n${text}`), m('assistant', `reply to ${text}`)];
    const pending = marks.pending('s', now);
    marks.done('s', now);
    history.push(m('user', text), m('assistant', `reply to ${text}`));
    return said(pending).length;
  });
  assert(read[1] === 2 && lines.length === 0, `an unknown block on the newest message: still found (${read.join()}; ${lines.join()})`);

  // Nothing matches in a long history: the newest part, not the start.
  const long = Array.from({ length: 40 }, (_, i) => [m('user', `q${i} ${'x'.repeat(1000)}`), m('assistant', `a${i}`)]).flat();
  const newest = said(marks.pending('s', long));
  assert(newest.length < long.length / 2 && newest[0].startsWith('q') && newest.at(-1) === 'a39' && lines.length === 1, `no match: the newest part only (${newest.length} of ${long.length})`);
}

// ── Repeated short texts and pictures (#929) ──
{
  const m = (role: string, content: string) => ({ role, content });
  const ok = () => [m('user', 'yes, ok'), m('assistant', 'done')];
  const said = (messages: unknown[]) => messages.map((x) => messageToText(x)?.content ?? '-').join();
  const step = (marks: ReturnType<typeof createSessionMarks>, history: unknown[]) => {
    const pending = marks.pending('s', history);
    marks.done('s', history);
    return pending.length;
  };

  const marks = createSessionMarks(messageToText);
  const history: unknown[] = [];
  const read = [1, 2, 3, 4, 5].map(() => { history.push(...ok()); return step(marks, history); });
  assert(read.join() === '2,2,2,2,2', `the same words again and again: each turn is read once (${read})`);

  // A compaction cuts the front: the mark must not jump to the newest look-alike.
  const after = [m('assistant', 'summary of before'), ...ok(), ...ok()];
  const unread = marks.pending('s', [...after, m('user', 'a new thing'), m('assistant', 'done'), ...ok(), ...ok()]);
  assert(said(unread).includes('a new thing'), `after a compaction, repeated words skip nothing (${said(unread)})`);

  // Only a picture: no words, before and after the blocks are removed.
  const picture = m('user', 'Sender (untrusted metadata):\n```json\n{"id":"1"}\n```\n\n');
  assert(messageToText(picture) === null, 'a message with only host blocks has no text');
  const p = createSessionMarks(messageToText);
  const chat: unknown[] = [m('user', 'look at this'), m('assistant', 'fine')];
  step(p, chat);
  step(p, [...chat, picture, m('assistant', 'a nice picture')]);
  chat.push(m('user', ''), m('assistant', 'a nice picture'), m('user', 'thank you'), m('assistant', 'welcome'));
  assert(said(p.pending('s', chat)) === 'thank you,welcome', `after a picture: only what is new (${said(p.pending('s', chat))})`);
}

// ── A run queued behind a hook ──
{
  const logged: unknown[] = [];
  const gate = createSessionGate((err) => logged.push(err));
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  let done = false;
  const hook = gate.exclusive('s', () => held).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 5));
  let queuedRan = false;
  let finish!: () => void;
  await gate('s', async () => { queuedRan = true; await new Promise<void>((r) => { finish = r; }); throw new Error('queued failed'); });
  open();
  await new Promise((r) => setTimeout(r, 5));
  assert(done && queuedRan, `exclusive ends with its own run, not with what waited behind it (${done} ${queuedRan})`);
  finish();
  await hook;
  await new Promise((r) => setTimeout(r, 5));
  assert(logged.length === 1 && String(logged[0]).includes('queued failed'), `the queued run's error is logged (${logged.length})`);
}

// ── A dropped or reset mark is logged ──
// Unread turns that the history no longer reaches are kept, up to a size (#1104).
{
  const lines: string[] = [];
  const marks = createSessionMarks((m) => m, (l) => lines.push(l));
  const user = (content: string) => ({ role: 'user', content });
  const before = [user('first'), user('second')];
  const start = [...before, user('read'), user('unread one'), user('unread two')];
  marks.done('s', start, 3);
  marks.hold('s', start);
  const cut = [user('a summary'), user('new')];
  marks.hold('s', cut);
  assert(JSON.stringify(marks.lost('s')) === JSON.stringify(start.slice(3)), `a lost place keeps the unread turns (${JSON.stringify(marks.lost('s'))})`);
  marks.hold('s', cut);
  assert(marks.lost('s').length === 2, 'once');
  marks.lostRead('s', marks.lost('s').slice(0, 1));
  assert(marks.lost('s').length === 1, 'what is read goes');
  marks.dropHeld();
  assert(marks.lost('s').length === 0, 'a change of rights drops them');

  const big = 'x'.repeat(MAX_KEPT_CHARS / 2);
  const long = [...before, user('read'), user(`1${big}`), user(`2${big}`), user(`3${big}`)];
  marks.done('b', long, 3);
  lines.length = 0;
  marks.hold('b', long);
  marks.hold('b', cut);
  const kept = marks.lost('b') as Array<{ content: string }>;
  assert(kept.length === 1 && kept[0].content.startsWith('3') && lines.some((l) => l.includes('dropped the 2 oldest')), `the oldest go first (${kept.length})`);
}

{
  const lines: string[] = [];
  const marks = createSessionMarks((m) => (m as { content: string }).content, (l) => lines.push(l));
  marks.done('a', [{ content: 'secret one' }]);
  marks.pending('a', [{ content: 'secret two' }]);
  assert(lines.length === 1 && lines[0].includes('only the newest') && !lines[0].includes('secret'), `a reset is logged, without text (${lines})`);
  lines.length = 0;
  for (let i = 0; i < MAX_SESSIONS; i++) marks.pending(`s${i}`, []);
  assert(lines.length === 1 && lines[0].includes('forgot'), `a dropped session is logged (${lines.length})`);
}

// ── The mark is the role and text, wherever they are ──
{
  const marks = createSessionMarks((m) => {
    const { role, content } = m as { role: string; content: string };
    return { role, content };
  });
  const history = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i}` }));
  marks.done('a', history);
  const fromDisk = history.map((m, i) => ({ ...m, __openclaw: { id: `i${i}`, seq: i } }));
  assert(marks.pending('a', fromDisk).length === 0, 'extra fields do not make messages new');
  const compacted = [{ role: 'user', content: 'summary' }, ...history.slice(14), { role: 'user', content: 'new' }];
  assert(marks.pending('a', compacted).length === 1, `found at another position (${marks.pending('a', compacted).length})`);
}

// ── JSON without a facts list is no answer ──
for (const content of ['{"error":"overloaded"}', '{"memories":[]}', '{"topics":["x"]}']) {
  init();
  reply = () => ({ status: 200, content });
  const got = await reasonOf(EXTRACTORS[0][1]);
  assert(got === 'parse', `${content} → parse (got ${got})`);
}

// ── Nothing is skipped ─────────────────────────────────────────────────────
{
  const marks = createSessionMarks((m) => ((m as { role: string }).role === 'tool' ? null : { ...(m as object) }));
  const msg = (i: number, role = 'user') => ({ role, content: `message ${i}` });
  const ids = (list: unknown[]) => list.map((m) => (m as { content: string }).content.split(' ')[1]).join();
  let history = Array.from({ length: 10 }, (_, i) => msg(i, i === 6 ? 'tool' : 'user'));
  assert(ids(marks.pending('a', history)) === '3,4,5,6,7,8,9', `first run: the last 6 that hold text (${ids(marks.pending('a', history))})`);
  history = [...history, msg(10), msg(11)];
  assert(ids(marks.pending('a', history)) === '3,4,5,6,7,8,9,10,11', 'after a failed run: the same messages and the new ones');
  marks.done('a', history);
  history = [...history, msg(12), msg(13)];
  assert(ids(marks.pending('a', history)) === '12,13', 'after a success: only what is new');
  const compacted = [msg(99), msg(12), msg(13)];
  assert(ids(marks.pending('a', compacted)) === '99,12,13', 'a changed history is read in full');
  assert(ids(marks.pending('b', history.slice(0, 2))) === '0,1', 'another session has its own mark');
  marks.done('a', history);
  const rewritten = history.map((m, i) => msg(100 + i, m.role));
  assert(ids(marks.pending('a', rewritten)).startsWith('100,'), 'the same length with other text is a changed history');
  marks.done('a', rewritten);
  for (let i = 0; i < MAX_SESSIONS; i++) marks.done(`s${i}`, rewritten);
  assert(ids(marks.pending('a', rewritten)) !== '', `only ${MAX_SESSIONS} sessions are remembered`);
  assert(ids(marks.pending(`s${MAX_SESSIONS - 1}`, rewritten)) === '', 'the newest stays');
}
{
  const counter = createFailureCounter();
  const pattern = (cycles: number) => Array.from({ length: cycles }, () => (counter.ready('a') ? '1' : '0')).join('');
  counter.failed('a');
  assert(pattern(1) === '1', 'after one failure: the next cycle');
  counter.failed('a');
  assert(pattern(2) === '01', 'after two: the second cycle');
  counter.failed('a');
  assert(pattern(4) === '0001', 'after three: the fourth');
  counter.failed('a');
  assert(pattern(8) === '00000001', 'after four: the eighth');
  assert(counter.ready('b'), 'another session is not held back');
  counter.clear('a');
  assert(counter.failed('a') === 1, 'a success starts the count again');
}
{
  // A session skipped while the service is away is held until an hour after its return.
  const counter = createFailureCounter();
  const wall = Date.now;
  let minutes = 0;
  Date.now = () => wall() + minutes * 60_000;
  counter.skipped('quiet');
  assert(counter.any(true), 'held while away');
  minutes = 300;
  assert(counter.any(true), 'still held after hours away');
  minutes = 301;
  assert(counter.any(false), 'held when the service is back');
  minutes = 360;
  assert(counter.any(false), 'for an hour from then');
  minutes = 362;
  assert(!counter.any(false), 'and no longer');
  Date.now = wall;
}
// ── One part at a time, oldest first ───────────────────────────────────────
{
  const lines: string[] = [];
  const msg = (role: string, i: number, size: number) => ({ role, content: `${i}:${'x'.repeat(size)}` });
  const all = Array.from({ length: 20 }, (_, i) => msg('user', i, 1000));
  const part = readBatch(all, messageToText, (l) => lines.push(l));
  assert(part.read === 11 && part.batch[0].content.startsWith('0:') && part.chars <= 12_000, `the oldest that fit (${part.read})`);
  const mixed = readBatch([msg('user', 1, 3000), msg('assistant', 2, 9000), { role: 'tool', content: 'skip me' }], messageToText, (l) => lines.push(l));
  assert(mixed.batch[1].content.length === 2000 && mixed.batch[0].content.length > 3000 && mixed.read === 3, 'a reply is shortened, the user never; other roles count as read');
  assert(lines.some((l) => l.includes('shortened 1 ')), 'and it is logged');
  const three = readBatch([1, 2, 3].flatMap((i) => [msg('user', i, 100), msg('assistant', i, 4000)]), messageToText);
  assert(three.read === 6, 'three turns with long replies fit in one part');
  lines.length = 0;
  const big = readBatch([msg('user', 1, 20_000), msg('user', 2, 10)], messageToText, (l) => lines.push(l));
  assert(big.read === 1 && big.batch[0].content.length === 12_000 && lines[0].includes('read the first 12000 of 20002'), 'one huge message is read in part, logged, and does not block');
  init();
  reply = () => ok;
  prompts = [];
  await extractFacts(part.batch, 'turn', undefined, undefined, undefined, { allMessages: true });
  assert(prompts[0].includes('[user]: 0:') && prompts[0].includes('[user]: 10:'), 'the whole part reaches the model');
  const long = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `turn-${i} ${'x'.repeat(1000)}` }));
  prompts = [];
  await extractFacts(long, 'turn');
  assert(!prompts[0].includes('turn-13 ') && prompts[0].includes('turn-14 '), 'without the option: the last 6, as before');
}

// A cut never leaves half a character behind (both limits).
{
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
  for (const [role, limit] of [['assistant', 2000], ['user', 12_000]] as const) {
    const cut = readBatch([{ role, content: `${'x'.repeat(limit - 1)}\u{1F600}tail` }], messageToText);
    assert(!lone.test(cut.batch[0].content) && cut.batch[0].content.length === limit - 1, `${role}: an emoji at the cut is left out whole`);
  }
}

// A caller without `switchOnOutage` (the judge) changes nothing for the others.
{
  init();
  reply = (m) => (m === CHEAP ? { status: 503 } : ok);
  models = [];
  await chatCompletion(resolveLLMConfig()!, [{ role: 'user', content: 'x' }], { retry: { attempts: 1 } }).catch(() => {});
  assert(models.join() === CHEAP, `without the option there is no switch (${models.join()})`);
  await EXTRACTORS[0][1]();
  reply = (m) => (m === CHEAP ? ok : 'timeout');
  await chatCompletion(resolveLLMConfig()!, [{ role: 'user', content: 'x' }], { timeoutMs: 8000, retry: { attempts: 1 } }).catch(() => {});
  reply = () => ok;
  models = [];
  await EXTRACTORS[0][1]();
  assert(models.join() === PRIMARY, `its own short limit does not end the 30 minutes (${models.join()})`);

  // Both models time out: one change there, one back, and the call ends within its attempts.
  init();
  reply = () => 'timeout';
  models = [];
  const reason = await reasonOf(EXTRACTORS[0][1]);
  assert(reason === 'timeout' && models.filter((m) => m === PRIMARY).length === 1 && models.length <= 6, `both time out: the call ends (${reason}: ${models.join()})`);
}

// ── The switch and the #917 timeouts ───────────────────────────────────────
{
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  models = [];
  timeouts = [];
  initLLMClient({
    primaryModel: 'openrouter/anthropic/claude-sonnet-9',
    openclawProviders: { openrouter: { apiKey: 'test-key', models: [{ id: 'small-mini' }] } },
  });
  reply = (m) => (m === 'small-mini' ? 'timeout' : ok);
  await extractFacts(MESSAGES, 'turn', undefined, undefined, undefined, { switchOnOutage: true });
  assert(models.join() === 'small-mini,anthropic/claude-sonnet-9', `no second try on the model that timed out (${models.join()})`);
  assert(timeouts.join() === '30000,120000', `a Claude primary gets the Claude timeout (${timeouts.join()})`);
  AbortSignal.timeout = realTimeout;
}

// ── index.ts and the poller wiring ─────────────────────────────────────────
const index = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
assert(/runExtraction:[\s\S]{0,200}allMessages: true/.test(index), 'index.ts: the poller does too');
assert(
  /start: \(\) => \{(?:(?!stop:)[\s\S])*startTrajectoryPoller\(\{(?:(?!stop:)[\s\S])*isQuotaUsedUp: quotaUsedUp/.test(index),
  'index.ts: the poller that start() runs knows when the quota is used up',
);
assert(
  /hookCaughtUp: \(\) => \{ if \(agentEndCaptures\) hookWord\.caughtUp\(\); \}/.test(index),
  'index.ts: before the first agent_end the poller cannot say that it has caught up',
);

const agentEnd = index.slice(index.indexOf("'agent_end',"));
assert(
  agentEnd.indexOf('sessionMarks.pending(session') < agentEnd.indexOf('if (quotaUsedUp()) {'),
  'index.ts: a new session gets its mark while the allowance is used up',
);

// Kept turns are stored once (#1104).
{
  const marks = createSessionMarks(messageToText);
  const user = (content: string, timestamp?: number) => ({ role: 'user', content, timestamp });
  const contents = (t: unknown[]) => (t as Array<{ content: string }>).map((m) => m.content).join();
  const cutOff = (key: string) => {
    const start = [user('first', 1), user('read', 2), user('bread', 3), user('cheese', 4)];
    marks.done(key, start, 2);
    marks.hold(key, start);
    marks.hold(key, [user('a summary', 5)]);
    return start;
  };
  const start = cutOff('s');
  marks.done('s', start, 3);
  assert(contents(marks.lost('s')) === 'cheese', `what a run that began before the cut has read is not kept (${contents(marks.lost('s'))})`);

  cutOff('t');
  let giveBack = marks.lend('t', marks.lost('t'));
  assert(marks.lost('t').length === 0, 'turns that a read in the background has are not read by another');
  giveBack([{ role: 'user', content: 'cheese' }]);
  assert(contents(marks.lost('t')) === 'cheese', 'what it did not reach comes back');
  giveBack = marks.lend('t', marks.lost('t'));
  marks.dropLost('t');
  giveBack([{ role: 'user', content: 'cheese' }]);
  assert(marks.lost('t').length === 0, 'not when memory was switched off meanwhile');
  cutOff('u');
  giveBack = marks.lend('u', marks.lost('u'));
  marks.dropHeld();
  giveBack([{ role: 'user', content: 'cheese' }]);
  assert(marks.lost('u').length === 0, 'nor after a repair of the rights');

  cutOff('v');
  const after3 = (messages: unknown[]) => messages.map((x) => ((x as { timestamp: number }).timestamp > 3 ? x : {}));
  assert(contents(marks.lost('v', after3)) === 'cheese' && contents(marks.lost('v')) === 'cheese', `kept turns follow the group rule (${contents(marks.lost('v'))})`);
}

{
  const marks = createSessionMarks(messageToText);
  const user = (content: string, timestamp: number) => ({ role: 'user', content, timestamp });
  const contents = (t: unknown[]) => (t as Array<{ content: string }>).map((m) => m.content).join();
  // A turn without memory between two unread ones: the rest is still rescued.
  const start = [user('first', 1), user('read', 2), user('a job', 3), user('bread', 4)];
  const noJob = (messages: unknown[]) => messages.map((m) => ((m as { timestamp: number }).timestamp === 3 ? {} : m));
  for (const key of ['s', 't']) {
    marks.done(key, start, 2);
    marks.hold(key, start, noJob);
    assert(contents(marks.held(key)) === 'first,read,bread', `what was off is not handed out (${contents(marks.held(key))})`);
    marks.hold(key, [user('a summary', 5)]);
  }
  assert(contents(marks.lost('s')) === 'bread', `a turn without memory does not stop the rescue (${contents(marks.lost('s'))})`);
  marks.dropLost('s');
  assert(contents(marks.lost('s')) === '' && contents(marks.lost('t')) === 'bread', 'each session has its own kept turns');
  // The same turns lost a second time are kept once.
  marks.done('t', start, 2);
  marks.hold('t', start);
  marks.hold('t', [user('another summary', 6)]);
  assert(contents(marks.lost('t')) === 'bread,a job', `kept once (${contents(marks.lost('t'))})`);

  // The group was off for a time, and nothing was said since.
  marks.done('g', start, 2);
  marks.hold('g', start);
  assert(contents(marks.held('g', false, (m) => m.map((x) => ((x as { timestamp: number }).timestamp > 3 ? x : {})))) === 'bread', 'held turns follow the group rule when they are read');

  // What a read in the background did not reach is kept, also turns it never had as kept ones.
  marks.lend('h', [])([user('cheese', 7), {} as never]);
  assert(contents(marks.lost('h')) === 'cheese', `the rest of a reset history is kept (${contents(marks.lost('h'))})`);
}

{
  const lines: string[] = [];
  const marks = createSessionMarks(messageToText, (l) => lines.push(l));
  const m = (content: string) => ({ role: 'user', content });
  marks.done('s', [m('one'), m('two')]);
  const other = [m('x'.repeat(20_000)), m('y'.repeat(20_000)), m('new one')];
  marks.pending('s', other);
  marks.pending('s', other);
  assert(lines.length === 1 && /\(2 earlier ones left out\)/.test(lines[0]), `nothing matches: one line, with the count (${lines.join(' | ')})`);
}

console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
