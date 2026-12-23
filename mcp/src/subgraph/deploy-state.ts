/**
 * Does the Smart Account exist on chain? (#1060)
 *
 * The first operation of an account creates it. The public node that answers
 * this question can be some seconds behind the receipt of that operation, so a
 * second write would add the creation data again (AA10). The opposite happens
 * too: the bundler does not see the new account yet (AA20). Python does the
 * same in `userop.py`.
 *
 * An account is remembered as created only on chain evidence: a receipt, code
 * read from the chain, or the simulator's AA10. Never because the bundler
 * accepted an operation.
 */

import { submitOutcome } from '../forget/submit-outcome.js';

const created = new Set<string>();

/** Waits, in ms. An object so that tests can shorten them. */
export const DEPLOY_WAIT = { settleMs: 3_000, evidenceMs: 30_000, pollMs: 2_000 };

export function resetDeployState(): void {
  created.clear();
}

/** `key` names one account on one chain. */
export function noteCreated(key: string): void {
  created.add(key);
}

export function isCreated(key: string): boolean {
  return created.has(key);
}

export type DeployRefusal = 'deployed' | 'queued' | 'not-deployed';

/** Mempool-stage AA10: another creation is waiting. Says nothing about the chain. */
const QUEUED = /already being processed|already in the mempool|another deployment operation|conflicting useroperation with initcode/i;

/**
 * Reads AA10 / AA20 from the text of the relay's JSON-RPC error (viem's
 * `details`). Not from `message`, which also holds addresses and call data.
 */
export function deployRefusal(error: unknown): DeployRefusal | undefined {
  let cur = error as { details?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const text = typeof cur.details === 'string' ? cur.details : '';
    if (/\bAA10\b/.test(text)) return QUEUED.test(text) ? 'queued' : 'deployed';
    if (/\bAA20\b/.test(text)) return 'not-deployed';
    cur = cur.cause as typeof cur;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `submit`, and once more when the relay refused the operation only
 * because of the account's creation state. `submit` builds a new operation each
 * time. No second run unless it is certain that nothing was sent.
 */
export async function withDeployRetry<T>(
  key: string,
  hasCode: () => Promise<boolean>,
  submit: () => Promise<T>,
): Promise<T> {
  let refusal: DeployRefusal;
  try {
    return await submit();
  } catch (error) {
    const found = deployRefusal(error);
    if (!found || submitOutcome(error) !== 'refused') throw error;
    refusal = found;
  }
  if (refusal === 'deployed') {
    noteCreated(key);
  } else if (refusal === 'not-deployed') {
    await sleep(DEPLOY_WAIT.settleMs);
  } else {
    const end = Date.now() + DEPLOY_WAIT.evidenceMs;
    do {
      await sleep(DEPLOY_WAIT.pollMs);
      if (await hasCode().catch(() => false)) {
        noteCreated(key);
        break;
      }
    } while (Date.now() < end);
  }
  try {
    return await submit();
  } catch (error) {
    // Still no account after the wait: forget what we knew and read the chain next time.
    if (deployRefusal(error) === 'not-deployed') created.delete(key);
    throw error;
  }
}
