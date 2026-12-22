/**
 * #917: current Claude models on the extraction path. Real `chatCompletion`
 * with a stubbed `fetch`, so the request body on the wire is what is pinned.
 */
import {
  chatCompletion,
  ANTHROPIC_MIN_MAX_TOKENS,
  LLMTruncatedError,
  LLMUpstreamOutageError,
  type LLMClientConfig,
} from '../src/extraction/llm-client.js';

const anthropic: LLMClientConfig = {
  apiKey: 'k',
  baseUrl: 'https://llm.invalid/v1',
  model: 'claude-sonnet-5-6',
  apiFormat: 'anthropic',
};
const openai = (model: string, baseUrl = 'https://openrouter.ai/api/v1'): LLMClientConfig => ({
  apiKey: 'k',
  baseUrl,
  model,
  apiFormat: 'openai',
});
const MSGS = [
  { role: 'system' as const, content: 'sys' },
  { role: 'user' as const, content: 'usr' },
];

const realFetch = global.fetch;
let sent: Array<Record<string, unknown>> = [];

function reply(json: unknown): void {
  global.fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    return { ok: true, status: 200, json: async () => json } as unknown as Response;
  }) as unknown as typeof fetch;
}
const text = (t: string, stop = 'end_turn') => ({ content: [{ type: 'text', text: t }], stop_reason: stop });

beforeEach(() => {
  sent = [];
});
afterAll(() => {
  global.fetch = realFetch;
});

describe('Anthropic format', () => {
  test('sends no temperature and no thinking, and raises small limits to the minimum', async () => {
    reply(text('ok'));
    await chatCompletion(anthropic, MSGS);
    await chatCompletion(anthropic, MSGS, { maxTokens: 2000, temperature: 0 });
    expect(ANTHROPIC_MIN_MAX_TOKENS).toBe(16_000);
    for (const body of sent) {
      expect(Object.keys(body).sort()).toEqual(['max_tokens', 'messages', 'model', 'system']);
      expect(body.max_tokens).toBe(16_000);
    }
  });

  test('keeps a limit that is already above the minimum', async () => {
    reply(text('ok'));
    await chatCompletion(anthropic, MSGS, { maxTokens: 20_000 });
    expect(sent[0].max_tokens).toBe(20_000);
  });

  test('returns the text block that follows a thinking block', async () => {
    reply({
      content: [
        { type: 'thinking', thinking: '', signature: 'x' },
        { type: 'text', text: '{"facts":[]}' },
      ],
      stop_reason: 'end_turn',
    });
    await expect(chatCompletion(anthropic, MSGS)).resolves.toBe('{"facts":[]}');
  });

  test.each([
    ['no text block', { content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' }],
    ['a partial text block', text('{"facts":[{"text":"SECRET-MEMORY', 'max_tokens')],
  ])('a reply cut off at max_tokens with %s is an error, logged with model and limit', async (_n, json) => {
    reply(json);
    const warns: string[] = [];
    const err = await chatCompletion(anthropic, MSGS, { logger: { warn: (m) => warns.push(m) } }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMTruncatedError);
    expect(sent).toHaveLength(1); // not retried: the same request would be cut off again
    const logged = warns.join('\n');
    expect(logged).toContain('claude-sonnet-5-6');
    expect(logged).toContain('16000');
    expect(`${logged}\n${(err as Error).message}`).not.toContain('SECRET-MEMORY');
  });
});

describe('OpenAI format', () => {
  test.each(['anthropic/claude-sonnet-5.6', 'openai/gpt-5-mini', 'o4-mini', 'gpt-5'])(
    '%s: no temperature',
    async (model) => {
      reply({ choices: [{ message: { content: 'ok' } }] });
      await chatCompletion(openai(model), MSGS, { temperature: 0 });
      expect('temperature' in sent[0]).toBe(false);
    },
  );

  test.each(['gpt-4.1-mini', 'x/gpt-5-fork', 'deepseek/o3-clone'])('%s: temperature kept', async (model) => {
    reply({ choices: [{ message: { content: 'ok' } }] });
    await chatCompletion(openai(model), MSGS);
    expect(sent[0].temperature).toBe(0);
  });
});

describe('Claude behind an OpenAI-format API (anthropic/...)', () => {
  const claude = openai('anthropic/claude-sonnet-5.6');
  const choice = (content: string | null, finish: string) => ({
    choices: [{ message: { content }, finish_reason: finish }],
  });

  test('raises small limits to the minimum and keeps larger ones', async () => {
    reply(choice('ok', 'stop'));
    await chatCompletion(claude, MSGS, { maxTokens: 2000 });
    await chatCompletion(claude, MSGS, { maxTokens: 20_000 });
    expect(sent.map((b) => b.max_completion_tokens)).toEqual([16_000, 20_000]);
  });

  test('finish_reason "length" is a failed call', async () => {
    reply(choice('{"facts":[{"text":"SECRET-MEMORY', 'length'));
    const warns: string[] = [];
    const err = await chatCompletion(claude, MSGS, { logger: { warn: (m) => warns.push(m) } }).catch((e) => e);
    expect(err).toBeInstanceOf(LLMTruncatedError);
    expect(sent).toHaveLength(1);
    expect(warns.join('\n')).toContain('anthropic/claude-sonnet-5.6');
    expect(`${warns.join('\n')}\n${(err as Error).message}`).not.toContain('SECRET-MEMORY');
  });

  test('other models keep their limit and their "length" answers', async () => {
    reply(choice('partial', 'length'));
    await expect(chatCompletion(openai('gpt-4.1-mini'), MSGS, { maxTokens: 2000 })).resolves.toBe('partial');
    expect(sent[0].max_completion_tokens).toBe(2000);
  });
});

describe('timeouts', () => {
  const calls: number[] = [];
  let spy: jest.SpyInstance;
  beforeEach(() => {
    calls.length = 0;
    spy = jest.spyOn(AbortSignal, 'timeout');
    global.fetch = jest.fn(async () => {
      calls.push(1);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as unknown as typeof fetch;
  });
  afterEach(() => spy.mockRestore());
  const run = (config: LLMClientConfig, timeoutMs?: number) =>
    chatCompletion(config, MSGS, {
      retry: { attempts: 4, baseDelayMs: 100 },
      ...(timeoutMs ? { timeoutMs } : {}),
    }).catch((e) => e);

  test('Anthropic format waits 120 s by default and repeats a timed-out call once', async () => {
    expect(await run(anthropic)).toBeInstanceOf(LLMUpstreamOutageError);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([120_000, 120_000]);
    expect(calls).toHaveLength(2);
  });

  test('Claude through an OpenAI-format API gets the same 120 s and one repeat', async () => {
    await run(openai('anthropic/claude-sonnet-5.6'));
    expect(spy.mock.calls.map((c) => c[0])).toEqual([120_000, 120_000]);
  });

  test('OpenAI format keeps 30 s and the full retry count', async () => {
    await run(openai('gpt-4.1-mini'));
    expect(spy.mock.calls.map((c) => c[0])).toEqual([30_000, 30_000, 30_000, 30_000]);
  });

  test('an explicit short timeout is kept, with the full retry count', async () => {
    await run(anthropic, 8_000);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([8_000, 8_000, 8_000, 8_000]);
  });
});

describe('OpenRouter answers 402 to the raised limit (anthropic/...)', () => {
  const claude = openai('anthropic/claude-haiku-4.5');
  const ok = [200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }] as const;
  const cut = [200, { choices: [{ message: { content: '{"fa' }, finish_reason: 'length' }] }] as const;
  const broke = [402, { error: { code: 402, message: 'insufficient credits' } }] as const;
  /** One scripted answer per request. */
  function script(...answers: ReadonlyArray<readonly [number, unknown]>): void {
    global.fetch = jest.fn(async (_url: unknown, init?: { body?: unknown }) => {
      sent.push(JSON.parse(String(init?.body)));
      const [status, json] = answers[Math.min(sent.length, answers.length) - 1];
      return { ok: status === 200, status, json: async () => json, text: async () => JSON.stringify(json) };
    }) as unknown as typeof fetch;
  }

  test("asks once more with the caller's own limit", async () => {
    script(broke, ok);
    await expect(chatCompletion(claude, MSGS, { maxTokens: 2000 })).resolves.toBe('ok');
    expect(sent.map((b) => b.max_completion_tokens)).toEqual([16_000, 2000]);
  });

  test('402 twice: the error as before, after two requests', async () => {
    script(broke);
    await expect(chatCompletion(claude, MSGS, { maxTokens: 2000 })).rejects.toThrow('402');
    expect(sent).toHaveLength(2);
  });

  test('a cut-off reply to the second request is a failed call', async () => {
    script(broke, cut);
    await expect(chatCompletion(claude, MSGS, { maxTokens: 2000 })).rejects.toBeInstanceOf(LLMTruncatedError);
  });

  test.each([
    ['another model', openai('gpt-4.1-mini'), 402, 2000],
    ['another status', claude, 400, 2000],
    ['a limit that was not raised', claude, 402, 20_000],
  ])('no second request for %s', async (_n, config, status, maxTokens) => {
    script([status, {}]);
    await expect(chatCompletion(config, MSGS, { maxTokens })).rejects.toThrow(String(status));
    expect(sent).toHaveLength(1);
  });
});
