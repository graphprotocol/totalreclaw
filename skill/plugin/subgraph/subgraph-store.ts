/**
 * Subgraph store path — writes facts on-chain via ERC-4337 UserOps.
 *
 * Used when the managed service is active (TOTALRECLAW_SELF_HOSTED is not
 * "true"). Replaces the HTTP request to /v1/store with an on-chain transaction
 * flow.
 *
 * Uses @totalreclaw/core WASM for calldata encoding and UserOp hashing;
 * `signUserOp` (ECDSA) lives in `vault-crypto.ts`. All JSON-RPC calls to
 * the relay bundler and chain RPCs go through `relay.ts` (the plugin's
 * single network site). No viem, no permissionless.
 */

// Lazy-load WASM via createRequire — the shipped bundle is ESM-only and
// the bare `require` global is undefined there (issue #124). Same pattern
// as crypto / lsh / claims-helper / consolidation / digest-sync.
import { isRefusedWrite, TOO_LARGE } from '../billing/too-old.js';
import { markNotSent, markUserOpSent, submitOutcome, type SentUserOpError } from '../forget/submit-outcome.js';
import { factOwner } from '../forget/fact-owner.js';
import type { BeforeSend } from '../forget/recent-writes.js';
import { createRequire } from 'node:module';
const requireWasm = createRequire(import.meta.url);
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm() {
  if (!_wasm) _wasm = requireWasm('@totalreclaw/core');
  return _wasm;
}
import { CONFIG, getDataEdgeAddressOverride } from '../config.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { relayFetch, RETRY_WINDOW_S, rpcRequest, rpcWithRetry } from '../billing/relay.js';
import { SignInFailed } from '../billing/relay-login.js';
import { refetchDataEdgeAddress } from '../billing/dataedge-refresh.js';
import { isDataEdgeAddress } from '../billing/routing.js';
import { signUserOp } from '../crypto/vault-crypto.js';
import {
  MAX_BATCH_BYTES,
  OWN_IMPORT_BATCH_BYTES,
  isSimRevertError,
  groupAndStoreAdaptive,
} from './batch-sizing.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SubgraphStoreConfig {
  relayUrl: string;           // TotalReclaw relay server URL (proxies bundler + subgraph)
  mnemonic: string;           // BIP-39 mnemonic for key derivation
  cachePath: string;          // Hot cache file path
  chainId: number;            // Gnosis mainnet (100) after ops-1; from relay chain_id (#402)
  dataEdgeAddress: string;    // EventfulDataEdge contract address
  entryPointAddress: string;  // ERC-4337 EntryPoint v0.7
  receiptLimitMs?: number;    // How long to wait for a receipt, in total; default 4 minutes
  authKeyHex?: string;        // HKDF auth key for relay server Authorization header
  rpcUrl?: string;            // Override chain RPC URL for public client reads
  walletAddress?: string;     // Smart Account address for billing (X-Wallet-Address header)
}

export interface FactPayload {
  id: string;
  timestamp: string;
  owner: string;           // Smart Account address (hex)
  encryptedBlob: string;   // Hex-encoded XChaCha20-Poly1305 ciphertext
  blindIndices: string[];   // SHA-256 hashes (word + LSH)
  decayScore: number;
  source: string;
  contentFp: string;
  agentId: string;
  encryptedEmbedding?: string;
  /**
   * Outer protobuf schema version. Plugin v3.0.0 writes Memory Taxonomy v1
   * JSON inner blobs, so this defaults to `PROTOBUF_VERSION_V4` (4). Omitting
   * the field (or passing 0) yields the legacy `DEFAULT_PROTOBUF_VERSION`
   * (3), which is retained so tombstone rows stay wire-compatible with
   * pre-v3 readers if ever needed.
   */
  version?: number;
}

/** Legacy protobuf wrapper schema version (v0/v1-binary inner blob). */
export const PROTOBUF_VERSION_LEGACY = 3;

/** Memory Taxonomy v1 protobuf wrapper schema version. */
export const PROTOBUF_VERSION_V4 = 4;

// Stub 65-byte signature for gas estimation (pm_sponsorUserOperation).
// Must be a structurally valid ECDSA signature (r,s,v) so that ecrecover does
// NOT revert inside SimpleAccount._validateSignature.  All-zeros causes
// OpenZeppelin ECDSA.recover() to revert with ECDSAInvalidSignature() (0xf645eedf),
// which the EntryPoint surfaces as AA23.
// This matches the stub used by permissionless/viem — ecrecover returns a
// non-owner address, so validateUserOp returns SIG_VALIDATION_FAILED (1)
// instead of reverting, which is what bundlers expect during simulation.
const DUMMY_SIGNATURE =
  '0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c';

// ---------------------------------------------------------------------------
// Protobuf encoding (WASM)
// ---------------------------------------------------------------------------

/**
 * Encode a fact payload as a minimal Protobuf wire format via WASM core.
 *
 * Field numbers match server/proto/totalreclaw.proto.
 *
 * As of plugin v3.0.0 the outer protobuf `version` field is written as 4
 * when the caller passes `version: PROTOBUF_VERSION_V4`. Omitting the field
 * preserves legacy v3 semantics (e.g. for tombstone tombstone rows that
 * should round-trip through pre-v3 readers).
 */
export function encodeFactProtobufKeyed(fact: FactPayload): Buffer {
  // A row without life is a tombstone: it carries no content and no tags.
  if (fact.decayScore === 0) return Buffer.from(getWasm().encodeTombstoneProtobufKeyed(fact.id, fact.owner));
  const json = JSON.stringify({
    id: fact.id,
    timestamp: fact.timestamp,
    owner: fact.owner,
    encrypted_blob_hex: fact.encryptedBlob,
    blind_indices: fact.blindIndices,
    decay_score: fact.decayScore,
    source: fact.source,
    content_fp: fact.contentFp,
    agent_id: fact.agentId,
    encrypted_embedding: fact.encryptedEmbedding || null,
    version: fact.version ?? PROTOBUF_VERSION_LEGACY,
  });
  // Keyed encoding (index scheme 1): core sets field 14 and version 4.
  return Buffer.from(getWasm().encodeFactProtobufKeyed(json));
}

// ---------------------------------------------------------------------------
// Chain helpers
// ---------------------------------------------------------------------------

/** Get the default public RPC URL for a chain ID */
function getDefaultRpcUrl(chainId: number): string {
  switch (chainId) {
    case 100:
      return 'https://rpc.gnosischain.com';
    case 84532:
      // Retained for the legacy Base Sepolia chain id, but after ops-1 nothing
      // should resolve here — the relay's authoritative chain_id is 100 (#402).
      return 'https://sepolia.base.org';
    default:
      // Unknown chain id → Gnosis mainnet (after ops-1 default), NOT Base Sepolia.
      return 'https://rpc.gnosischain.com';
  }
}

// ---------------------------------------------------------------------------
// Smart Account address derivation
// ---------------------------------------------------------------------------

/**
 * The Smart Account address of the phrase's key, computed by core (CREATE2,
 * the same on every chain). No network call, and never a stored or typed
 * address. Lowercase.
 */
export async function deriveSmartAccountAddress(mnemonic: string): Promise<string> {
  const eoa = getWasm().deriveEoa(mnemonic) as { private_key: string; address: string };
  return getWasm().smartAccountAddress(eoa.address);
}

// ---------------------------------------------------------------------------
// Smart Account deployment check
// ---------------------------------------------------------------------------
//
// NOTE on the removed session cache (2026-06-28, AA10 fix):
//
// A module-level `Set<string>` of "already deployed" accounts used to skip
// the `eth_getCode` RPC after the first successful submission. That cache
// was the single largest source of AA10 "sender already constructed"
// failures in production:
//
//   - A process restart emptied the cache → the next submission relied on
//     ONE `eth_getCode` read that could return stale `0x` from a lagging
//     RPC node (the deploy tx was mined but the node hadn't caught up) →
//     initCode was re-added → the EntryPoint rejected with AA10.
//   - A receipt poll that timed out (success undetected within the 120s
//     window) left the cache unpopulated → the next submission hit the
//     same stale-`eth_getCode` path → AA10.
//   - The AA25 retry path (`deployedAccounts.delete(...)`) existed ONLY to
//     paper over the cache; with no cache there is nothing to invalidate.
//
// Fix: `getInitCode` calls `eth_getCode` on EVERY invocation. The
// per-sender submission mutex (`withSenderLock`) already serializes
// submissions per account, so the extra RPC cannot introduce a nonce
// race. The cost is one extra RPC read per submission — negligible
// against a relay round-trip — and the behavior is correct by
// construction: the plugin asserts on-chain state at submit time rather
// than trusting an in-memory guess that can be invalidated by anything
// the plugin doesn't observe (relayer retries, parallel clients, node
// reorgs, process restarts).

/**
 * Test-only RPC probe counter. Incremented each time `getInitCode` issues
 * an `eth_getCode` read. The lifecycle test uses this to assert the cache
 * is truly gone (every call hits the wire). Not part of the public API.
 */
let _ethGetCodeProbeCount = 0;

/** Test-only seam: drive the private `getInitCode` logic. */
export async function __getInitCodeForTests(
  sender: string,
  eoaAddress: string,
  rpcUrl: string,
): Promise<{ factory: string | null; factoryData: string | null }> {
  return getInitCode(sender, eoaAddress, rpcUrl);
}

/** Test-only seam: read the RPC probe counter. */
export function __getRpcProbeCountForTests(): number {
  return _ethGetCodeProbeCount;
}

/** Test-only seam: reset the RPC probe counter. */
export function __resetRpcProbeCountForTests(): void {
  _ethGetCodeProbeCount = 0;
}

/**
 * Test-only seam: previously reset the deployment cache. The cache was
 * removed in the AA10 fix; this function is retained as a no-op so the
 * lifecycle test (and any future test that imports it) doesn't break.
 */
export function __resetDeployedAccountsForTests(): void {
  /* no-op: session cache removed; getInitCode always re-checks eth_getCode */
}

// ---------------------------------------------------------------------------
// Per-account submission mutex — 3.3.1-rc.3 AA25 serialization
// ---------------------------------------------------------------------------
//
// Concurrent `submitFactOnChain` / `submitFactBatchOnChain` calls for the
// SAME Smart Account used to race at the nonce-fetch step:
//   - Call A: getNonce()=5, build UserOp, submit, wait for receipt.
//   - Call B: getNonce()=5 (A not mined yet), build UserOp, submit → AA25.
//
// The fix: chain submissions per `sender` address through a single promise.
// Each call awaits the previous in-flight submission before starting its
// own nonce fetch. Fallback to public RPC for getNonce continues to work
// because by the time B fetches, A's UserOp has been bundled AND mined.
//
// 16 AA25 occurrences were logged in rc.2 QA; this lock eliminates the
// race condition at the plugin layer. Subsequent AA25s would indicate
// nonce rot from another process (e.g. relay retrying the same UserOp)
// and are handled by the existing single-retry with fresh-nonce path.
const _senderSubmissionLocks = new Map<string, Promise<unknown>>();

async function withSenderLock<T>(sender: string, fn: () => Promise<T>): Promise<T> {
  const key = sender.toLowerCase();
  const prev = _senderSubmissionLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const thisCallGate = new Promise<void>((resolve) => { release = resolve; });
  _senderSubmissionLocks.set(key, prev.then(() => thisCallGate));
  try {
    await prev; // wait for previous submission to settle (success OR failure)
  } catch {
    // Prior submission threw — that's the caller's problem, not ours.
    // The lock is still released below; we re-enter the chain.
  }
  try {
    return await fn();
  } finally {
    release();
    // If we're the tail of the chain, clean up to avoid unbounded memory.
    // Use `===` to ensure we don't clobber a newer lock that joined while
    // we were running.
    const current = _senderSubmissionLocks.get(key);
    // The lock we set above was `prev.then(() => thisCallGate)` — when
    // `thisCallGate` resolves, the whole promise resolves. If nothing
    // queued behind us, remove the entry.
    if (current) {
      current.then(() => {
        if (_senderSubmissionLocks.get(key) === current) {
          _senderSubmissionLocks.delete(key);
        }
      }).catch(() => {
        if (_senderSubmissionLocks.get(key) === current) {
          _senderSubmissionLocks.delete(key);
        }
      });
    }
  }
}

/** Exposed for tests — reset the per-account lock map. */
export function __resetSenderLocksForTests(): void {
  _senderSubmissionLocks.clear();
}

// ---------------------------------------------------------------------------
// Test-only WASM mock seams (AA10 submit-path retry test)
// ---------------------------------------------------------------------------

/**
 * Test-only seam: inject a mock WASM module.
 *
 * The AA10 submit-path retry test needs to drive the real submitFactBatchOnChain
 * while controlling WASM behavior (deriveEoa, encodeBatchCall, hashUserOp,
 * signUserOp, getEntryPointAddress). This seam swaps the module-level _wasm
 * reference so the test can provide stubs.
 *
 * MUST be followed by __clearWasmForTests() in teardown.
 */
export function __setWasmForTests(mock: any): void {
  _wasm = mock;
}

/**
 * Test-only seam: restore the real WASM module.
 *
 * Clears a test-injected mock WASM and resets the module to null so the next
 * getWasm() call reloads the real @totalreclaw/core.
 */
export function __clearWasmForTests(): void {
  _wasm = null;
}

/**
 * Check if a Smart Account is deployed and return factory/factoryData if not.
 *
 * For ERC-4337 v0.7, undeployed (counterfactual) accounts need `factory`
 * and `factoryData` in the UserOp so the EntryPoint deploys the SA + runs
 * signature validation in one transaction.
 *
 * Re-checks `eth_getCode` on EVERY call — no session cache. The previous
 * in-memory cache was the source of AA10 "sender already constructed"
 * errors: it could be stale (process restart, missed receipt, lagging RPC
 * node) and re-add initCode to a UserOp whose sender was already
 * constructed. Each submission now pays one extra RPC read to assert the
 * on-chain deployment state at submit time, which is the only source of
 * truth the EntryPoint will enforce. See the note above on the removed
 * cache for the full failure taxonomy.
 */
async function getInitCode(
  sender: string,
  eoaAddress: string,
  rpcUrl: string,
): Promise<{ factory: string | null; factoryData: string | null }> {
  // Check if the Smart Account contract is deployed. Always re-read — never
  // cache. The per-sender submission mutex serializes calls for the same
  // account, so this cannot race a nonce fetch.
  _ethGetCodeProbeCount++;
  const codeJson = await rpcRequest({
    url: rpcUrl,
    headers: { 'Content-Type': 'application/json' },
    method: 'eth_getCode',
    params: [sender, 'latest'],
  });
  // A JSON-RPC error envelope (e.g. a rate-limited public RPC) or a
  // non-string result is NOT evidence the account is undeployed. Treat it as
  // a hard failure and throw — otherwise we would attach initCode to a
  // possibly-deployed sender, guaranteeing AA10 "sender already constructed"
  // at the paymaster. The thrown error propagates to the submit retry-loop
  // catch; it does not match the AA25/AA10 regex, so it fails fast with an
  // accurate message rather than poisoning a UserOp. Only a literal '0x' /
  // '0x0' result means "not deployed" (#402).
  const codeResult = codeJson.result;
  if (codeJson.error || typeof codeResult !== 'string') {
    throw new Error('eth_getCode failed: ' + (codeJson.error?.message || 'no result'));
  }
  const isDeployed = codeResult !== '0x' && codeResult !== '0x0';

  if (isDeployed) {
    return { factory: null, factoryData: null };
  }

  // Account not deployed — build factory + factoryData for first-time deployment.
  // createAccount(address owner, uint256 salt) — state-changing function
  // Selector: 0x5fbfb9cf = keccak256("createAccount(address,uint256)")[0:4]
  const factory = getWasm().getSimpleAccountFactory();
  const ownerPadded = eoaAddress.slice(2).toLowerCase().padStart(64, '0');
  const saltPadded = '0'.repeat(64);
  const selector = '5fbfb9cf';
  const factoryData = `0x${selector}${ownerPadded}${saltPadded}`;

  return { factory, factoryData };
}

/** The only fields of a sponsor answer that go into the operation. */
const SPONSOR_FIELDS = [
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'paymaster',
  'paymasterData',
  'paymasterVerificationGasLimit',
  'paymasterPostOpGasLimit',
] as const;

/** A 20-byte address. All zeros means "no paymaster" to the EntryPoint. */
const PAYMASTER_ADDRESS = /^0x(?!0{40})[0-9a-fA-F]{40}$/;
const HEX_NUMBER = /^0x[0-9a-fA-F]{1,64}$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const NUMBER_FIELDS = [
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'paymasterVerificationGasLimit',
  'paymasterPostOpGasLimit',
] as const;

/**
 * The client signs only the call that it built itself: sender, nonce, callData,
 * factory and factoryData stay as built. This also keeps the initCode of a
 * first write through sponsorship (#391, AA24).
 */
function applySponsorship(op: Record<string, any>, sponsorResult: Record<string, any> | null): void {
  const refused = () => new Error('The relay did not sponsor this write. Nothing was signed.');
  for (const field of SPONSOR_FIELDS) {
    const value = sponsorResult?.[field];
    if (value != null) op[field] = value;
  }
  if (typeof op.paymaster !== 'string' || !PAYMASTER_ADDRESS.test(op.paymaster)) throw refused();
  // The finished operation is checked: a gas price or estimate value stays in it
  // when the sponsor answer does not set that field.
  for (const field of NUMBER_FIELDS) {
    const value = op[field];
    // The two paymaster limits are absent until a sponsor answer sets them.
    if (value === undefined && field.startsWith('paymaster')) continue;
    // EntryPoint v0.7 packs gas and fee values in 128 bits.
    if (typeof value !== 'string' || !HEX_NUMBER.test(value) || BigInt(value) >= 1n << 128n) throw refused();
  }
  const data = op.paymasterData;
  if (data !== undefined && (typeof data !== 'string' || !HEX_BYTES.test(data))) throw refused();
}

/** A nonce answer must be a hex value of nonce key 0 (below 2^64). Empty means 0. */
function checkedNonce(answer: unknown): string {
  const nonce = !answer || answer === '0x' ? '0x0' : answer;
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(nonce) || BigInt(nonce) >= 1n << 64n) {
    throw new Error('The account nonce is not usable. Nothing was signed.');
  }
  return nonce;
}

// ---------------------------------------------------------------------------
// DataEdge switch: re-read the address after a sponsorship rejection (#871)
// ---------------------------------------------------------------------------

/** JSON-RPC `data.reason` the relay sets when the write targets a DataEdge it no longer sponsors. */
const SPONSORSHIP_REJECTED_REASON = 'sponsorship_call_not_allowed';

/** At most one billing re-fetch per process in this window. */
const DATAEDGE_REFETCH_MIN_INTERVAL_MS = 60_000;
let lastDataEdgeRefetchAt = 0;

export function __resetDataEdgeRefetchForTests(): void {
  lastDataEdgeRefetchAt = 0;
}

function isSponsorshipRejection(err: unknown): boolean {
  const data = (err as { rpcData?: unknown } | null)?.rpcData;
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { reason?: unknown }).reason === SPONSORSHIP_REJECTED_REASON
  );
}

/** State shared by every attempt of one write call (single, or all groups of a batch). */
interface DataEdgeRetryHolder {
  config: SubgraphStoreConfig;
  /** This write call already re-fetched once. */
  refetched: boolean;
}

/**
 * Run one submission attempt. If the relay rejects it at the sponsor stage
 * because the DataEdge is retired, re-read the address once and, when it
 * changed, rebuild the same write (same payloads, same fact ids) against the
 * new target and retry once.
 *
 *   - `TOTALRECLAW_DATA_EDGE_ADDRESS` set: no re-fetch; the error carries a hint.
 *   - Same address, failed re-fetch, or a re-fetch already made by this call
 *     or within the last 60 s of this process: the original error.
 *
 * Keys, signing, paymaster call order and payload bytes are untouched: the
 * retry is the same `run`, with only `config.dataEdgeAddress` different.
 */
async function runWithDataEdgeRetry<T>(
  holder: DataEdgeRetryHolder,
  sender: string,
  run: (config: SubgraphStoreConfig) => Promise<T>,
): Promise<T> {
  const used = holder.config;
  try {
    return await run(used);
  } catch (err) {
    if (!isSponsorshipRejection(err)) throw err;

    if (CONFIG.dataEdgeAddress) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${msg} (TOTALRECLAW_DATA_EDGE_ADDRESS is set and may name a retired DataEdge; ` +
          `unset it or point it at the relay's current DataEdge)`,
        { cause: err },
      );
    }

    const now = Date.now();
    if (holder.refetched || now - lastDataEdgeRefetchAt < DATAEDGE_REFETCH_MIN_INTERVAL_MS) throw err;
    holder.refetched = true;
    lastDataEdgeRefetchAt = now;

    const fresh = await refetchDataEdgeAddress({
      relayUrl: used.relayUrl,
      walletAddress: sender,
      authKeyHex: used.authKeyHex,
      expectedChainId: used.chainId,
    });
    if (!fresh || fresh.address.toLowerCase() === (used.dataEdgeAddress ?? '').toLowerCase()) throw err;

    // A different chain is a different deployment, not a DataEdge switch: the
    // UserOp was built and signed for `used.chainId`. No retry.
    if (fresh.chainId !== used.chainId) {
      console.error(
        `[TotalReclaw] Relay billing now reports chain ${fresh.chainId} (write was built for chain ${used.chainId}); not retrying the rejected write`,
      );
      throw err;
    }

    console.error(
      `[TotalReclaw] DataEdge address changed (sponsorship rejected): ${used.dataEdgeAddress || '(default)'} -> ${fresh.address}; retrying the write once`,
    );
    holder.config = { ...holder.config, dataEdgeAddress: fresh.address };
    return run(holder.config);
  }
}

// ---------------------------------------------------------------------------
// On-chain submission (ERC-4337 UserOps via relay.ts network site)
// ---------------------------------------------------------------------------

const notSent = (err: unknown): never => {
  markNotSent(err);
  throw err;
};

/**
 * An answer from the bundler (a JSON-RPC error, or HTTP 4xx) refused the
 * operation. Without one it may have been accepted (#934, spec 4.1).
 */
const sendFailed = (err: unknown): never => {
  // "Already being processed": the bundler has the operation, so it may land.
  const answered = !/already being processed/i.test(err instanceof Error ? err.message : '') && (
    // The sign-in stood in the way: it never left.
    err instanceof SignInFailed ||
    isRefusedWrite(err) ||
    typeof (err as { rpcCode?: unknown })?.rpcCode === 'number' ||
    /HTTP 4(?!08)\d\d\b/.test(err instanceof Error ? err.message : ''));
  if (answered) markNotSent(err);
  else markUserOpSent(err);
  throw err;
};

/** A malformed or zero `TOTALRECLAW_DATA_EDGE_ADDRESS` must not reach the calldata. */
function assertDataEdgeOverride(): void {
  if (CONFIG.dataEdgeAddress && !isDataEdgeAddress(CONFIG.dataEdgeAddress)) {
    throw new Error('TOTALRECLAW_DATA_EDGE_ADDRESS is not a contract address. Nothing was written.');
  }
}

/** Wait before the second attempt. An object so that tests can shorten it. */
export const RETRY_WAIT = { ms: 15_000 };

/**
 * May this failed attempt be built and sent again?
 *
 * AA10 (the account exists, or its creation is queued) and AA20 (the bundler
 * does not see it yet): only when no send was made. After a send the rows are
 * marked as sent, and a forget during the wait could not stop a second one
 * (#934, #1060). `sent` is false for a caller with no check before the send
 * (a removal): nothing there can be forgotten in the wait.
 *
 * AA25 (the nonce was taken): also after a refused send (#407). The rows are
 * then released first, so that a forget can stop the second one.
 */
function mayTryAgain(message: string, sent: boolean): boolean {
  if (/\bAA10\b|\bAA20\b|already being processed/i.test(message)) return !sent;
  return /AA25|invalid account nonce/i.test(message);
}

/**
 * Submit a fact on-chain via ERC-4337 UserOp through the relay server.
 *
 * Uses @totalreclaw/core WASM for:
 * 1. EOA derivation from mnemonic (BIP-39 + BIP-44)
 * 2. Calldata encoding (SimpleAccount.execute)
 * 3. UserOp hashing (ERC-4337 v0.7)
 * 4. ECDSA signing (EIP-191 prefixed)
 *
 * All JSON-RPC calls go through `relay.ts` to the relay bundler endpoint.
 */
/**
 * Before a send: every record must name the account of the key that signs. A
 * recovery phrase changed while the gateway runs leaves the old account's
 * owner and encryption keys in memory until a restart.
 */
function assertRecordsNameSender(payloads: Buffer[], sender: string): void {
  const account = sender.toLowerCase();
  if (payloads.every((payload) => factOwner(payload)?.toLowerCase() === account)) return;
  const err = new Error(
    'TotalReclaw sent nothing: the record does not name the account of the current recovery phrase. Restart the gateway.',
  );
  markNotSent(err);
  throw err;
}

/** The bundler takes about 120,000 bytes of calldata: one larger record can never be sent. */
const MAX_RECORD_BYTES = 110_000;

function assertSendable(payloads: Buffer[]): void {
  if (payloads.some((p) => p.length > MAX_RECORD_BYTES)) notSent(new Error(TOO_LARGE));
}

export async function submitFactOnChain(
  protobufPayload: Buffer,
  config: SubgraphStoreConfig,
  beforeSend?: () => void,
): Promise<{ txHash: string; userOpHash: string; success: boolean }> {
  assertSendable([protobufPayload]);
  assertDataEdgeOverride();
  if (!config.relayUrl) {
    throw new Error('Relay URL (TOTALRECLAW_SERVER_URL) is required for on-chain submission');
  }

  if (!config.mnemonic) {
    throw new Error('Recovery phrase (TOTALRECLAW_RECOVERY_PHRASE) is required for on-chain submission');
  }

  // Resolve sender up-front so we can serialize concurrent submissions for
  // the SAME Smart Account (rc.3 AA25 fix). Always computed from the key:
  // config.walletAddress only names the account in the relay header.
  const eoa = getWasm().deriveEoa(config.mnemonic) as { private_key: string; address: string };
  const sender = await deriveSmartAccountAddress(config.mnemonic);
  assertRecordsNameSender([protobufPayload], sender);

  const holder: DataEdgeRetryHolder = { config, refetched: false };
  return withSenderLock(sender, () => runWithDataEdgeRetry(
    holder, sender, (cfg) => submitFactOnChainLocked(protobufPayload, cfg, eoa, sender, beforeSend),
  ));
}

/**
 * The receipt of a sent operation, or `null`: polled every 2 s, 60 times at
 * most, and never longer than `limitMs` in total (one call can hang, or back
 * off for minutes). `null` means the outcome is unknown.
 */
async function waitForReceipt(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  userOpHash: string,
  limitMs = 240_000,
): Promise<any> {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limitMs); });
  const poll = (async () => {
    for (let i = 0; i < 60 && !done; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const receipt = await rpc('eth_getUserOperationReceipt', [userOpHash]);
        if (receipt) return receipt;
      } catch (err) {
        // Told to wait past all the retries: no more is asked. The write stays unconfirmed.
        const busyForS = (err as { busyForS?: number } | undefined)?.busyForS ?? 0;
        if (busyForS > RETRY_WINDOW_S) return { busyForS };
        /* else: not mined yet */
      }
    }
    return null;
  })();
  try {
    return await Promise.race([poll, limit]);
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

async function submitFactOnChainLocked(
  protobufPayload: Buffer,
  config: SubgraphStoreConfig,
  eoa: { private_key: string; address: string },
  sender: string,
  beforeSend?: () => void,
): Promise<{ txHash: string; userOpHash: string; success: boolean }> {
  const bundlerUrl = `${config.relayUrl}/v1/bundler`;
  const overrides: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.authKeyHex) overrides['Authorization'] = `Bearer ${config.authKeyHex}`;
  if (config.walletAddress) overrides['X-Wallet-Address'] = config.walletAddress;
  const headers = buildRelayHeaders(overrides);

  // Helper for JSON-RPC calls to relay bundler (with 429 retry)
  async function rpc(method: string, params: unknown[], beforeRepeat?: () => void): Promise<any> {
    return rpcWithRetry({ url: bundlerUrl, headers, method, params, beforeRepeat });
  }

  const entryPoint = config.entryPointAddress || getWasm().getEntryPointAddress();

  // 2. Encode calldata (SimpleAccount.execute → DataEdge).
  // Target the resolved DataEdge address (env → relay billing → WASM default,
  // per getSubgraphConfig / #462) so writes land on the SAME contract the
  // relay reads from. The legacy `encodeSingleCall` bakes the PROD DataEdge,
  // which stranded staging writes on prod (#460). Guard: an empty address
  // (config built without getSubgraphConfig) falls back to the legacy encoder
  // — behavior-identical to before, and avoids `encodeSingleCallTo` throwing
  // on a bad address.
  const calldataBytes = config.dataEdgeAddress
    ? getWasm().encodeSingleCallTo(protobufPayload, config.dataEdgeAddress)
    : getWasm().encodeSingleCall(protobufPayload);
  const callData = `0x${Buffer.from(calldataBytes).toString('hex')}`;

  // 3. Get gas prices from Pimlico
  const gasPrices = await rpc('pimlico_getUserOperationGasPrice', []).catch(notSent);
  const fast = gasPrices.fast;

  const rpcUrl = config.rpcUrl || CONFIG.rpcUrl || getDefaultRpcUrl(config.chainId);

  // 5. Get nonce from EntryPoint via bundler RPC.
  //    Routing through the bundler lets Pimlico account for pending mempool
  //    UserOps, preventing AA25 nonce conflicts on rapid submissions.
  //    Requires relay allowlist to include eth_call (added in relay v1.x).
  //    Fallback: if bundler rejects eth_call (403/method_not_allowed), use public RPC.
  //    getNonce(address sender, uint192 key) — selector 0x35567e1a
  const senderPadded = sender.slice(2).toLowerCase().padStart(64, '0');
  const keyPadded = '0'.repeat(64);
  const nonceCalldata = `0x35567e1a${senderPadded}${keyPadded}`;

  // Helper to fetch nonce (with bundler fallback)
  async function fetchNonce(): Promise<string> {
    try {
      const nonceResult = await rpc('eth_call', [{ to: entryPoint, data: nonceCalldata }, 'latest']);
      return nonceResult || '0x0';
    } catch {
      // Fallback to public RPC if bundler doesn't support eth_call
      const nonceJson = await rpcRequest({
        url: rpcUrl,
        headers: { 'Content-Type': 'application/json' },
        method: 'eth_call',
        params: [{ to: entryPoint, data: nonceCalldata }, 'latest'],
      });
      return (nonceJson.result as string) || '0x0';
    }
  }

  // Track force-deployed senders for AA10 retry (local to this submission attempt)
  const forceDeployed = new Set<string>();

  // Single retry loop: getInitCode → build UserOp → sponsor → sign → send
  // What is tried again, and when: see `mayTryAgain`.
  let userOpHash: string | undefined;
  let lastErr: unknown;
  let attempt = 0;
  const maxAttempts = 2;
  let sending = false;

  while (attempt < maxAttempts) {
    attempt++;
    // Only a send of this attempt can be refused below.
    sending = false;

    try {
      // 4. Check if Smart Account is deployed (needed for factory/factoryData)
      // If force-deployed, skip eth_getCode and return null initCode.
      let factory: string | null = null;
      let factoryData: string | null = null;
      if (!forceDeployed.has(sender.toLowerCase())) {
        const initCode = await getInitCode(sender, eoa.address, rpcUrl);
        factory = initCode.factory;
        factoryData = initCode.factoryData;
      }

      // Fetch fresh nonce for each attempt
      const nonce = checkedNonce(await fetchNonce());

      // 6. Build unsigned UserOp (v0.7 fields, camelCase for Rust JSON serde)
      const unsignedOp: Record<string, any> = {
        sender,
        nonce,
        callData,
        callGasLimit: '0x0',
        verificationGasLimit: '0x0',
        preVerificationGas: '0x0',
        maxFeePerGas: fast.maxFeePerGas,
        maxPriorityFeePerGas: fast.maxPriorityFeePerGas,
        signature: DUMMY_SIGNATURE,
      };
      if (factory) {
        unsignedOp.factory = factory;
        unsignedOp.factoryData = factoryData;
      }

      // 7. Get paymaster sponsorship (fills gas limits + paymaster fields)
      // This is where AA10 "sender already constructed" can occur if initCode
      // is present but the sender is already deployed.
      const sponsorResult = await rpc('pm_sponsorUserOperation', [unsignedOp, entryPoint]);
      applySponsorship(unsignedOp, sponsorResult);

      // 8. Hash and sign the UserOp via WASM
      const opJson = JSON.stringify(unsignedOp);
      const hashHex = getWasm().hashUserOp(opJson, entryPoint, BigInt(config.chainId));
      const sigHex = signUserOp(hashHex, eoa.private_key);
      unsignedOp.signature = `0x${sigHex}`;

      // 9. Submit the signed UserOp
      beforeSend?.();
      sending = true;
      const repeat = (beforeSend as { repeat?: () => void } | undefined)?.repeat;
      userOpHash = await rpc('eth_sendUserOperation', [unsignedOp, entryPoint], repeat).catch(sendFailed);
      // Success — break out of retry loop
      break;
    } catch (err: unknown) {
      // Not from the send itself (`sendFailed` marked those): nothing left.
      if (!(err as SentUserOpError)?.userOpSent) markNotSent(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (mayTryAgain(msg, sending && !!beforeSend)) {
        // A clear refusal: nothing is under way, so a forget can stop these rows again.
        if (sending && !(err as SentUserOpError)?.userOpSent) (beforeSend as BeforeSend | undefined)?.refused?.();
        lastErr = err;
        console.error(`AA10/AA20/AA25 detected (attempt ${attempt}/${maxAttempts}), retrying...`);
        // On AA10, force-mark sender as deployed so next retry omits initCode
        if (/AA10/i.test(msg)) {
          forceDeployed.add(sender.toLowerCase());
          console.error('AA10: force-marking sender as deployed, retrying without initCode');
        }
        // Wait for previous UserOp to mine before retrying with fresh nonce.
        // Public RPC won't reflect the new nonce until the tx is on-chain.
        await new Promise(r => setTimeout(r, RETRY_WAIT.ms));
        // Continue to next iteration of retry loop
        continue;
      }
      // Not a retryable error — re-throw
      throw err;
    }
  }

  // Retry budget exhausted with no successful submission — throw the last
  // retryable error instead of falling through to a receipt poll against an
  // undefined userOpHash (which used to burn 120s and surface a misleading
  // 'submission failed (tx=…)'). See #402.
  if (userOpHash == null) {
    throw lastErr ?? new Error('eth_sendUserOperation returned no result');
  }

  // 10. Wait for receipt (poll up to 120s)
  const receipt = await waitForReceipt(rpc, userOpHash, config.receiptLimitMs);

  const success = receipt?.success ?? false;

  // No session-deployment cache to update — getInitCode always re-checks
  // eth_getCode on the next submission, so a successful receipt needs no
  // bookkeeping here. (Previous cache removed in the AA10 fix — see note
  // at the top of this section.)

  return {
    txHash: receipt?.receipt?.transactionHash || '',
    userOpHash,
    success,
    ...(receipt?.busyForS ? { busyForS: receipt.busyForS as number } : {}),
  };
}

/**
 * Submit multiple facts on-chain in a single ERC-4337 UserOp (batched).
 *
 * Each protobuf payload becomes one call in a multi-call UserOp. The
 * DataEdge contract emits a separate Log(bytes) event per call, and the
 * subgraph indexes each event independently (by txHash + logIndex).
 *
 * Falls back to single-fact path for batches of 1 (no multicall overhead).
 */
/**
 * Result of submitting a batch on-chain (internal#449). The base four fields
 * (`txHash` / `userOpHash` / `success` / `batchSize`) are unchanged from
 * pre-#449 so existing single-payload callers keep working; `errors` +
 * `groupResults` carry the byte-capped grouping detail for multi-payload
 * callers. For the single-group case (today's callers) `errors` is empty and
 * `groupResults` has one entry.
 */
export interface BatchSubmitResult {
  /** The payloads that were stored; only for a batch that was split. */
  stored?: Buffer[];
  /** The payloads of a split batch whose answer was lost: they may be stored. */
  unsure?: Buffer[];
  refused?: Buffer[];
  txHash: string;
  userOpHash: string;
  success: boolean;
  batchSize: number;
  /** Surfaced per-group errors (empty on full success). */
  errors: string[];
  /** The last error itself: a caller tells an unreachable service by it. */
  cause?: unknown;
  /** One entry per successfully stored group/half (the AA10/AA25 receipt result). */
  groupResults: Array<{ txHash: string; userOpHash: string; success: boolean; batchSize: number }>;
}

/**
 * Asks the write path whether it takes this client; sends nothing. A gas
 * estimate with no operation: the relay looks at the client's version on it,
 * which it does not on a price request. The answer is kept by
 * `noteRelayResponse`; any other refusal of the empty request means nothing.
 */
export async function probeWrites(config: SubgraphStoreConfig): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.authKeyHex) headers['Authorization'] = `Bearer ${config.authKeyHex}`;
  if (config.walletAddress) headers['X-Wallet-Address'] = config.walletAddress;
  // Not `rpcWithRetry`: it would count the answer to an empty request as a refused write.
  await relayFetch({
    url: `${config.relayUrl}/v1/bundler`,
    method: 'POST',
    headers: buildRelayHeaders(headers),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_estimateUserOperationGas', params: [] }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

export async function submitFactBatchOnChain(
  protobufPayloads: Buffer[],
  config: SubgraphStoreConfig,
  /** `atomic`: one UserOp, never split. A forget must not land by halves (#934). */
  /** `beforeSend` runs right before each UserOp is sent and throws to stop it. */
  /** `setAside`: split off a write the relay cannot take and store the rest. */
  opts: {
    atomic?: boolean;
    setAside?: boolean;
    beforeSend?: () => void;
    /** Larger groups until one is refused before it is sent; the caller keeps it for its whole run. */
    large?: { refused: boolean };
  } = {},
): Promise<BatchSubmitResult> {
  if (!protobufPayloads.length) {
    return { txHash: '', userOpHash: '', success: true, batchSize: 0, errors: [], groupResults: [] };
  }

  // Single fact — use standard path (avoids multicall overhead)
  if (protobufPayloads.length === 1) {
    const result = await submitFactOnChain(protobufPayloads[0], config, opts.beforeSend);
    return { ...result, batchSize: 1, errors: [], groupResults: [{ ...result, batchSize: 1 }] };
  }

  const setAside = !!opts.setAside && !opts.atomic;
  if (!setAside) assertSendable(protobufPayloads);
  assertDataEdgeOverride();
  if (!config.relayUrl) {
    throw new Error('Relay URL (TOTALRECLAW_SERVER_URL) is required for on-chain submission');
  }
  if (!config.mnemonic) {
    throw new Error('Recovery phrase (TOTALRECLAW_RECOVERY_PHRASE) is required for on-chain submission');
  }

  // Resolve sender up-front for the per-account mutex (rc.3 AA25 fix).
  const eoa = getWasm().deriveEoa(config.mnemonic) as { private_key: string; address: string };
  const sender = await deriveSmartAccountAddress(config.mnemonic);
  assertRecordsNameSender(protobufPayloads, sender);

  // Count cap tracks the installed core's hard `encodeBatchCall` guard, read at
  // runtime via `getMaxBatchSize` so a group can never exceed what the installed
  // @totalreclaw/core accepts — stale cores (<2.5.5) enforce 15, current (≥2.5.5)
  // enforce 30 (#392 Part 2). The byte cap (MAX_BATCH_BYTES) is the real governor.
  // Fallback is the CONSERVATIVE floor (15, the stale-core encodeBatchCall
  // guard), not the current 30 (review #531 finding 4): if the binding were
  // ever absent, a 30-count group would hit a 15-enforcing encodeBatchCall
  // throw — which is not a sim revert, so it would surface as a failure
  // instead of halving. 15 can never exceed any core's guard.
  let maxCount = 15;
  try {
    const live = getWasm().getMaxBatchSize();
    if (typeof live === 'number' && live > 0) maxCount = live;
  } catch {
    // Binding absent (very old core) — keep the conservative floor.
  }

  return withSenderLock(sender, async () => {
    // Byte-capped grouping + adaptive halve-on-simfail (internal#449). Groups the
    // encoded payloads by BOTH the count cap and MAX_BATCH_BYTES using each
    // buffer's real protobuf length, then stores each group through the existing
    // submitFactBatchOnChainLocked (AA25 mutex + AA10 handling left intact). A
    // group that sim-reverts (`-32500`) is halved and retried down to a single
    // fact, so oversized imports succeed instead of failing at the encode guard.
    const holder: DataEdgeRetryHolder = { config, refetched: false };
    if (opts.atomic) {
      const r = await runWithDataEdgeRetry(
        holder, sender, (cfg) => submitFactBatchOnChainLocked(protobufPayloads, cfg, eoa, sender, opts.beforeSend),
      );
      const errors = r.success ? [] : ['receipt.success=false'];
      return { ...r, errors, groupResults: [r] };
    }
    const stored: Buffer[] = []; // for a caller that sends the rest again (#934)
    const unsure: Buffer[] = [];
    const refused: Buffer[] = []; // one by one: refused for what they hold
    const refusal = (group: Buffer[], err: unknown): void => {
      if (group.length === 1 && isRefusedWrite(err)) refused.push(group[0]!);
    };
    let lastError: unknown;
    const storeFn = async (group: Buffer[]) => {
      let sent = false; // a group that never left is not unsure
      const beforeSend = opts.beforeSend
        && Object.assign(() => { opts.beforeSend!(); sent = true; }, opts.beforeSend);
      try {
        assertSendable(group);
      } catch (err) {
        refusal(group, err);
        throw err;
      }
      const r = await runWithDataEdgeRetry(
        holder, sender, (cfg) => submitFactBatchOnChainLocked(group, cfg, eoa, sender, beforeSend),
      ).catch((err: unknown) => {
        lastError = err;
        if (sent && submitOutcome(err) === 'unknown') unsure.push(...group);
        else {
          if (opts.large && (isSimRevertError(err) || isRefusedWrite(err))) opts.large.refused = true;
          refusal(group, err);
        }
        throw err;
      });
      if (!r.success) {
        // No receipt is no revert.
        if (!r.txHash) unsure.push(...group);
        const busyForS = (r as { busyForS?: number }).busyForS;
        if (busyForS) {
          lastError = Object.assign(new Error('The service is busy: the write is not confirmed.'), { busyForS });
          throw lastError;
        }
        // Mined-but-reverted receipt — NOT a sim-time size revert (isSimRevertError
        // returns false on this message), so it surfaces as an error, not a halve.
        throw new Error(
          `Group of ${group.length} mined but receipt.success=false (tx=${(r.txHash || '').slice(0, 10)}…)`,
        );
      }
      stored.push(...group);
      return r;
    };
    const { results, errors } = await groupAndStoreAdaptive(
      protobufPayloads, storeFn, maxCount,
      () => (opts.large && !opts.large.refused ? OWN_IMPORT_BATCH_BYTES : MAX_BATCH_BYTES), b => b.length,
      setAside ? isRefusedWrite : undefined,
    );
    // Preserve the pre-#449 throw-on-failure contract: if NOTHING was stored,
    // surface the failure as a thrown error (e.g. an AA25-exhausted batch
    // rejects rather than resolving to success=false — pinned by
    // initcode-lifecycle Scenario 7). Partial success (some groups stored, some
    // failed) returns success=false with the per-group detail so a future
    // multi-payload caller can see which groups landed on-chain.
    if (errors.length > 0 && results.length === 0) {
      // A group sent without an answer may still land: the caller must know which.
      const error = Object.assign(new Error(errors.join('; '), { cause: lastError }), { stored, unsure, refused });
      // What was sent is followed only with `beforeSend`: then nothing can land.
      if (opts.beforeSend && stored.length === 0 && unsure.length === 0) markNotSent(error);
      throw error;
    }
    const batchSize = results.reduce((n, r) => n + r.batchSize, 0);
    return {
      txHash: results[0]?.txHash ?? '',
      userOpHash: results[0]?.userOpHash ?? '',
      success: errors.length === 0,
      batchSize,
      errors,
      groupResults: results,
      stored,
      cause: lastError,
      unsure,
      refused,
    };
  });
}

async function submitFactBatchOnChainLocked(
  protobufPayloads: Buffer[],
  config: SubgraphStoreConfig,
  eoa: { private_key: string; address: string },
  sender: string,
  beforeSend?: () => void,
): Promise<{ txHash: string; userOpHash: string; success: boolean; batchSize: number }> {
  const bundlerUrl = `${config.relayUrl}/v1/bundler`;
  const overrides: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.authKeyHex) overrides['Authorization'] = `Bearer ${config.authKeyHex}`;
  if (config.walletAddress) overrides['X-Wallet-Address'] = config.walletAddress;
  const headers = buildRelayHeaders(overrides);

  // Helper for JSON-RPC calls to relay bundler (with 429 retry)
  async function rpc(method: string, params: unknown[], beforeRepeat?: () => void): Promise<any> {
    return rpcWithRetry({ url: bundlerUrl, headers, method, params, beforeRepeat });
  }
  const entryPoint = config.entryPointAddress || getWasm().getEntryPointAddress();

  // Encode batch calldata (SimpleAccount.executeBatch).
  // encodeBatchCall{,To} expect a JSON array of hex-encoded payload strings.
  // Target the resolved DataEdge address (env → relay billing → WASM default,
  // per getSubgraphConfig / #462) so writes land on the SAME contract the
  // relay reads from — the legacy `encodeBatchCall` bakes the PROD DataEdge and
  // stranded staging writes on prod (#460). Guard: empty address → legacy
  // encoder (behavior-identical; avoids `encodeBatchCallTo` throwing).
  const payloadsHex = protobufPayloads.map(p => p.toString('hex'));
  const payloadsJson = JSON.stringify(payloadsHex);
  const calldataBytes = config.dataEdgeAddress
    ? getWasm().encodeBatchCallTo(payloadsJson, config.dataEdgeAddress)
    : getWasm().encodeBatchCall(payloadsJson);
  const callData = `0x${Buffer.from(calldataBytes).toString('hex')}`;

  // Get gas prices
  const gasPrices = await rpc('pimlico_getUserOperationGasPrice', []).catch(notSent);
  const fast = gasPrices.fast;

  const rpcUrl = config.rpcUrl || CONFIG.rpcUrl || getDefaultRpcUrl(config.chainId);

  // Get nonce via bundler (accounts for pending mempool UserOps) with public RPC fallback
  const senderPadded = sender.slice(2).toLowerCase().padStart(64, '0');
  const keyPadded = '0'.repeat(64);
  const nonceCalldata = `0x35567e1a${senderPadded}${keyPadded}`;

  // Helper to fetch nonce (with bundler fallback)
  async function fetchNonce(): Promise<string> {
    try {
      const nonceResult = await rpc('eth_call', [{ to: entryPoint, data: nonceCalldata }, 'latest']);
      return nonceResult || '0x0';
    } catch {
      const nonceJson = await rpcRequest({
        url: rpcUrl,
        headers: { 'Content-Type': 'application/json' },
        method: 'eth_call',
        params: [{ to: entryPoint, data: nonceCalldata }, 'latest'],
      });
      return (nonceJson.result as string) || '0x0';
    }
  }

  // Track force-deployed senders for AA10 retry (local to this submission attempt)
  const forceDeployed = new Set<string>();

  // Single retry loop: getInitCode → build UserOp → estimate → sponsor → sign → send
  // On AA10 "sender already constructed", mark sender as force-deployed and retry.
  let userOpHash: string | undefined;
  let lastErr: unknown;
  let attempt = 0;
  const maxAttempts = 2;
  let sending = false;

  while (attempt < maxAttempts) {
    attempt++;
    // Only a send of this attempt can be refused below.
    sending = false;

    try {
      // Check if Smart Account is deployed (needed for factory/factoryData)
      // If force-deployed, skip eth_getCode and return null initCode.
      let factory: string | null = null;
      let factoryData: string | null = null;
      if (!forceDeployed.has(sender.toLowerCase())) {
        const initCode = await getInitCode(sender, eoa.address, rpcUrl);
        factory = initCode.factory;
        factoryData = initCode.factoryData;
      }

      // Fetch fresh nonce for each attempt
      const nonce = checkedNonce(await fetchNonce());

      // Build unsigned UserOp
      const unsignedOp: Record<string, any> = {
        sender,
        nonce,
        callData,
        callGasLimit: '0x0',
        verificationGasLimit: '0x0',
        preVerificationGas: '0x0',
        maxFeePerGas: fast.maxFeePerGas,
        maxPriorityFeePerGas: fast.maxPriorityFeePerGas,
        signature: DUMMY_SIGNATURE,
      };
      if (factory) {
        unsignedOp.factory = factory;
        unsignedOp.factoryData = factoryData;
      }

      // Gas estimation for batch operations — get accurate gas limits from Pimlico
      // before paymaster sponsorship (can't bump after sponsorship as it invalidates
      // the paymaster's signature, causing AA34).
      if (protobufPayloads.length > 1) {
        try {
          const gasEstimate = await rpc('eth_estimateUserOperationGas', [unsignedOp, entryPoint]);
          if (gasEstimate.callGasLimit) unsignedOp.callGasLimit = gasEstimate.callGasLimit;
          if (gasEstimate.verificationGasLimit) unsignedOp.verificationGasLimit = gasEstimate.verificationGasLimit;
          if (gasEstimate.preVerificationGas) unsignedOp.preVerificationGas = gasEstimate.preVerificationGas;
        } catch {
          // If estimation fails, let the paymaster handle it (default behavior)
        }
      }

      // Paymaster sponsorship (uses gas limits from estimation above for batches)
      // This is where AA10 "sender already constructed" can occur if initCode
      // is present but the sender is already deployed.
      const sponsorResult = await rpc('pm_sponsorUserOperation', [unsignedOp, entryPoint]);
      applySponsorship(unsignedOp, sponsorResult);

      // Hash and sign via WASM
      const opJson = JSON.stringify(unsignedOp);
      const hashHex = getWasm().hashUserOp(opJson, entryPoint, BigInt(config.chainId));
      const sigHex = signUserOp(hashHex, eoa.private_key);
      unsignedOp.signature = `0x${sigHex}`;

      // Submit the signed UserOp
      beforeSend?.();
      sending = true;
      const repeat = (beforeSend as { repeat?: () => void } | undefined)?.repeat;
      userOpHash = await rpc('eth_sendUserOperation', [unsignedOp, entryPoint], repeat).catch(sendFailed);
      // Success — break out of retry loop
      break;
    } catch (err: unknown) {
      // Not from the send itself (`sendFailed` marked those): nothing left.
      if (!(err as SentUserOpError)?.userOpSent) markNotSent(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (mayTryAgain(msg, sending && !!beforeSend)) {
        // A clear refusal: nothing is under way, so a forget can stop these rows again.
        if (sending && !(err as SentUserOpError)?.userOpSent) (beforeSend as BeforeSend | undefined)?.refused?.();
        lastErr = err;
        console.error(`AA10/AA20/AA25 detected (batch, attempt ${attempt}/${maxAttempts}), retrying...`);
        // On AA10, force-mark sender as deployed so next retry omits initCode
        if (/AA10/i.test(msg)) {
          forceDeployed.add(sender.toLowerCase());
          console.error('AA10: force-marking sender as deployed, retrying without initCode');
        }
        // Wait for previous UserOp to mine before retrying with fresh nonce.
        // Public RPC won't reflect the new nonce until the tx is on-chain.
        await new Promise(r => setTimeout(r, RETRY_WAIT.ms));
        // Continue to next iteration of retry loop
        continue;
      }
      // Not a retryable error — re-throw
      throw err;
    }
  }

  // Retry budget exhausted with no successful submission — throw the last
  // retryable error instead of polling for a receipt against an undefined
  // userOpHash (which used to burn 120s and surface a misleading
  // 'submission failed (tx=…)'). See #402.
  if (userOpHash == null) {
    throw lastErr ?? new Error('eth_sendUserOperation returned no result');
  }

  const receipt = await waitForReceipt(rpc, userOpHash, config.receiptLimitMs);

  const batchSuccess = receipt?.success ?? false;

  // No session-deployment cache to update — getInitCode always re-checks
  // eth_getCode on the next submission, so a successful receipt needs no
  // bookkeeping here. (Previous cache removed in the AA10 fix — see note
  // at the top of the Smart Account deployment-check section.)

  return {
    txHash: receipt?.receipt?.transactionHash || '',
    userOpHash,
    success: batchSuccess,
    ...(receipt?.busyForS ? { busyForS: receipt.busyForS as number } : {}),
    batchSize: protobufPayloads.length,
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Check if subgraph mode is enabled (i.e. using the managed service).
 *
 * Returns true when TOTALRECLAW_SELF_HOSTED is NOT set to "true".
 * The managed service (subgraph mode) is the default.
 */
export function isSubgraphMode(): boolean {
  return !CONFIG.selfHosted;
}

/**
 * Get subgraph configuration from environment variables.
 *
 * After the v1 env var cleanup, clients only need:
 *   - TOTALRECLAW_RECOVERY_PHRASE -- BIP-39 mnemonic
 *   - TOTALRECLAW_SERVER_URL -- relay server URL (default: https://api.totalreclaw.xyz; staging via override: https://api-staging.totalreclaw.xyz)
 *   - TOTALRECLAW_SELF_HOSTED -- set "true" to use self-hosted server (default: managed service)
 *
 * Chain ID is no longer configurable via env — it is auto-detected from the
 * relay billing response (post-ops-1 both tiers are on Gnosis mainnet, chain
 * 100). The DataEdge contract address is likewise consumed from the relay's
 * authoritative `data_edge_address` (env override still wins, WASM default is
 * the final fallback — see the `dataEdgeAddress` resolution below, #460).
 */
export function getSubgraphConfig(): SubgraphStoreConfig {
  return {
    // 3.3.12-rc.1 (F flip): production default for both release-types.
    relayUrl: CONFIG.serverUrl || 'https://api.totalreclaw.xyz',
    mnemonic: CONFIG.recoveryPhrase,
    cachePath: CONFIG.cachePath,
    chainId: CONFIG.chainId,
    // Resolution order (#460): explicit operator env override → relay billing
    // `data_edge_address` (verbatim) → WASM-baked default. The relay routes
    // each environment to its own DataEdge (staging is on-chain isolated), so
    // consuming its value keeps writes + reads on the same contract; without
    // the middle term staging writes mined on the prod default → empty recall.
    dataEdgeAddress: CONFIG.dataEdgeAddress || getDataEdgeAddressOverride() || getWasm().getDataEdgeAddress(),
    entryPointAddress: CONFIG.entryPointAddress || getWasm().getEntryPointAddress(),
    rpcUrl: CONFIG.rpcUrl || undefined,
  };
}
