/**
 * Poller auto mode: core planJudgedWrite -> server LLM judge -> core
 * resolveJudgedWrite (real core WASM, fake LLM). Explicit host paths are
 * covered by remember-managed-gate.test.ts / remember-dedup.test.ts.
 */

import {
  JUDGE_LIMITS,
  judgeEnabled,
  judgePairs,
  makeLLMComplete,
  isOpenAIReasoningModel,
  newBudget,
  resetFormatMode,
  currentFormatMode,
  type JudgeComplete,
} from '../src/extraction/same-fact-judge';
import { decideAutoItem, type AutoCore } from '../src/subgraph/auto-remember';
import type { GateCandidate } from '../src/remember-gate';
import { getStoreDedupThreshold } from '../src/consolidation';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('@totalreclaw/core') as unknown as AutoCore;

const THRESHOLD = 0.85;
const NEW_TEXT = 'User moved to Porto last month and works at a bank there';
const NEW_EMB = [0.9, 0.3, 0]; // cos with [1,0,0] = 0.949
const OLD = (over: Partial<GateCandidate> = {}): GateCandidate => ({
  id: 'old-1', text: 'User lives in Lisbon', embedding: [1, 0, 0], pinned: false, ...over,
});

let envBefore: string | undefined;
beforeEach(() => {
  envBefore = process.env.TOTALRECLAW_SAME_FACT_JUDGE;
  delete process.env.TOTALRECLAW_SAME_FACT_JUDGE;
  resetFormatMode();
});
afterEach(() => {
  if (envBefore === undefined) delete process.env.TOTALRECLAW_SAME_FACT_JUDGE;
  else process.env.TOTALRECLAW_SAME_FACT_JUDGE = envBefore;
  jest.useRealTimers();
});

function llm(reply: string | null | (() => Promise<string | null>)): JudgeComplete & { calls: number } {
  const fn = (async () => {
    fn.calls++;
    return typeof reply === 'function' ? reply() : reply;
  }) as unknown as JudgeComplete & { calls: number };
  fn.calls = 0;
  return fn;
}
const rel = (r: string) => JSON.stringify({ relation: r });

async function run(
  complete: JudgeComplete | null,
  candidates: GateCandidate[] = [OLD()],
  logs: string[] = [],
  budget = newBudget(),
) {
  const outcome = await decideAutoItem(
    { core, loadCandidates: async () => candidates, complete, budget, log: (l) => logs.push(l) },
    { text: NEW_TEXT, embedding: NEW_EMB },
    THRESHOLD,
  );
  return { outcome, budget };
}

describe('poller auto mode: verdict -> action', () => {
  test.each([
    ['SAME', { kind: 'skip' }],
    ['SUBSET', { kind: 'skip' }],
    ['SUPERSET', { kind: 'store', supersedeId: 'old-1' }], // candidate is longer than the stored fact
    ['UPDATE', { kind: 'store', supersedeId: 'old-1' }],
    ['NEGATION', { kind: 'store', supersedeId: 'old-1' }],
    ['RELATED', { kind: 'store' }],
    ['UNRELATED', { kind: 'store' }],
  ])('%s', async (relation, expected) => {
    const { outcome } = await run(llm(rel(relation)));
    expect(outcome).toEqual(expected);
  });

  test('a SUPERSET verdict on a longer stored fact counts as SUBSET (skip)', async () => {
    const { outcome } = await run(llm(rel('SUPERSET')), [
      OLD({ text: 'User moved to Porto last month and works at a bank there as an analyst on weekdays' }),
    ]);
    expect(outcome).toEqual({ kind: 'skip' });
  });

  test('judge counters and a log line with relation, cosine, action and ids only', async () => {
    const logs: string[] = [];
    const { budget } = await run(llm(rel('UPDATE')), [OLD()], logs);
    expect(budget).toMatchObject({ judged: 1, superseded: 1, fallback: 0, calls: 1 });
    const line = logs.join('\n');
    expect(line).toContain('relation=UPDATE');
    expect(line).toContain('cos=0.95');
    expect(line).toContain('action=supersede');
    expect(line).toContain('id=old-1');
    expect(line).not.toContain('Lisbon');
    expect(line).not.toContain('Porto');
  });

  test('the judge gets core\'s prompt with both texts', async () => {
    let seen: { system: string; user: string; format: string } | undefined;
    await run(async (req) => { seen = req; return rel('RELATED'); });
    expect(seen!.system.length).toBeGreaterThan(50);
    expect(seen!.user).toContain('User lives in Lisbon');
    expect(seen!.user).toContain(NEW_TEXT);
    expect(seen!.format).toBe('json_schema');
  });
});

describe('poller auto mode: no answer -> rules (skip or store, never an importance supersede)', () => {
  test.each([
    ['null reply', null],
    ['junk reply', 'I think they are kind of similar.'],
    ['wrong key', JSON.stringify({ answer: 'SAME' })],
  ])('%s', async (_n, reply) => {
    const { outcome, budget } = await run(llm(reply));
    expect(outcome).toEqual({ kind: 'skip' }); // near duplicate at cos 0.95
    expect(budget.fallback).toBe(1);
    expect(budget.judged).toBe(0);
  });

  test('a throwing LLM falls back to the rules', async () => {
    const { outcome } = await run(llm(async () => { throw new Error('LLM API 500'); }));
    expect(outcome).toEqual({ kind: 'skip' });
  });

  test('a timeout (8 s per call) falls back to the rules', async () => {
    jest.useFakeTimers();
    const p = run(llm(() => new Promise<string | null>(() => {})));
    await jest.advanceTimersByTimeAsync(JUDGE_LIMITS.callTimeoutMs + 100);
    const { outcome, budget } = await p;
    expect(outcome).toEqual({ kind: 'skip' });
    expect(budget.fallback).toBe(1);
  });

  test('below the rules threshold the fallback stores', async () => {
    const { outcome } = await run(llm(null), [OLD({ embedding: [0.6, 0.8, 0] })]); // cos 0.82: judged, no answer
    expect(outcome).toEqual({ kind: 'store' });
  });
});

describe('poller auto mode: no LLM and the kill switch', () => {
  test('no LLM config: rules decide, never a supersede', async () => {
    const { outcome } = await run(null);
    expect(outcome).toEqual({ kind: 'skip' });
    const far = await run(null, [OLD({ embedding: [0.6, 0.8, 0] })]);
    expect(far.outcome).toEqual({ kind: 'store' });
  });

  test.each(['off', '0', 'false', 'no', 'OFF'])('TOTALRECLAW_SAME_FACT_JUDGE=%s: no LLM call', async (v) => {
    process.env.TOTALRECLAW_SAME_FACT_JUDGE = v;
    expect(judgeEnabled()).toBe(false);
    const c = llm(rel('UPDATE'));
    const { outcome, budget } = await run(c);
    expect(c.calls).toBe(0);
    expect(budget.calls).toBe(0);
    expect(outcome).toEqual({ kind: 'skip' });
  });

  test('other values keep the judge on', () => {
    for (const v of ['on', '1', 'true', '']) {
      process.env.TOTALRECLAW_SAME_FACT_JUDGE = v;
      expect(judgeEnabled()).toBe(true);
    }
  });

  test('exact match and no candidates need no LLM call', async () => {
    const c = llm(rel('UPDATE'));
    expect((await run(c, [OLD({ text: NEW_TEXT })])).outcome).toEqual({ kind: 'skip' });
    expect((await run(c, [])).outcome).toEqual({ kind: 'store' });
    expect(c.calls).toBe(0);
  });

  test('candidate search failure fails open', async () => {
    const outcome = await decideAutoItem(
      { core, loadCandidates: async () => { throw new Error('subgraph down'); }, complete: null, budget: newBudget() },
      { text: NEW_TEXT, embedding: NEW_EMB },
      THRESHOLD,
    );
    expect(outcome).toEqual({ kind: 'store' });
  });
});

describe('poller auto mode: pinned facts', () => {
  test('a near duplicate of a pinned fact is skipped, never judged or superseded', async () => {
    const c = llm(rel('UPDATE'));
    const { outcome } = await run(c, [OLD({ pinned: true })]);
    expect(outcome).toEqual({ kind: 'skip', pinned: true });
    expect(c.calls).toBe(0);
  });

  test('a pinned fact in the judge band (above the floor, below the dedup threshold) is not judged', async () => {
    const c = llm(rel('UPDATE'));
    const { outcome } = await run(c, [OLD({ pinned: true, embedding: [0.6, 0.8, 0] })]); // cos ~0.74
    expect(c.calls).toBe(0);
    expect(outcome).toEqual({ kind: 'store' });
  });

  test('only the unpinned fact is judged and superseded', async () => {
    const c = llm(rel('UPDATE'));
    const { outcome } = await run(c, [
      OLD({ id: 'pin', pinned: true, embedding: [0.6, 0.8, 0] }),
      OLD({ id: 'free' }),
    ]);
    expect(c.calls).toBe(2); // one pair, then the second question about the UPDATE
    expect(outcome).toEqual({ kind: 'store', supersedeId: 'free' });
  });
});

describe('judge runner limits', () => {
  const core2 = core as unknown as Parameters<typeof judgePairs>[0];
  const pairs = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `fact ${i}` }));

  test('at most 8 calls per cycle; the rest get no answer', async () => {
    const c = llm(rel('SAME'));
    const budget = newBudget();
    const v = await judgePairs(core2, c, 'new fact', pairs(11), budget);
    expect(c.calls).toBe(JUDGE_LIMITS.maxCalls);
    expect(v.filter((x) => x === 'SAME')).toHaveLength(8);
    expect(v.filter((x) => x === null)).toHaveLength(3);
  });

  test('at most 4 calls in parallel', async () => {
    let inFlight = 0;
    let max = 0;
    const c: JudgeComplete = async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return rel('RELATED');
    };
    await judgePairs(core2, c, 'new fact', pairs(8), newBudget());
    expect(max).toBe(JUDGE_LIMITS.maxParallel);
  });

  test('20 s cycle budget: no call starts once it is spent; later calls get the remaining time', async () => {
    let t = 1_000;
    const budget = newBudget(() => t);
    const timeouts: number[] = [];
    const c: JudgeComplete = async (req) => { timeouts.push(req.timeoutMs); return rel('RELATED'); };
    t += 15_000;
    await judgePairs(core2, c, 'new fact', pairs(1), budget, { now: () => t });
    expect(timeouts).toEqual([5_000]);
    t += 6_000;
    const v = await judgePairs(core2, c, 'new fact', pairs(2), budget, { now: () => t });
    expect(v).toEqual([null, null]);
    expect(timeouts).toHaveLength(1);
  });
});

describe('judge completion settings', () => {
  const cfg = { apiKey: 'k', baseUrl: 'https://llm.example/v1', model: 'm', apiFormat: 'openai' as const };
  const req = { system: 's', user: 'u', format: 'json_schema' as const, timeoutMs: 8000 };

  test('temperature 0, 2000 tokens, no retry loop, strict schema first', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const chat = (async (_c: unknown, _m: unknown, o: Record<string, unknown>) => { seen.push(o); return 'x'; }) as never;
    await makeLLMComplete(cfg, chat)(req);
    expect(seen[0]).toMatchObject({ maxTokens: 2000, temperature: 0, timeoutMs: 8000, retry: { attempts: 1 } });
    expect((seen[0].responseFormat as { type: string }).type).toBe('json_schema');
    expect(seen[0].reasoningEffort).toBeUndefined();
  });

  test('a 400 steps down to JSON mode, then to nothing, and the step sticks', async () => {
    const formats: Array<string | undefined> = [];
    const chat = (async (_c: unknown, _m: unknown, o: { responseFormat?: { type: string } }) => {
      formats.push(o.responseFormat?.type);
      if (o.responseFormat) throw new Error('LLM call failed: LLM API 400: response_format unsupported');
      return 'ok';
    }) as never;
    const complete = makeLLMComplete(cfg, chat);
    expect(await complete(req)).toBe('ok');
    expect(formats).toEqual(['json_schema', 'json_object', undefined]);
    formats.length = 0;
    await complete(req);
    expect(formats).toEqual([undefined]);
  });

  test('effort low only for OpenAI reasoning models; Anthropic format gets no format setting', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const chat = (async (_c: unknown, _m: unknown, o: Record<string, unknown>) => { seen.push(o); return 'x'; }) as never;
    await makeLLMComplete({ ...cfg, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini' }, chat)(req);
    expect(seen[0].reasoningEffort).toBe('low');
    await makeLLMComplete({ ...cfg, apiFormat: 'anthropic' }, chat)(req);
    expect(seen[1].responseFormat).toBeUndefined();
    expect(seen[1].reasoningEffort).toBeUndefined();
  });

  test('a non-format error is not retried', async () => {
    let n = 0;
    const chat = (async () => { n++; throw new Error('LLM call failed: LLM API 500'); }) as never;
    await expect(makeLLMComplete(cfg, chat)(req)).rejects.toThrow('500');
    expect(n).toBe(1);
  });
});

describe('poller auto mode: fail-open', () => {
  const throwing = (fn: keyof AutoCore): AutoCore => ({
    ...core,
    [fn]: () => { throw new Error('wasm boom'); },
  } as unknown as AutoCore);

  test.each(['decideWrite', 'planJudgedWrite', 'resolveJudgedWrite'] as const)('a core throw in %s stores the fact', async (fn) => {
    const logs: string[] = [];
    // decideWrite is only reached without an LLM; the other two with one.
    const complete = fn === 'decideWrite' ? null : llm(rel('SAME'));
    const outcome = await decideAutoItem(
      { core: throwing(fn), loadCandidates: async () => [OLD()], complete, budget: newBudget(), log: (l) => logs.push(l) },
      { text: NEW_TEXT, embedding: NEW_EMB },
      THRESHOLD,
    );
    expect(outcome).toEqual({ kind: 'store' });
    expect(logs.join('\n')).toContain('Store-time dedup failed (storing): Error');
    expect(logs.join('\n')).not.toContain('boom');
    expect(logs.join('\n')).not.toContain('Lisbon');
  });

  test('the store dedup threshold rejects 0 (core needs (0, 1])', () => {
    const before = process.env.TOTALRECLAW_STORE_DEDUP_THRESHOLD;
    try {
      for (const [v, want] of [['0', 0.85], ['0.9', 0.9], ['1', 1], ['1.2', 0.85], ['-1', 0.85], ['x', 0.85]] as const) {
        process.env.TOTALRECLAW_STORE_DEDUP_THRESHOLD = v;
        expect(getStoreDedupThreshold()).toBe(want);
      }
    } finally {
      if (before === undefined) delete process.env.TOTALRECLAW_STORE_DEDUP_THRESHOLD;
      else process.env.TOTALRECLAW_STORE_DEDUP_THRESHOLD = before;
    }
  });
});

describe('poller auto mode: pinned pre-check follows the best near duplicate', () => {
  test('a pinned fact at or above the threshold does not skip when an unpinned fact scores higher', async () => {
    const c = llm(rel('UPDATE'));
    const { outcome } = await run(c, [
      OLD({ id: 'pin', pinned: true, embedding: [0.7, 0.7, 0] }),   // cos 0.89 with NEW_EMB: above 0.85, but not the best
      OLD({ id: 'free', embedding: [1, 0, 0] }),                    // cos 0.949: best
    ]);
    expect(c.calls).toBe(2); // one pair, then the second question about the UPDATE
    expect(outcome).toEqual({ kind: 'store', supersedeId: 'free' });
  });
  test('skips when the best near duplicate is the pinned one', async () => {
    const c = llm(rel('UPDATE'));
    const { outcome } = await run(c, [
      OLD({ id: 'free', embedding: [0.7, 0.7, 0] }),
      OLD({ id: 'pin', pinned: true, embedding: [1, 0, 0] }),
    ]);
    expect(outcome).toEqual({ kind: 'skip', pinned: true });
    expect(c.calls).toBe(0);
  });
});

describe('judge completion: reasoning models, format ladder, abort', () => {
  const oai = { apiKey: 'k', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', apiFormat: 'openai' as const };
  const req = { system: 's', user: 'u', format: 'json_schema' as const, timeoutMs: 8000 };

  test('temperature is omitted for an OpenAI reasoning model, sent (0) otherwise', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const chat = (async (_c: unknown, _m: unknown, o: Record<string, unknown>) => { seen.push(o); return 'x'; }) as never;
    await makeLLMComplete(oai, chat)(req);
    await makeLLMComplete({ ...oai, model: 'gpt-4.1-mini' }, chat)(req);
    expect(seen[0].omitTemperature).toBe(true);
    expect(seen[1].omitTemperature).toBeUndefined();
    expect(seen[1].temperature).toBe(0);
  });

  test('a 400 that names temperature does not step down the format ladder', async () => {
    let n = 0;
    const chat = (async () => { n++; throw new Error("LLM call failed: LLM API 400: Unsupported value: 'temperature' does not support 0"); }) as never;
    await expect(makeLLMComplete(oai, chat)(req)).rejects.toThrow('temperature');
    expect(n).toBe(1);
    expect(currentFormatMode()).toBe('json_schema');
  });

  test('only the status prefix steps down: a body that merely contains 400 does not', async () => {
    let n = 0;
    const chat = (async () => { n++; throw new Error('LLM call failed: LLM API 500: upstream said 400 somewhere'); }) as never;
    await expect(makeLLMComplete(oai, chat)(req)).rejects.toThrow('500');
    expect(n).toBe(1);
  });

  test('JudgeRequest.format is the starting mode (a sticky step-down still wins when lower)', async () => {
    const formats: Array<string | undefined> = [];
    const chat = (async (_c: unknown, _m: unknown, o: { responseFormat?: { type: string } }) => { formats.push(o.responseFormat?.type); return 'x'; }) as never;
    await makeLLMComplete(oai, chat)({ ...req, format: 'json_object' });
    await makeLLMComplete(oai, chat)({ ...req, format: 'none' });
    expect(formats).toEqual(['json_object', undefined]);
  });

  test('the HTTP request is aborted when the runner timer wins', async () => {
    jest.useFakeTimers();
    let sig: AbortSignal | undefined;
    const c: JudgeComplete = (r) => { sig = r.signal; return new Promise(() => {}); };
    const p = judgePairs(core as unknown as Parameters<typeof judgePairs>[0], c, 'new', [{ text: 'old' }], newBudget());
    await jest.advanceTimersByTimeAsync(JUDGE_LIMITS.callTimeoutMs + 100);
    expect(await p).toEqual([null]);
    expect(sig?.aborted).toBe(true);
  });

  test('chatCompletion body: no temperature with omitTemperature, response_format and the abort signal pass through', async () => {
    const { chatCompletion } = require('../src/extraction/llm-client') as typeof import('../src/extraction/llm-client');
    const bodies: Array<Record<string, unknown>> = [];
    const realFetch = global.fetch;
    let signal: AbortSignal | undefined;
    global.fetch = (async (_u: unknown, init: { body: string; signal: AbortSignal }) => {
      bodies.push(JSON.parse(init.body));
      signal = init.signal;
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
    }) as never;
    try {
      const ctl = new AbortController();
      await chatCompletion(oai, [{ role: 'user', content: 'u' }], { omitTemperature: true, reasoningEffort: 'low', signal: ctl.signal, retry: { attempts: 1 } });
      await chatCompletion({ ...oai, model: 'gpt-4.1-mini' }, [{ role: 'user', content: 'u' }], { retry: { attempts: 1 } });
      expect('temperature' in bodies[0]).toBe(false);
      expect(bodies[0].reasoning_effort).toBe('low');
      expect(bodies[1].temperature).toBe(0);
      ctl.abort();
      expect(signal).toBeDefined();
    } finally {
      global.fetch = realFetch;
    }
  });

  const orr = { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-5-mini', apiFormat: 'openai' as const };
  test('OpenRouter openai/gpt-5-mini: no temperature, reasoning { effort: low }, no reasoning_effort', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const chat = (async (_c: unknown, _m: unknown, o: Record<string, unknown>) => { seen.push(o); return 'x'; }) as never;
    await makeLLMComplete(orr, chat)(req);
    expect(seen[0].omitTemperature).toBe(true);
    expect(seen[0].reasoning).toEqual({ effort: 'low' });
    expect(seen[0].reasoningEffort).toBeUndefined();
  });

  test('OpenRouter non-OpenAI model (and a non-reasoning OpenAI one): temperature 0, no effort setting', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const chat = (async (_c: unknown, _m: unknown, o: Record<string, unknown>) => { seen.push(o); return 'x'; }) as never;
    await makeLLMComplete({ ...orr, model: 'anthropic/claude-haiku-4-5' }, chat)(req);
    await makeLLMComplete({ ...orr, model: 'openai/gpt-4.1-mini' }, chat)(req);
    for (const o of seen) {
      expect(o.omitTemperature).toBeUndefined();
      expect(o.temperature).toBe(0);
      expect(o.reasoning).toBeUndefined();
      expect(o.reasoningEffort).toBeUndefined();
    }
  });

  test('reasoning-model check: vendor prefix handling', () => {
    for (const m of ['gpt-5-mini', 'o3-mini', 'openai/gpt-5', 'openai/o4-mini']) expect(isOpenAIReasoningModel(m)).toBe(true);
    for (const m of ['anthropic/gpt-5', 'meta/o3', 'gpt-4.1', 'openai/gpt-4o', 'google/gemini-2.5-flash', 'glm-4.5-flash']) expect(isOpenAIReasoningModel(m)).toBe(false);
  });

  test('chatCompletion body carries reasoning for OpenRouter', async () => {
    const { chatCompletion } = require('../src/extraction/llm-client') as typeof import('../src/extraction/llm-client');
    const realFetch = global.fetch;
    let body: Record<string, unknown> = {};
    global.fetch = (async (_u: unknown, init: { body: string }) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }; }) as never;
    try {
      await chatCompletion(orr, [{ role: 'user', content: 'u' }], { omitTemperature: true, reasoning: { effort: 'low' }, retry: { attempts: 1 } });
      expect(body.reasoning).toEqual({ effort: 'low' });
      expect('temperature' in body).toBe(false);
    } finally { global.fetch = realFetch; }
  });
});

describe('poller auto mode: what the user said is not replaced by a note', () => {
  const judged = (oldSource: string | undefined, newSource: string, budget = newBudget()) =>
    decideAutoItem(
      { core, loadCandidates: async () => [OLD({ source: oldSource })], complete: llm(rel('UPDATE')), budget },
      { text: NEW_TEXT, embedding: NEW_EMB, source: newSource },
      THRESHOLD,
    );

  test('an inferred note is stored next to what the user said', async () => {
    const budget = newBudget();
    expect(await judged('user', 'user-inferred', budget)).toEqual({ kind: 'store' });
    expect(budget.superseded).toBe(0);
  });

  test.each([
    ['the user said the new one too', 'user', 'user'],
    ['the stored one was inferred', 'user-inferred', 'user-inferred'],
  ])('replaces when %s', async (_name, oldSource, newSource) => {
    expect(await judged(oldSource, newSource)).toEqual({ kind: 'store', supersedeId: 'old-1' });
  });

  test('after keeping one, an older note is still replaced', async () => {
    const candidates = [OLD({ id: 'said', source: 'user', embedding: [0.9, 0.3, 0.02] }), OLD({ id: 'note', source: 'user-inferred' })];
    const outcome = await decideAutoItem(
      { core, loadCandidates: async () => candidates, complete: llm(rel('UPDATE')), budget: newBudget() },
      { text: NEW_TEXT, embedding: NEW_EMB, source: 'user-inferred' },
      THRESHOLD,
    );
    expect(outcome).toEqual({ kind: 'store', supersedeId: 'note' });
  });

  test('a match that is not among the candidates ends the search', async () => {
    let rounds = 0;
    const ghost: AutoCore = {
      ...core,
      planJudgedWrite: () => JSON.stringify({ kind: 'ask', pairs: [{ fact_id: 'ghost', text: 'x', similarity: 0.9 }] }),
      resolveJudgedWrite: () => {
        if (++rounds > 2) throw new Error('loops');
        return JSON.stringify({ action: 'supersede', match: { fact_id: 'ghost', text: 'x', similarity: 0.9 }, relation: 'UPDATE', judged: true });
      },
    };
    const outcome = await decideAutoItem(
      { core: ghost, loadCandidates: async () => [OLD({ source: 'user' })], complete: llm(rel('UPDATE')), budget: newBudget() },
      { text: NEW_TEXT, embedding: NEW_EMB, source: 'user-inferred' },
      THRESHOLD,
    );
    expect(outcome).toEqual({ kind: 'store' });
    expect(rounds).toBe(1);
  });

  test('keeps a stored fact whose source is not known', async () => {
    expect(await judged(undefined, 'user-inferred')).toEqual({ kind: 'store' });
  });
});
