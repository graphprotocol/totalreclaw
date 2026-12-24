/**
 * The sensitive-data check in the plugin (#1095). What is read and left out is
 * in `forget/pii-check.ts`, shared with the MCP server. Here: what an automatic
 * write keeps, and the question `memory_save` asks.
 *
 * Log lines and answers name a category, never a value.
 */

import {
  ALLOW_SENSITIVE_PARAM, FILTER_ERROR_CATEGORY, checkFields, cleanSummary, fieldsNextStep, piiDecision, setPiiWarn,
  type MemoryFields,
} from '../forget/pii-check.js';
import type { ExtractedFact } from '../extraction/extractor.js';
import type { TrMemorySaveFn, TrMemorySaveInput, TrMemorySaveResult } from './memory-runtime.js';
import { pinConfirmations, type ConfirmationStore } from './pin-confirm.js';

/** Metadata keys that hold ids and fixed codes, not memory content. */
const CODE_KEYS = new Set(['subtype', 'session_id', 'source_message_ids', 'import_source']);
const CATEGORY = 'sensitive';
const CHECK_FAILED =
  'The sensitive-data check could not run, so this save was not checked for passwords or card numbers. Tell the user.';

type Content = Pick<ExtractedFact, 'text' | 'reasoning' | 'entities'>;

// The plugin logs one line per batch, with the category, not one per call.
setPiiWarn(() => {});

/** Every free text of a memory, each on its own and all read together. */
function fieldsOf(memory: Content, others: Record<string, unknown> = {}, entries: string[] = []): MemoryFields {
  // The reason is one of the joined texts, so it is read with the text once.
  const all: Record<string, unknown> = { reasoning: memory.reasoning, ...others };
  (memory.entities ?? []).forEach((e, i) => {
    all[`entity ${i + 1} name`] = e.name;
    all[`entity ${i + 1} role`] = e.role;
  });
  const texts = [memory.text, memory.reasoning, ...Object.values(all), ...entries]
    .filter((v): v is string => typeof v === 'string' && v !== '');
  // They go into one memory: "PIN code" and "4821".
  const field = texts.join('\n');
  return {
    text: memory.text,
    others: all,
    ...(texts.length > 1 ? { withEntries: { field, result: piiDecision(field) } } : {}),
  };
}

/** `null`: store nothing. Else what to store, and why when that is nothing. */
function screenOne(fact: ExtractedFact, categories: Set<string>): ExtractedFact | null {
  let kept = fact;
  let others: Record<string, unknown> = {};
  let entries: string[] = [];
  if (fact.crystalMetadata) {
    const summary = cleanSummary(fact.text, fact.crystalMetadata as unknown as Record<string, unknown>);
    for (const c of summary.categories) categories.add(c);
    if (summary.failed) return null;
    kept = { ...fact, crystalMetadata: summary.metadata as unknown as ExtractedFact['crystalMetadata'] };
    others = Object.fromEntries(
      Object.entries(summary.metadata).filter(([k, v]) => !CODE_KEYS.has(k) && typeof v === 'string'),
    );
    entries = Object.entries(summary.metadata)
      .filter(([k, v]) => !CODE_KEYS.has(k) && Array.isArray(v))
      .flatMap(([, v]) => (v as unknown[]).map(String));
  }
  const fields = fieldsOf(kept, others, entries);
  const { decision } = checkFields(fields);
  const together = fields.withEntries?.result;
  if (decision.decision === 'allow' && (!together || together.decision === 'allow')) return kept;
  categories.add(String(decision.decision !== 'allow' ? decision.category : together?.category));
  return null;
}

/** An automatic write stores only what the filter allows. */
export function screenAutomatic(
  facts: ExtractedFact[],
  log: (message: string) => void,
  onLeftOut: (count: number) => void = () => {},
): ExtractedFact[] {
  const categories = new Set<string>();
  let leftOut = 0;
  const kept = facts.flatMap((fact) => {
    // NOOP and DELETE store nothing.
    if (fact.action === 'NOOP' || fact.action === 'DELETE') return [fact];
    const screened = screenOne(fact, categories);
    if (!screened) leftOut++;
    return screened ? [screened] : [];
  });
  if (leftOut > 0) onLeftOut(leftOut);
  if (categories.size > 0) {
    log(`Sensitive-data check: left out ${leftOut} memory(ies) (categories=${[...categories].join(', ')})`);
  }
  return kept;
}

/** A result that stored nothing and asks the host to call again. */
const asksAgain = (r: TrMemorySaveResult): boolean =>
  r.action === 'confirmation_required' || r.action === 'possible_duplicate';

/**
 * `memory_save` with the check in front. A blocked memory is stored only with
 * `allow_sensitive` and a token from a block, after a new message from the user.
 */
export function screenedStore(
  store: TrMemorySaveFn,
  log: (message: string) => void = () => {},
  confirms: ConfirmationStore = pinConfirmations,
): TrMemorySaveFn {
  return async (input: TrMemorySaveInput) => {
    const fields = fieldsOf(input);
    const { decision, blocked } = checkFields(fields);
    if (blocked.length === 0) {
      const result = await store(input);
      const failed = decision.category === FILTER_ERROR_CATEGORY
        || fields.withEntries?.result.category === FILTER_ERROR_CATEGORY;
      return failed ? { ...result, details: { ...result.details, sensitive_check: CHECK_FAILED } } : result;
    }

    const value = `${decision.category}\n${blocked.map((b) => b.field).join('\n')}`;
    const speaker = confirms.currentSpeaker;
    const kept = `${speaker}\n${value}`;
    const token = input.confirmToken;
    // An earlier yes is taken while this call uses it.
    const taken = input.allowSensitive === true ? confirms.take(kept) : undefined;
    const yes = taken !== undefined || (
      input.allowSensitive === true && !confirms.sameTurn(token) && confirms.redeem(token, CATEGORY, value) === null
    );
    if (!yes) {
      log(`Sensitive-data check: memory_save stopped (category=${decision.category})`);
      const names = blocked.map((b) => b.name);
      return {
        ok: true,
        stored: 0,
        action: 'confirmation_required',
        message: decision.message,
        details: {
          blocked: CATEGORY,
          category: decision.category,
          override: ALLOW_SENSITIVE_PARAM,
          // Asked again: it stays the question of the one who was asked first.
          confirm_token: confirms.issue(CATEGORY, value, confirms.speakerOf(token)),
          next_step:
            'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
            `call memory_save again with the same arguments, ${ALLOW_SENSITIVE_PARAM}=true and this confirm_token.` +
            (names.some((n) => n !== 'text') ? ` ${fieldsNextStep(names)}` : ''),
        },
      };
    }

    const keepYes = taken ?? confirms.putBack(kept);
    log(`Sensitive-data check: storing on the user's confirmation (category=${decision.category})`);
    const result = await store(input);
    // Another question (forgotten, pinned, similar) follows: the yes stays
    // until then. After any other end, a new save asks again.
    if (asksAgain(result)) keepYes();
    return result;
  };
}
