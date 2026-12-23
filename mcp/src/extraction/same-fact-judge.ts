/**
 * Same-fact judge runner (plan section 4) for the MCP server's own LLM.
 *
 * Core owns the prompt, the answer parser and the plan/resolve rules
 * (`judgePrompt`, `parseJudgeAnswer`, `planJudgedWrite`, `resolveJudgedWrite`).
 * This module only makes the LLM calls between plan and resolve, inside a
 * budget, and never logs fact text.
 */

import { chatCompletion, resolveLLMConfig, type LLMClientConfig, type ChatCompletionOptions } from './llm-client.js';

export const JUDGE_LIMITS = {
  callTimeoutMs: 8_000,
  cycleBudgetMs: 20_000,
  maxCalls: 8,
  maxParallel: 4,
  maxTokens: 2_000,
} as const;

export type Relation = 'SAME' | 'SUBSET' | 'SUPERSET' | 'UPDATE' | 'NEGATION' | 'RELATED' | 'UNRELATED';
export const RELATIONS: readonly Relation[] = ['SAME', 'SUBSET', 'SUPERSET', 'UPDATE', 'NEGATION', 'RELATED', 'UNRELATED'];

/** `TOTALRECLAW_SAME_FACT_JUDGE` = off | 0 | false | no turns the judge off (QA and incidents; undocumented for users). */
export function judgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.TOTALRECLAW_SAME_FACT_JUDGE;
  if (typeof v !== 'string') return true;
  return !['off', '0', 'false', 'no'].includes(v.trim().toLowerCase());
}

export type FormatMode = 'json_schema' | 'json_object' | 'none';

export interface JudgeRequest {
  system: string;
  user: string;
  /** Starting format mode; a step-down the process already made (a 400/422) wins when it is lower. */
  format: FormatMode;
  timeoutMs: number;
  /** Aborted when the runner's timer wins, so a timed-out pair cannot keep (or retry) its HTTP request. */
  signal?: AbortSignal;
}

/** One LLM call: the raw reply, or null. May throw (timeout, HTTP error). */
export type JudgeComplete = (req: JudgeRequest) => Promise<string | null>;

export interface JudgeCore {
  judgePrompt(existing: string, candidate: string): string;
  parseJudgeAnswer(raw: string): string;
}

export interface JudgeBudget {
  startedAt: number;
  calls: number;
  /** Counters for the cycle summary line. */
  judged: number;
  superseded: number;
  fallback: number;
}

export function newBudget(now: () => number = Date.now): JudgeBudget {
  return { startedAt: now(), calls: 0, judged: 0, superseded: 0, fallback: 0 };
}

export interface JudgePairInput {
  text: string;
}

function parseRelation(core: JudgeCore, raw: string | null): Relation | null {
  if (raw == null) return null;
  const parsed = JSON.parse(core.parseJudgeAnswer(raw)) as string | null;
  return parsed && (RELATIONS as readonly string[]).includes(parsed) ? (parsed as Relation) : null;
}

/**
 * Verdicts for `pairs`, in pair order (`null` = no answer: budget, timeout,
 * error or an unparseable reply, so the rules decide that pair).
 */
export async function judgePairs(
  core: JudgeCore,
  complete: JudgeComplete,
  candidateText: string,
  pairs: JudgePairInput[],
  budget: JudgeBudget,
  opts: { now?: () => number; format?: () => FormatMode; log?: (line: string) => void } = {},
): Promise<Array<Relation | null>> {
  const now = opts.now ?? Date.now;
  const verdicts: Array<Relation | null> = pairs.map(() => null);

  const runOne = async (i: number): Promise<void> => {
    const remaining = JUDGE_LIMITS.cycleBudgetMs - (now() - budget.startedAt);
    if (budget.calls >= JUDGE_LIMITS.maxCalls || remaining <= 0) return; // does not fit: rules decide
    budget.calls++;
    const timeoutMs = Math.min(JUDGE_LIMITS.callTimeoutMs, remaining);
    try {
      const prompt = JSON.parse(core.judgePrompt(pairs[i].text, candidateText)) as { system: string; user: string };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ctl = new AbortController();
      try {
        const raw = await Promise.race([
          complete({ ...prompt, format: opts.format?.() ?? 'json_schema', timeoutMs, signal: ctl.signal }),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              ctl.abort();
              resolve(null);
            }, timeoutMs + 50);
          }),
        ]);
        verdicts[i] = parseRelation(core, raw);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      // Never the text: only the error class/message of the transport.
      opts.log?.(`same-fact judge: call failed (${err instanceof Error ? err.message.slice(0, 80) : 'error'})`);
      verdicts[i] = null;
    }
  };

  for (let start = 0; start < pairs.length; start += JUDGE_LIMITS.maxParallel) {
    const chunk = pairs.slice(start, start + JUDGE_LIMITS.maxParallel).map((_, k) => runOne(start + k));
    await Promise.all(chunk);
  }
  return verdicts;
}

const RELATION_SCHEMA_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'same_fact_relation',
    strict: true,
    schema: {
      type: 'object',
      properties: { relation: { type: 'string', enum: [...RELATIONS] } },
      required: ['relation'],
      additionalProperties: false,
    },
  },
} as const;

let _formatMode: FormatMode = 'json_schema';
/** Test hook. */
export function resetFormatMode(): void {
  _formatMode = 'json_schema';
}
export function currentFormatMode(): FormatMode {
  return _formatMode;
}

// Anchored on the status prefix chatCompletion's OpenAI path throws; a 400 body that names `temperature` is not a format problem.
const FORMAT_REJECTED = /^LLM call failed: LLM API (400|422):/;
const NAMES_TEMPERATURE = /temperature/i;
const LADDER: readonly FormatMode[] = ['json_schema', 'json_object', 'none'];

/**
 * An OpenAI reasoning model (`o1`, `o3`, `gpt-5*`). Model ids on OpenRouter are vendor-prefixed
 * (`openai/gpt-5-mini`): the part after the last `/` is matched, and only for `openai/` or no prefix,
 * so `anthropic/...` or `meta/...` ids never match.
 */
export function isOpenAIReasoningModel(model: string): boolean {
  const i = model.lastIndexOf('/');
  const vendor = i >= 0 ? model.slice(0, i) : '';
  const name = i >= 0 ? model.slice(i + 1) : model;
  return (vendor === '' || vendor === 'openai') && /^(o\d|gpt-5)/.test(name);
}

/**
 * Real completion over the server's LLM config: temperature 0, 2000 max
 * tokens, one attempt (no retry loop), strict schema -> JSON mode -> nothing
 * (a 400/422 steps down and sticks for the process), effort low where the API
 * has it. Anthropic-format configs get no format setting. OpenAI reasoning models (the effort case) get no
 * `temperature` at all, because they reject a non-default one.
 */
export function makeLLMComplete(
  config: LLMClientConfig,
  chat: typeof chatCompletion = chatCompletion,
): JudgeComplete {
  const reasoningModel = config.apiFormat === 'openai' && isOpenAIReasoningModel(config.model);
  // OpenAI takes `reasoning_effort`; OpenRouter takes `reasoning: { effort }`. Other hosts get neither.
  const effortStyle: 'openai' | 'openrouter' | null = !reasoningModel
    ? null
    : config.baseUrl.includes('api.openai.com')
      ? 'openai'
      : config.baseUrl.includes('openrouter.ai')
        ? 'openrouter'
        : null;
  return async (req) => {
    const messages = [
      { role: 'system' as const, content: req.system },
      { role: 'user' as const, content: req.user },
    ];
    const call = (mode: FormatMode): Promise<string | null> => {
      const options: ChatCompletionOptions = {
        maxTokens: JUDGE_LIMITS.maxTokens,
        temperature: 0,
        timeoutMs: req.timeoutMs,
        retry: { attempts: 1 },
        ...(req.signal ? { signal: req.signal } : {}),
      };
      if (config.apiFormat === 'openai') {
        if (mode === 'json_schema') options.responseFormat = RELATION_SCHEMA_FORMAT as unknown as Record<string, unknown>;
        else if (mode === 'json_object') options.responseFormat = { type: 'json_object' };
        if (effortStyle) {
          if (effortStyle === 'openai') options.reasoningEffort = 'low';
          else options.reasoning = { effort: 'low' };
          options.omitTemperature = true;
        }
      }
      return chat(config, messages, options);
    };
    let mode: FormatMode =
      config.apiFormat === 'openai'
        ? LADDER[Math.max(LADDER.indexOf(req.format), LADDER.indexOf(_formatMode))]
        : 'none';
    for (;;) {
      try {
        return await call(mode);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mode === 'none' || !FORMAT_REJECTED.test(msg) || NAMES_TEMPERATURE.test(msg)) throw err;
        mode = mode === 'json_schema' ? 'json_object' : 'none';
        _formatMode = mode;
      }
    }
  };
}

/** The server's judge completion, or null when no LLM is configured. */
export function resolveJudgeComplete(): JudgeComplete | null {
  const config = resolveLLMConfig();
  return config ? makeLLMComplete(config) : null;
}
