/**
 * Same-fact judge runner (plan section 4, OpenClaw plugin).
 *
 * Core owns the prompt, the answer parser, the pair selection and the mapping
 * from relation to action (`judgePrompt`, `parseJudgeAnswer`,
 * `planJudgedWrite`, `resolveJudgedWrite`). This module only makes the LLM
 * calls between plan and resolve, with the plugin's own LLM:
 *
 *   - 8 s per call, 20 s per cycle, at most 8 calls per cycle, at most 4 in
 *     parallel. A pair that does not fit gets no answer (`null`), so the
 *     rules decide it.
 *   - temperature 0; strict JSON schema where the provider takes it, else JSON
 *     mode, else nothing; reasoning effort low where supported; 2000 max tokens.
 *   - kill switch: TOTALRECLAW_SAME_FACT_JUDGE = off | 0 | false | no.
 *   - logs carry the relation, the cosine (2 dp), the action and fact ids.
 *     Never fact text.
 *
 * One `JudgeCycle` = one `storeExtractedFacts` call.
 */

import { createRequire } from 'node:module';
import { envStringLower } from '../entry.js';
import { chatCompletion, resolveLLMConfig } from '../llm/llm-client.js';

const requireWasm = createRequire(import.meta.url);
let _wasm: any = null;
function getWasm(): any {
  if (!_wasm) _wasm = requireWasm('@totalreclaw/core');
  return _wasm;
}

export const RELATIONS = ['SAME', 'SUBSET', 'SUPERSET', 'UPDATE', 'NEGATION', 'RELATED', 'UNRELATED'] as const;
export type Relation = (typeof RELATIONS)[number];

/** Strict JSON schema for the answer: `{"relation": "<one of the seven>"}`. */
export const JUDGE_SCHEMA = {
  type: 'object',
  properties: { relation: { type: 'string', enum: [...RELATIONS] } },
  required: ['relation'],
  additionalProperties: false,
} as const;

export interface JudgeLimits {
  callTimeoutMs: number;
  cycleBudgetMs: number;
  maxCalls: number;
  /** Second questions about an UPDATE per cycle, not counted in `maxCalls` (as Hermes). */
  maxUpdateChecks: number;
  maxParallel: number;
}
export const DEFAULT_JUDGE_LIMITS: JudgeLimits = {
  callTimeoutMs: 8_000,
  cycleBudgetMs: 20_000,
  maxCalls: 8,
  maxUpdateChecks: 4,
  maxParallel: 4,
};
export const JUDGE_MAX_TOKENS = 2000;

export interface JudgePairInput {
  fact_id: string;
  text: string;
  pending?: boolean;
  similarity: number;
}

export type JudgeMessages = Array<{ role: 'system' | 'user'; content: string }>;
/** One LLM call. Resolves to the raw answer, or null; may throw. */
export type JudgeComplete = (
  messages: JudgeMessages,
  opts: { timeoutMs: number; schema?: { name: string; schema: Record<string, unknown> } },
) => Promise<string | null>;

const CHECK_SCHEMA = {
  name: 'update_check',
  schema: {
    type: 'object',
    properties: { check: { type: 'string', enum: ['CHANGED', 'COVERED', 'SEPARATE'] } },
    required: ['check'],
    additionalProperties: false,
  },
};

/** The kill switch: off | 0 | false | no turn the judge off. */
export function judgeEnabledFromEnv(): boolean {
  const v = envStringLower('TOTALRECLAW_SAME_FACT_JUDGE').trim();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/** The plugin LLM as a `JudgeComplete`; null when no LLM is configured. */
export function pluginJudgeComplete(): JudgeComplete | null {
  const config = resolveLLMConfig();
  if (!config) return null;
  return (messages, { timeoutMs, schema }) =>
    chatCompletion(config, messages, {
      maxTokens: JUDGE_MAX_TOKENS,
      temperature: 0,
      timeoutMs,
      retry: { attempts: 1 },
      structuredOutput: schema ?? { name: 'same_fact_relation', schema: JUDGE_SCHEMA as unknown as Record<string, unknown> },
      reasoningEffort: 'low',
    });
}

export interface JudgeStats {
  /** Facts the verdicts decided. */
  judged: number;
  /** Of those, facts that replace a stored fact. */
  superseded: number;
  /** Facts where at least one pair had no answer and the rules decided. */
  fallback: number;
  /** LLM calls started. */
  calls: number;
}

export interface JudgeCycleOptions {
  /** `null` = no LLM configured: every pair gets no answer. */
  complete: JudgeComplete | null;
  enabled?: () => boolean;
  limits?: Partial<JudgeLimits>;
  now?: () => number;
  logger?: { info?: (m: string) => void };
}

/** The per-cycle budget plus the call runner. */
export class JudgeCycle {
  readonly stats: JudgeStats = { judged: 0, superseded: 0, fallback: 0, calls: 0 };
  private readonly limits: JudgeLimits;
  private readonly now: () => number;
  private startedAt: number | null = null;
  private updateChecks = 0;
  /** Pairs answered SEPARATE in this cycle: not asked, and not replaced, again. */
  private readonly separate = new Set<string>();
  private running = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly opts: JudgeCycleOptions) {
    this.limits = { ...DEFAULT_JUDGE_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
  }

  enabled(): boolean {
    return (this.opts.enabled ?? judgeEnabledFromEnv)();
  }

  log(msg: string): void {
    this.opts.logger?.info?.(msg);
  }

  /**
   * Whether an `UPDATE` pair is really two facts that are both true (core
   * `updateCheckPrompt`; as Hermes `_are_separate`). False without a clear
   * answer: the replacement then goes ahead. Own small cap, shared deadline.
   */
  async areSeparate(existing: string, candidate: string, id = ''): Promise<boolean> {
    // The replacement then goes ahead: say why, without the texts.
    const unanswered = (reason: string): false => {
      this.log(`Same-fact judge: update check not answered reason=${reason} id=${id}`);
      return false;
    };
    const key = JSON.stringify([existing, candidate]);
    if (this.separate.has(key)) return true;
    const complete = this.opts.complete;
    const t = this.now();
    if (this.startedAt === null) this.startedAt = t;
    const remaining = this.limits.cycleBudgetMs - (t - this.startedAt);
    if (!complete) return unanswered('no_llm');
    if (this.updateChecks >= this.limits.maxUpdateChecks) return unanswered('max_checks');
    if (remaining < 500) return unanswered('deadline');
    this.updateChecks++;
    const timeoutMs = Math.min(this.limits.callTimeoutMs, remaining);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const core = getWasm();
      const prompt = JSON.parse(core.updateCheckPrompt(existing, candidate)) as { system: string; user: string };
      const raw = await Promise.race([
        complete(
          [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
          { timeoutMs, schema: CHECK_SCHEMA },
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      const answer = raw ? JSON.parse(core.parseUpdateCheck(raw)) : null;
      if (!answer) return unanswered('no_answer');
      if (answer !== 'SEPARATE') return false;
      this.separate.add(key);
      return true;
    } catch {
      return unanswered('error');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < this.limits.maxParallel) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  private release(): void {
    const next = this.waiters.shift();
    if (next) next(); // the slot passes to the waiter
    else this.running--;
  }

  /**
   * One answer per pair, in pair order. `null` = no answer (timeout, junk,
   * no budget, error, no LLM). `newText` is the candidate fact.
   */
  async judgePairs(newText: string, pairs: JudgePairInput[]): Promise<Array<Relation | null>> {
    return Promise.all(pairs.map((p) => this.judgeOne(newText, p)));
  }

  private async judgeOne(newText: string, pair: JudgePairInput): Promise<Relation | null> {
    const complete = this.opts.complete;
    const since = this.now();
    // Why a pair has no answer (#930). Ids and numbers only, never text.
    const noAnswer = (reason: string): null => {
      this.log(
        `Same-fact judge: no answer reason=${reason} id=${pair.fact_id} ` +
          `cos=${pair.similarity.toFixed(2)} ms=${this.now() - since}`,
      );
      return null;
    };
    if (!complete) return noAnswer('no_llm');
    await this.acquire();
    try {
      // The budget is checked when the call would start, not when it was queued.
      const t = this.now();
      if (this.startedAt === null) this.startedAt = t;
      const remaining = this.limits.cycleBudgetMs - (t - this.startedAt);
      if (this.stats.calls >= this.limits.maxCalls) return noAnswer('max_calls');
      if (remaining <= 0) return noAnswer('cycle_budget');
      this.stats.calls++;
      const timeoutMs = Math.min(this.limits.callTimeoutMs, remaining);

      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const core = getWasm();
        const prompt = JSON.parse(core.judgePrompt(pair.text, newText)) as { system: string; user: string };
        const messages: JudgeMessages = [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ];
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, timeoutMs);
        });
        const raw = await Promise.race([complete(messages, { timeoutMs }), timeout]);
        if (raw === null || raw === undefined) return noAnswer(timedOut ? 'timeout' : 'bad_answer');
        const parsed = JSON.parse(core.parseJudgeAnswer(raw)) as string | null;
        return parsed && (RELATIONS as readonly string[]).includes(parsed)
          ? (parsed as Relation)
          : noAnswer('bad_answer');
      } catch (err) {
        // The rules decide. The error text may quote the facts: log the reason only.
        const msg = err instanceof Error ? err.message : String(err);
        return noAnswer(timedOut || /timeout|abort/i.test(msg) ? 'timeout' : 'llm_error');
      } finally {
        if (timer) clearTimeout(timer);
      }
    } finally {
      this.release();
    }
  }
}
