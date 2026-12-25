/**
 * Same-fact judge runner (plan section 4) for the MCP server's own LLM.
 *
 * Core owns the prompt, the answer parser and the plan/resolve rules
 * (`judgePrompt`, `parseJudgeAnswer`, `planJudgedWrite`, `resolveJudgedWrite`).
 * This module only makes the LLM calls between plan and resolve, inside a
 * budget, and never logs fact text.
 */

import { llmErrorLabel } from './llm-error-label.js';
import { chatCompletion, resolveLLMConfig, isOpenAIReasoningModel, type LLMClientConfig, type ChatCompletionOptions } from './llm-client.js';

export { isOpenAIReasoningModel };

export const JUDGE_LIMITS = {
  callTimeoutMs: 8_000,
  cycleBudgetMs: 20_000,
  maxCalls: 8,
  /** Second questions about an UPDATE per cycle, not counted in `maxCalls` (as Hermes). */
  maxUpdateChecks: 4,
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
  /** The answer's JSON schema; default: the relation. */
  schema?: { name: string; schema: Record<string, unknown> };
  timeoutMs: number;
  /** Aborted when the runner's timer wins, so a timed-out pair cannot keep (or retry) its HTTP request. */
  signal?: AbortSignal;
}

/** One LLM call: the raw reply, or null. May throw (timeout, HTTP error). */
export type JudgeComplete = (req: JudgeRequest) => Promise<string | null>;

export interface JudgeCore {
  judgePrompt(existing: string, candidate: string): string;
  parseJudgeAnswer(raw: string): string;
  updateCheckPrompt(existing: string, candidate: string): string;
  parseUpdateCheck(raw: string): string;
}

export interface JudgeBudget {
  startedAt: number;
  calls: number;
  updateChecks: number;
  /** Pairs answered SEPARATE in this cycle: not asked, and not replaced, again. */
  separate?: Set<string>;
  /** Counters for the cycle summary line. */
  judged: number;
  superseded: number;
  fallback: number;
}

export function newBudget(now: () => number = Date.now): JudgeBudget {
  return { startedAt: now(), calls: 0, updateChecks: 0, judged: 0, superseded: 0, fallback: 0 };
}

export interface JudgePairInput {
  text: string;
}

function parseRelation(core: JudgeCore, raw: string | null): Relation | null {
  if (raw == null) return null;
  const parsed = JSON.parse(core.parseJudgeAnswer(raw)) as string | null;
  return parsed && (RELATIONS as readonly string[]).includes(parsed) ? (parsed as Relation) : null;
}

type AskOpts = { format?: () => FormatMode; log?: (line: string) => void; schema?: JudgeRequest['schema'] };

/** The model's reply within `timeoutMs`, or null. */
async function ask(prompt: () => string, complete: JudgeComplete, timeoutMs: number, opts: AskOpts): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const parts = JSON.parse(prompt()) as { system: string; user: string };
    const ctl = new AbortController();
    return await Promise.race([
      complete({ ...parts, format: opts.format?.() ?? 'json_schema', schema: opts.schema, timeoutMs, signal: ctl.signal }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ctl.abort();
          resolve(null);
        }, timeoutMs + 50);
      }),
    ]);
  } catch (err) {
    // Never the text: only the error type and status.
    opts.log?.(`same-fact judge: call failed (${llmErrorLabel(err)})`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CHECK_SCHEMA = {
  name: 'update_check',
  schema: {
    type: 'object',
    properties: { check: { type: 'string', enum: ['CHANGED', 'COVERED', 'SEPARATE'] } },
    required: ['check'],
    additionalProperties: false,
  },
};

/**
 * Whether an `UPDATE` pair is really two facts that are both true (core
 * `updateCheckPrompt`; as Hermes `_are_separate`). False without a clear
 * answer: the replacement then goes ahead. Own small cap, shared deadline.
 */
export async function areSeparate(
  core: JudgeCore,
  complete: JudgeComplete,
  existing: string,
  candidate: string,
  budget: JudgeBudget,
  opts: { now?: () => number; format?: () => FormatMode; log?: (line: string) => void; id?: string } = {},
): Promise<boolean> {
  // The replacement then goes ahead: say why, without the texts.
  const unanswered = (reason: string): false => {
    opts.log?.(`same-fact judge: update check not answered reason=${reason} id=${opts.id ?? ''}`);
    return false;
  };
  const key = JSON.stringify([existing, candidate]);
  if (budget.separate?.has(key)) return true;
  const remaining = JUDGE_LIMITS.cycleBudgetMs - ((opts.now ?? Date.now)() - budget.startedAt);
  if (budget.updateChecks >= JUDGE_LIMITS.maxUpdateChecks) return unanswered('max_checks');
  if (remaining < 500) return unanswered('deadline');
  budget.updateChecks++;
  const raw = await ask(
    () => core.updateCheckPrompt(existing, candidate), complete,
    Math.min(JUDGE_LIMITS.callTimeoutMs, remaining), { ...opts, schema: CHECK_SCHEMA },
  );
  try {
    const answer = raw === null ? null : JSON.parse(core.parseUpdateCheck(raw));
    if (!answer) return unanswered('no_answer');
    if (answer !== 'SEPARATE') return false;
    (budget.separate ??= new Set()).add(key);
    return true;
  } catch {
    return unanswered('error');
  }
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
    const raw = await ask(
      () => core.judgePrompt(pairs[i].text, candidateText), complete, Math.min(JUDGE_LIMITS.callTimeoutMs, remaining), opts,
    );
    try {
      verdicts[i] = parseRelation(core, raw);
    } catch (err) {
      opts.log?.(`same-fact judge: call failed (${llmErrorLabel(err)})`);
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
        if (mode === 'json_schema') {
          options.responseFormat = (req.schema
            ? { type: 'json_schema', json_schema: { ...req.schema, strict: true } }
            : RELATION_SCHEMA_FORMAT) as unknown as Record<string, unknown>;
        }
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
