/** What `tr forget` prints for a result (#934). */

import { OWN_NOTES_NOTE, REPLACED_NOTE } from '../forget/own-notes.js';
import type { ForgetResult } from '../memory/forget-op.js';

/**
 * Prints the answer and sets exit code 1 when the forget is not complete.
 * Returns the message to fail with when nothing was removed.
 */
export function reportForget(
  result: ForgetResult, factId: string, jsonMode: boolean, log: (line: string) => void,
): string | null {
  if (result.confirmation_required) {
    return 'forget failed: this memory is pinned, nothing was changed. Ask the agent to forget it (memory_forget).';
  }
  if (!result.deleted) {
    const why = result.reason === 'quota' ? ' Your monthly memory allowance is used up.' : '';
    // What is meant for an agent is not for the person in the terminal.
    const step = result.next_step
      ?.replace(` ${REPLACED_NOTE}`, '')
      .replace(` ${OWN_NOTES_NOTE}`, '')
      .replace(' Do not save a note about this request.', '');
    const hint = result.not_found && step ? `. ${step}` : '';
    return `forget failed: ${result.user_note ?? result.error ?? 'nothing was changed'}${hint}${why}`;
  }
  if (result.complete !== true) process.exitCode = 1; // a script must not read this as done
  if (jsonMode) {
    const { confirm_token: _, ...report } = result;
    log(JSON.stringify({ ok: result.complete === true, id: factId, ...report }));
    return null;
  }
  const head = result.complete === true ? `ok — forgot ${factId}` : `incomplete — removed ${factId}, not everything`;
  log(`${head}${result.user_note ? `. ${result.user_note}` : ''}`);
  if (result.list_dropped) {
    log(`The forget list is full: the ${result.list_dropped} oldest forgotten memories can be saved again.`);
  }
  return null;
}
