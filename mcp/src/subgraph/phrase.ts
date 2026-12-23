/**
 * Recovery-phrase checks for managed mode (#926, #942, #944).
 *
 * A thin adapter over core `phraseStatus` / `canonicalPhrase`. Spec:
 * `docs/specs/totalreclaw/pqai/926-bip39-checksum.md`.
 *
 * Two different inputs, two different rules:
 *
 *   - A **stored phrase** (`TOTALRECLAW_RECOVERY_PHRASE`, `credentials.json`)
 *     is used as it is. It is only classified: rewriting it would change the
 *     keys or the address of a vault that works.
 *   - An **entered phrase** (CLI setup, pairing) is put into canonical form
 *     first (`enteredPhrase`), then checked and stored.
 *
 * Every message here is fixed text. None contains any part of a phrase.
 */

import * as wasm from '@totalreclaw/core';

export const PHRASE_CHECKSUM_MESSAGE =
  'This recovery phrase is not a valid BIP-39 phrase: its checksum is wrong. It may contain a ' +
  'typo, or it may have been made up rather than generated. TotalReclaw cannot use it. Check ' +
  "the words against your written copy, or create a new phrase with your app's setup or " +
  'pairing step.';

/** Added for a stored phrase: earlier runs used a new random salt each time (#942). */
export const PHRASE_LOST_MEMORIES_MESSAGE =
  'Memories written with this phrase in this MCP server cannot be read after a restart. ' +
  'Create a new phrase. Keep a copy of the old one. If another TotalReclaw app uses the ' +
  'same credentials file, keep that file.';

export const NON_CANONICAL_MESSAGE =
  'Your recovery phrase is stored with extra spaces, tabs or line breaks between the words, ' +
  'and this app cannot read it in that form. Keep an exact copy of the old text first. ' +
  'Write it with single spaces between the words, or pair again.';

export const NON_CANONICAL_WARNING =
  'Your recovery phrase is not stored in its standard form: it has extra or unusual spacing, ' +
  'or look-alike characters. It still opens your vault. Keep an exact copy of this text, and ' +
  'do not replace it with a retyped version.';

/** The one warning code `totalreclaw_status` may report. */
export type PhraseWarning = 'non_canonical_whitespace';

/** A stored phrase this server refuses: the user can fix it by pairing another. */
export function isRefusedPhraseReason(reason: string): boolean {
  return reason === 'bad_checksum' || reason === 'non_canonical_whitespace';
}

export type StoredPhraseCheck =
  | 'valid'
  | 'non_canonical_whitespace'
  /** Valid words and checksum, but this server cannot derive it in this form. */
  | 'unreadable'
  | 'bad_checksum'
  | 'invalid';

export function phraseStatus(phrase: string): 'valid' | 'non_canonical_whitespace' | 'bad_checksum' | 'invalid' {
  return wasm.phraseStatus(phrase) as 'valid' | 'non_canonical_whitespace' | 'bad_checksum' | 'invalid';
}

/**
 * Classify a stored phrase. `phrase` must be exactly the string that goes to
 * key derivation, after the caller's own `trim()`.
 *
 * Vault keys come from core, which hashes the text as it is. The signing key
 * comes from viem, which applies NFKD first. The two agree only if the text is
 * already canonical after NFKD (spec section 4.1); otherwise `unreadable`.
 */
export function checkStoredPhrase(phrase: string): StoredPhraseCheck {
  const status = phraseStatus(phrase);
  if (status === 'bad_checksum' || status === 'invalid') return status;
  return phrase.normalize('NFKD') === wasm.canonicalPhrase(phrase) ? status : 'unreadable';
}

/** True if managed mode can derive keys and the signing key from `phrase`. */
export function isDerivablePhrase(phrase: string): boolean {
  const check = checkStoredPhrase(phrase);
  return check === 'valid' || check === 'non_canonical_whitespace';
}

/**
 * The entry order for a phrase a person typed, pasted or generated (spec
 * section 4.0 step 2). Never use it on a stored phrase.
 */
export function enteredPhrase(text: string): string {
  return wasm.canonicalPhrase(text.replace(/\uFEFF/g, ' ').normalize('NFKD').toLowerCase());
}
