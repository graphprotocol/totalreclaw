/**
 * Does the Smart Account exist on chain? (#1060)
 *
 * The first operation of an account creates it. The public node that answers
 * this question can be some seconds behind the receipt of that operation, so a
 * second write would add the creation data again (AA10). The opposite happens
 * too: the bundler does not see the new account yet (AA20). Python does the
 * same in `userop.py`.
 *
 * An account is remembered as created only after a receipt or the simulator's
 * AA10. Never because the bundler accepted an operation.
 *
 * A node that is behind does no harm to the nonce: viem takes a new nonce key
 * for each operation, so the sequence in that key is always 0.
 */

const created = new Map<string, 'receipt' | 'aa10'>();

/** Wait before the second try after AA20, in ms. An object so that tests can shorten it. */
export const DEPLOY_WAIT = { settleMs: 3_000 };

export function resetDeployState(): void {
  created.clear();
}

/** `key` names one account on one chain. A receipt is never downgraded. */
export function noteCreated(key: string, from: 'receipt' | 'aa10' = 'receipt'): void {
  if (created.get(key) !== 'receipt') created.set(key, from);
}

export function isCreated(key: string): boolean {
  return created.has(key);
}

/**
 * Reads AA10 / AA20 from the text of the relay's JSON-RPC error (viem's
 * `details`). Not from `message`, which also holds addresses and call data.
 */
export function deployRefusal(error: unknown): 'deployed' | 'not-deployed' | undefined {
  let cur = error as { details?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const text = typeof cur.details === 'string' ? cur.details : '';
    if (/\bAA10\b/.test(text)) return 'deployed';
    if (/\bAA20\b/.test(text)) return 'not-deployed';
    cur = cur.cause as typeof cur;
  }
  return undefined;
}

/**
 * Runs `submit`, and once more when the operation was refused because of the
 * account's creation state before any send: by the sponsor or the gas estimate.
 * `submit` builds a new operation each time and calls `sending` right before it
 * sends. After a send nothing is tried again: the rows are then marked as sent,
 * and a forget could no longer stop a second try.
 */
export async function withDeployRetry<T>(
  key: string,
  submit: (sending: () => void) => Promise<T>,
): Promise<T> {
  let sent = false;
  const sending = () => { sent = true; };
  let refusal: 'deployed' | 'not-deployed';
  try {
    return await submit(sending);
  } catch (error) {
    const found = deployRefusal(error);
    if (!found || sent) throw error;
    refusal = found;
  }
  if (refusal === 'deployed') noteCreated(key, 'aa10');
  else await new Promise<void>((resolve) => setTimeout(resolve, DEPLOY_WAIT.settleMs));
  try {
    return await submit(sending);
  } catch (error) {
    // Still "not deployed" on the second try: a slow node or bundler, a wrong
    // AA10, or a creation that the chain dropped. Read the chain next time.
    if (deployRefusal(error) === 'not-deployed') created.delete(key);
    throw error;
  }
}
