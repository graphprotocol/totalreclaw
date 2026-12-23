// scanner-sim: allow
/** #917: current Claude models on the extraction path. Run: npx tsx llm-current-claude.test.ts */
import { strict as assert } from 'node:assert';
import {
  chatCompletion,
  buildOpenAIRequestBody,
  ANTHROPIC_MIN_MAX_TOKENS,
  LLMTruncatedError,
  LLMUpstreamOutageError,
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
    text('{"facts":[{"text":"SECRET-MEMORY', 'model_context_window_exceeded'),
  ]) {
    reply(json);
    const warns: string[] = [];
    const err = await chatCompletion(anthropic, msgs, { logger: { warn: (m: string) => warns.push(m) } }).catch((e) => e);
    assert.ok(err instanceof LLMTruncatedError);
    // max_tokens is asked once more with twice the limit; a full context window is not.
    const once = json.stop_reason !== 'max_tokens';
    assert.equal(sent.length, once ? 1 : 2);
    assert.equal(warns.length, 1);
    assert.match(warns[0]!, once ? /claude-sonnet-5-6.*16000/ : /claude-sonnet-5-6.*32000/);
    assert.ok(warns[0]!.includes(`reason=${json.stop_reason}`));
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
  assert.match(warns.join('\n'), /claude-sonnet-5-6.*32000/);
});
await ok('Anthropic: a refusal is one warning with the reason code, and the answer is handled as before', async () => {
  reply(text('SECRET-MEMORY', 'refusal'));
  const warns: string[] = [];
  assert.equal(await chatCompletion(anthropic, msgs, { logger: { warn: (m: string) => warns.push(m) } }), 'SECRET-MEMORY');
  assert.deepEqual(warns, ['chatCompletion: LLM reply ended with stop_reason=refusal']);
  reply({ content: [], stop_reason: 'refusal' });
  const real = console.warn;
  const plain: string[] = [];
  console.warn = (m: string) => { plain.push(m); };
  try {
    assert.equal(await chatCompletion(anthropic, msgs), null);
  } finally {
    console.warn = real;
  }
  assert.deepEqual(plain, ['TotalReclaw: LLM reply ended with stop_reason=refusal']);
});
await ok('OpenAI format: no temperature for anthropic/ and reasoning models', () => {
  for (const model of ['anthropic/claude-sonnet-5.6', 'openai/gpt-5-mini', 'o4-mini', 'gpt-5', 'OpenAI/GPT-5-mini', 'O4-mini']) {
    const b = buildOpenAIRequestBody({ apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model, apiFormat: 'openai' }, msgs, 2048, 0);
    assert.equal('temperature' in b, false, model);
  }
});
const claude: LLMClientConfig = { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-5.6', apiFormat: 'openai' };
const choice = (content: string | null, finish: string) => ({ choices: [{ message: { content }, finish_reason: finish }] });
await ok('anthropic/ via OpenAI format: small limits raised to 16000, larger kept', async () => {
  reply(choice('ok', 'stop'));
  await chatCompletion(claude, msgs, { maxTokens: 2000 });
  await chatCompletion(claude, msgs, { maxTokens: 20_000 });
  assert.deepEqual(sent.map((b) => b.max_completion_tokens), [16_000, 20_000]);
});
await ok('anthropic/ via OpenAI format: finish_reason "length" is a failed call', async () => {
  reply(choice('{"facts":[{"text":"SECRET-MEMORY', 'length'));
  const warns: string[] = [];
  const err = await chatCompletion(claude, msgs, { logger: { warn: (m: string) => warns.push(m) } }).catch((e) => e);
  assert.ok(err instanceof LLMTruncatedError);
  assert.deepEqual(sent.map((b) => b.max_completion_tokens), [16_000, 32_000]);
  assert.equal(`${warns.join('\n')}\n${(err as Error).message}`.includes('SECRET-MEMORY'), false);
});
await ok('any model name that contains "claude" gets the Claude rules', async () => {
  for (const model of ['claude-sonnet-5-6', 'vertex_ai/claude-haiku-4-5', 'us.anthropic.Claude-Sonnet-5-6-v1:0']) {
    reply(choice('partial', 'length'));
    await assert.rejects(chatCompletion({ ...claude, model }, msgs, { maxTokens: 2000, logger: { warn: () => {} } }), LLMTruncatedError, model);
    assert.equal(sent[0]!.max_completion_tokens, 16_000, model);
    assert.equal('temperature' in sent[0]!, false, model);
  }
});
await ok('OpenAI reasoning models get the high floor: their thinking counts toward the limit', async () => {
  for (const model of ['gpt-5', 'openai/o3-mini']) {
    reply(choice('ok', 'stop'));
    await chatCompletion({ ...claude, model }, msgs, { maxTokens: 2000 });
    assert.equal(sent[0]!.max_completion_tokens, 16_000, model);
  }
});
await ok('a reasoning model gets the longer time limit', async () => {
  const timeouts: number[] = [];
  const real = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return real.call(AbortSignal, ms); };
  reply(choice('ok', 'stop'));
  await chatCompletion({ ...claude, model: 'gpt-5' }, msgs, { maxTokens: 2000 });
  AbortSignal.timeout = real;
  assert.deepEqual(timeouts, [120_000]);
});
await ok('other models keep their limit; a "length" answer is a failed call for them too', async () => {
  reply(choice('partial', 'length'));
  await assert.rejects(chatCompletion({ ...claude, model: 'x/y' }, msgs, { maxTokens: 2000 }), LLMTruncatedError);
  assert.deepEqual(sent.map((b) => b.max_completion_tokens), [2000, 4000]);
});
/** One scripted HTTP answer per request; `sent` keeps every body. */
function script(...answers: Array<[number, unknown]>): void {
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    const [status, json] = answers[Math.min(sent.length, answers.length) - 1]!;
    return {
      ok: status === 200, status, json: async () => json, text: async () => JSON.stringify(json),
      headers: new Headers(),
    } as unknown as Response;
  }) as typeof fetch;
}
const broke = { error: { code: 402, message: 'insufficient credits' } };
await ok('anthropic/ 402: asked once more with the caller\'s own limit', async () => {
  script([402, broke], [200, choice('ok', 'stop')]);
  assert.equal(await chatCompletion(claude, msgs, { maxTokens: 2000 }), 'ok');
  assert.deepEqual(sent.map((b) => b.max_completion_tokens), [16_000, 2000]);
});
await ok('anthropic/ 402 twice: the error as before, two requests', async () => {
  script([402, broke]);
  await assert.rejects(chatCompletion(claude, msgs, { maxTokens: 2000 }), /402/);
  assert.equal(sent.length, 2);
});
await ok('anthropic/ 402 then a cut-off reply is a failed call', async () => {
  script([402, broke], [200, choice('{"fa', 'length')]);
  await assert.rejects(chatCompletion(claude, msgs, { maxTokens: 2000 }), LLMTruncatedError);
});
await ok('no fallback for another model, another status, or a limit that was not raised', async () => {
  for (const [config, status, maxTokens] of [
    [{ ...claude, model: 'x/y' }, 402, 2000],
    [claude, 400, 2000],
    [claude, 402, 20_000],
  ] as const) {
    script([status, broke]);
    await assert.rejects(chatCompletion(config, msgs, { maxTokens }), new RegExp(String(status)));
    assert.equal(sent.length, 1, `${config.model} ${status} ${maxTokens}`);
  }
});

let timeouts: number[] = [];
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return realTimeout(ms); };
let now = 0;
let calls = 0;
/** Every request fails after `waitMs` on a fake clock: a client timeout, or an HTTP `status`. */
async function fail(config: LLMClientConfig, waitMs: number, status?: number, timeoutMs?: number, body = 'upstream'): Promise<unknown> {
  timeouts = [];
  calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    now += waitMs;
    if (status === undefined) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return { ok: false, status, text: async () => body, headers: new Headers() } as unknown as Response;
  }) as typeof fetch;
  return chatCompletion(config, msgs, {
    retry: { attempts: 4, baseDelayMs: 100, random: () => 0, now: () => now },
    ...(timeoutMs ? { timeoutMs } : {}),
  }).catch((e) => e);
}
await ok('Anthropic format waits 120 s and repeats a timed-out call once', async () => {
  assert.ok((await fail(anthropic, 120_000)) instanceof LLMUpstreamOutageError);
  assert.deepEqual(timeouts, [120_000, 120_000]);
});
await ok('Claude through an OpenAI-format API gets the same 120 s and one repeat', async () => {
  await fail(claude, 120_000);
  assert.deepEqual(timeouts, [120_000, 120_000]);
});
await ok('a slow 429, 502, 503 or 504 is repeated once at most', async () => {
  for (const status of [429, 502, 503, 504]) {
    assert.ok((await fail(anthropic, 31_000, status)) instanceof LLMUpstreamOutageError);
    assert.equal(calls, 2, String(status));
  }
});
await ok('the wait is measured per attempt: one long wait, then quick errors, keeps the full retry count', async () => {
  calls = 0;
  globalThis.fetch = (async () => {
    now += calls++ === 0 ? 31_000 : 200;
    return { ok: false, status: 503, text: async () => 'upstream', headers: new Headers() } as unknown as Response;
  }) as typeof fetch;
  await chatCompletion(anthropic, msgs, { retry: { attempts: 4, baseDelayMs: 100, random: () => 0, now: () => now } }).catch((e) => e);
  assert.equal(calls, 4);
});
await ok('a fast API error that says "timeout" keeps the full retry count', async () => {
  await fail(anthropic, 200, 504, undefined, 'upstream request timeout, the operation was aborted');
  assert.equal(calls, 4);
});
await ok('OpenAI format keeps 30 s and the full retry count', async () => {
  await fail({ ...claude, model: 'x/y' }, 30_500);
  assert.deepEqual(timeouts, [30_000, 30_000, 30_000, 30_000]);
});
await ok('an explicit short timeout is kept, with the full retry count', async () => {
  await fail(anthropic, 8_000, undefined, 8_000);
  assert.deepEqual(timeouts, [8_000, 8_000, 8_000, 8_000]);
});
await ok('the extractor leaves the timeout to chatCompletion', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../extraction/extractor.ts', import.meta.url), 'utf8');
  assert.equal(/timeoutMs/.test(src), false);
});
await ok('a 400 that names max_tokens: asked once more with the caller\'s own limit', async () => {
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    return sent.length === 1
      ? new Response('{"error":{"message":"max_tokens: 16000 > 8192"}}', { status: 400 })
      : new Response(JSON.stringify(text('ok')), { status: 200 });
  }) as typeof fetch;
  assert.equal(await chatCompletion(anthropic, msgs, { maxTokens: 2000 }), 'ok');
  assert.deepEqual(sent.map((b) => b.max_tokens), [16_000, 2000]);
});
await ok('a cut-off reply: once more with twice the limit, never the same request', async () => {
  reply(text('', 'max_tokens'));
  await assert.rejects(chatCompletion(anthropic, msgs, { maxTokens: 2000 }), LLMTruncatedError);
  assert.deepEqual(sent.map((b) => b.max_tokens), [16_000, 32_000]);
});
await ok('a good second answer is used, an empty one is still cut off (both formats)', async () => {
  const openaiFormat: LLMClientConfig = { ...anthropic, model: 'anthropic/claude-sonnet-5.6', apiFormat: 'openai' };
  for (const [config, cut, good] of [
    [anthropic, text('', 'max_tokens'), text('ok', 'end_turn')],
    [openaiFormat, choice('par', 'length'), choice('ok', 'stop')],
  ] as const) {
    for (const second of [good, { error: {} }]) {
      const answers: unknown[] = [cut, second];
      globalThis.fetch = (async () => {
        const body = answers.shift();
        return { ok: true, status: 200, json: async () => body } as unknown as Response;
      }) as typeof fetch;
      if (second === good) assert.equal(await chatCompletion(config, msgs), 'ok');
      else await assert.rejects(chatCompletion(config, msgs), LLMTruncatedError);
    }
  }
});
console.log(`1..${n}`);
