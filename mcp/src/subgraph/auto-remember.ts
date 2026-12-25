/**
 * Auto-mode store decision for the trajectory poller (plan section 6 step 4).
 *
 * Core `planJudgedWrite` picks the pairs; the server's own LLM judges them
 * (`extraction/same-fact-judge.ts`); core `resolveJudgedWrite` maps the
 * verdicts to skip / store / supersede. With no LLM config, or the kill
 * switch off, or no answer for a pair, the rules decide (core `decideWrite`
 * auto: skip or store, never an importance-based supersede). Pinned facts are
 * never judged and never superseded; a near duplicate of a pinned fact is
 * skipped (PRD-04 DEP-5).
 *
 * Logs carry relation, cosine, action and ids. Never text.
 */

import type { GateCandidate } from '../remember-gate.js';
import { piiDecision } from '../pii-check.js';
import { protectedTargetReason } from './protected-target.js';
import { areSeparate, judgeEnabled, judgePairs, type JudgeBudget, type JudgeComplete, type JudgeCore } from '../extraction/same-fact-judge.js';

export interface AutoCore extends JudgeCore {
  planJudgedWrite(text: string, embeddingJson: string, candidatesJson: string): string;
  resolveJudgedWrite(text: string, planJson: string, verdictsJson: string): string;
  decideWrite(text: string, embeddingJson: string, candidatesJson: string, mode: string, threshold?: number): string;
}

export interface AutoItemDeps {
  core: AutoCore;
  /** Decrypted subgraph hits for the new fact. May throw: the gate then fails open (stores). */
  loadCandidates: () => Promise<GateCandidate[]>;
  /** The server's LLM; null when none is configured. */
  complete: JudgeComplete | null;
  budget: JudgeBudget;
  log?: (line: string) => void;
  now?: () => number;
}

export type AutoOutcome =
  | { kind: 'skip'; pinned?: boolean }
  | { kind: 'store'; supersedeId?: string };

function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : -1;
}

/** One fact of the automatic path; `source` is the extractor's. */
export interface AutoItem {
  text: string;
  embedding: number[];
  source?: string;
}

export async function decideAutoItem(
  deps: AutoItemDeps,
  item: AutoItem,
  threshold: number,
): Promise<AutoOutcome> {
  let candidates: GateCandidate[];
  try {
    candidates = await deps.loadCandidates();
  } catch (err) {
    // Fail-open: a search failure must not prevent storing the fact.
    deps.log?.(`Store-time dedup search failed: ${err instanceof Error ? err.message : String(err)}`);
    return { kind: 'store' };
  }

  try {
    // PRD-04 DEP-5: the best-scoring near duplicate is pinned: skip, never judge or replace it.
    let best: { c: GateCandidate; sim: number } | null = null;
    for (const c of candidates) {
      if (!c.embedding) continue;
      const sim = cosine(item.embedding, c.embedding);
      if (!best || sim > best.sim) best = { c, sim };
    }
    if (best && best.c.pinned && best.sim >= threshold) {
      deps.log?.(`Store-time dedup: skip, existing ${best.c.id} is pinned`);
      return { kind: 'skip', pinned: true };
    }
    return await decide(deps, item, candidates, threshold);
  } catch (err) {
    // Fail-open, like the explicit gate: a core or judge failure must not drop the fact.
    deps.log?.(`Store-time dedup failed (storing): ${err instanceof Error ? err.name : typeof err}`);
    return { kind: 'store' };
  }
}

async function decide(
  deps: AutoItemDeps,
  item: AutoItem,
  candidates: GateCandidate[],
  threshold: number,
): Promise<AutoOutcome> {
  const candidatesJson = JSON.stringify(
    candidates.map((c) => ({
      id: c.id,
      text: c.text,
      ...(c.embedding && c.embedding.length > 0 ? { embedding: c.embedding } : {}),
      pinned: !!c.pinned,
    })),
  );
  const embeddingJson = item.embedding.length > 0 ? JSON.stringify(item.embedding) : 'null';

  const rules = (): AutoOutcome => {
    const d = JSON.parse(deps.core.decideWrite(item.text, embeddingJson, candidatesJson, 'auto', threshold)) as {
      action: string;
      match: { fact_id: string; similarity: number } | null;
    };
    if (d.action === 'store') return { kind: 'store' };
    deps.log?.(`Store-time dedup: skip (rules, existing=${d.match?.fact_id}, sim=${d.match?.similarity.toFixed(3)})`);
    return { kind: 'skip' };
  };

  if (!deps.complete || !judgeEnabled()) return rules();

  const plan = JSON.parse(deps.core.planJudgedWrite(item.text, embeddingJson, candidatesJson)) as {
    kind: 'decided' | 'ask';
    decision?: { action: string };
    pairs?: Array<{ fact_id: string; text: string; similarity: number }>;
  };

  let verdicts: unknown[] = [];
  if (plan.kind === 'ask') {
    verdicts = await judgePairs(
      deps.core,
      deps.complete,
      item.text,
      plan.pairs!.map((p) => ({ text: p.text })),
      deps.budget,
      { now: deps.now, log: deps.log },
    );
  }
  const resolve = () => JSON.parse(deps.core.resolveJudgedWrite(item.text, JSON.stringify(plan), JSON.stringify(verdicts))) as {
    action: 'store' | 'skip' | 'supersede' | 'replace_pending';
    match: { fact_id: string; similarity: number } | null;
    relation: string | null;
    judged: boolean;
  };
  let decision = resolve();
  // About one UPDATE verdict in four is two separate facts: ask again before a stored fact goes.
  while (decision.action === 'supersede' && decision.relation === 'UPDATE' && decision.match) {
    const i = plan.pairs?.findIndex((p) => p.fact_id === decision.match!.fact_id) ?? -1;
    if (i < 0 || verdicts[i] === 'RELATED') break;
    const opts = { now: deps.now, log: deps.log, id: decision.match.fact_id };
    if (!(await areSeparate(deps.core, deps.complete, plan.pairs![i].text, item.text, deps.budget, opts))) break;
    deps.log?.(`same-fact judge: two separate facts, both kept id=${decision.match.fact_id}`);
    verdicts[i] = 'RELATED';
    decision = resolve();
  }

  if (plan.kind === 'ask') {
    if (decision.judged) deps.budget.judged++;
    else deps.budget.fallback++;
    deps.log?.(
      `same-fact judge: relation=${decision.relation ?? 'none'} cos=${decision.match ? decision.match.similarity.toFixed(2) : 'n/a'} ` +
        `action=${decision.action} id=${decision.match?.fact_id ?? 'none'} judged=${decision.judged}`,
    );
  }

  if (decision.action === 'skip') return { kind: 'skip' };
  if (decision.action === 'supersede' && decision.match) {
    const target = candidates.find((c) => c.id === decision.match!.fact_id);
    // Never replace, or search again for, an id that was not compared.
    if (!target) return { kind: 'store' };
    const reason = protectedTargetReason({
      newSource: item.source,
      newText: item.text,
      relation: decision.relation,
      targetText: target.text,
      targetSource: target.source ?? null,
      textAllowed: (t) => piiDecision(t).decision === 'allow',
    });
    if (reason) {
      deps.log?.(`Store-time dedup: ${decision.match.fact_id} not replaced (reason=${reason})`);
      // It may still update or repeat another stored memory.
      if (reason !== 'inferred_source' && reason !== 'target_source_unknown') return { kind: 'store' };
      return decide(deps, item, candidates.filter((c) => c.id !== decision.match!.fact_id), threshold);
    }
    deps.budget.superseded++;
    return { kind: 'store', supersedeId: decision.match.fact_id };
  }
  return { kind: 'store' };
}
