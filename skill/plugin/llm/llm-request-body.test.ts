// scanner-sim: allow
/** Request body of the OpenAI-format call: temperature, response format, reasoning effort. Run: npx tsx llm-request-body.test.ts */
import { strict as assert } from 'node:assert';
import { buildOpenAIRequestBody, type LLMClientConfig } from './llm-client.js';

let n = 0;
function ok(name: string, fn: () => void): void {
  try { fn(); console.log(`ok ${++n} - ${name}`); } catch (e) { console.error(`not ok ${++n} - ${name}\n  ${e}`); process.exitCode = 1; }
}
const cfg = (baseUrl: string, model: string): LLMClientConfig => ({ apiKey: 'k', baseUrl, model, apiFormat: 'openai' });
const msgs = [{ role: 'user' as const, content: 'x' }];
const extra = { structuredOutput: { name: 's', schema: { type: 'object' } }, reasoningEffort: 'low' as const };

console.log('TAP version 14');
for (const model of ['o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-mini']) {
  ok(`OpenAI ${model} + reasoning effort: reasoning_effort sent, temperature omitted, strict json_schema`, () => {
    const b = buildOpenAIRequestBody(cfg('https://api.openai.com/v1', model), msgs, 2000, 0, extra);
    assert.equal(b.reasoning_effort, 'low');
    assert.equal('temperature' in b, false);
    assert.equal((b.response_format as any).type, 'json_schema');
    assert.equal((b.response_format as any).json_schema.strict, true);
    assert.equal(b.max_completion_tokens, 2000);
  });
}
ok('OpenAI non-reasoning model (gpt-4o-mini): no reasoning_effort, temperature kept', () => {
  const b = buildOpenAIRequestBody(cfg('https://api.openai.com/v1', 'gpt-4o-mini'), msgs, 2000, 0, extra);
  assert.equal('reasoning_effort' in b, false);
  assert.equal(b.temperature, 0);
});
ok('OpenAI reasoning model WITHOUT reasoningEffort keeps temperature (other callers unchanged)', () => {
  const b = buildOpenAIRequestBody(cfg('https://api.openai.com/v1', 'gpt-5'), msgs, 2048, 0);
  assert.equal(b.temperature, 0);
  assert.equal('reasoning_effort' in b, false);
});
ok('OpenRouter openai/gpt-5-mini and openai/o3: reasoning.effort sent, temperature omitted', () => {
  for (const model of ['openai/gpt-5-mini', 'openai/o3', 'openai/o4-mini']) {
    const b = buildOpenAIRequestBody(cfg('https://openrouter.ai/api/v1', model), msgs, 2000, 0, extra);
    assert.deepEqual(b.reasoning, { effort: 'low' }, model);
    assert.equal('temperature' in b, false, model);
  }
});
ok('OpenRouter non-OpenAI vendors keep temperature, even with a gpt-5 / o3 looking name', () => {
  for (const model of ['anthropic/claude-sonnet-5', 'deepseek/o3-clone', 'someone/gpt-5-fork', 'x/y']) {
    const b = buildOpenAIRequestBody(cfg('https://openrouter.ai/api/v1', model), msgs, 2000, 0, extra);
    assert.equal(b.temperature, 0, model);
  }
});
ok('OpenRouter: reasoning.effort sent, temperature kept', () => {
  const b = buildOpenAIRequestBody(cfg('https://openrouter.ai/api/v1', 'x/y'), msgs, 2000, 0, extra);
  assert.deepEqual(b.reasoning, { effort: 'low' });
  assert.equal(b.temperature, 0);
});
ok('z.ai: JSON mode (no schema), no reasoning setting, temperature kept', () => {
  const b = buildOpenAIRequestBody(cfg('https://api.z.ai/api/paas/v4', 'glm-5.3-flash'), msgs, 2000, 0, extra);
  assert.deepEqual(b.response_format, { type: 'json_object' });
  assert.equal('reasoning_effort' in b, false);
  assert.equal(b.temperature, 0);
});
ok('unknown provider: no response format', () => {
  const b = buildOpenAIRequestBody(cfg('http://localhost:11434/v1', 'llama'), msgs, 2000, 0, extra);
  assert.equal('response_format' in b, false);
});
console.log(`1..${n}`);
