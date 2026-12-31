/**
 * While the sign-in is refused or the relay gives no answer, automatic capture
 * asks cheaply first: a model call for what cannot be stored costs the user
 * money. The pauses grow, and only a write that lands starts them small again.
 */

import { SignInFailed } from './relay-login.js';
import { loginFor, readyWithin } from './sign-in.js';
import { relayFetch } from './relay.js';
import { buildRelayHeaders } from './relay-headers.js';

const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 30 * 60_000;

let away = false;
let until = 0;
let pause = 0;

/**
 * The sign-in stood in the way, nothing answered, or the relay answered with a
 * 5xx before a write was sent (also inside a wrapper's `cause`). After a send
 * the outcome of a 5xx is not known: it counts as a failed try.
 */
export function isNoService(err: unknown): boolean {
  let down = false;
  let sent = false;
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e instanceof SignInFailed || e.name === 'TimeoutError') return true;
    if (e instanceof TypeError && e.message === 'fetch failed') return true;
    down ||= (e as { serverDown?: boolean }).serverDown === true;
    sent ||= (e as { userOpSent?: boolean }).userOpSent === true;
  }
  return down && !sent;
}

export function noteServiceAway(): void {
  pause = pause ? Math.min(pause * 2, LONGEST_PAUSE_MS) : FIRST_PAUSE_MS;
  until = performance.now() + pause;
  away = true;
}

export function noteServiceBack(): void {
  away = false;
  pause = 0;
}

export const isServiceAway = (): boolean => away;

/** True: nothing could be stored now, so the model is not asked. */
export async function serviceAway(serverUrl: string, owner: string, authKeyHex: string): Promise<boolean> {
  const authorization = `Bearer ${authKeyHex}`;
  if (away) {
    if (performance.now() < until) return true;
    const answer = await relayFetch({
      url: `${serverUrl}/v1/billing/status?wallet_address=${owner}`,
      headers: buildRelayHeaders({ Authorization: authorization }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (answer?.ok) {
      away = false;
      return false;
    }
  } else {
    // Costs no request while the session is good.
    const login = loginFor(authorization);
    const ready = login && (await readyWithin(login).then(() => true, () => false));
    if (ready !== false) return false;
  }
  noteServiceAway();
  return true;
}
