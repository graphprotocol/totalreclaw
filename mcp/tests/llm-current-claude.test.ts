/**
 * #917: current Claude models on the extraction path. Real `chatCompletion`
 * with a stubbed `fetch`, so the request body on the wire is what is pinned.
 */
import {
  chatCompletion,
  ANTHROPIC_MIN_MAX_TOKENS,
  LLMTruncatedError,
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
