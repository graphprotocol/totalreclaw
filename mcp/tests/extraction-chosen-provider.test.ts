/** The chat text goes only to the provider of OpenClaw's main model, or the one the user set. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initLLMClient, resolveLLMConfig, noModelReason, agentMemoryOff, agentsOffNotes } from '../src/extraction/llm-client';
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

  it('does not read an agent whose model is of another provider', () => {
    const config = { agents: { defaults: { model: 'openai/gpt-5' }, list: [{ id: 'main', default: true }, { id: 'private', model: 'ollama/llama3' }, { id: 'mini', model: 'openai/gpt-4.1-mini' }] } };
    chosen(config, [{ provider: 'openai', apiKey: 'k' }]);
    expect(['main', 'private', 'mini'].map((id) => agentMemoryOff(id) !== null)).toEqual([false, true, false]);
    expect(agentsOffNotes()).toEqual([expect.stringContaining('"private"')]);
    chosen({ ...config, plugins: { entries: { totalreclaw: { config: { extraction: { llm: { provider: 'openai' } } } } } } }, [{ provider: 'openai', apiKey: 'k' }]);
    expect(agentMemoryOff('private')).toBeNull();
  });

  it('reads openclaw.json with comments and trailing commas', () => {
    const config = '{ // mine\n  agents: { defaults: { model: "openai/gpt-5", }, }, }';
    expect(chosen(config, [{ provider: 'openai', apiKey: 'k' }])?.[0]).toBe('https://api.openai.com/v1');
  });

  it.each([
    ['address in extraction.llm', { plugins: { entries: { totalreclaw: { config: { extraction: { llm: { provider: 'openai', baseUrl: '${COMPANY_PROXY}' } } } } } } }],
    ['provider name in extraction.llm', { plugins: { entries: { totalreclaw: { config: { extraction: { llm: { provider: '${COMPANY_PROXY}' } } } } } } }],
    ['address of the provider', { models: { providers: { openai: { baseUrl: '${COMPANY_PROXY}' } } } }],
  ])('guesses nothing for a variable it does not have: %s', (_name, extra) => {
    expect(chosen(main('openai/gpt-5', extra), [{ provider: 'openai', apiKey: 'k' }])).toBeNull();
    expect(noModelReason()).toContain('COMPANY_PROXY');
  });

  it("takes the default agent's profile, else the last by name", () => {
    const key = (agent: string, apiKey: string) => ({ provider: 'openai', apiKey, sourcePath: `/h/.openclaw/agents/${agent}/agent/auth-profiles.json` });
    const keys = [key('main', 'mine'), key('zeta', 'theirs')];
    expect(chosen(main('openai/gpt-5'), keys)?.[2]).toBe('mine');
    expect(chosen(main('openai/gpt-5'), [key('a', 'first'), key('zeta', 'last')])?.[2]).toBe('last');
  });

  it.each([
    ['at the top', { $include: './other.json5' }],
    ['in agents', { agents: { $include: './agents.json5' } }],
    ['in plugins', { plugins: { entries: { $include: './p.json5' } } }],
  ])('is off when the settings use $include %s', (_name, extra) => {
    expect(chosen({ ...main('openai/gpt-5'), ...extra }, [{ provider: 'openai', apiKey: 'k' }])).toBeNull();
    expect(noModelReason()).toContain('$include');
  });

  it('reads an agent only when its own model is of the provider that reads', () => {
    const config = {
      agents: { defaults: { model: 'ollama/llama3' }, list: [{ id: 'Main', default: true, model: 'openai/gpt-5' }, { id: 'private' }] },
    };
    chosen(config, [{ provider: 'openai', apiKey: 'k' }]);
    expect(['main', 'private', 'old'].map((id) => agentMemoryOff(id) !== null)).toEqual([false, true, true]);
  });

  it('keeps a key stored with an address at that address', () => {
    expect(chosen(main('openai/gpt-5'), [{ provider: 'openai', apiKey: 'p', baseUrl: 'https://proxy.example/v1' } as { provider: string; apiKey: string }])?.[0]).toBe('https://proxy.example/v1');
  });

  it('has its own reason for an address without a provider', () => {
    const config = main('openai/gpt-5', { plugins: { entries: { totalreclaw: { config: { extraction: { llm: { baseUrl: 'https://llm.example.com/v1' } } } } } } });
    expect(chosen(config, [{ provider: 'openai', apiKey: 'k' }])).toBeNull();
    expect(noModelReason()).toContain('Set extraction.llm.provider or extraction.llm.apiKey.');
  });
});
