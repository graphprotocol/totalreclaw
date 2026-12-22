// scanner-sim: allow
/** #917: current Claude models on the extraction path. Run: npx tsx llm-current-claude.test.ts */
import { strict as assert } from 'node:assert';
import {
  chatCompletion,
  buildOpenAIRequestBody,
  ANTHROPIC_MIN_MAX_TOKENS,
  LLMTruncatedError,
  type LLMClientConfig,
} from './llm-client.js';

let n = 0;
async function ok(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`ok ${++n} - ${name}`); } catch (e) { console.error(`not ok ${++n} - ${name}\n  ${e}`); process.exitCode = 1; }
}
const anthropic: LLMClientConfig = { apiKey: 'k', baseUrl: 'https://llm.invalid/v1', model: 'claude-sonnet-5-6', apiFormat: 'anthropic' };
const msgs = [{ role: 'system' as const, content: 'sys' }, { role: 'user' as const, content: 'usr' }];
let sent: Array<Record<string, unknown>> = [];
function reply(json: unknown): void {
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    return { ok: true, status: 200, json: async () => json } as unknown as Response;
  }) as typeof fetch;
}
const text = (t: string, stop = 'end_turn') => ({ content: [{ type: 'text', text: t }], stop_reason: stop });

console.log('TAP version 14');
await ok('Anthropic: no temperature, no thinking, small limits raised to 16000', async () => {
  assert.equal(ANTHROPIC_MIN_MAX_TOKENS, 16_000);
  for (const options of [undefined, { maxTokens: 2000, temperature: 0 }]) {
    reply(text('ok'));
    await chatCompletion(anthropic, msgs, options);
    assert.deepEqual(Object.keys(sent[0]!).sort(), ['max_tokens', 'messages', 'model', 'system']);
    assert.equal(sent[0]!.max_tokens, 16_000);
  }
});
await ok('Anthropic: a limit above the minimum is kept', async () => {
  reply(text('ok'));
  await chatCompletion(anthropic, msgs, { maxTokens: 20_000 });
  assert.equal(sent[0]!.max_tokens, 20_000);
});
await ok('Anthropic: returns the text block that follows a thinking block', async () => {
  reply({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"facts":[]}' }], stop_reason: 'end_turn' });
  assert.equal(await chatCompletion(anthropic, msgs), '{"facts":[]}');
});
await ok('Anthropic: a cut-off reply is an error, logged with model and limit, without the text', async () => {
  for (const json of [
    { content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' },
    text('{"facts":[{"text":"SECRET-MEMORY', 'max_tokens'),
  ]) {
    reply(json);
    const warns: string[] = [];
    const err = await chatCompletion(anthropic, msgs, { logger: { warn: (m: string) => warns.push(m) } }).catch((e) => e);
    assert.ok(err instanceof LLMTruncatedError);
    assert.equal(sent.length, 1);
    assert.match(warns.join('\n'), /claude-sonnet-5-6.*16000/);
    assert.equal(`${warns.join('\n')}\n${(err as Error).message}`.includes('SECRET-MEMORY'), false);
  }
});
await ok('Anthropic: a cut-off reply is logged even when the caller passes no logger', async () => {
  reply(text('', 'max_tokens'));
  const real = console.warn;
  const warns: string[] = [];
  console.warn = (m: string) => { warns.push(m); };
  try {
    await chatCompletion(anthropic, msgs).catch(() => undefined);
  } finally {
    console.warn = real;
  }
  assert.match(warns.join('\n'), /claude-sonnet-5-6.*16000/);
});
await ok('OpenAI format: no temperature for anthropic/ and reasoning models', () => {
  for (const model of ['anthropic/claude-sonnet-5.6', 'openai/gpt-5-mini', 'o4-mini', 'gpt-5']) {
    const b = buildOpenAIRequestBody({ apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model, apiFormat: 'openai' }, msgs, 2048, 0);
    assert.equal('temperature' in b, false, model);
  }
});
console.log(`1..${n}`);
