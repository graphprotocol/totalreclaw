/**
 * pair-remote-client — gateway-side WebSocket client for the relay-brokered
 * pair flow.
 *
 * Ported from the plugin's `skill/plugin/pair-remote-client.ts` (TotalReclaw
 * plugin v3.3.1-rc.11+) so the MCP server's `totalreclaw_pair` tool emits the
 * same URL/PIN format the browser pair-page already understands.
 *
 * Flow (gateway side):
 *   1. Generate ephemeral x25519 keypair.
 *   2. Open WS to `wss://<relay>/pair/session/open`.
 *   3. Send `{type:"open", gateway_pubkey, pin, client_id, mode}`.
 *   4. Receive `{type:"opened", token, expires_at}` — build the user URL.
 *   5. Block on the WS until the relay pushes `{type:"forward", client_pubkey, nonce, ciphertext}`.
 *   6. Decrypt locally via x25519 ECDH + AES-256-GCM.
 *   7. Hand the decrypted phrase to the caller's completePairing handler
 *      (writes credentials.json) and ack/nack the relay. The ack carries
 *      `wallet_address` (the paired Smart Account, public) when known, so
 *      the relay can show the account's plan on the pair page
 *      (totalreclaw-relay#79).
 *
 * Phrase-safety:
 *   - Relay sees only ciphertext.
 *   - Phrase NEVER touches logs / stdout / agent context.
 *   - PIN is on the tool return payload (required for the user to type into
 *     the browser) but is never logged.
 *
 * Scope:
 *   - No `fs.*` calls — caller passes a completePairing handler.
 *   - No env-var reads — caller passes the relay base URL.
 *
 * See pair-crypto.ts for the cipher-suite header comment.
 *
 * Bundle-mode pairing (Option E Phase 2 / #581, P2-13)
 * ------------------------------------------------------
 * `awaitPhraseUpload` also understands a `payload_type: "derived-bundle-v1"`
 * forward frame alongside the default `"legacy-mnemonic"` shape: the
 * decrypted plaintext is the bundle JSON itself (not a phrase), validated
 * via `parseBundleV1` before being handed to an optional
 * `completePairingBundle` handler. This mirrors
 * `python/src/totalreclaw/pair/remote_client.py`'s identical addition.
 *
 * **As of this writing the relay does not forward a `payload_type` field on
 * the pair envelope at all** — P2-0 pre-flight (see the internal
 * implementation spec) found no such field in `totalreclaw-relay`'s pair
 * envelope; plumbing it through is tracked separately (P2-11, a private-repo
 * change). Until that lands, `msg.payload_type` is always absent in
 * production and this function always takes the `legacy-mnemonic` branch —
 * the `derived-bundle-v1` branch is exercised by `mcp/tests/pair-bundle.test.ts`
 * against a fixture forward frame, never live traffic. This is the exact
 * same caveat Python's `remote_client.py` documents for its own P2-10 leaf.
 */

import { randomBytes, randomInt } from 'node:crypto';

import WebSocket from 'ws';

import {
  decryptPairingPayload,
  generateGatewayKeypair,
  type GatewayKeypair,
} from './pair-crypto.js';
import { parseBundleV1, type DerivedBundleV1 } from './subgraph/bundle.js';
import { PHRASE_CHECKSUM_MESSAGE, enteredPhrase, phraseStatus } from './subgraph/phrase.js';
import { smartAccountAddressOfKey } from './smart-account-address.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_RELAY_URL = 'wss://api.totalreclaw.xyz';

const OPEN_TIMEOUT_MS = 10_000;

const DEFAULT_AWAIT_TIMEOUT_MS = 5 * 60_000;

/**
 * Upper bound on how long the ack waits for the Smart Account address.
 * `resolveWalletAddress` runs in parallel with `completePairing`, so this
 * only bites when the RPC is slower than registration + the credentials
 * write. Mirrors Python's `WALLET_RESOLVE_TIMEOUT_S`.
 */
export const WALLET_RESOLVE_TIMEOUT_MS = 3_000;

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;

const NACK_CODE_RE = /^[a-z0-9_]{1,64}$/;

/** Lowercased `0x` + 40-hex address, or undefined. */
function cleanWallet(value: unknown): string | undefined {
  return typeof value === 'string' && WALLET_RE.test(value) ? value.toLowerCase() : undefined;
}

/**
 * The nack `error` for a non-active completion. Only short snake_case codes
 * pass through: handlers put `err.message` in `error`, and the relay logs it
 * and returns it to the browser. Mirrors Python's `_nack_code`.
 */
function nackCode(error: unknown): string {
  return typeof error === 'string' && NACK_CODE_RE.test(error) ? error : 'completion_failed';
}

/** Best-effort: the resolver's address if it lands before `deadlineMs`. */
async function awaitWallet(
  pending: Promise<unknown> | undefined,
  deadlineMs: number,
): Promise<string | undefined> {
  if (!pending) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, deadlineMs - Date.now()));
  });
  try {
    return cleanWallet(await Promise.race([pending.catch(() => undefined), timeout]));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PairRelayMode = 'generate' | 'import' | 'either';

export interface RemotePairSession {
  url: string;
  pin: string;
  token: string;
  expiresAt: string;
  keypair: GatewayKeypair;
  mode: PairRelayMode;
  _ws: WebSocket;
  /**
   * Replace-mode session (relay PR #72): the pair page warns the user that
   * this pairing replaces the account already on this machine and makes
   * them tick a confirmation box. `awaitPhraseUpload` refuses the upload
   * unless the relay forwards that confirmation (`replace_confirmed: true`).
   * Mirrors `python/src/totalreclaw/pair/remote_client.py`.
   */
  replace?: boolean;
}

/**
 * The relay did not acknowledge a replace-mode session: its `opened` reply
 * did not echo `replace: true`. An older relay's page cannot ask the user to
 * confirm a replacement, so the caller must not pair. Mirrors Python's
 * `ReplaceNotSupportedError`.
 */
export class ReplaceNotSupportedError extends Error {
  constructor(message = 'pair-remote-client: this relay does not support confirmed account replacement yet') {
    super(message);
    this.name = 'ReplaceNotSupportedError';
  }
}

export interface RelayCompletionResult {
  state: 'active' | 'error';
  accountId?: string;
  error?: string;
}

export type RelayCompletePairingHandler = (inputs: {
  mnemonic: string;
  session: RemotePairSession;
}) => Promise<RelayCompletionResult>;

/**
 * Bundle-completion handler signature (Option E Phase 2 / #581, P2-13 —
 * mirrors `python/src/totalreclaw/pair/remote_client.py`'s
 * `CompleteBundleHandler`). Receives an already core-validated
 * `DerivedBundleV1` — `awaitPhraseUpload` calls `parseBundleV1` on the
 * decrypted plaintext before invoking this, so a malformed bundle never
 * reaches the handler.
 */
export type RelayCompleteBundleHandler = (inputs: {
  bundle: DerivedBundleV1;
  session: RemotePairSession;
}) => Promise<RelayCompletionResult>;

export type PhraseValidator = (phrase: string) => boolean;

/**
 * `payload_type` values this client understands. Anything else on the wire
 * is a forward-compatible value from a newer relay/SPA this build doesn't
 * know about yet — rejected loudly (never silently treated as
 * `legacy-mnemonic`; mirrors derived-bundle-v1.md §4.7's "unknown version ->
 * loud error" pattern, which applies equally to an unknown `payload_type`
 * discriminant). Mirrors Python's `_KNOWN_PAYLOAD_TYPES`.
 */
const KNOWN_PAYLOAD_TYPES = new Set(['legacy-mnemonic', 'derived-bundle-v1']);

function defaultPhraseValidator(phrase: string): boolean {
  return phraseStatus(phrase) === 'valid';
}

function defaultPin(): string {
  const n = randomInt(0, 1_000_000);
  return n.toString(10).padStart(6, '0');
}

function defaultClientId(): string {
  return 'mcp-' + randomBytes(8).toString('hex');
}

function buildUserUrl(relayBase: string, token: string, pkB64: string): string {
  let httpBase = relayBase;
  if (httpBase.startsWith('wss://')) {
    httpBase = 'https://' + httpBase.slice('wss://'.length);
  } else if (httpBase.startsWith('ws://')) {
    httpBase = 'http://' + httpBase.slice('ws://'.length);
  }
  return `${httpBase}/pair/p/${token}#pk=${pkB64}`;
}

function wsConnectBase(relayBase: string): string {
  let base = relayBase.replace(/\/+$/, '');
  if (base.startsWith('https://')) {
    base = 'wss://' + base.slice('https://'.length);
  } else if (base.startsWith('http://')) {
    base = 'ws://' + base.slice('http://'.length);
  }
  return base;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface OpenRemotePairOptions {
  relayBaseUrl?: string;
  pin?: string;
  clientId?: string;
  mode?: PairRelayMode;
  /**
   * Open the session in replace mode. Throws `ReplaceNotSupportedError`
   * when the relay's `opened` reply does not echo `replace: true`.
   */
  replace?: boolean;
  keypair?: GatewayKeypair;
  webSocketImpl?: typeof WebSocket;
  now?: () => number;
}

export interface AwaitPhraseUploadOptions {
  completePairing: RelayCompletePairingHandler;
  /**
   * Optional `payload_type === "derived-bundle-v1"` sibling to
   * `completePairing` (Option E Phase 2 / #581, P2-13). A call site that
   * omits this only handles phrases — a bundle payload_type then nacks
   * loudly with `unsupported_payload_type` rather than being silently
   * mishandled as a phrase string. See the module doc's "Bundle-mode
   * pairing" section for the current relay-support caveat.
   */
  completePairingBundle?: RelayCompleteBundleHandler;
  phraseValidator?: PhraseValidator;
  timeoutMs?: number;
  /**
   * Optional (totalreclaw-relay#79): map the validated phrase to the paired
   * Smart Account address. Started in parallel with `completePairing` and
   * awaited for at most `walletTimeoutMs` before the ack; the address rides
   * on the ack as `wallet_address` only when completion returned
   * `state: 'active'`. MUST resolve `undefined` rather than a fallback
   * (never the EOA). Failure or timeout sends the plain ack. The bundle path
   * needs no resolver: the address is computed from the bundle's signing key.
   */
  resolveWalletAddress?: (mnemonic: string) => Promise<string | undefined>;
  walletTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------

export async function openRemotePairSession(
  opts: OpenRemotePairOptions = {},
): Promise<RemotePairSession> {
  const relayBase = (opts.relayBaseUrl ?? DEFAULT_RELAY_URL).replace(/\/+$/, '');
  const wsBase = wsConnectBase(relayBase);
  const wsUrl = `${wsBase}/pair/session/open`;
  const WebSocketImpl = opts.webSocketImpl ?? WebSocket;
  const keypair = opts.keypair ?? generateGatewayKeypair();
  const pin = opts.pin ?? defaultPin();
  const clientId = opts.clientId ?? defaultClientId();
  const mode: PairRelayMode = opts.mode ?? 'either';
  const replace = opts.replace === true;

  const ws: WebSocket = new WebSocketImpl(wsUrl, {
    handshakeTimeout: OPEN_TIMEOUT_MS,
  });

  try {
    await waitOpen(ws, OPEN_TIMEOUT_MS);
  } catch (err) {
    safeClose(ws);
    throw err;
  }

  try {
    const openFrame: Record<string, unknown> = {
      type: 'open',
      gateway_pubkey: keypair.pkB64,
      pin,
      client_id: clientId,
      mode,
    };
    if (replace) openFrame.replace = true;
    ws.send(JSON.stringify(openFrame));
  } catch (err) {
    safeClose(ws);
    throw err instanceof Error ? err : new Error(String(err));
  }

  let raw: Buffer | ArrayBuffer | string;
  try {
    raw = await waitNextMessage(ws, OPEN_TIMEOUT_MS);
  } catch (err) {
    safeClose(ws);
    throw err;
  }

  let msg: { type?: string; [k: string]: unknown };
  try {
    const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf-8');
    msg = JSON.parse(text);
  } catch {
    safeClose(ws);
    throw new Error('pair-remote-client: opened frame not valid JSON');
  }

  if (msg.type === 'error') {
    const errStr = typeof msg.error === 'string' ? msg.error : 'relay_error';
    safeClose(ws);
    throw new Error(`pair-remote-client: session/open failed: ${errStr}`);
  }

  if (msg.type !== 'opened') {
    safeClose(ws);
    throw new Error(`pair-remote-client: unexpected response type '${String(msg.type)}'`);
  }

  const token = typeof msg.token === 'string' ? msg.token : '';
  const expiresAt = typeof msg.expires_at === 'string' ? msg.expires_at : '';
  if (!token || !expiresAt) {
    safeClose(ws);
    throw new Error('pair-remote-client: opened frame missing token or expires_at');
  }

  // An older relay ignores `replace` and its page would not ask the user to
  // confirm. Abort rather than pair unconfirmed.
  if (replace && msg.replace !== true) {
    safeClose(ws);
    throw new ReplaceNotSupportedError();
  }

  const url = buildUserUrl(relayBase, token, keypair.pkB64);

  return {
    url,
    pin,
    token,
    expiresAt,
    keypair,
    mode,
    _ws: ws,
    ...(replace ? { replace: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Await + decrypt + ack
// ---------------------------------------------------------------------------

export async function awaitPhraseUpload(
  session: RemotePairSession,
  opts: AwaitPhraseUploadOptions,
): Promise<RelayCompletionResult> {
  const validate = opts.phraseValidator ?? defaultPhraseValidator;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AWAIT_TIMEOUT_MS;
  const ws = session._ws;

  let raw: Buffer | ArrayBuffer | string;
  try {
    raw = await waitNextMessage(ws, timeoutMs);
  } catch (err) {
    safeClose(ws);
    throw err;
  }

  let msg: { type?: string; [k: string]: unknown };
  try {
    const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf-8');
    msg = JSON.parse(text);
  } catch {
    safeSend(ws, { type: 'nack', error: 'bad_json' });
    safeClose(ws);
    throw new Error('pair-remote-client: forward frame not valid JSON');
  }

  if (msg.type !== 'forward') {
    safeSend(ws, { type: 'nack', error: 'expected_forward' });
    safeClose(ws);
    throw new Error(`pair-remote-client: unexpected frame '${String(msg.type)}'`);
  }

  // Replace-mode sessions only proceed on the user's confirmation from the
  // pair page, forwarded by the relay. Checked before decrypting, so an
  // unconfirmed upload is never opened.
  if (session.replace === true && msg.replace_confirmed !== true) {
    safeSend(ws, { type: 'nack', error: 'replace_not_confirmed' });
    safeClose(ws);
    throw new Error('pair-remote-client: replacement was not confirmed on the pairing page');
  }

  const clientPubkey = typeof msg.client_pubkey === 'string' ? msg.client_pubkey : '';
  const nonce = typeof msg.nonce === 'string' ? msg.nonce : '';
  const ciphertext = typeof msg.ciphertext === 'string' ? msg.ciphertext : '';

  // Option E Phase 2 / #581 (P2-13). Absent -> "legacy-mnemonic" (today's
  // only shape the relay actually sends — see the module doc's "Bundle-mode
  // pairing" caveat: the relay does not yet forward `payload_type` at all,
  // P2-11, a private-repo change). An unrecognised NON-absent value is a
  // forward-compatible payload this build doesn't understand yet — reject
  // loudly rather than guess which branch to take. Mirrors
  // `python/src/totalreclaw/pair/remote_client.py`'s identical check.
  const rawPayloadType = typeof msg.payload_type === 'string' ? msg.payload_type : undefined;
  const payloadType = rawPayloadType ?? 'legacy-mnemonic';
  if (!KNOWN_PAYLOAD_TYPES.has(payloadType)) {
    safeSend(ws, { type: 'nack', error: 'unknown_payload_type' });
    safeClose(ws);
    throw new Error(`pair-remote-client: unrecognised payload_type '${payloadType}'`);
  }

  if (!clientPubkey || !nonce || !ciphertext) {
    safeSend(ws, { type: 'nack', error: 'bad_forward_body' });
    safeClose(ws);
    throw new Error('pair-remote-client: forward frame missing required fields');
  }

  let plaintext: Buffer;
  try {
    plaintext = decryptPairingPayload({
      skGatewayB64: session.keypair.skB64,
      pkDeviceB64: clientPubkey,
      sid: session.token,
      nonceB64: nonce,
      ciphertextB64: ciphertext,
    });
  } catch (err) {
    safeSend(ws, { type: 'nack', error: 'decrypt_failed' });
    safeClose(ws);
    throw err instanceof Error ? err : new Error(String(err));
  }

  let result: RelayCompletionResult;
  let bundleWallet: string | undefined;
  let pendingWallet: Promise<string | undefined> | undefined;
  let walletDeadlineMs = 0;

  if (payloadType === 'derived-bundle-v1') {
    if (!opts.completePairingBundle) {
      // This caller only handles phrases — never silently mishandle a
      // bundle payload as one. Checked BEFORE `parseBundleV1` (#618
      // adversarial-review NIT) so a call site with no bundle handler
      // always gets `unsupported_payload_type` — the accurate diagnosis —
      // rather than `invalid_bundle` in the case where the (never-parsed)
      // payload also happens to be malformed. Which nack fires should
      // reflect "this call site can't handle bundles at all", not
      // incidentally depend on payload validity it never got to check.
      plaintext.fill(0);
      safeSend(ws, { type: 'nack', error: 'unsupported_payload_type' });
      safeClose(ws);
      throw new Error(
        'pair-remote-client: received payload_type=derived-bundle-v1 but this call site ' +
          'has no completePairingBundle handler',
      );
    }

    // The inner plaintext IS the bundle JSON itself (not a phrase) — see
    // derived-bundle-v1.md §5.
    let bundleJson: string;
    try {
      bundleJson = plaintext.toString('utf-8');
    } catch (err) {
      safeSend(ws, { type: 'nack', error: 'bad_utf8' });
      safeClose(ws);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      plaintext.fill(0);
    }

    let bundle: DerivedBundleV1;
    try {
      // parseBundleV1 runs every derived-bundle-v1.md §4.7 invariant — never
      // persist a bundle that did not validate.
      bundle = parseBundleV1(bundleJson);
    } catch (err) {
      safeSend(ws, { type: 'nack', error: 'invalid_bundle' });
      safeClose(ws);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      bundleJson = '';
    }

    try {
      // Computed from the key in the bundle, not read from it.
      if (bundle.signing.kind === 'owner-eoa') bundleWallet = smartAccountAddressOfKey(bundle.signing.private_key);
    } catch {
      // The plain ack then.
    }
    try {
      result = await opts.completePairingBundle({ bundle, session });
    } catch (err) {
      safeSend(ws, { type: 'nack', error: 'completion_failed' });
      safeClose(ws);
      throw err instanceof Error ? err : new Error(String(err));
    }
  } else {
    let mnemonic: string;
    try {
      mnemonic = enteredPhrase(plaintext.toString('utf-8'));
    } catch (err) {
      safeSend(ws, { type: 'nack', error: 'bad_utf8' });
      safeClose(ws);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      plaintext.fill(0);
    }

    if (!validate(mnemonic)) {
      safeSend(ws, { type: 'nack', error: 'invalid_mnemonic' });
      safeClose(ws);
      throw new Error(
        phraseStatus(mnemonic) === 'bad_checksum'
          ? `pair-remote-client: ${PHRASE_CHECKSUM_MESSAGE}`
          : 'pair-remote-client: phrase failed BIP-39 validation',
      );
    }

    // Start the (network-bound) address lookup now so it overlaps the
    // completion handler's own network work instead of adding to it.
    if (opts.resolveWalletAddress) {
      walletDeadlineMs = Date.now() + (opts.walletTimeoutMs ?? WALLET_RESOLVE_TIMEOUT_MS);
      try {
        pendingWallet = opts.resolveWalletAddress(mnemonic);
        // A late rejection after we stopped waiting must not go unhandled.
        pendingWallet.catch(() => undefined);
      } catch {
        pendingWallet = undefined;
      }
    }
    try {
      result = await opts.completePairing({ mnemonic, session });
    } catch (err) {
      safeSend(ws, { type: 'nack', error: 'completion_failed' });
      safeClose(ws);
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      mnemonic = '';
    }
  }

  if (result.state !== 'active') {
    safeSend(ws, { type: 'nack', error: nackCode(result.error) });
    safeClose(ws);
    return result;
  }

  // The address is public (on-chain) — never phrase material. Without one
  // the relay answers the browser with the plain 204 (page unchanged).
  const wallet = bundleWallet ?? (await awaitWallet(pendingWallet, walletDeadlineMs));
  safeSend(ws, wallet ? { type: 'ack', wallet_address: wallet } : { type: 'ack' });
  safeClose(ws);
  return result;
}

export async function pairViaRelay(opts: {
  completePairing: RelayCompletePairingHandler;
  relayBaseUrl?: string;
  pin?: string;
  mode?: PairRelayMode;
  phraseValidator?: PhraseValidator;
  timeoutMs?: number;
}): Promise<RelayCompletionResult> {
  const session = await openRemotePairSession({
    relayBaseUrl: opts.relayBaseUrl,
    pin: opts.pin,
    mode: opts.mode,
  });
  return awaitPhraseUpload(session, {
    completePairing: opts.completePairing,
    phraseValidator: opts.phraseValidator,
    timeoutMs: opts.timeoutMs,
  });
}

// ---------------------------------------------------------------------------
// WS helpers
// ---------------------------------------------------------------------------

function waitOpen(ws: WebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = (code: number): void => {
      cleanup();
      reject(new Error(`pair-remote-client: ws closed before open (${code})`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('pair-remote-client: ws open timeout'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    ws.on('open', onOpen);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

function waitNextMessage(
  ws: WebSocket,
  timeoutMs: number,
): Promise<Buffer | ArrayBuffer | string> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer | ArrayBuffer | string): void => {
      cleanup();
      resolve(data);
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = (code: number): void => {
      cleanup();
      reject(new Error(`pair-remote-client: ws closed before message (${code})`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('pair-remote-client: ws message timeout'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

function safeSend(ws: WebSocket, msg: unknown): void {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  } catch {
    /* swallow */
  }
}

function safeClose(ws: WebSocket): void {
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close();
    }
  } catch {
    /* swallow */
  }
}
