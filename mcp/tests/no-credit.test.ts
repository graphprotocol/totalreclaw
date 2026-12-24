/**
 * "The account cannot pay" answers of OpenAI, Anthropic and z.ai (#1061).
 * They say nothing about the chat: the model counts as refused, the chat stays
 * unread. The error bodies are those of the providers' error pages. No call
 * leaves the test process.
 */
import { extractFacts } from '../src/extraction/extractor.js';
import {
  initLLMClient,
  LLMUpstreamOutageError,
  modelRefusedStatus,
} from '../src/extraction/llm-client.js';

const realFetch = global.fetch;
let calls = 0;
function answer(status: number, body: unknown): void {
  calls = 0;
  global.fetch = (async () => {
    calls++;
    const res = { ok: false, status, json: async () => body, text: async () => JSON.stringify(body), clone: () => res };
    return res;
  }) as unknown as typeof fetch;
}
afterEach(() => {
  global.fetch = realFetch;
});

/** A new key each time, so that a refusal of an earlier test does not hold. */
let n = 0;
const useProvider = (provider: string): void =>
  initLLMClient({ pluginConfig: { extraction: { llm: { provider, apiKey: `test-key-${++n}` } } } });

const MESSAGES = [{ role: 'user' as const, content: 'I moved to Porto last year.' }];

const openai = (code: string, type = 'insufficient_quota') => ({
  // The real message is long: the code comes after its first 200 characters.
  error: { message: 'You exceeded your current quota. '.repeat(8), type, param: null, code },
});
const anthropic = (type: string, message: string, errorCode?: string) => ({
  type: 'error',
  error: { type, message, ...(errorCode ? { details: { error_code: errorCode } } : {}) },
});
const zai = (code: string) => ({ error: { code, message: 'refused' } });

it.each<[string, string, number, unknown]>([
  ['OpenAI, quota', 'openai', 429, openai('insufficient_quota')],
  ['OpenAI, no balance', 'openai', 429, openai('credit_balance_exhausted')],
  ['OpenAI, project limit', 'openai', 429, openai('project_spend_limit_exceeded')],
  ['Anthropic, spend cap', 'anthropic', 429, anthropic('rate_limit_error', 'You have reached your API usage limits: ...', 'enforced_spend_limit_reached')],
  ['Anthropic, own spend limit', 'anthropic', 400, anthropic('invalid_request_error', 'You have reached your specified API usage limits. You will regain access later.')],
  ['Anthropic, no credit', 'anthropic', 400, anthropic('invalid_request_error', 'Your credit balance is too low to access the Anthropic API.')],
  ['z.ai, no balance', 'openai', 429, zai('1113')],
  ['z.ai, limit that resets by itself', 'openai', 429, zai('1308')],
  ['z.ai, plan ended', 'openai', 429, zai('1309')],
])('%s: the model counts as refused, one call', async (_name, provider, status, body) => {
  useProvider(provider);
  answer(status, body);
  await expect(extractFacts(MESSAGES, 'turn')).rejects.toMatchObject({ reason: 'model_refused', status, counted: false });
  expect(calls).toBe(1);
  expect(modelRefusedStatus()).toBe(status);
});

it('z.ai: the other endpoint is tried first, then the model counts as refused', async () => {
  useProvider('zai');
  answer(429, { error: { code: '1113', message: 'Insufficient balance or no resource package. Please recharge.' } });
  await expect(extractFacts(MESSAGES, 'turn')).rejects.toMatchObject({ reason: 'model_refused', status: 429 });
  expect(calls).toBe(2);
});

it.each<[string, number, unknown]>([
  ['OpenAI, a rate limit', 429, openai('rate_limit_exceeded', 'requests')],
  ['z.ai, a rate limit', 429, zai('1302')],
])('%s stays an outage', async (_name, status, body) => {
  useProvider('openai');
  answer(status, body);
  await expect(extractFacts(MESSAGES, 'turn')).rejects.toBeInstanceOf(LLMUpstreamOutageError);
  expect(modelRefusedStatus()).toBeNull();
}, 20_000);

it('another 400 stays a failed call of this chat', async () => {
  useProvider('anthropic');
  answer(400, anthropic('invalid_request_error', 'messages: text content blocks must be non-empty'));
  await expect(extractFacts(MESSAGES, 'turn')).rejects.toMatchObject({ reason: 'failed', status: 400, counted: true });
  expect(modelRefusedStatus()).toBeNull();
});
