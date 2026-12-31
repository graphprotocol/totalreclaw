/**
 * The sign-ins of this process: one per account and relay, so that all its work
 * shares a session. `relayFetch` looks one up by the auth key a request carries.
 */

import { createRequire } from 'node:module';
import { holdingSessions, RelayLogin, SignInFailed } from './relay-login.js';

/** Work whose requests share one session, also after the gateway's stop. */
export { holdingSessions };
import { buildRelayHeaders } from './relay-headers.js';

interface Core {
  deriveEoa(mnemonic: string): { private_key: string };
  signLogin?: (challengeJson: string, privateKeyHex: string, relayUrl: string) => string;
}

const requireCore = createRequire(import.meta.url);
const accounts = new Map<string, Account>();
const logins = new Map<string, RelayLogin>();
/** After a stop: a late request signs in, and its sign-in ends with it. */
let stopped = false;

interface Account {
  serverUrl: string;
  /** The owner key that signs: `ownerKeyOf` of the account. */
  signingKeyHex: () => string;
  smartAccount: string;
  authKeyHex: string;
  /** See `RelayLogin.onFallback`. */
  register: () => Promise<unknown>;
  log?: (message: string) => void;
}

const loadCore = () => requireCore('@totalreclaw/core') as Core;

/** The key is derived when a sign-in needs it, and is not kept. */
export const ownerKeyOf = (phrase: string) => () => loadCore().deriveEoa(phrase).private_key;

/** A sign-in of its own, for a command that closes it itself (pairing). */
export function newSignIn(account: Account): RelayLogin {
  const core = loadCore();
  return new RelayLogin({
    relayUrl: account.serverUrl,
    smartAccount: account.smartAccount,
    authKeyHex: account.authKeyHex,
    signingKeyHex: account.signingKeyHex,
    signLogin: typeof core.signLogin === 'function' ? core.signLogin.bind(core) : undefined,
    headers: () => buildRelayHeaders(),
    onFallback: account.register,
    log: account.log,
  });
}

/** The gateway's service starts, also a second time in one process. */
export function startSignIns(): void {
  if (stopped) logins.clear();
  stopped = false;
}

/** The process's sign-in of an account. `relayFetch` finds it by the auth key. */
export function openSignIn(account: Account): RelayLogin {
  // A new one after a stop, and for the same key at another address.
  if (stopped || accounts.get(account.authKeyHex)?.serverUrl !== account.serverUrl) logins.delete(account.authKeyHex);
  accounts.set(account.authKeyHex, account);
  return loginOf(account);
}

function loginOf(account: Account): RelayLogin {
  let login = logins.get(account.authKeyHex);
  if (!login) {
    login = newSignIn(account);
    logins.set(account.authKeyHex, login);
    // Closed from the start: it signs out when the last request that uses it is done.
    if (stopped) void login.close();
  }
  return login;
}

export function loginFor(authorization: string | undefined): RelayLogin | undefined {
  const account = authorization?.startsWith('Bearer ') ? accounts.get(authorization.slice(7)) : undefined;
  return account && loginOf(account);
}

/** A hook does not wait longer for a first sign-in than it did for a registration. */
const READY_LIMIT_MS = 5_000;

/**
 * `login.ready()` within the limit; the sign-in itself goes on for later
 * requests. A refusal is a `SignInFailed`, as it is for a request.
 */
export function readyWithin(login: RelayLogin): Promise<'session' | 'legacy'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException('no answer in time', 'TimeoutError')), READY_LIMIT_MS);
  });
  const ready = login.ready().catch((err: unknown) => {
    const { message, retryAfterS } = err as { message?: string; retryAfterS?: number };
    // No answer keeps its own kind: it is told apart from a refusal.
    if (err instanceof TypeError || (err as { name?: string } | null)?.name === 'TimeoutError') throw err;
    throw new SignInFailed(String(message), retryAfterS, { cause: err });
  });
  return Promise.race([ready, limit]).finally(() => clearTimeout(timer));
}

/**
 * At the gateway's stop and at the end of a command. A request that still comes
 * signs in again.
 */
export async function closeSignIns(): Promise<void> {
  stopped = true;
  // Kept: a save that runs goes on with the session it has. A closed one signs
  // out when its last request is done.
  await Promise.all([...logins.values()].map((login) => login.close()));
}
