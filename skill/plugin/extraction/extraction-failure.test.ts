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
import { createSessionGate } from './session-gate.js';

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
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const { model } = JSON.parse(String(init?.body));
  models.push(model);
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

// ── index.ts and the poller wiring ─────────────────────────────────────────
const index = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf-8');
const agentEnd = index.slice(index.indexOf("'agent_end',"), index.indexOf('startTrajectoryPoller({'));
assert(agentEnd.includes('extractionGate('), 'index.ts: agent_end goes through the session gate');
assert(agentEnd.includes('turnsSinceLastExtraction - turnsCovered'), 'index.ts: turns that arrive during a run are kept');

console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
