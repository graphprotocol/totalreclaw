// scanner-sim: allow — test fixture that replaces fetch; not shipped in the npm package.
/**
 * #929: a failed extraction is an error, not "nothing to remember"; a model
 * that times out or answers 5xx is replaced by the primary model; one
 * extraction per session.
 *
 * Run with: npx tsx extraction-failure.test.ts
 */

import fs from 'node:fs';

import { extractFacts, extractFactsForCompaction, ExtractionFailedError } from './extractor.js';
import { initLLMClient, resolveLLMConfig } from '../llm/llm-client.js';
import { createSessionGate, createSessionMarks } from './session-gate.js';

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

type Reply = { status: number; content?: string; retryAfter?: string } | 'timeout';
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
  return new Response(JSON.stringify({ choices: [{ message: { content: r.content } }] }), { status: 200 });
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
  ['turn', () => extractFacts(MESSAGES, 'turn')],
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
  assert(models.join() === PRIMARY, `${label}: the process stays on the primary model (${models.join()})`);
  assert(resolveLLMConfig()?.model === PRIMARY, `${label}: other calls use it too`);
}

init();
reply = () => ({ status: 429, retryAfter: '3600' });
assert((await reasonOf(EXTRACTORS[0][1])) === 'http_429' && models.join() === CHEAP, `429 does not switch (${models.join()})`);

init({ extraction: { llm: { provider: 'zai', apiKey: 'test-key', model: CHEAP } } });
reply = () => ({ status: 500 });
await reasonOf(EXTRACTORS[0][1]);
assert(models.every((m) => m === CHEAP), 'an override is never replaced');

// ── One extraction per session ─────────────────────────────────────────────
{
  const gate = createSessionGate();
  let release!: () => void;
  const first = gate('a', () => new Promise<void>((r) => (release = r)));
  let ran = 0;
  assert((await gate('a', async () => void ran++)) === false && ran === 0, 'a second run for the session does nothing');
  assert((await gate('b', async () => void ran++)) === true && ran === 1, 'another session runs');
  release();
  assert((await first) === true && (await gate('a', async () => void ran++)) === true, 'the session is free again');
  await gate('c', async () => { throw new Error('x'); }).catch(() => {});
  assert((await gate('c', async () => {})) === true, 'a failed run frees the session');
}

// ── Nothing is skipped ─────────────────────────────────────────────────────
{
  const marks = createSessionMarks((m) => (m as { role: string }).role !== 'tool');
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
}
{
  init();
  reply = () => ok;
  const long = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `turn-${i} ${'x'.repeat(1000)}` }));
  prompts = [];
  await extractFacts(long, 'turn', undefined, undefined, undefined, { allMessages: true });
  assert(prompts[0].includes('turn-19') && prompts[0].includes('turn-9 ') && !prompts[0].includes('turn-7 '), 'all messages, cut to 12,000 characters from the old end');
  prompts = [];
  await extractFacts(long, 'turn');
  assert(!prompts[0].includes('turn-13 ') && prompts[0].includes('turn-14 '), 'without the option: the last 6, as before');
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
  await extractFacts(MESSAGES, 'turn');
  assert(models.join() === 'small-mini,anthropic/claude-sonnet-9', `no second try on the model that timed out (${models.join()})`);
  assert(timeouts.join() === '30000,120000', `a Claude primary gets the Claude timeout (${timeouts.join()})`);
  AbortSignal.timeout = realTimeout;
}

// ── index.ts and the poller wiring ─────────────────────────────────────────
const index = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
const agentEnd = index.slice(index.indexOf("'agent_end',"), index.indexOf('startTrajectoryPoller({'));
assert(agentEnd.includes('extractionGate('), 'index.ts: agent_end goes through the session gate');
assert(agentEnd.includes('sessionMarks.pending(') && agentEnd.includes('sessionMarks.done(') && agentEnd.includes('allMessages: true'), 'index.ts: agent_end reads everything since the last success');
assert(/runExtraction:[\s\S]{0,200}allMessages: true/.test(index), 'index.ts: the poller does too');
assert(agentEnd.includes('turnsSinceLastExtraction - turnsCovered'), 'index.ts: turns that arrive during a run are kept');

console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
