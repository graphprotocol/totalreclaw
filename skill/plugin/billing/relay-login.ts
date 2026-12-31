// GENERATED from mcp/src/relay-login.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * Sign-in to the managed relay: the owner key signs a challenge, the relay
 * answers with a short-lived access token, and every relay call carries it.
 *
 * One `RelayLogin` per account and process. The token lives in memory only: it
 * is never written to disk, to a log, or into a result or error text.
 *
 * No MCP imports: the OpenClaw plugin takes a generated copy of this file.
 * The behaviour is pinned by tests/parity/fixtures/login-session-v1.json,
 * which every client reads.
 */

export interface RelayLoginOptions {
  /** The configured relay address. A challenge for another host is not signed. */
  relayUrl: string;
  smartAccount: string;
  /** Sent only to a relay without the login routes. */
  authKeyHex: string;
  /** The owner key (or a bundle's signing key), 64 hex characters; asked for at each sign-in. */
  signingKeyHex: () => string;
  /**
   * Run once when a process that had signed in goes back to the auth key (the
   * relay went back to a version without sign-in). Such a relay knows only
   * accounts that registered. A failure is ignored.
   */
  onFallback?: () => Promise<unknown>;
  /** Core `signLogin`; absent with an older core, which signs in as before. */
  signLogin?: (challengeJson: string, privateKeyHex: string, relayUrl: string) => string;
  /** Headers of the sign-in and sign-out requests (client id and so on). */
  headers?: () => Record<string, string>;
  log?: (line: string) => void;
  /** Monotonic milliseconds. */
  now?: () => number;
  random?: () => number;
}

/** `session`: signed in. `legacy`: the relay has no login, so the auth key is sent. `none`: no sign-in now. */
export type RelayLoginMode = 'session' | 'legacy' | 'none';

/** What a module that talks to the relay is given in place of a key. */
export interface RelayAuth {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export const CLIENT_TOO_OLD = 'This version of TotalReclaw is too old for our service. Please update it.';

const ASK_AGAIN_AFTER_MS = 60 * 60_000;
/** Refusals whose own words the user is shown, in place of "HTTP 401". */
const SIGN_IN_CODES = [
  'bad_signature', 'smart_account_mismatch', 'token_wrong_env',
  'legacy_auth_disabled', 'invalid_challenge', 'invalid_login_answer', 'sign_in_failed',
];
export const isSignInRefusal = (code: unknown): boolean => typeof code === 'string' && SIGN_IN_CODES.includes(code);

const DEAD_TOKEN_CODES = ['token_expired', 'token_revoked', 'token_unknown'];
const REQUEST_TIMEOUT_MS = 10_000;
const LOGOUT_TIMEOUT_MS = 1_000;
/** After an early renewal that failed, the old token is used this long before the next try. */
const RENEW_AGAIN_AFTER_MS = 60_000;
const REGISTER_AGAIN_AFTER_MS = 30_000;

/** Running tool calls, and the closed logins that wait for them before they sign out. */
let holds = 0;
const waiting = new Set<RelayLogin>();

/**
 * A login closed while `work` runs signs out when it ends, not between two of
 * its requests: each request would otherwise sign in again.
 */
export async function holdingSessions<T>(work: () => Promise<T>): Promise<T> {
  holds++;
  try {
    return await work();
  } finally {
    if (--holds === 0) {
      const due = [...waiting];
      waiting.clear();
      await Promise.all(due.map((login) => login.close()));
    }
  }
}

interface Session {
  token: string;
  renewAt: number;
  expiresAt: number;
}

/** What one request carries; `token` is set only for a session. */
interface Credential {
  bearer: string;
  token?: string;
}

/** A sign-in the relay refused, with the answer a caller gets for its request. */
class SignInRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterS?: number,
  ) {
    super(message);
  }

  response(): Response {
    return errorResponse(this.status, this.code, this.message, this.retryAfterS);
  }
}

/** Marks an answer that the client wrote itself because the sign-in stood in the way. */
export const SIGN_IN_HEADER = 'x-totalreclaw-sign-in';

/** The sign-in stood in the way, so the request never left this machine. */
export class SignInFailed extends Error {
  readonly userOpNotSent = true;
  constructor(message: string, readonly retryAfterS?: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SignInFailed';
  }
}

export const SIGN_IN_UNREACHABLE =
  'TotalReclaw could not sign in: the service could not be reached. Check the internet connection.';

/** An answer this client writes itself: the sign-in stands in the way, whatever the status. */
function errorResponse(status: number, code: string, message: string, retryAfterS?: number): Response {
  const body: Record<string, unknown> = { success: false, error: code, error_code: code, error_message: message, message, sign_in: true };
  const headers: Record<string, string> = { 'Content-Type': 'application/json', [SIGN_IN_HEADER]: '1' };
  if (retryAfterS !== undefined) {
    body.retry_after = retryAfterS;
    headers['Retry-After'] = String(retryAfterS);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  try {
    const body = await res.clone().json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

export interface LoginRequest extends RequestInit {
  /**
   * Runs before the request is sent a second time, after a new sign-in, and
   * throws to stop it: what it carries can have been forgotten meanwhile.
   */
  beforeRepeat?: () => void;
}

export class RelayLogin {
  private session?: Session;
  private signingIn?: Promise<Credential>;
  private legacyUntil = 0;
  private failure?: { error: unknown; until: number };
  private failures = 0;
  private closed = false;
  private inFlight = 0;
  private noSignerSaid = false;
  /** Why the relay or the sign-in last refused, until a sign-in works. */
  private refusal?: string;
  private hadSession = false;
  private registering?: Promise<void>;
  private registerNotBefore = 0;
  private readonly base: string;

  constructor(private readonly options: RelayLoginOptions) {
    this.base = options.relayUrl.replace(/\/+$/, '');
  }

  private now(): number {
    return this.options.now ? this.options.now() : performance.now();
  }

  /** Signs in if that is due; throws the reason when no sign-in can be had. */
  async ready(): Promise<'session' | 'legacy'> {
    return this.used(async () => ((await this.credential()).token ? 'session' : 'legacy'));
  }

  /** The words of a refused sign-in that still stands. */
  problem(): string | undefined {
    return this.refusal;
  }

  /** After `close`, a session lives only as long as the calls that are using it. */
  private async used<T>(work: () => Promise<T>): Promise<T> {
    this.inFlight++;
    try {
      return await work();
    } finally {
      this.inFlight--;
      if (this.closed && this.inFlight === 0) await this.close();
    }
  }

  /** What the next request would carry, without signing in. */
  mode(): RelayLoginMode {
    if (this.now() < this.legacyUntil) return 'legacy';
    return this.session ? 'session' : 'none';
  }

  /**
   * `fetch` with the account's credential. A request whose token the relay no
   * longer takes is sent once more after a new sign-in: the relay refuses it
   * before it does anything, so this is safe for writes too. A sign-in the
   * relay refuses is answered with that refusal, in place of the request.
   */
  readonly fetch = async (input: string | URL | Request, init: LoginRequest = {}): Promise<Response> => {
    // The credential goes to the configured relay only.
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(`${this.base}/`)) return fetch(input, init);
    return this.used(() => this.signed(input, init));
  };

  private async signed(input: string | URL | Request, init: LoginRequest): Promise<Response> {
    try {
      // A fallback that this request itself causes is not asked about again.
      const fellBackEarlier = this.now() < this.legacyUntil;
      const first = await this.credentialFor(init.signal);
      const res = await this.send(input, init, first);
      if (res.status !== 401) return this.explain(res);
      const code = text((await jsonOf(res)).error_code);
      if (!first.token) {
        // The relay had no sign-in when it was asked, and now takes nothing
        // else: ask once more without waiting for the hour.
        if (code !== 'legacy_auth_disabled' || !fellBackEarlier) return this.explain(res);
        this.legacyUntil = 0;
        const next = await this.credentialFor(init.signal);
        if (!next.token) return this.explain(res);
        init.beforeRepeat?.();
        return this.explain(await this.send(input, init, next));
      }
      // A token of the other environment is of no use: the next call signs in again.
      if (code === 'token_wrong_env' && this.session?.token === first.token) this.session = undefined;
      if (code && !DEAD_TOKEN_CODES.includes(code)) return this.explain(res);
      if (this.session?.token === first.token) this.session = undefined;
      const next = await this.credentialFor(init.signal);
      init.beforeRepeat?.();
      return this.explain(await this.send(input, init, next));
    } catch (err) {
      if (err instanceof SignInRefused) return err.response();
      throw err;
    }
  }

  /** The credential for one request, within the caller's own time limit. */
  private async credentialFor(signal?: AbortSignal | null): Promise<Credential> {
    try {
      return await within(this.credential(), signal);
    } catch (err) {
      if (err instanceof SignInRefused) throw err;
      throw new SignInFailed(SIGN_IN_UNREACHABLE, undefined, { cause: err });
    }
  }

  private send(input: string | URL | Request, init: RequestInit, credential: Credential): Promise<Response> {
    // A `Headers` object or a `Request` does not survive a spread.
    let given: unknown = init.headers ?? (input instanceof Request ? input.headers : undefined);
    if (given instanceof Headers || Array.isArray(given)) given = Object.fromEntries(new Headers(given as ConstructorParameters<typeof Headers>[0]));
    const headers = { ...(given as Record<string, string> | undefined) };
    delete headers.authorization;
    headers.Authorization = `Bearer ${credential.bearer}`;
    return fetch(input, { ...init, headers });
  }

  /** The two refusals of a request that a user must be able to act on. */
  private async explain(res: Response): Promise<Response> {
    if (res.status !== 401) return res;
    const body = await jsonOf(res);
    if (body.error_code === 'legacy_auth_disabled') {
      this.refusal = CLIENT_TOO_OLD;
      return errorResponse(401, 'legacy_auth_disabled', CLIENT_TOO_OLD);
    }
    if (body.error_code === 'token_wrong_env') {
      return errorResponse(401, 'token_wrong_env', 'The access token belongs to another environment of the service.');
    }
    return res;
  }

  private async credential(): Promise<Credential> {
    // Calls that come while a sign-in runs wait for it: one sign-in for all.
    if (this.signingIn) return this.signingIn;
    const now = this.now();
    if (now < this.legacyUntil) {
      await this.registerAfterFallback();
      return { bearer: this.options.authKeyHex };
    }
    const session = this.session;
    if (session && now < session.renewAt) return { bearer: session.token, token: session.token };
    if (this.failure && now < this.failure.until) {
      if (session && now < session.expiresAt) return { bearer: session.token, token: session.token };
      throw this.failure.error;
    }
    this.signingIn = this.renewOrSignIn().finally(() => {
      this.signingIn = undefined;
    });
    return this.signingIn;
  }

  private async renewOrSignIn(): Promise<Credential> {
    const current = this.session;
    const valid = current !== undefined && this.now() < current.expiresAt;
    try {
      const credential = await this.signIn(valid ? current.token : undefined);
      this.failure = undefined;
      this.failures = 0;
      this.refusal = undefined;
      if (!credential.token) await this.registerAfterFallback();
      return credential;
    } catch (error) {
      // An early renewal is only an optimisation: the old token still works.
      if (valid && this.session === current) {
        current.renewAt = this.now() + RENEW_AGAIN_AFTER_MS;
        return { bearer: current.token, token: current.token };
      }
      if (error instanceof SignInRefused) this.refusal = error.message;
      const retryAfter = error instanceof SignInRefused ? error.retryAfterS : undefined;
      const random = this.options.random ?? Math.random;
      const backoff = Math.min(60, 2 ** this.failures) * (1 + 0.2 * random());
      this.failures++;
      this.failure = { error, until: this.now() + (retryAfter ?? backoff) * 1000 };
      throw error;
    }
  }

  /** Until it works once, a failed one is tried again after a pause. */
  private async registerAfterFallback(): Promise<void> {
    const { onFallback } = this.options;
    if (!this.hadSession || !onFallback || this.now() < this.registerNotBefore) return;
    this.registering ??= onFallback()
      .then(() => { this.hadSession = false; })
      .catch(() => { this.registerNotBefore = this.now() + REGISTER_AGAIN_AFTER_MS; })
      .finally(() => { this.registering = undefined; });
    await this.registering;
  }

  private post(route: string, body?: unknown, bearer?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const headers: Record<string, string> = { ...(this.options.headers?.() ?? {}), 'Content-Type': 'application/json' };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    return fetch(`${this.base}/v1/auth/${route}`, {
      method: 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private useAuthKey(why?: string): Credential {
    if (why) this.options.log?.(why);
    this.session = undefined;
    this.legacyUntil = this.now() + ASK_AGAIN_AFTER_MS;
    return { bearer: this.options.authKeyHex };
  }

  /** One sign-in. `rotate` is the still valid token that the new one replaces. */
  private async signIn(rotate?: string): Promise<Credential> {
    const account = this.options.smartAccount.toLowerCase();
    const { signLogin } = this.options;
    if (!signLogin) {
      const why = this.noSignerSaid ? undefined : 'relay sign-in: this install cannot sign in; using the auth key.';
      this.noSignerSaid = true;
      return this.useAuthKey(why);
    }
    let challengeTries = 0;
    for (;;) {
      const asked = await this.post('challenge');
      // Only this answer means a relay without login.
      if (asked.status === 404) return this.useAuthKey();
      const challenge = await jsonOf(asked);
      if (!asked.ok) throw await this.refused(asked);
      const nonce = text(challenge.nonce);
      let signature: string;
      try {
        signature = signLogin(
          JSON.stringify({
            domain: challenge.domain,
            chainId: challenge.chain_id,
            smartAccount: account,
            nonce,
            expiry: challenge.expiry,
          }),
          this.options.signingKeyHex(),
          this.base,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (reason.includes('not the host of the configured relay')) {
          return this.useAuthKey(
            'relay sign-in: the relay names another host than the configured address; using the auth key.',
          );
        }
        throw new SignInRefused(502, 'invalid_challenge', 'Sign-in failed: the relay sent a challenge that cannot be signed.');
      }
      const answer = await this.post(
        'login',
        { v: 1, nonce, smart_account: account, signature: `0x${signature}` },
        rotate,
      );
      if (answer.ok) return this.accept(await jsonOf(answer));
      const code = text((await jsonOf(answer)).error_code);
      if (code === 'challenge_invalid' && challengeTries++ === 0) continue;
      const refusal = await this.refused(answer);
      this.options.log?.(`relay sign-in failed (${refusal.code}): ${refusal.message}`);
      throw refusal;
    }
  }

  private accept(body: Record<string, unknown>): Credential {
    const token = text(body.access_token);
    if (!token) throw new SignInRefused(502, 'invalid_login_answer', 'Sign-in failed: the relay sent no access token.');
    const seconds = Number(body.expires_in);
    const lifetime = (Number.isFinite(seconds) && seconds > 0 ? seconds : 86_400) * 1000;
    const random = this.options.random ?? Math.random;
    const now = this.now();
    // Renewed at 90 percent, spread so that processes started together do not sign in together.
    this.session = { token, renewAt: now + lifetime * (0.85 + 0.1 * random()), expiresAt: now + lifetime };
    this.legacyUntil = 0;
    this.hadSession = true;
    return { bearer: token, token };
  }

  private async refused(res: Response): Promise<SignInRefused> {
    const body = await jsonOf(res);
    const code = text(body.error_code) ?? (res.status === 429 ? 'rate_limited' : 'sign_in_failed');
    // Both go into a text that a model reads: only an address and a host pass.
    const domain = shaped(body.domain, HOST);
    const at = domain ? ` (relay ${domain})` : '';
    let message: string;
    if (code === 'bad_signature') {
      message = `Sign-in failed: the relay${at} did not accept the signature. Check the relay address and update TotalReclaw.`;
    } else if (code === 'smart_account_mismatch') {
      const expected = shaped(body.expected, ADDRESS);
      message =
        `Sign-in failed: for this key the relay${at} works out another account` +
        `${expected ? ` (${expected})` : ''}. Check the relay address and your setup, and update TotalReclaw.`;
    } else if (code === 'legacy_auth_disabled') {
      message = CLIENT_TOO_OLD;
    } else if (code === 'rate_limited') {
      message = 'Too many sign-ins. Try again later.';
    } else {
      message = `Sign-in failed (HTTP ${res.status}).`;
    }
    const retry = Number(body.retry_after ?? res.headers.get('Retry-After') ?? NaN);
    return new SignInRefused(res.status, code, message, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }

  /**
   * Ends the session at the relay. Waits at most one second and never fails.
   * A sign-in that finishes after this is signed out when its caller is done.
   */
  async close(): Promise<void> {
    this.closed = true;
    if (holds > 0) {
      waiting.add(this);
      return;
    }
    // Requests under way keep the session: the last one signs out.
    if (this.inFlight > 0) return;
    await this.signOut();
  }

  private async signOut(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    try {
      await this.post('logout', undefined, session.token, LOGOUT_TIMEOUT_MS);
    } catch {
      // The token expires by itself.
    }
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
const shaped = (value: unknown, shape: RegExp): string | undefined =>
  typeof value === 'string' && shape.test(value) ? value : undefined;

/** `work`, unless the caller stops waiting first. The work itself goes on for the others. */
function within<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
