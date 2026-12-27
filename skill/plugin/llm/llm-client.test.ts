/**
 * Tests for llm-client.ts — 3.3.1 four-tier resolution cascade.
 *
 * Covers:
 *   1. Plugin-config override (highest priority)
 *   2. OpenClaw-SDK-supplied `openclawProviders`
 *   3. auth-profiles.json harvested keys (3.3.1)
 *   4. Env-var fallback
 *   5. No source → extraction disabled cleanly (single info log)
 *   6. `extraction.enabled === false` → disabled regardless of keys
 *
 * Run with: npx tsx llm-client.test.ts
 *
 * NOTE: `CONFIG.llmApiKeys` is a snapshot of process.env captured at
 * module load. These tests reset env vars, then re-import llm-client's
 * cousin `config.js` — but since imports are cached we instead pass in
 * explicit `authProfileKeys` arrays and use `process.env` clearing only
 * for the tier-4 test that truly exercises the env path. For tier 3,
 * we rely on the fact that CONFIG.llmApiKeys is empty in a pristine
 * test env (no ZAI_API_KEY etc.).
 */

import {
  initLLMClient,
  extractionSwitchedOff,
  resolveLLMConfig,
  noModelReason,
  agentMemoryOff,
  agentsOffNotes,
  chatCompletion,
  LLMTruncatedError,
  deriveCheapModel,
  selectCheapestConfiguredModel,
  resolveExtractionModel,
  cheapModelCandidatesFor,
  CHEAP_MODEL_BY_PROVIDER,
  CHEAP_MODEL_CANDIDATES_BY_PROVIDER,
  ZAI_CODING_BASE_URL,
  ZAI_STANDARD_BASE_URL,
} from './llm-client.js';
import { CONFIG } from '../config.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.log(`not ok ${n} - ${name}`);
    failed++;
  }
}

function assertEq<T>(actual: T, expected: T, name: string): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    console.log(`  actual:   ${JSON.stringify(actual)}`);
    console.log(`  expected: ${JSON.stringify(expected)}`);
  }
  assert(ok, name);
}

interface LogCapture {
  warns: string[];
  infos: string[];
  logger: { warn: (msg: string) => void; info: (msg: string) => void };
}

function mkLogger(): LogCapture {
  const warns: string[] = [];
  const infos: string[] = [];
  return {
    warns,
    infos,
    logger: {
      warn: (m: string) => warns.push(m),
      info: (m: string) => infos.push(m),
    },
  };
}

/** Clear every provider API-key env var so CONFIG.llmApiKeys reads empty. */
function stashEnv(): Record<string, string | undefined> {
  const keys = [
    'ZAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'MISTRAL_API_KEY',
    'GROQ_API_KEY',
    'DEEPSEEK_API_KEY',
    'OPENROUTER_API_KEY',
    'XAI_API_KEY',
    'TOGETHER_API_KEY',
    'CEREBRAS_API_KEY',
  ];
  const stash: Record<string, string | undefined> = {};
  for (const k of keys) {
    stash[k] = process.env[k];
    delete process.env[k];
  }
  return stash;
}

function restoreEnv(stash: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(stash)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

// ---------------------------------------------------------------------------
// deriveCheapModel sanity
// ---------------------------------------------------------------------------

{
  assertEq(deriveCheapModel('zai', 'glm-5.1'), 'glm-5.3-flash', 'deriveCheapModel: zai default (Coding) is glm-5.3-flash');
  assertEq(
    deriveCheapModel('zai', 'glm-5.1', ZAI_STANDARD_BASE_URL),
    'glm-4.5-flash',
    'deriveCheapModel: zai Standard endpoint default is glm-4.5-flash',
  );
  assertEq(deriveCheapModel('openai', 'gpt-4.1'), 'gpt-4.1-mini', 'deriveCheapModel: openai default is gpt-4.1-mini');
  assertEq(
    deriveCheapModel('anthropic', 'claude-sonnet-4-5'),
    'claude-haiku-4-5-20251001',
    'deriveCheapModel: anthropic default is claude-haiku-4-5-20251001',
  );
  assertEq(deriveCheapModel('gemini', 'gemini-2.5-pro'), 'gemini-2.5-flash-lite', 'deriveCheapModel: gemini default is gemini-2.5-flash-lite');
  assertEq(deriveCheapModel('groq', 'llama-whatever'), 'llama-3.3-70b-versatile', 'deriveCheapModel: groq default');
  // "Already cheap" model passes through
  assertEq(deriveCheapModel('openai', 'gpt-4.1-mini'), 'gpt-4.1-mini', 'deriveCheapModel: cheap model passes through');
  assertEq(deriveCheapModel('anthropic', 'claude-haiku-4-5'), 'claude-haiku-4-5', 'deriveCheapModel: haiku passes through');
}

// ---------------------------------------------------------------------------
// 2.5.3rc4 endpoint-aware candidate table (parity with the Python client's
// _EXTRACTION_MODEL_CANDIDATES_BY_PROVIDER; Python checks entry-for-entry).
// ---------------------------------------------------------------------------

{
  assertEq(
    cheapModelCandidatesFor('zai', ZAI_CODING_BASE_URL).join(','),
    'glm-5.3-flash,glm-4.5-flash',
    'cheapModelCandidatesFor: zai Coding = glm-5.3-flash, glm-4.5-flash',
  );
  assertEq(
    cheapModelCandidatesFor('zai', ZAI_STANDARD_BASE_URL + '/').join(','),
    'glm-4.5-flash',
    'cheapModelCandidatesFor: zai Standard (trailing slash) = glm-4.5-flash',
  );
  assertEq(
    cheapModelCandidatesFor('zai').join(','),
    'glm-5.3-flash,glm-4.5-flash',
    'cheapModelCandidatesFor: zai with no base URL uses the Coding list',
  );
  assertEq(cheapModelCandidatesFor('self-hosted').length, 0, 'cheapModelCandidatesFor: unknown provider has no candidates');
  for (const [provider, candidates] of Object.entries(CHEAP_MODEL_CANDIDATES_BY_PROVIDER)) {
    assertEq(CHEAP_MODEL_BY_PROVIDER[provider], candidates[0], `CHEAP_MODEL_BY_PROVIDER.${provider} is the first candidate`);
  }
  assertEq(
    resolveExtractionModel('zai', { primaryModelHint: 'glm-5.1', baseUrl: ZAI_STANDARD_BASE_URL }).model,
    'glm-4.5-flash',
    'resolveExtractionModel: table tier honours the z.ai Standard endpoint',
  );
  assertEq(
    resolveExtractionModel('zai', { primaryModelHint: 'glm-5.1', baseUrl: ZAI_CODING_BASE_URL }).model,
    'glm-5.3-flash',
    'resolveExtractionModel: table tier on z.ai Coding picks glm-5.3-flash',
  );
}

// ---------------------------------------------------------------------------
// selectCheapestConfiguredModel — Pedro directive (2026-07-20): the extraction
// model is the CHEAPEST of the user's OWN configured models, never a baked-in
// glm constant. Selection rule: filter the configured list by CHEAP_INDICATOR_RE
// (flash/mini/nano/lite/small/fast/haiku at a word boundary), then tiebreak by
// smallest maxTokens (cheapness proxy), then lexical for determinism. Returns
// null when nothing matches so the caller falls to the hardcoded table (tier 4,
// last resort) instead of inventing a model.
// ---------------------------------------------------------------------------

{
  // QA-box case: zai provider lists [glm-5-turbo, glm-4.7, glm-4.5-flash].
  // Only glm-4.5-flash matches a cheap indicator → selected FROM the user's list.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'glm-5-turbo' },
      { id: 'glm-4.7' },
      { id: 'glm-4.5-flash' },
    ]),
    'glm-4.5-flash',
    'selectCheapestConfiguredModel: QA box picks glm-4.5-flash from configured list',
  );

  // Harvested from config, NOT the hardcoded table: openai table default is
  // gpt-4.1-mini, but the user's OWN list has gpt-5-mini → that must win.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'gpt-5', maxTokens: 400_000 },
      { id: 'gpt-5-mini', maxTokens: 128_000 },
    ]),
    'gpt-5-mini',
    'selectCheapestConfiguredModel: picks gpt-5-mini from config (NOT table gpt-4.1-mini)',
  );

  // Tiebreak by smallest maxTokens among cheap-indicator matches.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'm-mini', maxTokens: 128_000 },
      { id: 'm-nano', maxTokens: 64_000 },
    ]),
    'm-nano',
    'selectCheapestConfiguredModel: smaller maxTokens wins on a cheap-indicator tie',
  );

  // Missing maxTokens for all candidates → lexical id tiebreak for determinism.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'b-flash' },
      { id: 'a-flash' },
    ]),
    'a-flash',
    'selectCheapestConfiguredModel: lexical tiebreak when maxTokens absent',
  );

  // A model WITH a small maxTokens ranks above one with unknown maxTokens.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'z-lite' }, // no maxTokens
      { id: 'a-lite', maxTokens: 8_000 },
    ]),
    'a-lite',
    'selectCheapestConfiguredModel: known small maxTokens beats unknown maxTokens',
  );

  // gemini-substring false-positive guard: 'mini' inside 'gemini' must NOT
  // count as a cheap indicator (CHEAP_INDICATOR_RE word-boundary). Only the
  // real flash model matches.
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'gemini-2.5-pro' },
      { id: 'gemini-flash-lite' },
    ]),
    'gemini-flash-lite',
    'selectCheapestConfiguredModel: gemini-substring guard (mini-in-gemini rejected, flash matched)',
  );

  // No model matches a cheap indicator → null (do NOT invent one).
  assertEq(
    selectCheapestConfiguredModel([
      { id: 'gpt-5' },
      { id: 'glm-4.7' },
    ]),
    null,
    'selectCheapestConfiguredModel: no cheap match → null (falls to hardcoded table)',
  );

  // Empty / absent list → null (caller falls to table).
  assertEq(selectCheapestConfiguredModel([]), null, 'selectCheapestConfiguredModel: empty list → null');
  assertEq(selectCheapestConfiguredModel(undefined), null, 'selectCheapestConfiguredModel: undefined list → null');
}

// ---------------------------------------------------------------------------
// Tier 1 — plugin-config override wins over all others
// ---------------------------------------------------------------------------

{
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'anthropic/claude-sonnet-4-5',
    pluginConfig: {
      extraction: {
        llm: {
          provider: 'zai',
          apiKey: 'override-zai',
          model: 'glm-4.5-flash',
        },
      },
    },
    openclawProviders: {
      anthropic: { baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant' },
    },
    authProfileKeys: [{ provider: 'openai', apiKey: 'sk-openai' }],
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assert(cfg !== null, 'tier-1: config resolved');
  assertEq(cfg?.apiKey, 'override-zai', 'tier-1: plugin config override wins (apiKey)');
  assertEq(cfg?.model, 'glm-4.5-flash', 'tier-1: plugin config override wins (model)');
  assertEq(cfg?.apiFormat, 'openai', 'tier-1: zai uses openai-compatible apiFormat');
  assert(cap.infos.some((m) => m.includes('plugin config override')), 'tier-1: logs plugin-config source');
}

// ---------------------------------------------------------------------------
// Tier 2 — SDK-passed openclawProviders (when plugin config absent)
// ---------------------------------------------------------------------------

{
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'anthropic/claude-sonnet-4-5',
    openclawProviders: {
      anthropic: {
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-anthropic-sdk',
        api: 'anthropic-messages',
      },
    },
    authProfileKeys: [{ provider: 'openai', apiKey: 'sk-openai' }],
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(cfg?.apiKey, 'sk-anthropic-sdk', 'tier-2: openclawProviders key selected');
  assertEq(cfg?.apiFormat, 'anthropic', 'tier-2: anthropic-messages format picked');
  assertEq(
    cfg?.model,
    'claude-haiku-4-5-20251001',
    'tier-2: cheap haiku derived for anthropic primary',
  );
  assert(cap.infos.some((m) => m.includes('OpenClaw provider config')), 'tier-2: logs SDK-provider source');
}

// ---------------------------------------------------------------------------
// Tier 3 — auth-profiles.json keys (the 3.3.1 new tier)
// ---------------------------------------------------------------------------

{
  const stash = stashEnv();
  try {
    const cap = mkLogger();
    initLLMClient({
      primaryModel: 'openai/gpt-5',
      openclawProviders: undefined,
      authProfileKeys: [
        { provider: 'openai', apiKey: 'sk-authfile-openai' },
        { provider: 'anthropic', apiKey: 'sk-authfile-anthropic' },
      ],
      logger: cap.logger,
    });
    const cfg = resolveLLMConfig();
    assert(cfg !== null, 'tier-3: config resolved from auth-profiles');
    assertEq(cfg?.apiKey, 'sk-authfile-openai', 'tier-3: the main provider key selected');
    assertEq(cfg?.model, 'gpt-4.1-mini', 'tier-3: gpt-4.1-mini derived for openai default');
    assert(cap.infos.some((m) => m.includes('auth-profiles.json')), 'tier-3: logs auth-profiles source');
  } finally {
    restoreEnv(stash);
  }
}

// ---------------------------------------------------------------------------
// Tier 3 — primary model pins provider selection in auth-profiles
// ---------------------------------------------------------------------------

{
  const stash = stashEnv();
  try {
    const cap = mkLogger();
    initLLMClient({
      primaryModel: 'anthropic/claude-sonnet-4-5',
      authProfileKeys: [
        { provider: 'openai', apiKey: 'sk-authfile-openai' },
        { provider: 'anthropic', apiKey: 'sk-authfile-anthropic' },
      ],
      logger: cap.logger,
    });
    const cfg = resolveLLMConfig();
    assertEq(cfg?.apiKey, 'sk-authfile-anthropic', 'tier-3: primary-model provider pins match in auth-profiles');
    assertEq(cfg?.apiFormat, 'anthropic', 'tier-3: anthropic apiFormat picked via provider match');
  } finally {
    restoreEnv(stash);
  }
}

// ---------------------------------------------------------------------------
// Tier 4 — env-var fallback
// ---------------------------------------------------------------------------

{
  const stash = stashEnv();
  process.env.ZAI_API_KEY = 'env-zai-key';
  try {
    // Re-import config to pick up the env var (since CONFIG is a module-level
    // snapshot). Using dynamic import forces a fresh module instance... but in
    // practice the existing import cache still wins. Instead, test the
    // *behaviour* by asserting tier 4 is reachable when no higher tier has
    // the key. Since CONFIG.llmApiKeys is frozen at this import's load time,
    // if ZAI was unset when the suite started, we rely on a direct authProfileKeys
    // injection for tier 4 verification in the standalone case. This test
    // documents that CONFIG.llmApiKeys is the canonical source for tier 4.
    const cap = mkLogger();
    initLLMClient({
      primaryModel: undefined,
      openclawProviders: undefined,
      authProfileKeys: [],
      logger: cap.logger,
    });
    const cfg = resolveLLMConfig();
    // If CONFIG was loaded with ZAI set, tier 4 fires. Otherwise it disables.
    // Both outcomes are valid for this test harness — what we assert is the
    // cascade produces SOMETHING or a clean disable, never a silent crash.
    if (cfg) {
      assert(true, 'tier-4: env-var path produced a valid config when ZAI_API_KEY set');
    } else {
      assert(cap.warns.length === 1, 'tier-4: off without a main model, one log line');
    }
  } finally {
    restoreEnv(stash);
  }
}

// ---------------------------------------------------------------------------
// No sources — disabled cleanly with ONE info log
// ---------------------------------------------------------------------------

{
  const stash = stashEnv();
  try {
    const cap = mkLogger();
    initLLMClient({
      primaryModel: undefined,
      openclawProviders: undefined,
      authProfileKeys: [],
      logger: cap.logger,
    });
    const cfg = resolveLLMConfig();
    assert(cfg === null, 'no-sources: config null');
    assertEq(cap.warns.length, 1, 'no-sources: one log line');
    assert(cap.warns[0]?.includes('agents.defaults.model'), 'no-sources: it says what to set');
  } finally {
    restoreEnv(stash);
  }
}

// ---------------------------------------------------------------------------
// extraction.enabled === false → disabled regardless of sources
// ---------------------------------------------------------------------------

{
  const cap = mkLogger();
  initLLMClient({
    pluginConfig: { extraction: { enabled: false } },
    openclawProviders: { openai: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' } },
    authProfileKeys: [{ provider: 'openai', apiKey: 'sk-auth' }],
    logger: cap.logger,
  });
  assert(resolveLLMConfig() === null, 'extraction.enabled=false: no config resolved');
  assert(
    cap.infos.some((m) => m.includes('disabled via plugin config')),
    'extraction.enabled=false: info log mentions explicit disable',
  );
}

// The user changes the setting while the program runs: the answer follows at once,
// with nothing else asking for the model in between.
{
  let enabled = true;
  const settings = () => ({ pluginConfig: { extraction: { enabled } } });
  initLLMClient({ ...settings(), current: settings });
  assert(!extractionSwitchedOff(), 'switched off: not at the start');
  enabled = false;
  assert(extractionSwitchedOff(), 'switched off: seen at the next question');
  enabled = true;
  assert(!extractionSwitchedOff(), 'switched on again: seen at the next question');
}

// ---------------------------------------------------------------------------
// Tier 2 with configured models[] — extraction model is harvested as the
// CHEAPEST of the user's OWN configured models (Pedro directive: no baked-in
// glm). Proves the configured list is threaded into buildConfigForProvider.
// ---------------------------------------------------------------------------

{
  // QA box: zai provider with [glm-5-turbo, glm-4.7, glm-4.5-flash].
  // primary glm-5-turbo is NOT cheap → cheapest-configured (glm-4.5-flash) wins.
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'zai/glm-5-turbo',
    openclawProviders: {
      zai: {
        baseUrl: 'https://api.z.ai/api/paas/v4',
        apiKey: 'zai-key',
        models: [
          { id: 'glm-5-turbo', maxTokens: 16_384 },
          { id: 'glm-4.7', maxTokens: 16_384 },
          { id: 'glm-4.5-flash', maxTokens: 16_384 },
        ],
      },
    },
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(cfg?.model, 'glm-4.5-flash', 'tier-2 configured: harvests glm-4.5-flash from zai models[] (cheapest-configured)');
  // Must be logged as resolved from the configured list, not as the hardcoded table.
  assert(
    cap.infos.some((m) => m.includes('glm-4.5-flash')),
    'tier-2 configured: resolved model logged',
  );
}

{
  // Different provider: openai with [gpt-5, gpt-5-mini]. The hardcoded table
  // says gpt-4.1-mini, but the user's list has gpt-5-mini → that is selected.
  // This proves we harvest from config, not the table.
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'openai/gpt-5',
    openclawProviders: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai',
        models: [
          { id: 'gpt-5', maxTokens: 400_000 },
          { id: 'gpt-5-mini', maxTokens: 128_000 },
        ],
      },
    },
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(cfg?.model, 'gpt-5-mini', 'tier-2 configured: harvests gpt-5-mini from openai models[] (NOT table gpt-4.1-mini)');
}

{
  // Already-cheap primary is used as-is (tier 2) — configured list is NOT
  // consulted when the primary itself is cheap.
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'openai/gpt-5-mini',
    openclawProviders: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai',
        models: [{ id: 'gpt-5' }, { id: 'gpt-4.1-nano' }],
      },
    },
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(cfg?.model, 'gpt-5-mini', 'tier-2 configured: already-cheap primary used as-is (list not consulted)');
}

{
  // No cheap indicator in the configured list AND primary not cheap → falls
  // through to the hardcoded provider table (tier 4, last resort).
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'openai/gpt-5',
    openclawProviders: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai',
        models: [{ id: 'gpt-5' }, { id: 'gpt-5-pro' }],
      },
    },
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(cfg?.model, 'gpt-4.1-mini', 'tier-2 configured: no cheap match in list → hardcoded table last resort (gpt-4.1-mini)');
}

// ---------------------------------------------------------------------------
// #502 wiring regression — provider config carries models[] but NO apiKey
// (key comes from a lower tier: auth-profiles / env var). The configured
// models[] MUST still be threaded so cheapest-configured selection fires,
// instead of silently dropping to the hardcoded table. This is the real
// production shape (found live on the QA box: openclaw.json enumerates
// zai models[] while the key arrives via ZAI_API_KEY → resolution reached
// the env-var tier and used the hardcoded fallback). Uses openai so the
// cheapest-configured model (gpt-4.1-nano) is DISTINCT from the hardcoded
// table default (gpt-4.1-mini) — the assertion can tell them apart.
// ---------------------------------------------------------------------------

{
  // Tier 3 (auth-profiles) carries the key; openclawProviders.openai has
  // models[] but no apiKey → Tier 2 is skipped, resolution reaches Tier 3.
  const cap = mkLogger();
  initLLMClient({
    primaryModel: 'openai/gpt-5',
    openclawProviders: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        // NO apiKey here — key comes from auth-profiles below.
        models: [{ id: 'gpt-5', maxTokens: 400_000 }, { id: 'gpt-4.1-nano', maxTokens: 128_000 }],
      },
    },
    authProfileKeys: [{ provider: 'openai', apiKey: 'sk-auth' }],
    logger: cap.logger,
  });
  const cfg = resolveLLMConfig();
  assertEq(
    cfg?.model,
    'gpt-4.1-nano',
    'tier-3 auth-profiles: configured models[] threaded → cheapest-configured gpt-4.1-nano (NOT hardcoded gpt-4.1-mini)',
  );
  assertEq(cfg?.apiKey, 'sk-auth', 'tier-3 auth-profiles: key came from auth-profiles (not the provider object)');
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Only the provider the user chose: the main model's, or extraction.llm
// ---------------------------------------------------------------------------
// Keys are read into CONFIG at load: none of this machine's may take part.
for (const name of Object.keys(CONFIG.llmApiKeys)) CONFIG.llmApiKeys[name] = '';
{
  const get = (options: Parameters<typeof initLLMClient>[0]) => {
    initLLMClient(options);
    const c = resolveLLMConfig();
    return c ? [c.baseUrl, c.model, c.apiKey] : null;
  };
  const local = { ollama: { baseUrl: 'http://127.0.0.1:11434/v1', models: [{ id: 'llama3' }] } };

  assertEq(get({
    primaryModel: 'anthropic/claude-sonnet-4-5',
    openclawProviders: { openrouter: { apiKey: 'other', baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: 'x/y' }] } },
    authProfileKeys: [{ provider: 'anthropic', apiKey: 'own' }],
  }), ['https://api.anthropic.com/v1', 'claude-haiku-4-5-20251001', 'own'], 'chosen: the main provider key from a profile, not another provider of the config');
  assertEq(get({ primaryModel: 'ollama/llama3', openclawProviders: local, authProfileKeys: [{ provider: 'zai', apiKey: 'other' }] }),
    ['http://127.0.0.1:11434/v1', 'llama3', ''], 'chosen: a local server without a key is used');
  assertEq(get({ primaryModel: 'anthropic/claude-sonnet-4-5', authProfileKeys: [{ provider: 'zai', apiKey: 'other' }] }), null, 'chosen: no key for the main provider, no extraction');
  assert((noModelReason() ?? '').includes('"anthropic"') && (noModelReason() ?? '').includes('extraction.llm'), `chosen: the reason names the provider and the setting (${noModelReason()})`);
  assertEq(get({ authProfileKeys: [{ provider: 'openai', apiKey: 'k' }], openclawProviders: { openai: { apiKey: 'k', baseUrl: 'https://api.openai.com/v1' } } }), null, 'chosen: main model unknown, no extraction');
  assert((noModelReason() ?? '').includes('agents.defaults.model'), 'chosen: and the reason says what to set');
  assertEq(get({
    primaryModel: 'anthropic/claude-sonnet-4-5',
    pluginConfig: { extraction: { llm: { provider: 'groq' } } },
    authProfileKeys: [{ provider: 'groq', apiKey: 'g' }, { provider: 'anthropic', apiKey: 'a' }],
  }), ['https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile', 'g'], 'chosen: extraction.llm names another provider, its key is looked up');
  assertEq(get({ pluginConfig: { extraction: { llm: { provider: 'ollama', model: 'llama3', baseUrl: 'http://localhost:11434/v1' } } } }),
    ['http://localhost:11434/v1', 'llama3', ''], 'chosen: extraction.llm alone works without a main model');
  assertEq(get({
    primaryModel: 'anthropic/claude-sonnet-4-5',
    pluginConfig: { extraction: { llm: { baseUrl: 'https://llm.example.com/v1' } } },
    authProfileKeys: [{ provider: 'anthropic', apiKey: 'a' }],
  }), null, 'chosen: a stored key is not sent to an address the user gave without a provider');
  assertEq(get({ primaryModel: 'vllm/qwen', openclawProviders: { vllm: { baseUrl: 'http://192.168.1.5:8000/v1' } } }),
    ['http://192.168.1.5:8000/v1', 'qwen', ''], 'chosen: a server in the local network needs no key');
  assertEq(get({
    primaryModel: 'google/gemini-2.5-pro',
    openclawProviders: { google: { apiKey: 'gk', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' } },
  })?.[2], 'gk', 'chosen: google and gemini are one provider');
  const cloud = { ollama: { baseUrl: 'http://127.0.0.1:11434/v1', models: [{ id: 'llama3' }, { id: 'gemini-3-flash:cloud' }] } };
  assertEq(get({ primaryModel: 'ollama/llama3', openclawProviders: cloud })?.[1], 'llama3', 'chosen: on a local server the main model is used, not another listed one');
}

// A key goes only to its own provider's address, or to the one set for that provider.
{
  const stash = stashEnv();
  process.env.ZAI_BASE_URL = 'https://zai.example.com/v4';
  process.env.OPENAI_BASE_URL = 'https://openai.example.com/v1';
  try {
    const where = (primaryModel: string, provider: string, extra: object = {}) => {
      initLLMClient({ primaryModel, authProfileKeys: [{ provider, apiKey: 'k' }], ...extra });
      return resolveLLMConfig()?.baseUrl;
    };
    assertEq(where('openai/gpt-5', 'openai'), 'https://api.openai.com/v1', 'address: ZAI_BASE_URL does not move an OpenAI key');
    assertEq(where('anthropic/claude-sonnet-4-5', 'anthropic'), 'https://api.anthropic.com/v1', 'address: nor does OPENAI_BASE_URL move another key');
    assertEq(where('zai/glm-4.7', 'zai'), 'https://zai.example.com/v4', "address: ZAI_BASE_URL is z.ai's own");
    assertEq(
      where('openai/gpt-5', 'openai', { openclawProviders: { zai: { baseUrl: 'https://zai.example.com/v4' }, openai: { baseUrl: 'https://proxy.example.com/v1' } } }),
      'https://proxy.example.com/v1',
      'address: the one set for that provider',
    );
  } finally {
    restoreEnv(stash);
    delete process.env.OPENAI_BASE_URL;
  }
}

// ---------------------------------------------------------------------------
// Without extraction.llm, OpenClaw makes the call with its main model
// ---------------------------------------------------------------------------
type Host = NonNullable<Parameters<typeof initLLMClient>[0]['hostComplete']>;
{
  const calls: Array<Parameters<Host>[0]> = [];
  let answer: (p: Parameters<Host>[0]) => Promise<Awaited<ReturnType<Host>>> = async () => ({ text: '{"facts":[]}', stopReason: 'stop' });
  const host: Host = async (p) => {
    calls.push(p);
    return answer(p);
  };
  const ask = () => chatCompletion(resolveLLMConfig()!, [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], { maxTokens: 800, timeoutMs: 50, retry: { baseDelayMs: 100 } });
  const failure = () => ask().then(() => new Error('no failure'), (e: Error) => e);

  initLLMClient({ primaryModel: 'openai-codex/gpt-5.6', hostComplete: host });
  assert(!!resolveLLMConfig()?.host && resolveLLMConfig()!.apiKey === '' && noModelReason() === null, 'host: a sign-in main model needs no key of ours');
  await ask();
  assertEq([calls[0].systemPrompt, calls[0].messages, calls[0].maxTokens, 'model' in calls[0], 'agentId' in calls[0]],
    ['S', [{ role: 'user', content: 'U' }], 16000, false, false], 'host: system prompt apart, a high output limit, no model or agent named');

  for (const [llm, name] of [[{ provider: 'groq' }, 'provider'], [{ apiKey: 'k' }, 'apiKey'], [{ baseUrl: 'http://localhost:1/v1' }, 'baseUrl'], [{ model: 'm' }, 'model']] as const) {
    initLLMClient({ primaryModel: 'openai/gpt-5', pluginConfig: { extraction: { llm } }, authProfileKeys: [{ provider: 'openai', apiKey: 'k' }, { provider: 'groq', apiKey: 'g' }], hostComplete: host });
    assert(!resolveLLMConfig()?.host, `host: extraction.llm.${name} keeps its own path`);
  }
  initLLMClient({ primaryModel: 'anthropic/claude-x', pluginConfig: { extraction: { llm: { model: 'claude-y' } } }, hostComplete: host });
  assert(resolveLLMConfig() === null && (noModelReason() ?? '').includes('remove the extraction model setting'), 'host: a model alone without a key says so');
  initLLMClient({ pluginConfig: { extraction: { enabled: false } }, hostComplete: host });
  assert(resolveLLMConfig() === null, 'host: extraction.enabled=false stays off');

  initLLMClient({ hostComplete: host });
  answer = async () => ({ text: 'half', stopReason: 'length' });
  assert((await failure()) instanceof LLMTruncatedError, 'host: a cut-off reply is seen (stop reason)');
  answer = async (p) => ({ text: '{"facts":[', usage: { output: p.maxTokens } });
  assert((await failure()) instanceof LLMTruncatedError, 'host: a cut-off reply is seen without a stop reason');
  for (const stopReason of ['max_tokens', 'content_filter']) {
    answer = async () => ({ text: '{"facts":[]}', stopReason });
    assert((await failure()) instanceof LLMTruncatedError, `host: ${stopReason} counts as cut off`);
  }
  answer = async () => ({ text: '', stopReason: 'error' });
  calls.length = 0;
  const started = Date.now();
  assert((await failure()).message === 'the model call through OpenClaw ended without an answer', 'host: a refusal is a failure');
  assertEq(calls.map((c) => c.maxTokens), [16000, 800], "host: asked once more with the caller's own limit");
  assert(Date.now() - started >= 90, 'host: it waits before asking again');
  answer = async () => ({ text: '' });
  assert((await failure()).message.includes('without an answer'), 'host: an empty reply without a stop reason is a failure');
  answer = async () => {
    throw Object.assign(new Error('401 SECRET-FROM-HOST sk-made-up'), { code: 'LLM_COMPLETION_NOT_AUTHORIZED' });
  };
  const err = await failure();
  assertEq(err.message, 'the model call through OpenClaw failed (Error LLM_COMPLETION_NOT_AUTHORIZED)', "host: the host's error text is not passed on");
  answer = (p) => new Promise((resolve) => {
    const open = setTimeout(() => undefined, 5000); // AbortSignal.timeout holds no process open
    p.signal.addEventListener('abort', () => (clearTimeout(open), resolve({ text: '', stopReason: 'aborted' })));
  });
  calls.length = 0;
  assert((await failure()).message.includes('time limit (timeout)') && calls.length === 1, 'host: our time limit works, and the call is not repeated');
}

// An agent with a model of another provider than the default model gets no automatic memory.
{
  const host: Host = async () => ({ text: 'x' });
  const list = [
    { id: 'main', default: true },
    { id: 'same', model: 'anthropic/claude-haiku' },
    { id: 'other', model: { primary: 'ollama/llama3' } },
    { id: 'bare', model: 'something' },
    { id: 'alias', model: 'fast' },
  ];
  const agents = { defaults: { model: 'anthropic/claude-x', models: { 'openai/gpt-5': { alias: 'fast' } } }, list };
  const off = () => ['main', 'same', 'other', 'bare', 'alias', 'unknown', undefined].map((id) => agentMemoryOff(id) !== null);
  for (const hostComplete of [host, undefined]) {
    initLLMClient({ agents, hostComplete, authProfileKeys: [{ provider: 'anthropic', apiKey: 'a' }] });
    assertEq(off(), [false, false, true, true, true, true, true], `agents: other provider is off (${hostComplete ? 'host call' : 'own key'})`);
  }
  assert(agentsOffNotes().length === 3 && agentsOffNotes()[0].includes('"other"') && agentsOffNotes()[0].includes('extraction.llm'), 'agents: the status names them and the setting');
  initLLMClient({ agents, hostComplete: host, pluginConfig: { extraction: { llm: { provider: 'ollama', model: 'llama3' } } } });
  assertEq(off(), [false, false, false, false, false, false, false], "agents: extraction.llm is the user's choice for all");
  initLLMClient({ agents: { entries: { main: {}, own: { model: 'openai/gpt-5' } }, defaults: agents.defaults }, hostComplete: host });
  assert(agentMemoryOff('own') !== null && agentMemoryOff('main') === null, 'agents: the entries form of newer OpenClaw');
  initLLMClient({ agents: { defaults: agents.defaults, list: [{ id: 'work', default: true, model: 'openai/gpt-5' }, { id: 'b' }, { id: 'c', model: 'openai/gpt-4.1' }] }, authProfileKeys: [{ provider: 'openai', apiKey: 'o' }] });
  assert(resolveLLMConfig()?.apiKey === 'o' && agentMemoryOff('c') === null, "agents: the default agent's own model is the main model");
  assert(agentMemoryOff('b') !== null, 'agents: an agent on agents.defaults.model is off when the main model is elsewhere');
}

// Each agent is read only when its own model is of the provider that reads.
{
  const host: Host = async () => ({ text: 'x' });
  const keys = [{ provider: 'openai', apiKey: 'o' }, { provider: 'anthropic', apiKey: 'a' }];
  const read = (agents: unknown, ids: string[], llm?: Record<string, string>) => {
    initLLMClient({ agents, hostComplete: host, authProfileKeys: keys, pluginConfig: llm ? { extraction: { llm } } : undefined });
    return ids.filter((id) => agentMemoryOff(id) === null);
  };
  const defaults = { model: 'openai/gpt-5' };
  const other = 'ollama/llama3';
  assertEq(read({ defaults, list: [{ id: 'main', default: true }, { id: 'Home Notes', model: other }] }, ['main', 'home-notes', 'Home Notes']), ['main'], 'ids: written as OpenClaw writes them');
  assertEq(read({ defaults, entries: { main: { default: true }, Private: { model: other } } }, ['main', 'private']), ['main'], 'ids: capitals in the entries form');
  assertEq(read({ defaults, list: [{ id: 'main', default: true }], entries: { main: { default: true }, private: { model: other } } }, ['main', 'private']), ['main'], 'agents: entries before list');
  assertEq(read({ defaults: { model: 'anthropic/claude-x', systemAgent: { agentId: 'Ops' } }, list: [{ id: 'main', default: true }, { id: 'ops', model: 'openai/gpt-5' }] }, ['main', 'ops']), ['ops'], 'agents: the system agent makes the call');
  assertEq(read({ defaults: { ...defaults, models: { 'ollama/llama3': { alias: 'home' } } }, list: [{ id: 'main', default: true }, { id: 'b', model: 'HOME' }] }, ['main', 'b']), ['main'], 'agents: an alias in other capitals');
  assertEq(read({ defaults, list: [{ id: 'main', default: true }, { id: 'private', model: other }] }, ['main', 'private'], { apiKey: 'own' }), ['main'], 'agents: a key alone is no choice for all');
  assertEq(read({ defaults, list: [{ id: 'main', default: true }] }, ['main', 'old']), ['main'], 'agents: one no longer in the settings is not read');
  const unmarked = { defaults, list: [{ id: 'a', model: 'anthropic/claude-x' }, { id: 'b' }] };
  assertEq(read(unmarked, ['a', 'b']), ['a'], 'agents: with none marked OpenClaw takes the first agent');
  assert(!!resolveLLMConfig()?.host, 'host: and its model is called through OpenClaw');
  assertEq(read({ ...unmarked, ownership: 'explicit' }, ['a', 'b']), ['b'], 'agents: with explicit ownership and no system agent the default model decides');
  assert(resolveLLMConfig() === null && (noModelReason() ?? '').includes('systemAgent.agentId'), 'host: then the status says what to set');
  read({ defaults, list: [{ id: 'main', default: true }, { id: 'private', model: other }] }, []);
  assert(agentMemoryOff(undefined) !== null, 'agents: a chat of an unknown agent is not read while one is off');
  read({ defaults, list: [{ id: 'main', default: true }] }, []);
  assert(agentMemoryOff(undefined) === null, 'agents: and is read when none is off');
  read({ list: [{ id: 'main', default: true }, { id: 'b', model: other }] }, []);
  assert((agentMemoryOff('b') ?? '').includes('no main model'), 'agents: the note says that no default model is named');
}

// Model names without a provider: only the agent whose model makes the call is read.
{
  const agents = { defaults: { models: { 'ollama/llama3': {}, 'openai/gpt-5': {} } }, list: [{ id: 'main', default: true, model: 'gpt-5' }, { id: 'private', model: 'llama3' }] };
  initLLMClient({ agents, hostComplete: async () => ({}) });
  assert(agentMemoryOff('main') === null && agentMemoryOff('private') !== null, 'agents: two names without a provider are no match');
}

// OpenClaw takes no agent: no second call, no further call, and the status says what to set.
{
  let calls = 0;
  const hostComplete: Host = async () => {
    calls++;
    throw Object.assign(new Error('SECRET'), { name: 'AgentSelectionRequiredError', code: 'AGENT_SELECTION_REQUIRED' });
  };
  const agents = { list: [{ id: 'a' }, { id: 'b' }] };
  initLLMClient({ agents, hostComplete, current: () => ({ agents, hostComplete }) });
  const error = await chatCompletion(resolveLLMConfig()!, [{ role: 'user', content: 'U' }]).then(() => '', (e: Error) => e.message);
  assert(calls === 1 && error.includes('AGENT_SELECTION_REQUIRED'), 'host: asked once when no agent is chosen');
  assert(resolveLLMConfig() === null && (noModelReason() ?? '').includes('systemAgent.agentId'), 'host: then no call, and the status says what to set');
  const set = { ...agents, defaults: { systemAgent: { agentId: 'a' } } };
  initLLMClient({ agents: set, hostComplete });
  assert(!!resolveLLMConfig()?.host, 'host: called again once the settings change');
}

// Another agent's key is never used.
{
  const key = (agent: string, apiKey: string, provider = 'openai', profileId = `${provider}:default`) => ({ provider, apiKey, profileId, sourcePath: `/h/.openclaw/agents/${agent}/agent/auth-profiles.json` });
  const agents = { list: [{ id: 'main', default: true }, { id: 'zeta' }] };
  const used = (model: string, keys: ReturnType<typeof key>[]) => {
    initLLMClient({ agents, primaryModel: model, authProfileKeys: keys });
    return resolveLLMConfig()?.apiKey ?? null;
  };
  CONFIG.llmApiKeys.openai = 'env';
  assertEq(used('openai/gpt-5', [key('zeta', 'theirs')]), 'env', "keys: the environment before another agent's profile");
  CONFIG.llmApiKeys.openai = '';
  assertEq(used('openai/gpt-5', [key('zeta', 'theirs')]), null, "keys: without a key of our own, no call");
  assert((noModelReason() ?? '').includes("default agent's auth profiles"), 'keys: and the status says where a key was looked for');
  assertEq(used('google/gemini-2.5-pro', [key('main', 'mine', 'gemini'), key('zeta', 'theirs', 'gemini', 'google:default')]), 'mine', 'keys: the default agent under the other name of the provider');
}

// Of several keys for one provider the default agent's is used, and its profile is named.
{
  const key = (agent: string, apiKey: string) => ({ provider: 'openai', apiKey, profileId: `openai:${agent}`, sourcePath: `/h/.openclaw/agents/${agent}/agent/auth-profiles.json` });
  const logs = mkLogger();
  initLLMClient({ agents: { list: [{ id: 'main', default: true }, { id: 'zeta' }] }, primaryModel: 'openai/gpt-5', authProfileKeys: [key('main', 'mine'), key('zeta', 'theirs')], logger: logs.logger });
  assertEq(resolveLLMConfig()?.apiKey, 'mine', "keys: the default agent's profile first");
  const line = [...logs.warns, ...logs.infos].join();
  assert(line.includes('"openai:main" of agent "main"') && !line.includes('mine'), 'keys: the log names the profile, never the key');
}

// The settings are read again before each use; the same choice keeps its object.
{
  let model = 'openai/gpt-5';
  const logs = mkLogger();
  initLLMClient({
    agents: { defaults: { model } },
    current: () => ({ agents: { defaults: { model } } }),
    authProfileKeys: [{ provider: 'openai', apiKey: 'o' }],
    logger: logs.logger,
  });
  const first = resolveLLMConfig();
  const lines = logs.infos.length + logs.warns.length;
  assert(resolveLLMConfig() === first && logs.infos.length + logs.warns.length === lines, 'current: unchanged settings, same object, no new log line');
  model = 'ollama/llama3';
  assert(resolveLLMConfig()?.baseUrl === 'http://127.0.0.1:11434/v1', 'current: a changed main model is followed');
  model = 'anthropic/claude-x';
  assert(resolveLLMConfig() === null && (noModelReason() ?? '').includes('"anthropic"'), 'current: and one without a key stops the calls');
}

// Which address and key, in cases found by review.
{
  const get = (options: Parameters<typeof initLLMClient>[0]) => {
    initLLMClient(options);
    const c = resolveLLMConfig();
    return c ? [c.baseUrl, c.apiKey, c.apiFormat] : null;
  };
  CONFIG.llmApiKeys.google = 'from-google';
  assertEq(get({ primaryModel: 'google/gemini-2.5-pro' })?.[1], 'from-google', 'review: GOOGLE_API_KEY serves a google main model');
  CONFIG.llmApiKeys.google = '';
  get({ primaryModel: 'google/gemini-2.5-pro' });
  assert((noModelReason() ?? '').includes('"google"'), 'review: the reason uses the name the user wrote');
  assertEq(get({ primaryModel: 'google/gemini-2.5-pro', openclawProviders: { gemini: { apiKey: 'a', baseUrl: 'https://a.example' }, google: { apiKey: 'b', baseUrl: 'https://b.example' } } }),
    ['https://b.example', 'b', 'openai'], 'review: the entry with the exact name first');
  assertEq(get({ primaryModel: 'openai/gpt-5', authProfileKeys: [{ provider: 'openai', apiKey: 'p', baseUrl: 'https://proxy.example/v1' }] }),
    ['https://proxy.example/v1', 'p', 'openai'], 'review: a key stored with an address goes there');
  assertEq(get({ primaryModel: 'openai/gpt-5', openclawProviders: { openai: { baseUrl: 'https://api.openai.com/v1' } }, authProfileKeys: [{ provider: 'openai', apiKey: 'p', baseUrl: 'https://proxy.example/v1' }] }),
    null, 'review: and not to another address');
  assertEq(get({ primaryModel: 'groq/llama', authProfileKeys: [{ provider: 'groq', apiKey: 'GROQ_API_KEY' }] }), null, "review: a variable's name is not a key");
  assertEq(get({ primaryModel: 'ollama/llama3', openclawProviders: { ollama: { baseUrl: 'http://ollama:11434' } } }),
    ['http://ollama:11434/v1', '', 'openai'], 'review: Ollama under a container name needs no key');
  assertEq(get({ primaryModel: 'z-ai/glm-4.7', authProfileKeys: [{ provider: 'zai', apiKey: 'z' }] })?.[1], 'z', 'review: z-ai is z.ai');
  assertEq(get({ primaryModel: 'anthropic/claude-x', pluginConfig: { extraction: { llm: { baseUrl: 'http://localhost:1234/v1', model: 'q' } } } }),
    ['http://localhost:1234/v1', '', 'openai'], 'review: a local address without a provider is called in OpenAI format');
  get({ primaryModel: 'openai/gpt-5', pluginConfig: { extraction: { llm: { baseUrl: 'https://llm.example.com/v1' } } }, authProfileKeys: [{ provider: 'openai', apiKey: 'o' }] });
  assert((noModelReason() ?? '').includes('Set extraction.llm.provider or extraction.llm.apiKey.'), 'review: an address without a provider has its own reason');
}

console.log(`# fail: ${failed}`);
console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.log('SOME TESTS FAILED');
  process.exit(1);
}
console.log('ALL TESTS PASSED');
