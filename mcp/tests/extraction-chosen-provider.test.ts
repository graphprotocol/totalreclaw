/** The chat text goes only to the provider of OpenClaw's main model, or the one the user set. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initLLMClient, resolveLLMConfig, noModelReason } from '../src/extraction/llm-client';
import { readOpenClawModelSettings } from '../src/extraction/openclaw-config';

const logger = { info: () => {}, warn: () => {} };

function settings(config: unknown, env: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-openclaw-'));
  fs.mkdirSync(path.join(home, '.openclaw'));
  if (config !== undefined) fs.writeFileSync(path.join(home, '.openclaw', 'openclaw.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return readOpenClawModelSettings(env, home);
}

function chosen(config: unknown, keys: Array<{ provider: string; apiKey: string }> = [], env?: NodeJS.ProcessEnv) {
  initLLMClient({ ...settings(config, env), authProfileKeys: keys, logger });
  const c = resolveLLMConfig();
  return c ? [c.baseUrl, c.model, c.apiKey] : null;
}

const main = (model: unknown, extra: object = {}) => ({ agents: { defaults: { model } }, ...extra });

describe('which provider gets the chat text', () => {
  it('uses the main provider, not another one with a key', () => {
    const config = main({ primary: 'anthropic/claude-sonnet-4-5' }, {
      models: { providers: { openrouter: { apiKey: 'other', baseUrl: 'https://openrouter.ai/api/v1' } } },
    });
    expect(chosen(config, [{ provider: 'anthropic', apiKey: 'own' }])).toEqual(['https://api.anthropic.com/v1', expect.stringContaining('haiku'), 'own']);
  });

  it('uses a local server without a key, not a key of another provider', () => {
    const config = main('ollama/llama3', { models: { providers: { ollama: { baseUrl: 'http://127.0.0.1:11434', api: 'ollama' } } } });
    expect(chosen(config, [{ provider: 'zai', apiKey: 'other' }])).toEqual(['http://127.0.0.1:11434/v1', 'llama3', '']);
  });

  it('is off without a key for the main provider, and says what to set', () => {
    expect(chosen(main('anthropic/claude-sonnet-4-5'), [{ provider: 'zai', apiKey: 'other' }])).toBeNull();
    expect(noModelReason()).toContain('"anthropic"');
    expect(noModelReason()).toContain('extraction.llm');
  });

  it('is off when the main model is not known', () => {
    expect(chosen({}, [{ provider: 'openai', apiKey: 'k' }])).toBeNull();
    expect(noModelReason()).toContain('agents.defaults.model');
  });

  it.each([['no file', undefined], ['not JSON', '{ broken']])('is off when openclaw.json cannot be read: %s', (_name, config) => {
    expect(chosen(config, [{ provider: 'openai', apiKey: 'k' }])).toBeNull();
    expect(noModelReason()).toContain('openclaw.json could not be read');
  });

  it('follows the setting of the plugin, with a key from openclaw.json env', () => {
    const config = main('anthropic/claude-sonnet-4-5', {
      env: { GROQ_API_KEY: 'from-config' },
      plugins: { entries: { totalreclaw: { config: { extraction: { llm: { provider: 'groq' } } } } } },
    });
    expect(chosen(config)).toEqual(['https://api.groq.com/openai/v1', expect.any(String), 'from-config']);
  });

  it('fills "${NAME}" and resolves an alias of the main model', () => {
    const config = {
      agents: { defaults: { model: 'work', models: { 'vllm/qwen': { alias: 'work' } } } },
      models: { providers: { vllm: { baseUrl: 'https://llm.example.com/v1', apiKey: '${VLLM_KEY}' } } },
    };
    expect(chosen(config, [], { VLLM_KEY: 'v' })).toEqual(['https://llm.example.com/v1', 'qwen', 'v']);
  });

  it("never sends a key to another provider's address", () => {
    process.env.ZAI_BASE_URL = 'https://zai.example.com/v4';
    try {
      expect(chosen(main('openai/gpt-5'), [{ provider: 'openai', apiKey: 'k' }])?.[0]).toBe('https://api.openai.com/v1');
    } finally {
      delete process.env.ZAI_BASE_URL;
    }
  });
});
