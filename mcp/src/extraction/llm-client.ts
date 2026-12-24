/**
 * TotalReclaw MCP-server - Extraction LLM Client
 *
 * Ported verbatim from `skill/plugin/llm-client.ts` (mcp-server 3.3.0-rc.3,
 * MCP-first autonomous extraction pivot). The plugin file is the canonical
 * source — keep them in sync. Local divergences:
 *   - imports `EXTRACTION_CONFIG` (from `./config.js` here) instead of the
 *     plugin's `CONFIG`.
 *   - drops the `./embedding.js` re-export at the bottom (mcp-server's
 *     embedding module lives at `../subgraph/embedding.js` and is loaded
 *     by the existing on-chain pipeline; the extraction LLM doesn't need
 *     embeddings).
 *
 * Auto-detects the user's LLM provider from OpenClaw's config and derives a
 * cheap extraction model. Supports OpenAI-compatible APIs and Anthropic's
 * Messages API. No external dependencies — uses native fetch().
 */

import { llmErrorLabel } from './llm-error-label.js';

import { EXTRACTION_CONFIG as CONFIG } from './config.js';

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
      refusal?: string | null;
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
}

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
  gemini:     ['gemini', 'google'],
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
 *   gpt-4.1-mini, claude-haiku-4-5, gemini-flash-lite, glm-4.5-flash, o4-mini
 */
const CHEAP_INDICATOR_RE = new RegExp(
  `(?:^|[-_/.])(?:${CHEAP_INDICATORS.join('|')})(?:[-_/.]|$)`,
  'i',
);

/**
 * Default cheap extraction model per provider. Exported so callers that
 * resolve a provider WITHOUT knowing the user's primary model (e.g. the
 * auth-profiles.json path) can still pick a sensible model.
 *
 * 3.3.1 update: haiku is now `claude-haiku-4-5-20251001` (latest cheap
 * Claude as of 2026-04). glm-4.5-flash stays the zai extraction default.
 */
export const CHEAP_MODEL_BY_PROVIDER: Record<string, string> = {
  zai: 'glm-4.5-flash',
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-4.1-mini',
  gemini: 'gemini-flash-lite',
  google: 'gemini-flash-lite',
  mistral: 'mistral-small-latest',
  groq: 'llama-3.3-70b-versatile',
  deepseek: 'deepseek-chat',
  openrouter: 'anthropic/claude-haiku-4-5-20251001',
  xai: 'grok-2',
  together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  cerebras: 'llama3.3-70b',
};

/**
 * Derive a cheap/fast model suitable for fact extraction, given the user's
 * provider and primary (potentially expensive) model.
 */
export function deriveCheapModel(provider: string, primaryModel: string): string {
  // If already on a cheap model, use it as-is.
  // Word-boundary match to avoid false positives (see CHEAP_INDICATOR_RE).
  if (CHEAP_INDICATOR_RE.test(primaryModel)) {
    return primaryModel;
  }

  // Derive based on provider naming conventions
  const fromTable = CHEAP_MODEL_BY_PROVIDER[provider];
  if (fromTable) return fromTable;

  // Fallback: use the primary model (best-effort — caller may still work)
  return primaryModel;
}

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

export type NoAnswerReason = 'no_model' | 'model_refused' | 'failed' | 'empty' | 'refused' | 'unreadable';

/**
 * No model has read the text. Never the same as an answer without facts (#1061).
 * An outage is `LLMUpstreamOutageError`, a cut-off reply `LLMTruncatedError`.
 */
export class NoAnswerError extends Error {
  constructor(readonly reason: NoAnswerReason, readonly status?: number) {
    super(`no answer from the model (${reason}${status ? `, HTTP ${status}` : ''})`);
    this.name = 'NoAnswerError';
  }

  /** False when it says nothing about the text: no try is counted. */
  get counted(): boolean {
    return this.reason !== 'no_model' && this.reason !== 'model_refused';
  }
}

/** Why the last extraction got no answer, or null after one that did. For `totalreclaw_status`. */
let _lastFailure: Error | null = null;

export function noteExtraction(failure: Error | null): void {
  _lastFailure = failure;
}

export function lastExtractionFailure(): Error | null {
  return _lastFailure;
}

/**
 * Error codes that say the account or the plan cannot be used until the user or
 * the provider changes that. They say nothing about the text that was sent.
 * From the error pages of OpenAI, Anthropic and z.ai.
 */
const ACCOUNT_BLOCKED_CODES = new Set([
  // OpenAI, `error.code` or `error.type`
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded',
  // Anthropic, `error.type` or `error.details.error_code`
  'billing_error', 'enforced_spend_limit_reached', 'credit_balance_too_low',
  // z.ai, `error.code`: no balance, package ended or not for this use, limit reached
  '1113', '1308', '1309', '1310', '1311', '1313', '1314', '1315', '1316', '1317', '1318', '1319', '1320', '1321',
]);
/** Anthropic answers these two with a 400 that has no code, only this start of the message. */
const ACCOUNT_BLOCKED_MESSAGES = ['Your credit balance is too low', 'You have reached your specified'];

/** Whether an error answer (status and whole body) is one of the above. */
export function isAccountBlocked(status: number, body: string): boolean {
  if (status !== 400 && status !== 402 && status !== 429) return false;
  try {
    const json = JSON.parse(body) as Record<string, any> | null;
    const error = json?.error ?? json;
    const codes = [error?.code, error?.type, error?.details?.error_code];
    if (codes.some((code) => code !== undefined && ACCOUNT_BLOCKED_CODES.has(String(code)))) return true;
    const message: unknown = error?.message;
    return typeof message === 'string' && ACCOUNT_BLOCKED_MESSAGES.some((start) => message.startsWith(start));
  } catch {
    return false;
  }
}

/** The error for an answer that is not OK. Its message holds only the start of the body. */
function providerError(api: string, status: number, body: string): Error {
  const error = new Error(`${api} ${status}: ${body.slice(0, 200)}`);
  return isAccountBlocked(status, body) ? Object.assign(error, { blockedStatus: status }) : error;
}

/** How long a refused model is left alone, unless its key, name or address changes. */
export const MODEL_REFUSED_PAUSE_MS = 30 * 60 * 1000;

/** In memory only: it holds the key. */
let _refused: { status: number; config: string; until: number } | null = null;

const configId = (c: LLMClientConfig): string => `${c.baseUrl}\n${c.model}\n${c.apiKey}`;

/** The refusal was about one text, not about the key: it holds nothing back. */
export function forgetModelRefused(): void {
  _refused = null;
}

export function noteModelRefused(config: LLMClientConfig, status: number): void {
  _refused = { status, config: configId(config), until: Date.now() + MODEL_REFUSED_PAUSE_MS };
}

/** The HTTP status of a refusal that still holds for the configured model, else null. */
export function modelRefusedStatus(): number | null {
  const config = resolveLLMConfig();
  if (!_refused || !config || configId(config) !== _refused.config || Date.now() >= _refused.until) return null;
  return _refused.status;
}

let _cachedConfig: LLMClientConfig | null = null;
let _initialized = false;
let _logger: { warn: (msg: string) => void; info?: (msg: string) => void } | null = null;

/** Harvested auth-profile key entry — same shape as llm-profile-reader. */
export interface AuthProfileKeyInput {
  provider: string;
  apiKey: string;
  /** The address stored with the key, when the file has one. */
  baseUrl?: string;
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
 * Build an LLMClientConfig for a known provider + apiKey, picking a
 * cheap default model if none is specified. Returns null if the
 * provider is unknown and no baseUrl is available.
 */
function buildConfigForProvider(
  provider: string,
  apiKey: string,
  opts: {
    baseUrlOverride?: string;
    modelOverride?: string;
    primaryModelHint?: string;
    apiFormatOverride?: 'openai' | 'anthropic';
    configuredModels?: ReadonlyArray<ConfiguredModel>;
  } = {},
): LLMClientConfig | null {
  // zai's base URL is resolved via `getZaiBaseUrl()` (reads CONFIG) so
  // the `ZAI_BASE_URL` env override takes effect even when this helper is
  // called with no `baseUrlOverride` (i.e. the env-var fallback tier in
  // initLLMClient).
  const defaultForProvider =
    provider === 'zai' ? getZaiBaseUrl() : PROVIDER_BASE_URLS[provider] ?? '';
  const baseUrl = (opts.baseUrlOverride ?? defaultForProvider).replace(/\/+$/, '');
  if (!baseUrl) return null;
  const hint = opts.primaryModelHint;
  const model =
    opts.modelOverride ??
    (hint && CHEAP_INDICATOR_RE.test(hint) ? hint : null) ??
    selectCheapestConfiguredModel(opts.configuredModels) ??
    (hint ? deriveCheapModel(provider, hint) : CHEAP_MODEL_BY_PROVIDER[provider]);
  if (!model) return null;
  const apiFormat: 'openai' | 'anthropic' =
    opts.apiFormatOverride ?? (provider === 'anthropic' ? 'anthropic' : 'openai');
  return { apiKey, baseUrl, model, apiFormat };
}

type AgentModel = { id?: unknown; default?: unknown; model?: unknown };

/** The agents of `agents.list` (an array) or `agents.entries` (by id). */
function agentList(agents: unknown): AgentModel[] {
  const a = agents as { list?: unknown; entries?: unknown } | undefined;
  if (Array.isArray(a?.list)) return a.list as AgentModel[];
  return Object.entries((a?.entries ?? {}) as Record<string, AgentModel>).map(([id, entry]) => ({ ...entry, id }));
}

const defaultAgent = (list: AgentModel[]): AgentModel | undefined =>
  list.find((a) => a?.default === true) ?? list.find((a) => a?.id === 'main') ?? list[0];

/** A model setting (a string or `{ primary }`, maybe an alias) as "provider/model". */
function modelRef(set: unknown, agents: unknown): string | undefined {
  const name = typeof set === 'string' ? set : (set as { primary?: unknown } | undefined)?.primary;
  if (typeof name !== 'string' || !name.trim()) return undefined;
  if (name.includes('/')) return name.trim();
  const models = (agents as { defaults?: { models?: Record<string, { alias?: unknown }> } } | undefined)?.defaults?.models;
  return Object.entries(models ?? {}).find(([, m]) => m?.alias === name.trim())?.[0] ?? name.trim();
}

/**
 * OpenClaw's main model as "provider/model": the default agent's own model,
 * else `agents.defaults.model`.
 */
export function mainModelRef(agents: unknown): string | undefined {
  const defaults = (agents as { defaults?: { model?: unknown } } | undefined)?.defaults;
  return modelRef(defaultAgent(agentList(agents))?.model, agents) ?? modelRef(defaults?.model, agents);
}

/** Other names OpenClaw and its profile files use for a provider. */
const PROVIDER_ALIASES: Record<string, string> = { google: 'gemini', 'z.ai': 'zai', 'z-ai': 'zai', zhipu: 'zai', 'x.ai': 'xai' };
const canonicalProvider = (name: string): string => PROVIDER_ALIASES[name.toLowerCase()] ?? name.toLowerCase();
const providerOf = (ref: string | undefined): string => {
  const slash = ref?.indexOf('/') ?? -1;
  return slash > 0 ? canonicalProvider(ref!.slice(0, slash)) : '';
};

let _agents: unknown;
/** True when `extraction.llm` names where all chats go. */
let _oneChoice = false;

/**
 * Why this agent gets no automatic memory, or null. An agent with its own model
 * of another provider than the default model is not read: its chats would go to
 * a provider that was not chosen for them.
 */
export function agentMemoryOff(agentId: string | undefined): string | null {
  if (_oneChoice || !agentId) return null;
  const own = modelRef(agentList(_agents).find((a) => a?.id === agentId)?.model, _agents);
  if (!own) return null;
  const provider = providerOf(own);
  if (provider && provider === providerOf(mainModelRef(_agents))) return null;
  return `Automatic memory is off for agent "${agentId}": its model is of another provider than the default model. To use one model for all agents, set ${SET_EXTRACTION_LLM}.`;
}

/** The notes of `agentMemoryOff` for every configured agent. */
export function agentsOffNotes(): string[] {
  return agentList(_agents).map((a) => agentMemoryOff(String(a?.id ?? ''))).filter((note): note is string => !!note);
}

/** This computer or its own network: such a server is used without a key. */
function isLocalServer(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === 'host.docker.internal' ||
      host.endsWith('.local') || host.endsWith('.localhost') ||
      /^(127|10)\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
    );
  } catch {
    return false;
  }
}

let _noModel: string | null = null;

/** Why there is no model for extraction, and what to set. Null when there is one. */
export function noModelReason(): string | null {
  return _initialized && !_cachedConfig ? _noModel : null;
}

const SET_EXTRACTION_LLM = 'plugins.entries.totalreclaw.config.extraction.llm (provider, model, apiKey, baseUrl)';

/**
 * Choose the model for extraction. The chat text goes to one provider only:
 * the one in `extraction.llm`, else the one of OpenClaw's main model. Its key
 * is looked up in the provider config, the auth profiles and the environment;
 * a server on the local network needs none. Without it there is no extraction,
 * and `noModelReason()` says what to set. No other provider is ever used.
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
  /** `env` of openclaw.json: OpenClaw puts it into its own environment. */
  openclawEnv?: Record<string, unknown>;
  /** openclaw.json could not be read, so the main model is not known. */
  configProblem?: string;
  /** OpenClaw's `agents` settings, for agents with a model of their own. */
  agents?: unknown;
  logger?: { warn: (msg: string) => void; info?: (msg: string) => void };
}): void {
  _logger = options.logger ?? null;
  _initialized = true;
  _cachedConfig = null;
  _noModel = null;
  _agents = options.agents;
  _oneChoice = false;
  if (options.configProblem) {
    _noModel = options.configProblem;
    _logger?.warn(`TotalReclaw extraction LLM: ${_noModel}`);
    return;
  }

  const { pluginConfig, openclawProviders, authProfileKeys } = options;
  const primaryModel = mainModelRef(options.agents) ?? options.primaryModel;

  // Check if extraction is explicitly disabled
  const extraction = pluginConfig?.extraction as Record<string, unknown> | undefined;
  if (extraction?.enabled === false) {
    _noModel = 'Automatic extraction is off (extraction.enabled=false in the plugin config).';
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

  // "anthropic/claude-sonnet-4-5": the provider is the part before the first slash.
  const slash = primaryModel?.indexOf('/') ?? -1;
  const mainProvider = slash > 0 ? canonicalProvider(primaryModel!.slice(0, slash)) : '';
  const mainModel = slash > 0 ? primaryModel!.slice(slash + 1) : undefined;

  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const setProvider = text(llmOverride?.provider);
  const setUrl = text(llmOverride?.baseUrl);
  const setKey = text(llmOverride?.apiKey);
  const wanted = text(llmOverride?.model) ?? modelOverride;
  _oneChoice = !!(setProvider || setUrl || setKey);
  const provider = setProvider ? canonicalProvider(setProvider) : mainProvider;
  // The name the user wrote, not the one it stands for here.
  const shown = setProvider ?? primaryModel?.slice(0, slash) ?? provider;
  const none = (why: string, fix = `Set it, or set ${SET_EXTRACTION_LLM}.`): void => {
    _noModel = `${why} ${fix}`;
    _logger?.warn(`TotalReclaw extraction LLM: ${_noModel}`);
  };
  // A variable that this process does not have: nothing is guessed in its place.
  const unset = (value: string | undefined) => /\$\{([A-Za-z0-9_]+)\}/.exec(value ?? '')?.[1];
  const missing = unset(setProvider) ?? unset(setUrl);
  if (missing) {
    none(`The extraction.llm setting needs the variable ${missing}, which this server does not have.`, 'Set it for this server.');
    return;
  }
  if (!provider) {
    none('The provider of your main model is not known: agents.defaults.model.primary in openclaw.json has to name it as "provider/model".');
    return;
  }

  // An address without a name, on the local network: it is no provider's own.
  const unnamedLocal = !!setUrl && !setProvider && isLocalServer(setUrl);
  // The entry with exactly this name first, then one with another name for it.
  const entries = unnamedLocal ? [] : Object.entries(openclawProviders ?? {});
  const entry = (entries.find(([name]) => name === shown) ?? entries.find(([name]) => canonicalProvider(name) === provider))?.[1];
  const profiles = (authProfileKeys ?? []).filter((k) => canonicalProvider(k.provider) === provider).reverse();
  const profile = profiles.find((k) => k.profileId?.split(':')[0] === shown) ?? profiles[0];
  // A key stored with an address of its own goes to that address only.
  const profileUrl = !setUrl && !text(entry?.apiKey) ? text(profile?.baseUrl) : undefined;
  let baseUrl =
    setUrl ?? text(entry?.baseUrl) ?? profileUrl ??
    (provider === 'zai' ? getZaiBaseUrl() : PROVIDER_BASE_URLS[provider]) ??
    (provider === 'ollama' ? 'http://127.0.0.1:11434' : undefined);
  if (!baseUrl) {
    none(`No address is known for "${shown}".`);
    return;
  }
  if (unset(baseUrl)) {
    none(`The address of "${shown}" needs the variable ${unset(baseUrl)}, which this server does not have.`, 'Set it for this server.');
    return;
  }
  // Ollama's own address has no "/v1"; the calls below need it.
  if (!setUrl && (provider === 'ollama' || entry?.api === 'ollama')) {
    baseUrl = `${baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1`;
  }
  // Without a key only where the user named the server (or it is Ollama's own).
  // An Ollama server has none, under any name the user gave it.
  const named = !!setUrl || !!text(entry?.baseUrl);
  const ollama = provider === 'ollama' || entry?.api === 'ollama';
  const local = ollama ? named || isLocalServer(baseUrl) : named && isLocalServer(baseUrl);

  // A stored key goes to the provider's own address, or to one set together with its name.
  const stored = !setUrl || !!setProvider;
  // Some files hold the name of a variable where the key belongs.
  const real = (key: string | undefined) => (key && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(key) ? undefined : key);
  const names = PROVIDER_KEY_NAMES[provider] ?? [];
  const envKey =
    names.map((name) => CONFIG.llmApiKeys[name]).find(Boolean) ??
    names.map((name) => text(options.openclawEnv?.[`${name.toUpperCase()}_API_KEY`])).find(Boolean);
  const profileFits = !text(profile?.baseUrl) || text(profile?.baseUrl)!.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '');
  const sources: Array<[string, string | undefined]> = [
    ['plugin config override', setKey],
    ['OpenClaw provider config', stored ? real(text(entry?.apiKey)) : undefined],
    ['auth-profiles.json', stored && profileFits ? real(profile?.apiKey) : undefined],
    ['env var', stored ? envKey : undefined],
  ];
  const [source, apiKey] = sources.find(([, key]) => key) ?? (local ? ['local server, no key', ''] : [undefined, undefined]);
  if (apiKey === undefined) {
    if (!stored) {
      none('extraction.llm.baseUrl is set without a provider, so no stored key is sent there.', 'Set extraction.llm.provider or extraction.llm.apiKey.');
    } else {
      none(`No API key was found for "${shown}" in the OpenClaw provider config, the auth profiles or the environment.`);
    }
    return;
  }

  const mainHint = provider === mainProvider ? mainModel : undefined;
  const config = buildConfigForProvider(provider, apiKey, {
    baseUrlOverride: baseUrl,
    // On a local server the user's own model is used: another listed one may
    // run elsewhere (an Ollama ":cloud" model).
    modelOverride: wanted ?? (local ? mainHint : undefined),
    primaryModelHint: mainHint,
    configuredModels: entry?.models,
    apiFormatOverride: entry?.api === 'anthropic-messages' || (provider === 'anthropic' && !unnamedLocal) ? 'anthropic' : 'openai',
  });
  if (!config) {
    none(`No model is known for "${shown}".`);
    return;
  }
  _cachedConfig = config;
  _logger?.info?.(`TotalReclaw extraction LLM: resolved ${provider}/${config.model} (${source})`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The config `initLLMClient()` chose, or null.
 */
export function resolveLLMConfig(): LLMClientConfig | null {
  return _cachedConfig;
}

/**
 * Options for chatCompletion. `retry` controls the 429 + timeout backoff
 * loop. Defaults to 5 attempts with 2s → 4s → 8s → 16s → 32s backoff
 * (total budget ~62s) — rc.1/rc.2 QA showed multi-minute upstream outages
 * that blew through the rc.2 7s budget. Configurable via
 * `TOTALRECLAW_LLM_RETRY_BUDGET_MS` env (cap on cumulative retry-delay).
 */
export interface ChatCompletionOptions {
  maxTokens?: number;
  temperature?: number;
  /**
   * Retry behaviour. Defaults mirror the rc.3 budget: 5 attempts, 2s base
   * delay, exponential. Set `attempts: 0` (or `1`) to disable retry. Pass
   * a `logger` for visibility; without one, retries are silent.
   *
   * `budgetMs` caps the cumulative retry-delay time — after an attempt
   * fails, we compute the next delay and skip it (falling through to the
   * give-up path) if adding it would exceed the budget. Defaults to the
   * value read from `TOTALRECLAW_LLM_RETRY_BUDGET_MS` at module load,
   * which itself defaults to 60_000ms.
   */
  retry?: {
    attempts?: number;
    baseDelayMs?: number;
    budgetMs?: number;
  };
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
    debug?: (msg: string) => void;
  };
  /** Timeout per attempt in ms (default 120_000 for Claude in either API format, else 30_000). */
  timeoutMs?: number;
  /** OpenAI-format only: `response_format` body field (JSON mode or a strict JSON schema). Ignored for Anthropic. */
  responseFormat?: Record<string, unknown>;
  /** OpenAI-format only: `reasoning_effort` body field, for models that have it. Ignored for Anthropic. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** OpenAI format only: `reasoning` body field (OpenRouter's form, `{ effort }`). Ignored for Anthropic. */
  reasoning?: Record<string, unknown>;
  /** OpenAI format only: leave `temperature` out of the body (reasoning models reject a non-default one). */
  omitTemperature?: boolean;
  /** Abort the in-flight HTTP request (both formats). */
  signal?: AbortSignal;
  /**
   * A refusal or a filtered reply rejects with `NoAnswerError`, and a reply cut
   * off at its length limit with `LLMTruncatedError`, whatever the model.
   */
  strictAnswer?: boolean;
}

/**
 * Default retry budget in ms. Configurable via
 * `TOTALRECLAW_LLM_RETRY_BUDGET_MS` env var — read by `config.ts`. Callers
 * can override per-call via `retry.budgetMs`. 60_000ms covers ~8 minutes
 * worth of upstream outages with the 2s→32s schedule.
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
 * Detect the "Insufficient balance" error shape from zai. Matches both
 * the exact production wording ("Insufficient balance or no resource
 * package. Please recharge.") and the short "no resource package" variant
 * we've seen in some historical responses.
 */
export function isZaiBalanceError(errorMessage: string): boolean {
  const m = errorMessage.toLowerCase();
  return m.includes('insufficient balance') || m.includes('no resource package');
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
 * Call the LLM chat completion endpoint.
 *
 * Supports both OpenAI-compatible format and Anthropic Messages API,
 * determined by `config.apiFormat`.
 *
 * 3.3.1-rc.3 — lifts the retry budget 5 attempts × (2s/4s/8s/16s/32s), total
 * ~62s. Configurable via `TOTALRECLAW_LLM_RETRY_BUDGET_MS`. Adds zai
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
  const claude = config.apiFormat === 'anthropic' || isClaudeViaOpenAIFormat(config.model);
  const timeoutMs = options?.timeoutMs ?? (claude ? ANTHROPIC_TIMEOUT_MS : 30_000);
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

  // One-shot flag: we only auto-fallback zai once per chatCompletion call
  // to prevent ping-pong between the two endpoints if both reject.
  let zaiFallbackAttempted = false;

  const callOnce = (): Promise<string | null> =>
    activeConfig.apiFormat === 'anthropic'
      ? chatCompletionAnthropic(activeConfig, messages, maxTokens, timeoutMs, warn, options?.signal, options?.strictAnswer)
      : chatCompletionOpenAI(activeConfig, messages, maxTokens, temperature, timeoutMs, {
          responseFormat: options?.responseFormat,
          reasoningEffort: options?.reasoningEffort,
          reasoning: options?.reasoning,
          omitTemperature: options?.omitTemperature,
          signal: options?.signal,
          strictAnswer: options?.strictAnswer,
        });

  let lastErr: unknown;
  let cumulativeDelayMs = 0;
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const startedAt = Date.now();
    try {
      return await callOnce();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      lastStatus = parseHttpStatus(msg) ?? lastStatus;

      // Not retried: the same request would be cut off again. Logged here so
      // that callers without a logger, or that swallow errors, still say why.
      if (err instanceof LLMTruncatedError) {
        warn(err.message);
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

      // The account cannot be used (no credit, spend limit, plan ended): no
      // retry helps. After the z.ai hop, which may find the other endpoint paid.
      const blockedStatus = (err as { cause?: { blockedStatus?: number } } | null)?.cause?.blockedStatus;
      if (blockedStatus) {
        warn(`the provider says the account cannot be used (HTTP ${blockedStatus})`);
        throw new NoAnswerError('model_refused', blockedStatus);
      }

      const retryable = isRetryable(msg);
      // A call that took this long can still be billed, whether it ended in a timeout or a slow
      // 429/502/503/504, so a long wait is repeated once at most (#917).
      if (Date.now() - startedAt > LONG_WAIT_MS) longWaits++;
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

      // Compute next delay, but respect the cumulative retry-budget cap.
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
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
      if (attempt === 1) {
        logger?.info?.(
          `chatCompletion: retrying after transient failure (attempt ${attempt}/${attempts}, wait ${delayMs}ms): ${llmErrorLabel(err)}`,
        );
      } else {
        logger?.debug?.(
          `chatCompletion: retry attempt ${attempt}/${attempts} (wait ${delayMs}ms): ${llmErrorLabel(err)}`,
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
 * An OpenAI reasoning model (`o1`, `o3`, `gpt-5*`). Model ids on OpenRouter are vendor-prefixed
 * (`openai/gpt-5-mini`): the part after the last `/` is matched, and only for `openai/` or no prefix,
 * so `anthropic/...` or `meta/...` ids never match.
 */
export function isOpenAIReasoningModel(model: string): boolean {
  const i = model.lastIndexOf('/');
  const vendor = i >= 0 ? model.slice(0, i).toLowerCase() : '';
  const name = i >= 0 ? model.slice(i + 1) : model;
  return (vendor === '' || vendor === 'openai') && /^(o\d|gpt-5)/i.test(name);
}

/**
 * Claude behind an OpenAI-format API such as OpenRouter, recognised by "claude" anywhere in the
 * model name: it thinks, rejects `temperature`, and needs the higher limit (#917).
 */
function isClaudeViaOpenAIFormat(model: string): boolean {
  return model.toLowerCase().includes('claude');
}

/** OpenAI-format models that answer 400 to a `temperature`: Claude via OpenRouter (#917) and OpenAI reasoning models. */
function rejectsTemperature(model: string): boolean {
  return isClaudeViaOpenAIFormat(model) || isOpenAIReasoningModel(model);
}

/** The per-attempt timeout, plus the caller's abort signal when there is one. */
function withAbort(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  const ctl = new AbortController();
  const abort = (): void => ctl.abort();
  if (signal.aborted || timeout.aborted) ctl.abort();
  signal.addEventListener('abort', abort, { once: true });
  timeout.addEventListener('abort', abort, { once: true });
  return ctl.signal;
}

async function chatCompletionOpenAI(
  config: LLMClientConfig,
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  timeoutMs: number,
  extra: { responseFormat?: Record<string, unknown>; reasoningEffort?: string; reasoning?: Record<string, unknown>; omitTemperature?: boolean; signal?: AbortSignal; strictAnswer?: boolean } = {},
): Promise<string | null> {
  const url = `${config.baseUrl}/chat/completions`;

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    ...(extra.omitTemperature || rejectsTemperature(config.model) ? {} : { temperature }),
    max_completion_tokens: isClaudeViaOpenAIFormat(config.model) ? Math.max(maxTokens, ANTHROPIC_MIN_MAX_TOKENS) : maxTokens,
  };
  if (extra.responseFormat) body.response_format = extra.responseFormat;
  if (extra.reasoningEffort) body.reasoning_effort = extra.reasoningEffort;
  if (extra.reasoning) body.reasoning = extra.reasoning;

  try {
    const post = () =>
      fetch(url, {
      // A redirect would send the chat and the key somewhere else.
      redirect: 'error',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: withAbort(timeoutMs, extra.signal),
      });
    let res = await post();
    // OpenRouter holds credit for the whole limit and answers 402 when the balance cannot cover it.
    // Ask once more with the caller's own limit, so an account that worked before still does (#917).
    if (res.status === 402 && isClaudeViaOpenAIFormat(config.model) && body.max_completion_tokens !== maxTokens) {
      body.max_completion_tokens = maxTokens;
      res = await post();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw providerError('LLM API', res.status, text);
    }

    let json = (await res.json()) as ChatCompletionResponse;
    if (isClaudeViaOpenAIFormat(config.model) && json.choices?.[0]?.finish_reason === 'length') {
      // Never the same request again: once with twice the limit (#917).
      body.max_completion_tokens = (body.max_completion_tokens as number) * 2;
      const retry = await post().catch(() => null);
      const second = retry?.ok ? ((await retry.json().catch(() => null)) as ChatCompletionResponse | null) : null;
      if (second?.choices?.[0]?.finish_reason) json = second;
    }
    if (isClaudeViaOpenAIFormat(config.model) && json.choices?.[0]?.finish_reason === 'length') {
      throw new LLMTruncatedError(config.model, body.max_completion_tokens as number, 'length');
    }
    const choice = json.choices?.[0];
    if (extra.strictAnswer) {
      if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) throw new NoAnswerError('refused');
      if (choice?.finish_reason === 'length') {
        throw new LLMTruncatedError(config.model, body.max_completion_tokens as number, 'length');
      }
    }
    return choice?.message?.content ?? null;
  } catch (err) {
    if (err instanceof LLMTruncatedError || err instanceof NoAnswerError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`LLM call failed: ${msg}`, { cause: err });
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
  signal?: AbortSignal,
  strictAnswer?: boolean,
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
      // A redirect would send the chat and the key somewhere else.
      redirect: 'error',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: withAbort(timeoutMs, signal),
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
      throw providerError('Anthropic API', res.status, text);
    }

    let json = (await res.json()) as AnthropicMessagesResponse;
    // A cut-off reply: never the same request again. Once with twice the limit;
    // a model that refuses that leaves the reply cut off (#917).
    if (json.stop_reason === 'max_tokens') {
      body.max_tokens = (body.max_tokens as number) * 2;
      const retry = await post().catch(() => null);
      // Only an answer with a stop reason replaces the cut-off one.
      const second = retry?.ok ? ((await retry.json().catch(() => null)) as AnthropicMessagesResponse | null) : null;
      if (second?.stop_reason) json = second;
    }
    if (json.stop_reason === 'max_tokens' || json.stop_reason === 'model_context_window_exceeded') {
      throw new LLMTruncatedError(config.model, body.max_tokens as number, json.stop_reason);
    }
    if (json.stop_reason === 'refusal') {
      warn('LLM reply ended with stop_reason=refusal');
      if (strictAnswer) throw new NoAnswerError('refused');
    }
    const textBlock = json.content?.find((block) => block.type === 'text');
    return textBlock?.text ?? null;
  } catch (err) {
    if (err instanceof LLMTruncatedError || err instanceof NoAnswerError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`LLM call failed: ${msg}`, { cause: err });
  }
}

// Embeddings are NOT re-exported here — mcp-server has its own embedding
// pipeline at `../subgraph/embedding.js` (used by the on-chain submit
// path, not the extraction LLM). The plugin's llm-client.ts re-exports
// `generateEmbedding` etc. so plugin callers have one import surface for
// "all LLM things"; mcp-server keeps the two surfaces separate.
