// GENERATED from mcp/src/subgraph/protected-target.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * When automatic memory must not replace a stored memory. The rule Hermes has
 * (`_protected_target_reason` in python/src/totalreclaw/agent/lifecycle.py),
 * same order and same words, without the rule for a memory the user has just
 * curated (that one needs a ledger). Cases:
 * tests/parity/fixtures/protected-target-v1.json.
 *
 * Pure. The new fact is then stored next to the old one; a DELETE is dropped.
 */

export type ProtectedReason =
  | 'sensitive_target'
  | 'assistant_source'
  | 'inferred_source'
  | 'target_source_unknown'
  | 'payload_missing';

const SOURCES = ['user', 'user-inferred', 'assistant', 'external', 'derived'];
const NOT_USER_SAID = new Set(['user-inferred', 'assistant', 'external', 'derived']);
const V1_TYPES = ['claim', 'preference', 'directive', 'commitment', 'episode', 'summary'];

const lower = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/** The v1 `source` of a decrypted blob; `user-inferred` when it has none (as Hermes `blob_source`). */
export function blobSource(decrypted: string): string {
  let blob: any;
  try {
    blob = JSON.parse(decrypted);
  } catch {
    return 'user-inferred';
  }
  if (typeof blob?.text !== 'string' || typeof blob.type !== 'string') return 'user-inferred';
  const version = blob.schema_version;
  const v1 = version == null ? V1_TYPES.includes(blob.type) : typeof version === 'string' && version.startsWith('1.');
  const source = v1 ? lower(blob.source) : '';
  return SOURCES.includes(source) ? source : 'user-inferred';
}

const DIGIT_RUN = /\p{Nd}{3,}/gu;

export function protectedTargetReason(args: {
  /** Source of the new fact, as the extractor gave it. Empty counts as said by the user. */
  newSource: string | undefined;
  newText: string;
  /** The same-fact judge's relation, when it decided. */
  relation?: string | null;
  /** The stored fact's text; null or empty when it is not known. */
  targetText: string | null | undefined;
  /** The stored fact's source; null when it could not be read. */
  targetSource: string | null;
  /** The sensitive-data check: true when the text may be replaced. */
  textAllowed: (text: string) => boolean;
}): ProtectedReason | null {
  const { targetText } = args;
  if (targetText) {
    let allowed = false;
    try {
      allowed = args.textAllowed(targetText);
    } catch {
      // fail closed
    }
    if (!allowed) return 'sensitive_target';
  }
  const source = lower(args.newSource);
  if (source === 'assistant') return 'assistant_source';
  if (source !== '' && source !== 'user') {
    if (args.targetSource === null) return 'target_source_unknown';
    if (!NOT_USER_SAID.has(lower(args.targetSource))) return 'inferred_source';
  }
  if (args.relation === 'SUPERSET' && targetText) {
    const kept = args.newText.normalize('NFKC').replace(/[^\p{Nd}]/gu, '');
    const runs = targetText.normalize('NFKC').match(DIGIT_RUN) ?? [];
    if (runs.some((run) => !kept.includes(run))) return 'payload_missing';
  }
  return null;
}
