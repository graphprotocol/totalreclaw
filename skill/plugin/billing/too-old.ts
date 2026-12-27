/**
 * The relay answers HTTP 426 to a client that is too old for it. From then on
 * every memory surface says so: a refused read must never look like an empty
 * vault. Only an update and a restart end it, so nothing clears the flag.
 */
export const TOO_OLD =
  'This version of TotalReclaw is too old. Update it to use your memory. ' +
  'Run `openclaw plugins update totalreclaw`, then restart OpenClaw.';

let refused = false;

/** Called with every answer of the relay. */
export function noteRelayStatus(status: number): void {
  if (status === 426) refused = true;
}

export const relayTooOld = (): boolean => refused;
