/**
 * TotalReclaw Plugin - LLM Client
 *
 * Auto-detects the user's LLM provider from OpenClaw's config and derives a
 * cheap extraction model. Supports OpenAI-compatible APIs and Anthropic's
 * Messages API. No external dependencies -- uses native fetch().
 *
 * Embedding generation has been moved to embedding.ts (local ONNX model via
 * @huggingface/transformers). No API key needed for embeddings.
 */

import { llmErrorLabel } from './llm-error-label.js';

import { CONFIG } from '../config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatCompletionResponse {
  choices: Array<{
    message: {
      content: string | null;
    };
    finish_reason?: string | null;
  }>;
}

/** Anthropic Messages API response shape. */
interface AnthropicMessagesResponse {
  content: Array<{
    type: string;
    text?: string;
  }>;
  stop_reason?: string | null;
}

export interface LLMClientConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  apiFormat: 'openai' | 'anthropic';
  /**
   * The user's primary model, set when `model` was picked from the configured
   * list or the table. Extraction changes to it after a timeout or a 5xx (#929).
   */
  fallbackModel?: string;
  /** Until when calls go to `fallbackModel` after an outage (ms since epoch). */
  switchedUntil?: number;
}

/** How long a model that is not answering is left alone (#929). */
const SWITCH_MS = 30 * 60 * 1000;

/** Shape of an OpenClaw model provider config entry. */
interface OpenClawProviderConfig {
  baseUrl: string;
  apiKey?: string;
  api?: string;
  models?: Array<{ id: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// Provider mappings
// ---------------------------------------------------------------------------

/** Maps provider name to CONFIG.llmApiKeys property names to check (in order). */
const PROVIDER_KEY_NAMES: Record<string, string[]> = {
  zai:        ['zai'],
  anthropic:  ['anthropic'],
  openai:     ['openai'],
  gemini:     ['gemini'],
  google:     ['gemini', 'google'],
  mistral:    ['mistral'],
  groq:       ['groq'],
  deepseek:   ['deepseek'],
  openrouter: ['openrouter'],
  xai:        ['xai'],
  together:   ['together'],
  cerebras:   ['cerebras'],
};

/**
 * zai has TWO public endpoints. The CODING endpoint is what GLM Coding Plan
 * subscription keys are provisioned against; the STANDARD (PAYG) endpoint
 * serves pay-as-you-go balances. A coding-plan key that hits the STANDARD
 * endpoint returns HTTP 429 with body `"Insufficient balance or no resource
 * package. Please recharge."` — misleading because the subscription is in
 * good standing. Vice-versa for PAYG keys that accidentally hit CODING.
 *
 * 3.3.1-rc.3: exported so the rc.3 auto-fallback (see `chatCompletion`)
 * can flip between them when the upstream error signature matches.
 */
export const ZAI_CODING_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';
export const ZAI_STANDARD_BASE_URL = 'https://api.z.ai/api/paas/v4';

/**
 * Resolve the zai base URL.
 *
 * Precedence:
 *   1. `ZAI_BASE_URL` env var (explicit operator override — read by
 *      `CONFIG.zaiBaseUrl` via a getter so tests can mutate the env
 *      between calls)
 *   2. Default: coding endpoint (coding-plan-biased; the rc.3 auto-fallback
 *      hops to the standard endpoint on an "Insufficient balance" 429).
 *
 * Documented in plugin SKILL.md — Coding-Plan users can leave it unset (or
 * set it explicitly to `https://api.z.ai/api/coding/paas/v4`). PAYG users
 * MUST set it to `https://api.z.ai/api/paas/v4` to avoid the auto-fallback
 * tax on every first call.
 *
 * Scanner-isolation note: the env read lives in `config.ts` (which has no
 * network triggers). This module has network calls, so it cannot touch
 * env vars directly — both rules 1 (env-harvesting) and 2 (potential-
 * exfiltration) in check-scanner.mjs would fire.
 */
export function getZaiBaseUrl(): string {
  return CONFIG.zaiBaseUrl;
}

const PROVIDER_BASE_URLS: Record<string, string> = {
  // zai: resolved lazily at each init/call so `ZAI_BASE_URL` env changes
  // propagate without a module re-import. See `getZaiBaseUrl()`.
  zai:        getZaiBaseUrl(),
  anthropic:  'https://api.anthropic.com/v1',
  openai:     'https://api.openai.com/v1',
  gemini:     'https://generativelanguage.googleapis.com/v1beta/openai',
  google:     'https://generativelanguage.googleapis.com/v1beta/openai',
  mistral:    'https://api.mistral.ai/v1',
  groq:       'https://api.groq.com/openai/v1',
  deepseek:   'https://api.deepseek.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  xai:        'https://api.x.ai/v1',
  together:   'https://api.together.xyz/v1',
  cerebras:   'https://api.cerebras.ai/v1',
};

// ---------------------------------------------------------------------------
// Cheap model derivation
// ---------------------------------------------------------------------------

const CHEAP_INDICATORS = ['flash', 'mini', 'nano', 'haiku', 'small', 'lite', 'fast'];

/**
 * Regex that tests whether a model id genuinely mentions a "cheap" tier.
 * Uses word-boundary + `-` separators so we do NOT match substrings like
 * "mini" inside "gemini" (real bug caught in 3.3.1 tests — deriveCheapModel
 * was passing gemini-2.5-pro through unchanged because `.includes('mini')`
 * matched the letters inside "gemini"). The canonical cheap-tier naming
 * conventions put the indicator at a hyphen boundary or end of string:
 *   gpt-4.1-mini, claude-haiku-4-5, gemini-2.5-flash-lite, glm-4.5-flash, o4-mini
 */
const CHEAP_INDICATOR_RE = new RegExp(
  `(?:^|[-_/.])(?:${CHEAP_INDICATORS.join('|')})(?:[-_/.]|$)`,
  'i',
);

/**
 * LAST-RESORT cheap extraction model candidates per provider, in order.
 *
 * Pedro directive (2026-07-20, internal#502 follow-up): this table is NOT the
 * production default. The extraction model must be the cheapest of the USER'S
 * OWN configured models (`models.providers.<provider>.models[]`), resolved by
 * `selectCheapestConfiguredModel` — never a baked-in glm/claude/gpt constant.
 * This table is only consulted when no configured model list is available
 * (the harvested auth-profiles key path, the legacy env-var path, or a
 * provider whose `models[]` contains NO cheap-indicator match) — i.e. a
 * best-effort fallback so extraction still has a model id to send. Exported
 * so callers that resolve a provider WITHOUT a model list can still pick one.
 *
 * Must match the Python client's
 * `python/src/totalreclaw/agent/llm_client.py::_EXTRACTION_MODEL_CANDIDATES_BY_PROVIDER`
 * entry-for-entry (python/tests/test_extraction_model_defaults.py parses this
 * file to check), so one z.ai user gets the same extraction model on OpenClaw
 * and Hermes. The Python client walks the list at runtime when a candidate is
 * unusable; this plugin uses the first entry.
 *
 * 2.5.3rc4 refresh (shared with the Python client):
 *   - zai: glm-5.3-flash (included in the Coding plan, better extractor in the
 *     internal benchmark) before glm-4.5-flash. Standard (PAYG) endpoint: see
 *     `ZAI_STANDARD_CHEAP_MODEL_CANDIDATES`.
 *   - gemini/google: gemini-2.5-flash-lite (`gemini-flash-lite` is not a
 *     Gemini model id), then the `gemini-flash-lite-latest` alias.
 *   - openrouter: OpenRouter's slug `anthropic/claude-haiku-4.5`, then the
 *     dated Anthropic id.
 */
export const CHEAP_MODEL_CANDIDATES_BY_PROVIDER: Record<string, readonly string[]> = {
  zai: ['glm-5.3-flash', 'glm-4.5-flash'],
  anthropic: ['claude-haiku-4-5-20251001'],
  openai: ['gpt-4.1-mini'],
  gemini: ['gemini-2.5-flash-lite', 'gemini-flash-lite-latest'],
  google: ['gemini-2.5-flash-lite', 'gemini-flash-lite-latest'],
  mistral: ['mistral-small-latest'],
  groq: ['llama-3.3-70b-versatile'],
  deepseek: ['deepseek-chat'],
  openrouter: ['anthropic/claude-haiku-4.5', 'anthropic/claude-haiku-4-5-20251001'],
  xai: ['grok-2'],
  together: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
  cerebras: ['llama3.3-70b'],
};

/**
 * z.ai Standard (PAYG) endpoint candidates. Measured 2026-10-29: glm-5.3-flash
 * is paid there (429 / code 1113 "Insufficient balance" without a balance);
 * glm-4.5-flash is free.
 */
export const ZAI_STANDARD_CHEAP_MODEL_CANDIDATES: readonly string[] = ['glm-4.5-flash'];

/**
 * Candidates for `provider` on `baseUrl` (empty when there is no default).
 * Only z.ai is endpoint-dependent; an unknown base URL gets the provider's
 * default list (Coding, for z.ai).
 */
export function cheapModelCandidatesFor(provider: string, baseUrl?: string): readonly string[] {
  if (provider === 'zai' && (baseUrl ?? '').replace(/\/+$/, '') === ZAI_STANDARD_BASE_URL) {
    return ZAI_STANDARD_CHEAP_MODEL_CANDIDATES;
  }
  return CHEAP_MODEL_CANDIDATES_BY_PROVIDER[provider] ?? [];
}

/** First candidate per provider (default endpoint). */
export const CHEAP_MODEL_BY_PROVIDER: Record<string, string> = Object.fromEntries(
  Object.entries(CHEAP_MODEL_CANDIDATES_BY_PROVIDER).map(([provider, candidates]) => [provider, candidates[0]]),
);

/**
 * Derive a cheap/fast model suitable for fact extraction, given the user's
 * provider and primary (potentially expensive) model.
 *
 * LEGACY (internal#502): no longer on the live extraction path — the config
 * builder now calls `resolveExtractionModel()`, which prefers the cheapest of
 * the user's OWN configured OpenClaw models and only falls back to the
 * hardcoded `CHEAP_MODEL_BY_PROVIDER` table as a last resort. Kept exported +
 * unit-tested because it still exercises the shared `CHEAP_INDICATOR_RE`
 * word-boundary logic and may be imported externally; prefer
 * `resolveExtractionModel` for new callers.
 */
export function deriveCheapModel(provider: string, primaryModel: string, baseUrl?: string): string {
  // If already on a cheap model, use it as-is.
  // Word-boundary match to avoid false positives (see CHEAP_INDICATOR_RE).
  if (CHEAP_INDICATOR_RE.test(primaryModel)) {
    return primaryModel;
  }

  // Derive based on provider naming conventions
  const fromTable = cheapModelCandidatesFor(provider, baseUrl)[0];
  if (fromTable) return fromTable;

  // Fallback: use the primary model (best-effort — caller may still work)
  return primaryModel;
}

// ---------------------------------------------------------------------------
// Configured-model selection (Pedro directive 2026-07-20: no baked-in model)
// ---------------------------------------------------------------------------

/**
 * A model entry from the user's OpenClaw provider config
 * (`models.providers.<provider>.models[]`). Real entries carry
 * `{ id, name, contextWindow, maxTokens }` — NO price field, so cheapness is
 * proxied by the cheap-tier indicator on the id plus the smallest `maxTokens`.
 */
export interface ConfiguredModel {
  id: string;
  maxTokens?: unknown;
  contextWindow?: unknown;
}

/**
 * Pick the cheapest model id from the USER'S OWN configured models list.
 *
 * Selection rule (Pedro directive):
 *   a. keep only ids that carry a genuine cheap-tier indicator
 *      (`CHEAP_INDICATOR_RE`: flash / mini / nano / lite / small / fast /
 *      haiku at a word boundary — the same regex that rejects the "mini"
 *      inside "gemini");
 *   b. among the matches, rank by smallest `maxTokens` (proxy for the
 *      cheapest/faster tier; `contextWindow` is a secondary proxy when
 *      `maxTokens` is absent; both absent → largest so a known-small value
 *      wins), then lexical id for determinism;
 *   c. if NOTHING matches a cheap indicator, return `null` — do NOT invent a
 *      model. The caller then falls to the hardcoded `CHEAP_MODEL_BY_PROVIDER`
 *      table (tier 4, last resort).
 *
 * So on the QA box (zai models [glm-5-turbo, glm-4.7, glm-4.5-flash]) this
 * returns `glm-4.5-flash` *from the user's config*, and for an OpenAI user on
 * [gpt-5, gpt-5-mini] it returns `gpt-5-mini` — no baked-in model names.
 */
export function selectCheapestConfiguredModel(
  configuredModels: ReadonlyArray<ConfiguredModel> | undefined,
): string | null {
  if (!configuredModels || configuredModels.length === 0) return null;
  const cheap = configuredModels.filter(
    (m) => m && typeof m.id === 'string' && CHEAP_INDICATOR_RE.test(m.id),
  );
  if (cheap.length === 0) return null;

  // Cheapness proxy: smaller output budget = cheaper/faster tier. Missing
  // maxTokens falls back to contextWindow, then to MAX_SAFE_INTEGER so a model
  // with a known small budget ranks above one with an unknown budget.
  const tokenRank = (m: ConfiguredModel): number => {
    if (typeof m.maxTokens === 'number' && Number.isFinite(m.maxTokens)) return m.maxTokens;
    if (typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow)) return m.contextWindow;
    return Number.MAX_SAFE_INTEGER;
  };

  cheap.sort((a, b) => {
    const da = tokenRank(a);
    const db = tokenRank(b);
    if (da !== db) return da - db;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return cheap[0].id;
}

/**
 * Full extraction-model precedence (Pedro directive, 2026-07-20). Returns the
 * model id AND a short reason so the caller can log which tier fired.
 *
 *   1. `modelOverride` — explicit `extraction.model` / `extraction.llm.model`.
 *   2. the primary model, IF it already carries a cheap-tier indicator.
 *   3. the cheapest of the user's OWN configured models (`models[]`).
 *   4. the hardcoded `CHEAP_MODEL_BY_PROVIDER` table — LAST RESORT, only when
 *      no configured list is available or it has no cheap-indicator match.
 *   5. the primary model (best-effort).
 */
export function resolveExtractionModel(
  provider: string,
  opts: {
    modelOverride?: string;
    primaryModelHint?: string;
    configuredModels?: ReadonlyArray<ConfiguredModel>;
    /** Endpoint the model will be called on (z.ai candidates differ per endpoint). */
    baseUrl?: string;
  },
): { model: string | null; reason: string } {
  if (opts.modelOverride) {
    return { model: opts.modelOverride, reason: 'explicit override' };
  }
  if (opts.primaryModelHint && CHEAP_INDICATOR_RE.test(opts.primaryModelHint)) {
    return { model: opts.primaryModelHint, reason: 'primary already cheap' };
  }
  const fromConfig = selectCheapestConfiguredModel(opts.configuredModels);
  if (fromConfig) {
    return { model: fromConfig, reason: 'cheapest of configured models' };
  }
  const fromTable = cheapModelCandidatesFor(provider, opts.baseUrl)[0];
  if (fromTable) {
    return { model: fromTable, reason: 'hardcoded table (fallback — no cheap model in config)' };
  }
  return { model: opts.primaryModelHint ?? null, reason: 'primary model (best-effort)' };
}

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

let _cachedConfig: LLMClientConfig | null = null;
let _initialized = false;
let _logger: { warn: (msg: string) => void; info?: (msg: string) => void } | null = null;
/** The user's primary model, for the switch after an outage (#929). */
let _primary: { provider: string; model: string } | null = null;

/** Harvested auth-profile key entry — same shape as llm-profile-reader. */
export interface AuthProfileKeyInput {
  provider: string;
  apiKey: string;
  sourcePath?: string;
  profileId?: string;
}

/**
 * Plugin-level extraction override block. Read from
 * `plugins.entries.totalreclaw.config.extraction.llm` via the plugin
 * config surface.
 */
interface ExtractionLlmOverride {
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/**
 * Build an LLMClientConfig for a known provider + apiKey, picking the
 * extraction model via the 5-tier `resolveExtractionModel` precedence.
 * Returns `{ config, reason }` (reason = which model tier fired, for
 * logging), or null if the provider is unknown / no model resolves.
 */
function buildConfigForProvider(
  provider: string,
  apiKey: string,
  opts: {
    baseUrlOverride?: string;
    modelOverride?: string;
    primaryModelHint?: string;
    configuredModels?: ReadonlyArray<ConfiguredModel>;
    apiFormatOverride?: 'openai' | 'anthropic';
  } = {},
): { config: LLMClientConfig; reason: string } | null {
  // zai's base URL is resolved via `getZaiBaseUrl()` (reads CONFIG) so
  // the `ZAI_BASE_URL` env override takes effect even when this helper is
  // called with no `baseUrlOverride` (i.e. the env-var fallback tier in
  // initLLMClient).
  const defaultForProvider =
    provider === 'zai' ? getZaiBaseUrl() : PROVIDER_BASE_URLS[provider] ?? '';
  const baseUrl = (opts.baseUrlOverride ?? defaultForProvider).replace(/\/+$/, '');
  if (!baseUrl) return null;
  const { model, reason } = resolveExtractionModel(provider, {
    modelOverride: opts.modelOverride,
    primaryModelHint: opts.primaryModelHint,
    configuredModels: opts.configuredModels,
    baseUrl,
  });
  if (!model) return null;
  const apiFormat: 'openai' | 'anthropic' =
    opts.apiFormatOverride ?? (provider === 'anthropic' ? 'anthropic' : 'openai');
  const config: LLMClientConfig = { apiKey, baseUrl, model, apiFormat };
  // Only a model this function picked is replaceable, and only by the primary
  // model of the same provider (same key and endpoint).
  const picked = reason.startsWith('cheapest') || reason.startsWith('hardcoded');
  if (picked && _primary?.provider === provider && _primary.model !== model) {
    config.fallbackModel = _primary.model;
  }
  return { config, reason };
}

/**
 * Initialize the LLM client by detecting the provider from OpenClaw's config.
 * Called once from the plugin's `register()` function.
 *
 * 3.3.1 resolution cascade (highest priority first):
 *   1. Plugin config `extraction.llm` override block (provider/apiKey/baseUrl/model)
 *   2. `api.config.providers` / `openclawProviders` — SDK-passed
 *   3. `~/.openclaw/agents/*\/agent/auth-profiles.json` (harvested by caller)
 *   4. Env var fallback (`ZAI_API_KEY`, `OPENAI_API_KEY`, ...)
 *   5. No source → disable extraction cleanly (single log at startup, never
 *      per-turn).
 *
 * The `TOTALRECLAW_LLM_MODEL` user-facing override was removed in v1 —
 * `deriveCheapModel(provider)` covers the 99% case and a model-level knob
 * was adding config surface for no tangible win.
 */
export function initLLMClient(options: {
  primaryModel?: string;
  pluginConfig?: Record<string, unknown>;
  openclawProviders?: Record<string, OpenClawProviderConfig>;
  /**
   * Auth-profile entries harvested by llm-profile-reader. Caller supplies
   * this list so llm-client.ts never touches disk (scanner isolation —
   * this file has `fetch`/`POST` in it).
   */
  authProfileKeys?: AuthProfileKeyInput[];
  logger?: { warn: (msg: string) => void; info?: (msg: string) => void };
}): void {
  _logger = options.logger ?? null;
  _initialized = true;
  _cachedConfig = null;

  const { primaryModel, pluginConfig, openclawProviders, authProfileKeys } = options;

  // Check if extraction is explicitly disabled
  const extraction = pluginConfig?.extraction as Record<string, unknown> | undefined;
  if (extraction?.enabled === false) {
    _logger?.info?.(
      'TotalReclaw extraction LLM: disabled via plugin config (extraction.enabled=false).',
    );
    return;
  }

  const modelOverride =
    typeof extraction?.model === 'string' ? (extraction.model as string) : undefined;
  const llmOverrideRaw = extraction?.llm as ExtractionLlmOverride | undefined;
  const llmOverride: ExtractionLlmOverride | undefined =
    typeof llmOverrideRaw === 'object' && llmOverrideRaw !== null ? llmOverrideRaw : undefined;

  // Derive provider name from primary-model ("anthropic/claude-sonnet-4-5" etc)
  let providerFromPrimary = '';
  let modelFromPrimary: string | undefined;
  if (primaryModel) {
    const parts = primaryModel.split('/');
    if (parts.length >= 2) {
      providerFromPrimary = parts[0].toLowerCase();
      modelFromPrimary = parts.slice(1).join('/');
    } else {
      modelFromPrimary = primaryModel;
    }
  }

  _primary =
    providerFromPrimary && modelFromPrimary ? { provider: providerFromPrimary, model: modelFromPrimary } : null;

  // ---------------------------------------------------------------------
  // Tier 1 — explicit plugin-config override (highest priority)
  // Accepts any subset of { provider, model, apiKey, baseUrl }. A bare
  // `model` override without a provider+apiKey falls through to lower
  // tiers — matches pre-3.3.1 behaviour.
  // ---------------------------------------------------------------------
  if (llmOverride && typeof llmOverride === 'object') {
    const provider = (llmOverride.provider ?? providerFromPrimary).toLowerCase();
    const apiKey =
      typeof llmOverride.apiKey === 'string' && llmOverride.apiKey.trim()
        ? llmOverride.apiKey.trim()
        : undefined;
    if (provider && apiKey) {
      const resolved = buildConfigForProvider(provider, apiKey, {
        baseUrlOverride: llmOverride.baseUrl,
        modelOverride: llmOverride.model ?? modelOverride,
        primaryModelHint: modelFromPrimary,
        // #502: even for an explicit provider+key override, honor the user's
        // configured models[] when the override omits a model — keeps
        // cheapest-configured selection consistent across every tier (moot when
        // the override sets a model, since that wins outright).
        configuredModels: openclawProviders?.[provider]?.models,
      });
      if (resolved) {
        _cachedConfig = resolved.config;
        _logger?.info?.(
          `TotalReclaw extraction LLM: resolved ${provider}/${resolved.config.model} (plugin config override; model: ${resolved.reason})`,
        );
        return;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Tier 2 — SDK-passed openclawProviders. Try the primary-model's provider
  // first, then any other provider that has an apiKey.
  // ---------------------------------------------------------------------
  if (openclawProviders) {
    if (providerFromPrimary) {
      const ocProvider = openclawProviders[providerFromPrimary];
      if (ocProvider?.apiKey) {
        const resolved = buildConfigForProvider(providerFromPrimary, ocProvider.apiKey, {
          baseUrlOverride: ocProvider.baseUrl,
          modelOverride,
          primaryModelHint: modelFromPrimary,
          configuredModels: ocProvider.models,
          apiFormatOverride:
            ocProvider.api === 'anthropic-messages' || providerFromPrimary === 'anthropic'
              ? 'anthropic'
              : 'openai',
        });
        if (resolved) {
          _cachedConfig = resolved.config;
          _logger?.info?.(
            `TotalReclaw extraction LLM: resolved ${providerFromPrimary}/${resolved.config.model} (OpenClaw provider config; model: ${resolved.reason})`,
          );
          return;
        }
      }
    }
    for (const [providerName, providerConfig] of Object.entries(openclawProviders)) {
      if (!providerConfig?.apiKey) continue;
      const provider = providerName.toLowerCase();
      const firstModelId = providerConfig.models?.[0]?.id;
      const resolved = buildConfigForProvider(provider, providerConfig.apiKey, {
        baseUrlOverride: providerConfig.baseUrl,
        modelOverride,
        primaryModelHint: firstModelId,
        configuredModels: providerConfig.models,
        apiFormatOverride:
          providerConfig.api === 'anthropic-messages' || provider === 'anthropic'
            ? 'anthropic'
            : 'openai',
      });
      if (resolved) {
        _cachedConfig = resolved.config;
        _logger?.info?.(
          `TotalReclaw extraction LLM: resolved ${provider}/${resolved.config.model} (OpenClaw provider config; model: ${resolved.reason})`,
        );
        return;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Tier 3 — auth-profiles.json keys harvested by llm-profile-reader.
  // 3.3.1: new tier. Prefer the primary-model's provider, then any other.
  // ---------------------------------------------------------------------
  if (authProfileKeys && authProfileKeys.length > 0) {
    if (providerFromPrimary) {
      const hit = authProfileKeys.find((k) => k.provider === providerFromPrimary);
      if (hit) {
        const resolved = buildConfigForProvider(providerFromPrimary, hit.apiKey, {
          modelOverride,
          primaryModelHint: modelFromPrimary,
          // #502: the key came from auth-profiles, but the user's configured
          // models[] still lives in the OpenClaw provider config — thread it so
          // cheapest-configured selection fires even when the key isn't co-located.
          configuredModels: openclawProviders?.[providerFromPrimary]?.models,
        });
        if (resolved) {
          _cachedConfig = resolved.config;
          _logger?.info?.(
            `TotalReclaw extraction LLM: resolved ${providerFromPrimary}/${resolved.config.model} (auth-profiles.json; model: ${resolved.reason})`,
          );
          return;
        }
      }
    }
    // Try zai / openai / anthropic first (cheapest+most available), then anything else.
    const priority = ['zai', 'openai', 'anthropic', 'gemini', 'groq', 'deepseek', 'mistral', 'openrouter', 'xai', 'together', 'cerebras'];
    const ordered = [
      ...priority.flatMap((p) => authProfileKeys.filter((k) => k.provider === p)),
      ...authProfileKeys.filter((k) => !priority.includes(k.provider)),
    ];
    for (const entry of ordered) {
      const resolved = buildConfigForProvider(entry.provider, entry.apiKey, {
        modelOverride,
        // #502: thread the OpenClaw-configured models[] for this provider (key
        // source and models[] source are independent).
        configuredModels: openclawProviders?.[entry.provider]?.models,
      });
      if (resolved) {
        _cachedConfig = resolved.config;
        _logger?.info?.(
          `TotalReclaw extraction LLM: resolved ${entry.provider}/${resolved.config.model} (auth-profiles.json; model: ${resolved.reason})`,
        );
        return;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Tier 4 — env var fallback (for dev/test without OpenClaw config)
  // ---------------------------------------------------------------------
  const envFallback: Array<[string, string]> = [
    ['zai', 'zai'],
    ['openai', 'openai'],
    ['anthropic', 'anthropic'],
    ['gemini', 'gemini'],
    ['groq', 'groq'],
    ['deepseek', 'deepseek'],
    ['mistral', 'mistral'],
    ['openrouter', 'openrouter'],
    ['xai', 'xai'],
  ];
  // If primary model hints a specific provider, try it first.
  if (providerFromPrimary) {
    const keyNames = PROVIDER_KEY_NAMES[providerFromPrimary];
    if (keyNames) {
      const apiKey = keyNames.map((n) => CONFIG.llmApiKeys[n]).find(Boolean);
      if (apiKey) {
        const resolved = buildConfigForProvider(providerFromPrimary, apiKey, {
          modelOverride,
          primaryModelHint: modelFromPrimary,
          // #502: the key comes from an env var (e.g. ZAI_API_KEY), but the
          // user's models[] still lives in the OpenClaw provider config — thread
          // it so cheapest-configured selection fires instead of silently
          // dropping to the hardcoded CHEAP_MODEL_BY_PROVIDER table. This is the
          // common production setup (provider key via env, models[] in config).
          configuredModels: openclawProviders?.[providerFromPrimary]?.models,
        });
        if (resolved) {
          _cachedConfig = resolved.config;
          _logger?.info?.(
            `TotalReclaw extraction LLM: resolved ${providerFromPrimary}/${resolved.config.model} (env var; model: ${resolved.reason})`,
          );
          return;
        }
      }
    }
  }
  for (const [provider, keyName] of envFallback) {
    const apiKey = CONFIG.llmApiKeys[keyName];
    if (!apiKey) continue;
    const resolved = buildConfigForProvider(provider, apiKey, {
      modelOverride,
      // #502: env-var key + OpenClaw-configured models[] (independent sources).
      configuredModels: openclawProviders?.[provider]?.models,
    });
    if (resolved) {
      _cachedConfig = resolved.config;
      _logger?.info?.(
        `TotalReclaw extraction LLM: resolved ${provider}/${resolved.config.model} (env var; model: ${resolved.reason})`,
      );
      return;
    }
  }

  // ---------------------------------------------------------------------
  // No source — extraction disabled. Single startup log, INFO-level.
  // NOT a warn: this is the default state for users who have not set up a
  // provider. Warning per turn is what 3.3.0 did and it was misleading.
  // ---------------------------------------------------------------------
  _logger?.info?.(
    'TotalReclaw extraction LLM: not configured — auto-extraction disabled. ' +
      'To enable, configure a provider in ~/.openclaw/agents/*\/agent/auth-profiles.json ' +
      'or set an API key env var (ZAI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, ...).',
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve LLM configuration. Returns the cached config set by `initLLMClient()`,
 * or falls back to the legacy env-var detection if `initLLMClient()` was never called.
 */
export function resolveLLMConfig(): LLMClientConfig | null {
  if (_initialized) {
    return _cachedConfig;
  }

  // Legacy fallback: if initLLMClient() was never called (e.g. running outside
  // the plugin context), try the config-based approach for backwards compat.
  const zaiKey = CONFIG.llmApiKeys.zai;
  const openaiKey = CONFIG.llmApiKeys.openai;

  if (zaiKey) {
    const baseUrl = getZaiBaseUrl();
    return {
      apiKey: zaiKey,
      baseUrl,
      model: cheapModelCandidatesFor('zai', baseUrl)[0],
      apiFormat: 'openai',
    };
  }

  if (openaiKey) {
    return {
      apiKey: openaiKey,
      baseUrl: 'https://api.openai.com/v1',
      model: CHEAP_MODEL_BY_PROVIDER.openai,
      apiFormat: 'openai',
    };
  }

  return null;
}

/**
 * Options for chatCompletion. `retry` controls the 429 + timeout backoff
 * loop. Defaults to 5 attempts, so 4 waits between them, with a per-attempt
 * ceiling of 2s → 4s → 8s → 16s (the 5th attempt is the final try and does
 * not wait) under FULL jitter (AWS "full jitter": wait =
 * random(0, min(cap, base*2^(n-1)))) — worst case ~30s of backoff, capped by
 * a 60s total budget — plus `Retry-After` honoring up to a 60s ceiling
 * (internal#502). rc.1/rc.2 QA showed multi-minute upstream outages that blew
 * through the rc.2 7s budget. Cumulative budget configurable via
 * `TOTALRECLAW_LLM_RETRY_BUDGET_MS` env; on exhaustion (budget, or a
 * Retry-After past the ceiling) chatCompletion throws LLMUpstreamOutageError.
 */
export interface ChatCompletionOptions {
  maxTokens?: number;
  temperature?: number;
  /**
   * Retry behaviour. Defaults mirror the rc.3/#502 budget: 5 attempts, 2s
   * base delay, exponential with FULL jitter, `Retry-After` honored. Set
   * `attempts: 0` (or `1`) to disable retry. Pass a `logger` for visibility;
   * without one, retries are silent.
   *
   * `budgetMs` caps the cumulative retry-delay time — after an attempt
   * fails, we compute the next wait and skip it (falling through to the
   * give-up path) if adding it would exceed the budget. Defaults to the
   * value read from `TOTALRECLAW_LLM_RETRY_BUDGET_MS` at module load,
   * which itself defaults to 60_000ms.
   *
   * `capMs` (default 60_000) caps any single per-attempt wait, including the
   * `Retry-After` floor. A `Retry-After` demanding MORE than `capMs` is
   * treated as "this-cycle-exhausted" — we surface `LLMUpstreamOutageError`
   * immediately rather than burning retries against a long upstream pause
   * (the extractor then re-queues the batch for the background poller).
   *
   * `random` / `now` are dependency-injected for deterministic tests (the
   * default `Math.random` / `Date.now` are used in production).
   */
  retry?: {
    attempts?: number;
    baseDelayMs?: number;
    budgetMs?: number;
    capMs?: number;
    /** Injectable RNG for the full-jitter wait (default Math.random). */
    random?: () => number;
    /** Injectable clock for Retry-After HTTP-date parsing (default Date.now). */
    now?: () => number;
  };
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
    debug?: (msg: string) => void;
  };
  /** Timeout per attempt in ms (default 120_000 for Claude in either API format, else 30_000). */
  timeoutMs?: number;
  /**
   * Ask for structured output. OpenAI-format providers that take it get a
   * strict `json_schema` response format; the others keep the plain JSON
   * mode they already got, or nothing. Anthropic format: ignored.
   */
  structuredOutput?: { name: string; schema: Record<string, unknown> };
  /** `reasoning_effort` where the provider takes it (OpenAI reasoning models, OpenRouter). Ignored elsewhere. */
  reasoningEffort?: 'low';
  /** Use `config.fallbackModel` for 30 minutes after a timeout or 5xx; go back at once if it fails too. */
  switchOnOutage?: boolean;
}

/**
 * Default per-attempt retry-delay cap (ms). Also the `Retry-After` ceiling:
 * a server-demanded wait above this is treated as this-cycle-exhausted
 * (re-queue for the poller) rather than slept through. Matches the Python
 * `_RETRY_AFTER_CEILING_S = 60`.
 */
export const DEFAULT_RETRY_CAP_MS = 60_000;

/**
 * Default retry budget in ms. Configurable via
 * `TOTALRECLAW_LLM_RETRY_BUDGET_MS` env var — read by `config.ts`. Callers
 * can override per-call via `retry.budgetMs`. 60_000ms comfortably covers the
 * default 5-attempt schedule (worst case ~30s of exponential backoff) plus a
 * single Retry-After wait up to the 60s ceiling.
 *
 * Scanner-isolation note: the env read lives in `config.ts` so this file
 * stays clean of env-harvesting triggers.
 */
export const DEFAULT_RETRY_BUDGET_MS: number = CONFIG.llmRetryBudgetMs;

/**
 * Structured error thrown when the extraction LLM upstream is unreachable
 * after the full retry budget is exhausted. The extraction pipeline
 * recognizes this via `err instanceof LLMUpstreamOutageError` and can
 * choose to:
 *   - queue the message batch for retry next turn,
 *   - surface a one-time notification to the user, or
 *   - simply skip this extraction window silently.
 */
export class LLMUpstreamOutageError extends Error {
  readonly attempts: number;
  readonly lastStatus?: number;
  constructor(message: string, attempts: number, lastStatus?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LLMUpstreamOutageError';
    this.attempts = attempts;
    this.lastStatus = lastStatus;
  }
}

/**
 * Detect the "Insufficient balance" error shape from zai. Matches both
 * the exact production wording ("Insufficient balance or no resource
 * package. Please recharge.") and the short "no resource package" variant
 * we've seen in some historical responses.
 */
export function isZaiBalanceError(errorMessage: string): boolean {
  const m = errorMessage.toLowerCase();
  return m.includes('insufficient balance') || m.includes('no resource package');
}

// ---------------------------------------------------------------------------
// Retry-After (Part 1.3) — pure parser + HTTP-error metadata plumbing
// ---------------------------------------------------------------------------

/**
 * A thrown error carrying the HTTP status + raw `Retry-After` header value
 * from the upstream response. The OpenAI/Anthropic fetch paths attach these
 * so the retry loop can honor `Retry-After` without re-reading the response.
 */
interface HttpError extends Error {
  httpStatus?: number;
  retryAfterHeader?: string | null;
}

/**
 * Parse a `Retry-After` header (RFC 7231 §7.1.3) into a wait in MS.
 *
 * Accepts either:
 *   - delta-seconds: `"5"` → 5000
 *   - HTTP-date:     `"Wed, 21 Oct 2026 07:28:00 GMT"` → ms from `now`
 *
 * Returns the wait floored at 0 (a past HTTP-date → 0, i.e. retry now), or
 * `null` when the header is absent / unparseable. Deliberately does NOT cap —
 * the retry loop applies the 60s ceiling and the "above ceiling → exhausted"
 * rule, so this parser stays pure and unit-testable. Mirrors the Python
 * `_retry_after_seconds` helper.
 */
export function parseRetryAfter(
  header: string | null | undefined,
  opts: { now?: () => number } = {},
): number | null {
  if (header == null) return null;
  const raw = header.trim();
  if (raw === '') return null;

  // delta-seconds (integer or decimal, per RFC allows decimal).
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const secs = parseFloat(raw);
    if (!Number.isFinite(secs) || secs < 0) return null;
    return Math.max(0, Math.round(secs * 1000));
  }

  // HTTP-date (RFC 1123, e.g. "Wed, 21 Oct 2026 07:28:00 GMT").
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    const now = (opts.now ?? Date.now)();
    return Math.max(0, parsed - now);
  }

  return null;
}

/**
 * Stamp an outgoing HTTP error with the response status + Retry-After header
 * so the retry loop can honor them. Used by the OpenAI/Anthropic fetch paths.
 */
function stampHttpError(
  err: Error,
  status: number | undefined,
  retryAfterHeader: string | null,
): HttpError {
  const e = err as HttpError;
  if (status !== undefined) e.httpStatus = status;
  e.retryAfterHeader = retryAfterHeader;
  return e;
}

/**
 * Wrap a low-level fetch error in the `LLM call failed: …` envelope while
 * PRESERVING any HTTP status / Retry-After metadata attached by
 * `stampHttpError` (so the retry loop still sees them after the wrap).
 */
function wrapLlmError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const wrapped: HttpError = new Error(`LLM call failed: ${msg}`, { cause: err });
  if (err && typeof err === 'object') {
    const src = err as HttpError;
    if (src.httpStatus !== undefined) wrapped.httpStatus = src.httpStatus;
    if (src.retryAfterHeader !== undefined) wrapped.retryAfterHeader = src.retryAfterHeader;
  }
  return wrapped;
}

/** Read the `retryAfterHeader` a wrapped error may be carrying (or undefined). */
function retryAfterFromError(err: unknown): string | null | undefined {
  if (err && typeof err === 'object' && 'retryAfterHeader' in err) {
    return (err as HttpError).retryAfterHeader;
  }
  return undefined;
}

/**
 * Identify the "other" zai endpoint when the current one returns a balance
 * error — CODING ↔ STANDARD. Returns `null` when the URL is neither of
 * the two zai endpoints we know about (e.g. a self-hosted proxy), which
 * means the fallback logic stays put.
 */
export function zaiFallbackBaseUrl(currentBaseUrl: string): string | null {
  const normalized = currentBaseUrl.replace(/\/+$/, '');
  if (normalized === ZAI_CODING_BASE_URL) return ZAI_STANDARD_BASE_URL;
  if (normalized === ZAI_STANDARD_BASE_URL) return ZAI_CODING_BASE_URL;
  return null;
}

/**
 * Floor for `max_tokens` on Anthropic's Messages API (#917). Current Claude
 * models think before they answer and thinking counts toward the limit, so an
 * answer-sized limit can be used up before any text. A limit costs nothing when
 * it is not used; the smallest output limit of a current model is 64,000.
 */
export const ANTHROPIC_MIN_MAX_TOKENS = 16_000;

/**
 * Default wait per attempt for Claude, in either API format (#917): a model that thinks
 * takes longer than 30 s. An attempt that waits this long is repeated once at most.
 */
export const ANTHROPIC_TIMEOUT_MS = 120_000;
const LONG_WAIT_MS = 30_000;

/** The reply was cut off at a token limit: a failed call, not an empty answer. */
export class LLMTruncatedError extends Error {
  constructor(model: string, maxTokens: number, reason = 'max_tokens') {
    super(`LLM reply cut off at a token limit (reason=${reason}, model=${model}, max_tokens=${maxTokens}); nothing was taken from it`);
    this.name = 'LLMTruncatedError';
  }
}

/**
 * For a reply without a stop reason: it starts like JSON and ends inside it.
 */
function endsInsideJson(content: string | null | undefined): boolean {
  const text = (content ?? '').replace(/^\s*```(?:json)?/i, '').trimStart();
  if (!text.startsWith('{') && !text.startsWith('[')) return false;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return false;
  }
  return true;
}

/**
 * Call the LLM chat completion endpoint.
 *
 * Supports both OpenAI-compatible format and Anthropic Messages API,
 * determined by `config.apiFormat`.
 *
 * 3.3.1-rc.3 — lifts the retry budget to 5 attempts (4 waits, per-attempt
 * ceiling 2s/4s/8s/16s → ~30s worst-case backoff) under a 60s total budget.
 * Configurable via `TOTALRECLAW_LLM_RETRY_BUDGET_MS`. Adds zai
 * "Insufficient balance" auto-fallback: when a zai 429 carries the balance
 * error body AND we're on one of the two known zai endpoints, we flip to
 * the OTHER endpoint and retry ONCE (accounted for separately from the
 * normal retry loop). On exhaustion, throws `LLMUpstreamOutageError`.
 *
 * Non-retryable errors (4xx other than 429, network refused, JSON parse)
 * fail fast on the first attempt.
 *
 * @returns The assistant's response content, or null on failure.
 */
export async function chatCompletion(
  config: LLMClientConfig,
  messages: ChatMessage[],
  options?: ChatCompletionOptions,
): Promise<string | null> {
  const maxTokens = options?.maxTokens ?? 2048;
  const temperature = options?.temperature ?? 0; // Deterministic output for dedup (same input → same text → same content fingerprint)
  const attempts = Math.max(1, options?.retry?.attempts ?? 5);
  const baseDelayMs = Math.max(100, options?.retry?.baseDelayMs ?? 2000);
  const budgetMs = Math.max(100, options?.retry?.budgetMs ?? DEFAULT_RETRY_BUDGET_MS);
  const capMs = Math.max(1000, options?.retry?.capMs ?? DEFAULT_RETRY_CAP_MS);
  const randomFn = options?.retry?.random ?? Math.random;
  const nowFn = options?.retry?.now ?? Date.now;
  // Read again after a change of model: Claude waits longer.
  const timeoutFor = (model: string) =>
    options?.timeoutMs ??
    (config.apiFormat === 'anthropic' || isClaudeViaOpenAIFormat(model) ? ANTHROPIC_TIMEOUT_MS : 30_000);
  let longWaits = 0;
  const logger = options?.logger;
  // Also seen by callers that pass no logger.
  const warn = (text: string): void => {
    if (logger?.warn) logger.warn(`chatCompletion: ${text}`);
    else console.warn(`TotalReclaw: ${text}`);
  };

  // We mutate `activeConfig.baseUrl` in the zai fallback branch so the
  // retried call hits the other endpoint. Shallow-clone so the caller's
  // config object stays untouched.
  const activeConfig: LLMClientConfig = { ...config };
  // Only a caller that opted in follows the switch, and so only it can end it.
  if (options?.switchOnOutage && config.fallbackModel && (config.switchedUntil ?? 0) > nowFn()) {
    activeConfig.model = config.fallbackModel;
  }
  let timeoutMs = timeoutFor(activeConfig.model);
  // One change of model per call, so two failing models cannot ping-pong.
  let changedModel = false;

  // One-shot flag: we only auto-fallback zai once per chatCompletion call
  // to prevent ping-pong between the two endpoints if both reject.
  let zaiFallbackAttempted = false;

  const callOnce = (): Promise<string | null> =>
    activeConfig.apiFormat === 'anthropic'
      ? chatCompletionAnthropic(activeConfig, messages, maxTokens, timeoutMs, warn)
      : chatCompletionOpenAI(activeConfig, messages, maxTokens, temperature, timeoutMs, options);

  let lastErr: unknown;
  let cumulativeDelayMs = 0;
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const startedAt = nowFn();
    try {
      const reply = await callOnce();
      if (!reply?.trim() && activeConfig.model !== config.model) throw new Error('empty reply');
      return reply;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      lastStatus = parseHttpStatus(msg) ?? lastStatus;

      // Not retried: the same request would be cut off again. Logged here so
      // that callers without a logger, or that swallow errors, still say why.
      if (err instanceof LLMTruncatedError) {
        warn(err.message);
        // The primary cannot finish: the switch ends, the small model gets its turn again.
        if (activeConfig.model !== config.model) {
          config.switchedUntil = 0;
          if (!changedModel) {
            changedModel = true;
            activeConfig.model = config.model;
            timeoutMs = timeoutFor(config.model);
            attempt--;
            continue;
          }
        }
        throw err;
      }

      // ── zai "Insufficient balance" auto-fallback ──
      // Fires BEFORE the normal retry accounting. If the error is a zai
      // balance-shaped 429, flip the baseUrl once and immediately retry —
      // no backoff, no decrement of the attempt count. Keeps the total
      // attempt budget reserved for genuine outages.
      if (!zaiFallbackAttempted && /\b429\b/.test(msg) && isZaiBalanceError(msg)) {
        const fallback = zaiFallbackBaseUrl(activeConfig.baseUrl);
        if (fallback) {
          zaiFallbackAttempted = true;
          const oldUrl = activeConfig.baseUrl;
          activeConfig.baseUrl = fallback;
          logger?.info?.(
            `chatCompletion: zai endpoint auto-fallback: ${oldUrl} → ${fallback} due to "Insufficient balance" response`,
          );
          // Retry immediately — do NOT decrement attempts counter further;
          // this "extra" attempt is the fallback freebie.
          attempt--;
          continue;
        }
      }

      const timedOut = !/\bAPI \d{3}:/.test(msg) && /timeout|aborted/i.test(msg);

      // ── Change to the primary model, and back (#929) ──
      // One try on a model that times out or answers 5xx, not five: this comes
      // before the retry below.
      const down = timedOut || (parseHttpStatus(msg) ?? 0) >= 500;
      if (activeConfig.model !== config.model) {
        // The primary is down or refuses (401, 403, 404, model not found): go
        // back at once. A rate limit ends the switch too, and ends the call.
        if (down || !isRetryable(msg)) {
          logger?.warn?.(`chatCompletion: ${activeConfig.model} failed as well; back to ${config.model}`);
          config.switchedUntil = 0;
          activeConfig.model = config.model;
          timeoutMs = timeoutFor(config.model);
          if (!changedModel) {
            changedModel = true;
            attempt--;
            continue;
          }
        } else {
          config.switchedUntil = 0;
          throw new LLMUpstreamOutageError(`LLM upstream outage: ${msg.slice(0, 200)}`, attempt, lastStatus, err);
        }
      } else if (
        options?.switchOnOutage &&
        config.fallbackModel &&
        !changedModel &&
        down
      ) {
        logger?.warn?.(`chatCompletion: ${config.model} is not answering; using ${config.fallbackModel} for 30 minutes`);
        // `config` is the cached object, so later calls see the switch too.
        config.switchedUntil = nowFn() + SWITCH_MS;
        activeConfig.model = config.fallbackModel;
        changedModel = true;
        timeoutMs = timeoutFor(activeConfig.model);
        attempt--;
        continue;
      }

      const retryable = isRetryable(msg);
      // A call that took this long can still be billed, whether it ended in a timeout or a slow
      // 429/502/503/504, so a long wait is repeated once at most (#917).
      if (nowFn() - startedAt > LONG_WAIT_MS) longWaits++;
      const isFinalAttempt = attempt >= attempts || (timeoutMs >= ANTHROPIC_TIMEOUT_MS && longWaits >= 2);
      if (!retryable || isFinalAttempt) {
        // Fail-fast OR last attempt — rethrow.
        if (attempt > 1 || !retryable) {
          if (retryable) {
            logger?.warn?.(`chatCompletion: giving up after ${attempt} attempts: ${llmErrorLabel(err)}`);
          }
          // Structured outage error when the retryable error budget is
          // fully exhausted — lets downstream recognize vs bail silently.
          if (retryable) {
            throw new LLMUpstreamOutageError(
              `LLM upstream outage after ${attempt} attempts: ${msg.slice(0, 200)}`,
              attempt,
              lastStatus,
              err,
            );
          }
        }
        throw err;
      }

      // ── Compute the next wait (Part 1.2 + 1.3) ──
      // Exponential backoff capped per-attempt at `capMs`, then FULL jitter
      // (AWS "full jitter": wait = random(0, min(cap, base*2^(n-1)))) to
      // de-synchronize concurrent extraction. Then honor `Retry-After` as a
      // floor: wait = max(jittered, retry_after).
      const expDelayMs = Math.min(capMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jitteredMs = Math.min(expDelayMs, Math.floor(randomFn() * (expDelayMs + 1)));

      const retryAfterHeader = retryAfterFromError(err);
      const retryAfterMs = parseRetryAfter(retryAfterHeader, { now: nowFn });

      // Retry-After ABOVE the ceiling → the server is signalling a long pause;
      // don't burn retries against it. Treat as this-cycle-exhausted so the
      // extractor re-queues the batch for the background poller (Part 1.4).
      if (retryAfterMs !== null && retryAfterMs > capMs) {
        logger?.warn?.(
          `chatCompletion: Retry-After ${retryAfterMs}ms exceeds ${capMs}ms ceiling; surfacing outage after ${attempt} attempts (will re-queue): ${llmErrorLabel(err)}`,
        );
        throw new LLMUpstreamOutageError(
          `LLM upstream outage (Retry-After ${retryAfterMs}ms > ${capMs}ms ceiling after ${attempt} attempts): ${msg.slice(0, 200)}`,
          attempt,
          lastStatus,
          err,
        );
      }

      const delayMs = retryAfterMs !== null ? Math.max(jitteredMs, retryAfterMs) : jitteredMs;

      // Respect the cumulative retry-budget cap.
      if (cumulativeDelayMs + delayMs > budgetMs) {
        logger?.warn?.(
          `chatCompletion: retry budget exhausted (${cumulativeDelayMs}ms used + ${delayMs}ms next > ${budgetMs}ms budget); surfacing outage after ${attempt} attempts: ${llmErrorLabel(err)}`,
        );
        throw new LLMUpstreamOutageError(
          `LLM upstream outage (budget ${budgetMs}ms exhausted after ${attempt} attempts): ${msg.slice(0, 200)}`,
          attempt,
          lastStatus,
          err,
        );
      }
      cumulativeDelayMs += delayMs;

      // Log only the FIRST retry at INFO to avoid spamming during long
      // outages; subsequent retries are DEBUG (debounced per outage).
      const waitLabel = retryAfterMs !== null ? `${delayMs}ms (Retry-After honored)` : `${delayMs}ms`;
      if (attempt === 1) {
        logger?.info?.(
          `chatCompletion: retrying after transient failure (attempt ${attempt}/${attempts}, wait ${waitLabel}): ${llmErrorLabel(err)}`,
        );
      } else {
        logger?.debug?.(
          `chatCompletion: retry attempt ${attempt}/${attempts} (wait ${waitLabel}): ${llmErrorLabel(err)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  // Defensive — should never reach here since the loop always throws on the
  // final attempt when it fails. Keeps TS happy.
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Parse the HTTP status code from an error message of the form
 * `"LLM API 429: rate limit"` or `"Anthropic API 503: ..."`. Returns
 * `undefined` when the message doesn't follow that shape (e.g. network
 * refused). Used by `LLMUpstreamOutageError.lastStatus` for downstream
 * classification.
 */
function parseHttpStatus(errorMessage: string): number | undefined {
  const m = errorMessage.match(/\b(\d{3})\b/);
  if (!m) return undefined;
  const code = parseInt(m[1], 10);
  return code >= 100 && code < 600 ? code : undefined;
}

/**
 * Which LLM-call errors are worth retrying. Exported for testability.
 *
 * Retryable:
 *   - HTTP 429 (rate limit)
 *   - HTTP 503 / 502 / 504 (gateway transients)
 *   - AbortError / "aborted due to timeout" / "TimeoutError"
 *
 * NOT retryable:
 *   - HTTP 400 / 401 / 403 / 404 (auth / request errors — no point retrying)
 *   - JSON parse errors
 *   - DNS / connection refused (usually misconfig, not transient)
 */
export function isRetryable(errorMessage: string): boolean {
  const m = errorMessage.toLowerCase();
  // Rate limit
  if (/\b429\b/.test(errorMessage) || m.includes('rate limit')) return true;
  // Transient gateway errors
  if (/\b50(2|3|4)\b/.test(errorMessage)) return true;
  // Timeouts
  if (
    m.includes('timeout') ||
    m.includes('aborterror') ||
    m.includes('was aborted') ||
    m.includes('operation was aborted')
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat completion
// ---------------------------------------------------------------------------

/**
 * Provider base-URL hints for OpenAI-compatible endpoints that honour the
 * `response_format: {"type": "json_object"}` body field. Sending the field
 * to a provider that supports it makes JSON output deterministic; sending
 * it to a provider that does NOT recognise the field is a 400.
 *
 * Why this exists (3.3.12-rc.6, 2026-05-09):
 *   z.ai's GLM family (4.5-flash, 5-turbo, 5.1) silently returns EMPTY
 *   `message.content` for the merged-extraction prompt unless this hint
 *   is set. No error, no warning — the LLM just emits "" instead of the
 *   expected `{"topics": [], "facts": []}` JSON. Plugin's parse step
 *   then logs `0 raw facts` from a successful-but-empty branch.
 *
 *   This bug was found and fixed on the Python (Hermes) side in
 *   2.3.1-rc.23 (see `python/src/totalreclaw/agent/llm_client.py`
 *   `_supports_json_object_response_format`) but the plugin TS port did
 *   not carry the fix — observed in plugin 3.3.12-rc.5 auto-QA on
 *   2026-05-09: hook + poller both fired correctly but extraction
 *   returned 0 facts on every batch despite trajectories containing
 *   explicit "I prefer X" / "I work at Y" statements.
 *
 * Mirror of Python's `_supports_json_object_response_format`. Match by
 * substring on a lowercased baseUrl so cosmetic prefix differences
 * (https://, /v1, etc.) don't matter.
 */
const JSON_OBJECT_PROVIDER_HINTS = [
  'z.ai',
  'api.openai.com',
  'groq.com',
  'openrouter.ai',
  'deepseek.com',
  'mistral.ai',
  'x.ai',
  'together.xyz',
] as const;

const JSON_SCHEMA_PROVIDER_HINTS = ['api.openai.com', 'openrouter.ai'] as const;

/** Providers that take a strict `json_schema` response format. */
export function supportsJsonSchemaResponseFormat(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const lower = baseUrl.toLowerCase();
  return JSON_SCHEMA_PROVIDER_HINTS.some((h) => lower.includes(h));
}

/** Where a `reasoning_effort` setting is accepted: OpenAI reasoning models, and OpenRouter. */
export function supportsReasoningEffort(baseUrl: string | undefined, model: string): boolean {
  if (!baseUrl) return false;
  const lower = baseUrl.toLowerCase();
  if (lower.includes('openrouter.ai')) return true;
  return lower.includes('api.openai.com') && isOpenAIReasoningModel(model);
}

/**
 * OpenAI reasoning model id (`o*`, `gpt-5*`). OpenRouter ids are vendor
 * prefixed (`openai/gpt-5-mini`): match on the part after the last `/`, and
 * only for an `openai/` or unprefixed id.
 */
export function isOpenAIReasoningModel(model: string): boolean {
  const slash = model.lastIndexOf('/');
  if (slash >= 0 && model.slice(0, slash).toLowerCase() !== 'openai') return false;
  return /^(o\d|gpt-5)/i.test(slash >= 0 ? model.slice(slash + 1) : model);
}

/**
 * Claude behind an OpenAI-format API such as OpenRouter, recognised by "claude" anywhere in the
 * model name: it thinks, rejects `temperature`, and needs the higher limit (#917).
 */
function isClaudeViaOpenAIFormat(model: string): boolean {
  return model.toLowerCase().includes('claude');
}

/** Models whose thinking counts toward the output limit: they need the high floor. */
function thinksWithinLimit(model: string): boolean {
  return isClaudeViaOpenAIFormat(model) || isOpenAIReasoningModel(model);
}

/** OpenAI-format models that answer 400 to a `temperature`: Claude via OpenRouter (#917) and OpenAI reasoning models. */
function rejectsTemperature(model: string): boolean {
  return isClaudeViaOpenAIFormat(model) || isOpenAIReasoningModel(model);
}

export function supportsJsonObjectResponseFormat(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const lower = baseUrl.toLowerCase();
  return JSON_OBJECT_PROVIDER_HINTS.some((h) => lower.includes(h));
}

/**
 * Request body for an OpenAI-format chat completion. Exported for tests.
 *
 * OpenAI reasoning models (`o*`, `gpt-5*`) and Claude models behind OpenRouter
 * (`anthropic/...`, #917) answer 400 to a `temperature`, so it is left out for
 * them. No retry ladder steps down on that 400.
 */
export function buildOpenAIRequestBody(
  config: LLMClientConfig,
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  extra?: Pick<ChatCompletionOptions, 'structuredOutput' | 'reasoningEffort'>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    ...(rejectsTemperature(config.model) ? {} : { temperature }),
    max_completion_tokens: thinksWithinLimit(config.model) ? Math.max(maxTokens, ANTHROPIC_MIN_MAX_TOKENS) : maxTokens,
  };

  // 3.3.12-rc.6: hint the provider to return strict JSON. Critical for
  // z.ai/GLM (silent-empty without it). See JSON_OBJECT_PROVIDER_HINTS
  // doc above.
  if (extra?.structuredOutput && supportsJsonSchemaResponseFormat(config.baseUrl)) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: extra.structuredOutput.name, strict: true, schema: extra.structuredOutput.schema },
    };
  } else if (supportsJsonObjectResponseFormat(config.baseUrl)) {
    body.response_format = { type: 'json_object' };
  }
  if (extra?.reasoningEffort && supportsReasoningEffort(config.baseUrl, config.model)) {
    if (config.baseUrl.toLowerCase().includes('openrouter.ai')) {
      body.reasoning = { effort: extra.reasoningEffort };
    } else {
      body.reasoning_effort = extra.reasoningEffort;
    }
  }
  return body;
}

/** The host of a base URL, for logs: a proxy may carry its key in the path. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

async function chatCompletionOpenAI(
  config: LLMClientConfig,
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  timeoutMs: number,
  extra?: Pick<ChatCompletionOptions, 'structuredOutput' | 'reasoningEffort'>,
): Promise<string | null> {
  const url = `${config.baseUrl}/chat/completions`;
  const body = buildOpenAIRequestBody(config, messages, maxTokens, temperature, extra);

  try {
    const post = () =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    let res = await post();
    // OpenRouter holds credit for the whole limit and answers 402 when the balance cannot cover it.
    // Ask once more with the caller's own limit, so an account that worked before still does (#917).
    if (res.status === 402 && thinksWithinLimit(config.model) && body.max_completion_tokens !== maxTokens) {
      body.max_completion_tokens = maxTokens;
      res = await post();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Part 1.3: carry the status + Retry-After header so the retry loop can
      // honor the server's backoff demand (delta-seconds or HTTP-date).
      throw stampHttpError(
        new Error(`LLM API ${res.status}: ${text.slice(0, 200)}`),
        res.status,
        res.headers.get('retry-after'),
      );
    }

    let json = (await res.json()) as ChatCompletionResponse;
    const cutOff = (reply: ChatCompletionResponse): boolean => {
      const choice = reply.choices?.[0];
      return choice?.finish_reason ? choice.finish_reason === 'length' : endsInsideJson(choice?.message?.content);
    };
    if (cutOff(json)) {
      // Never the same request again: once with twice the limit (#917).
      body.max_completion_tokens = (body.max_completion_tokens as number) * 2;
      const retry = await post().catch(() => null);
      const second = retry?.ok ? ((await retry.json().catch(() => null)) as ChatCompletionResponse | null) : null;
      // Only an answer with a stop reason, or a whole one, replaces the cut-off one.
      if (second?.choices?.[0]?.finish_reason || (second?.choices?.[0]?.message?.content && !cutOff(second))) json = second;
    }
    if (cutOff(json)) {
      throw new LLMTruncatedError(config.model, body.max_completion_tokens as number, 'length');
    }
    const content = json.choices?.[0]?.message?.content ?? null;

    // 3.3.12-rc.6: loud-on-empty. If the provider returned a 200 with
    // empty content, this almost always means a missing response_format
    // hint or a content-filter. Without this log the silent-empty
    // failure mode (Python rc.23 / plugin rc.5) is invisible to ops.
    if (content === '' || content === null) {
      // Lazy import to avoid circular dep with the registered logger.
      // Fall back to console.warn if logger unavailable.
      const warn = (msg: string) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (globalThis as any)?.console?.warn?.(msg);
        } catch {
          /* noop */
        }
      };
      warn(
        `[totalreclaw][llm-client] provider=${hostOf(config.baseUrl)} model=${config.model} ` +
          `returned empty content (status=200). ` +
          `If using z.ai/GLM/OpenAI-compat, check response_format hint is being sent.`,
      );
    }

    return content;
  } catch (err) {
    // Wrap preserving any httpStatus / retryAfterHeader stamped above.
    if (err instanceof LLMTruncatedError) throw err;
    throw wrapLlmError(err);
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages API chat completion
// ---------------------------------------------------------------------------

async function chatCompletionAnthropic(
  config: LLMClientConfig,
  messages: ChatMessage[],
  maxTokens: number,
  timeoutMs: number,
  warn: (message: string) => void,
): Promise<string | null> {
  const url = `${config.baseUrl}/messages`;

  // Anthropic requires system prompt to be a top-level param, not in messages
  let system: string | undefined;
  const apiMessages: Array<{ role: string; content: string }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      system = msg.content;
    } else {
      apiMessages.push({ role: msg.role, content: msg.content });
    }
  }

  // No `temperature` and no `thinking`: current Claude models answer 400 to
  // some values of each, and no value works on every model (#917).
  const limit = Math.max(maxTokens, ANTHROPIC_MIN_MAX_TOKENS);
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: limit,
    messages: apiMessages,
  };

  if (system) {
    body.system = system;
  }

  try {
    const post = () => fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let res = await post();
    // Claude 3.x and some compatible hosts cap output below the floor and answer
    // 400. Ask once more with the caller's own limit, which worked before (#917).
    if (res.status === 400 && body.max_tokens !== maxTokens && /max_tokens/.test(await res.clone().text().catch(() => ''))) {
      body.max_tokens = maxTokens;
      res = await post();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Part 1.3: carry the status + Retry-After header (Anthropic also returns
      // Retry-After on 429) so the retry loop can honor it.
      throw stampHttpError(
        new Error(`Anthropic API ${res.status}: ${text.slice(0, 200)}`),
        res.status,
        res.headers.get('retry-after'),
      );
    }

    let json = (await res.json()) as AnthropicMessagesResponse;
    // A cut-off reply: never the same request again. Once with twice the limit;
    // a model that refuses that leaves the reply cut off (#917).
    const cutOff = (reply: AnthropicMessagesResponse): boolean =>
      reply.stop_reason
        ? reply.stop_reason === 'max_tokens'
        : endsInsideJson(reply.content?.find((block) => block.type === 'text')?.text);
    if (cutOff(json)) {
      body.max_tokens = (body.max_tokens as number) * 2;
      const retry = await post().catch(() => null);
      // Only an answer with a stop reason, or a whole one, replaces the cut-off one.
      const second = retry?.ok ? ((await retry.json().catch(() => null)) as AnthropicMessagesResponse | null) : null;
      if (second?.stop_reason || (second?.content?.some((block) => block.text) && !cutOff(second))) json = second;
    }
    if (cutOff(json) || json.stop_reason === 'model_context_window_exceeded') {
      throw new LLMTruncatedError(config.model, body.max_tokens as number, json.stop_reason ?? 'no stop reason');
    }
    if (json.stop_reason === 'refusal') warn('LLM reply ended with stop_reason=refusal');
    const textBlock = json.content?.find((block) => block.type === 'text');
    return textBlock?.text ?? null;
  } catch (err) {
    // Wrap preserving any httpStatus / retryAfterHeader stamped above.
    if (err instanceof LLMTruncatedError) throw err;
    throw wrapLlmError(err);
  }
}

// ---------------------------------------------------------------------------
// Embedding (re-exported from local ONNX module)
// ---------------------------------------------------------------------------

// Embeddings are now generated locally via @huggingface/transformers
// (Harrier-OSS-v1-270M ONNX model). No API key needed. The native deps +
// model are lazy-fetched from a pinned GitHub Release on first call —
// see embedding.ts + embedder-loader.ts.
export {
  generateEmbedding,
  getEmbeddingDims,
  getEmbeddingModelId,
  configureEmbedder,
  // 3.3.3-rc.1 (#187): pre-pair bundle prefetch
  prefetchEmbedderBundle,
} from '../embedding/embedding.js';
