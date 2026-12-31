#!/usr/bin/env node
import './platform-guard-first.js';
import { useUserTimeZone } from './extraction/conversation-date.js';
import {
  handleStatus,
  handleUpgrade,
  parseDebriefResponse,
  handleSupport,
  handleAccount,
  accountContextFromState,
  accountUnavailableResponse,
  handlePair,
} from './tools/index.js';
import { getLastBillingResponse, resetLastBillingResponse } from './tools/status.js';
import { createCredentialActivator } from './credential-activation.js';
import { armSetupNote, withSetupNote } from './setup-note.js';
import type { ToolResponse } from './tools/types.js';
import { isQuotaExceededError, rethrowIfQuota, shortErrorMessage, logWriteError } from './tools/write-errors.js';
import { forgetQuotaFields, quotaExceededMessage } from './quota-copy.js';
import { exportMemories, collectMemories, type ExportDeps } from './subgraph/export.js';
import { forgetBusyFields } from './subgraph/relay-busy.js';
import { pickMemoryId } from './tools/helpers.js';
import { classifyForgetTarget, forgetNotFoundResponse, forgetLookupFailedResponse } from './tools/forget.js';
import {
  getStoreDedupThreshold,
  STORE_DEDUP_MAX_CANDIDATES,
  type DecryptedCandidate,
} from './consolidation.js';
import { memoryContextResource } from './resources/index.js';
import { serveTotalReclawStdio, type createTotalReclawServer } from './server-setup.js';
import { SELF_HOSTED_MESSAGE, isSelfHostedRequested, selfHostedResponse } from './self-hosted.js';
import { buildRecallResponse, recallDate, wellFormed } from './recall-format.js';
import { createRecallTimer } from './recall-timing.js';
import {
  createCallToolHandler,
  type HandlerBundle,
  type ServerMode,
} from './dispatch.js';

// Subgraph imports (lazy usage -- only when managed service is active)
import {
  deriveKeys,
  deriveLshSeed,
  computeAuthKeyHash,
  encrypt,
  decrypt,
} from './subgraph/crypto.js';
import { isDerivablePhrase, type PhraseWarning } from './subgraph/phrase.js';
import { LSHHasher } from './subgraph/lsh.js';
import { KeyedTagger } from './subgraph/keyed-tags.js';
import { generateEmbedding, getEmbeddingDims } from './subgraph/embedding.js';
import {
  rerank,
  detectQueryIntent,
  INTENT_WEIGHTS,
  defaultPinBoost,
} from './subgraph/reranker.js';
import {
  submitFactBatchOnChain,
  encodeRecordKeyed,
  getSubgraphConfig,
  DEFAULT_DATA_EDGE_ADDRESS,
  type FactPayload,
  type SubgraphStoreConfig,
} from './subgraph/store.js';
import {
  resolveChainConfig,
  buildSubgraphOverrides,
  fetchChainConfigWithRetry,
  ensureWriteChainResolved,
  lookupAfterRegistration,
  assertDataEdgeResolvable,
  STARTUP_BILLING_RETRY,
  WRITE_BILLING_RETRY,
  type FetchedChainConfig,
} from './subgraph/chain-config.js';
import {
  resolveManagedCredential,
} from './subgraph/credentials.js';
import type { UnusableCredentials } from './dispatch.js';
import { bundleVaultToBuffers, redactedBundleSummary, type DerivedBundleV1 } from './subgraph/bundle.js';
import { searchSubgraph, searchSubgraphBroadened, sharingPayloads, getOwnerFactCount, lookupFactById, lookupFactIndexScheme, fetchFactForForget, readActiveRowsPage, readKnownIds } from './subgraph/search.js';
import { createIndexSchemeLookup } from './subgraph/index-scheme-guard.js';
import {
  RelayReadBlocked,
  RelayReadFailed,
  RelayReadError,
  readBlockToolResult,
  recallFailurePayload,
  withReadPauseNotice,
} from './subgraph/read-block.js';
import { TOO_OLD, refusalIn, relayTooOld, withTooOldNotice } from './subgraph/refused.js';
import { liveDecayScore } from './subgraph/decay.js';
import {
  MemoryBeingForgottenError,
  RecentWrites,
  recordSubmittedPayloads,
  sendUnblocked,
  submitTracked,
  TOMBSTONE_BLOB_HEX,
  type Rewrite,
} from './subgraph/recent-writes.js';
import { createRewriteLookup, createForgetLookup } from './subgraph/fact-lookup.js';
import { confirmIndexed } from './subgraph/confirm-indexed.js';
import { ownPayloadIdOrRefusal, toPayloadId } from './subgraph/fact-ids.js';
import { submitWithDataEdgeRefresh } from './subgraph/dataedge-refresh.js';
import {
  openVector,
  vectorForRewrite,
  encodeEmbeddingPayload,
  LEGACY_F32_MARKER,
} from './embedding-codec.js';
import {
  detectAndResolveContradictions,
  type ResolutionDecision,
} from './contradiction-sync.js';
import {
  handlePinSubgraphWithDeps,
  handleUnpinSubgraphWithDeps,
  type PinOpDeps,
} from './tools/pin.js';
import {
  handleRetypeWithDeps,
  type MetadataOpDeps,
} from './tools/retype.js';
import {
  handleSetScopeWithDeps,
} from './tools/set-scope.js';
import {
  memoryUnix,
  buildV1ClaimBlob,
  isDigestBlob,
  readBlobUnified,
  recallType,
  readClaimFromBlob,
  blobIsPinned,
} from './claims-helper.js';
import { blockedDebriefItem, parseAllowSensitive, screenDebrief, screenExplicit, confirmations } from './pii.js';
import { piiDecision } from './pii-check.js';
import { ForgottenGate, checkWrite, forgottenConfirmations, mayForget, mustDrop, copiesForgotten } from './forget/guard.js';
import { AccountForgottenList, withForgottenCheck } from './forget/account-list.js';
import { sharedForgottenList, withListState, type LocalFileCore, type SharedForgottenList } from './forget/ledger.js';
import { batchFailure, isForgotten, prepareSummary, removalFailure, reportBatches, sendFactGroups, submitRewrite, UNCONFIRMED_TEXT, writeFailure, type FactGroup, type FactResult, type SummaryDeps, type WriteFailure } from './forget/write-path.js';

const FACT_TOO_LARGE = 'This fact is too long to store. Split it into shorter facts and save those.';
const WRITE_NOT_ACCEPTED = 'The write was not accepted, so nothing was stored.';
import { completeForget, createSerial, type SweepCore } from './forget/sweep.js';
import { markNotSent, submitOutcome } from './forget/submit-outcome.js';
import { importProgress } from './subgraph/import-run.js';
import { clearImportTokens, importOwnExport, type ImportDeps, type Plan } from './subgraph/import-own.js';
import type { StoredMemory } from './subgraph/import-same.js';
import { pinConfirmations } from './pin-confirm.js';
import { removeDecisionRows, sealDecisionLog } from './decision-log.js';
import { cosineSimilarity } from './subgraph/reranker.js';
import { mergeBlockedResults } from './blocked-results.js';
import {
  isGateStopAction,
  normalizeForce,
  normalizeReplaces,
  replacesNotFoundResult,
  rememberInputError, acceptTextAsFact,
} from './remember-gate.js';
import { decideAutoItem, type AutoCore } from './subgraph/auto-remember.js';
import { blobSource, protectedTargetReason } from './subgraph/protected-target.js';
import { resolveJudgeComplete, newBudget as newJudgeBudget } from './extraction/same-fact-judge.js';
import { gateExplicitItem, type ExplicitItemDeps, type ExplicitItemOutcome } from './subgraph/explicit-remember.js';
import { isValidMemoryType, type MemoryType } from './memory-types.js';
import {
  normalizeTypeToV1,
  normalizeScope,
} from './tools/remember.js';
import { type MemoryTypeV1, type MemoryScope } from './v1-types.js';

import { gnosis } from 'viem/chains';
import { holdingSessions, type RelayLogin } from './relay-login.js';
import { ownerKeyOfPhrase, relayLoginOf } from './relay-login-account.js';
import { deriveSmartAccountAddress, fileAddressNote, smartAccountAddressOfKey } from './smart-account-address.js';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  registerWithServer,
  CREDENTIALS_PATH,
  deriveAuthKey,
  computeAuthKeyHash as computeSetupAuthKeyHash,
} from './cli/setup.js';
import type { SavedCredentials } from './cli/setup.js';

// ── Configuration ───────────────────────────────────────────────────────────

const SERVER_URL = process.env.TOTALRECLAW_SERVER_URL || 'https://api.totalreclaw.xyz';

// v1 env var cleanup — warn once if any removed env var is still set.
// See docs/guides/env-vars-reference.md for the canonical list.
//
// NOTE: TOTALRECLAW_SESSION_ID was previously in this list and silently
// rejected with a warning, breaking Axiom traceability for QA runs that rely
// on the X-TotalReclaw-Session header for log filtering. Restored as
// SUPPORTED — see `./session-id.ts` + internal#127. Do NOT add it back.
(() => {
  const removed = [
    'TOTALRECLAW_CHAIN_ID',
    'TOTALRECLAW_EMBEDDING_MODEL',
    'TOTALRECLAW_STORE_DEDUP',
    'TOTALRECLAW_LLM_MODEL',
    'TOTALRECLAW_TAXONOMY_VERSION',
    'TOTALRECLAW_CLAIM_FORMAT',
    'TOTALRECLAW_DIGEST_MODE',
  ].filter((name) => process.env[name] !== undefined);
  if (removed.length > 0) {
    // rc.22 finding #4 — full URL beats relative repo path on stderr.
    console.error(
      `TotalReclaw MCP: ignoring removed env var(s): ${removed.join(', ')}. ` +
        `Migration guide: https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/env-vars-reference.md`,
    );
  }
})();

// QA / observability session-tag reader. See `./session-id.ts`.
// Re-exported so the existing wide imports of `mcp/src/index.ts` keep working.
import { getSessionId } from './session-id.js';
export { getSessionId };

// ── Client identification ──────────────────────────────────────────────────
import { setClientId, getClientId } from './client-id.js';
import { getClientInfo } from './client-identity.js';
import { getRecallTopK, setServerRecallTopK, resetServerRecallTopK } from './recall-top-k.js';
let clientIdentifierResolved = false;

/**
 * Build outbound relay headers including the optional session tag.
 * Uses the late-resolved client identifier — falls back to the raw
 * `getClientId()` value if `getClientIdentifier()` hasn't run yet (which
 * can happen for fetches kicked off before the MCP `initialize` handshake
 * completes, e.g. proactive billing fetch).
 */
function buildRelayHeaders(
  overrides: Record<string, string> = {},
): Record<string, string> {
  const clientId = clientIdentifierResolved ? getClientIdentifier() : getClientId();
  const headers: Record<string, string> = {
    'X-TotalReclaw-Client': clientId,
  };
  const sid = getSessionId();
  if (sid) headers['X-TotalReclaw-Session'] = sid;
  return { ...headers, ...overrides };
}

let currentMode: ServerMode = 'unconfigured';

/**
 * Set at startup when credentials.json exists but this server can't use it
 * (OS-keychain-wrapped, or an unknown `version`). The server then runs
 * unconfigured and says why on every tool call; `totalreclaw_pair` refuses
 * to overwrite the file either way.
 */
let unusableCredentials: UnusableCredentials | undefined;

// Store-time near-duplicate detection is always ON in v1.
// The TOTALRECLAW_STORE_DEDUP env var was removed.
const STORE_DEDUP_ENABLED = true;

// ── Billing cache (in-memory, for server-side candidate pool) ───────────────

interface BillingCacheEntry {
  max_candidate_pool?: number;
  /** Tier snapshot for the quota-exceeded copy (write-quota source of truth). */
  tier?: string;
  free_writes_limit?: number;
  upgrade_writes_limit?: number;
  checked_at: number;
}

const BILLING_CACHE_TTL = 2 * 60 * 60 * 1000; // 2 hours
let billingCache: BillingCacheEntry | null = null;

/** Whether a background billing fetch is already in progress. */
let billingFetchInProgress = false;

/**
 * Bumped every time the running account changes (3.6.1 credential hot-load:
 * a confirmed replace, or a failed replace dropping to unconfigured). A
 * background fetch that started under an older generation must not write its
 * result into the new account's caches.
 */
let accountGeneration = 0;

/**
 * What this process wrote (ciphertext + ids only), so pin / retype / set_scope
 * / forget can act on a fact before the subgraph indexes it (#701). In memory
 * only, bounded, cleared on account swap. Never persisted.
 */
const recentWrites = new RecentWrites();
const forgetCore = (): SweepCore => require('@totalreclaw/core') as unknown as SweepCore;
const eoaOf = (phrase: string): string =>
  (require('@totalreclaw/core') as { deriveEoa(m: string): { address: string } }).deriveEoa(phrase).address;
const stateDirPath = (): string => process.env.TOTALRECLAW_STATE_DIR?.trim() || path.join(os.homedir(), '.totalreclaw');

/**
 * What was forgotten (#934). With an account it is the sealed file that Hermes
 * and the OpenClaw plugin on this machine use too (#1075).
 */
function savedListOf(state: SubgraphState): SharedForgottenList {
  const dir = stateDirPath();
  return sharedForgottenList(
    dir, state.ownerAddress, state.encryptionKey,
    () => require('@totalreclaw/core') as unknown as LocalFileCore,
  );
}
/**
 * The list and the gate of one account. A call keeps those of the account it
 * started with, so an account change while it runs does not swap them.
 */
const forgottenByState = new WeakMap<SubgraphState, { list: AccountForgottenList; gate: ForgottenGate }>();
function forgottenOf(state: SubgraphState): { list: AccountForgottenList; gate: ForgottenGate } {
  let own = forgottenByState.get(state);
  if (!own) {
    const list = new AccountForgottenList(() => savedListOf(state));
    own = { list, gate: new ForgottenGate(list, forgetCore) };
    forgottenByState.set(state, own);
  }
  return own;
}
/**
 * For a save that was stored before (by another client, say): a confirmed yes
 * holds all the same, so its entries leave the forgotten list.
 */
function releaseStored(state: SubgraphState, item: { text: string; reasoning?: string }, releaseIds: string[] = []): void {
  for (const id of releaseIds) forgottenOf(state).list.remove(id);
  forgottenOf(state).gate.stored(item.text, item.reasoning);
}
/** One forget at a time: a second one must see what the first changed. */
const oneForgetAtATime = createSerial();

/**
 * Reset every module-level value tied to the previous account. Called by the
 * credential activator whenever a configured state is replaced or dropped.
 * The per-request caches (store-time dedup, recall candidates) live inside
 * handler calls and are not module-level; the trajectory poller reads
 * `subgraphState` live on every pass, so it follows the swap by itself.
 */
function resetPerAccountState(): void {
  accountGeneration++;
  recentWrites.clear();
  confirmations.clear();
  pinConfirmations.clear();
  forgottenConfirmations.clear();
  clearImportTokens();
  billingCache = null;
  billingFetchInProgress = false;
  resetLastBillingResponse();
  resetServerRecallTopK();
}

/**
 * Proactively fetch billing status to populate the candidate pool cache.
 * Fire-and-forget — does not block the caller.
 */
function proactiveBillingFetch(state: SubgraphState): void {
  if (billingFetchInProgress) return;
  billingFetchInProgress = true;
  const generation = accountGeneration;
  const url = `${state.serverUrl.replace(/\/+$/, '')}/v1/billing/status?wallet_address=${encodeURIComponent(state.smartAccountAddress)}`;
  state.login.fetch(url, {
    method: 'GET',
    headers: buildRelayHeaders(),
  })
    .then(async (resp) => {
      if (resp.ok) {
        const raw = (await resp.json()) as Record<string, unknown>;
        if (generation !== accountGeneration) return; // account changed meanwhile
        const features = raw.features as Record<string, unknown> | undefined;
        billingCache = {
          max_candidate_pool: features?.max_candidate_pool as number | undefined,
          tier: raw.tier as string | undefined,
          free_writes_limit: raw.free_writes_limit as number | undefined,
          upgrade_writes_limit: raw.upgrade_writes_limit as number | undefined,
          checked_at: Date.now(),
        };
        setServerRecallTopK(features?.recall_top_k);
      }
    })
    .catch(() => { /* best-effort */ })
    .finally(() => { if (generation === accountGeneration) billingFetchInProgress = false; });
}

/**
 * Get the server-configured max candidate pool size.
 * Falls back to a local formula if no cached billing response.
 */
function getMaxCandidatePool(k: number): number {
  if (billingCache && Date.now() - billingCache.checked_at < BILLING_CACHE_TTL) {
    if (billingCache.max_candidate_pool != null) return billingCache.max_candidate_pool;
  }
  // Trigger a background fetch if we have subgraph state but no cache
  if (!billingCache && subgraphState) {
    proactiveBillingFetch(subgraphState);
  }
  // Fallback to local formula
  return Math.max(k * 50, 400);
}

// ── Server mode detection ───────────────────────────────────────────────────
// `ServerMode` is defined alongside the dispatch table in `./dispatch.js`.

interface SubgraphState {
  mode: 'subgraph';
  /** The owner's EOA address: it names the account's saved files. */
  ownerAddress: string;
  /**
   * Exactly one of `mnemonic` / `ownerPrivateKeyHex` is set (Option E Phase
   * 2 / #581, P2-13). `credentialKind` says which. A bundle-configured
   * state has NO mnemonic anywhere in the process (derived-bundle-v1.md
   * §4.6 point 1) — `mnemonic` is `undefined`, not an empty string.
   * No tool-output path may read `mnemonic` (#670: `accountHandler` used to
   * hint its first/last words into model context; it now reads only
   * `credentialKind`).
   */
  credentialKind: 'mnemonic' | 'bundle';
  mnemonic?: string;
  /** Fixed codes about the stored phrase, for `totalreclaw_status` (#926). Never derived from its words. */
  phraseWarnings?: PhraseWarning[];
  /** Set when the bundle file names another account than its key gives (status and account say it). */
  accountNote?: string;
  /** Bundle-mode signing key — `bundle.signing.private_key`, hex, no `0x`. */
  ownerPrivateKeyHex?: string;
  authKey: Buffer;
  /** The account's relay sign-in; every relay call takes its credential from it. */
  login: RelayLogin;
  encryptionKey: Buffer;
  dedupKey: Buffer;
  /**
   * Only meaningful in mnemonic mode — the HKDF salt `derive_keys_from_mnemonic`
   * returns. Bundle mode never carries a salt (derived-bundle-v1.md §4.5: it
   * is an intermediate of derivation with no consumer once the four vault
   * keys exist) and populates this with an empty buffer, which is never
   * read anywhere downstream of bundle-mode construction — the only reader
   * in this file is `initSubgraphState`'s own `registerWithServer` call,
   * which bundle mode never makes (see `initSubgraphStateFromBundle`).
   */
  salt: Buffer;
  lshHasher: LSHHasher;
  /** Makes every search tag and fingerprint that leaves this server. */
  tagger: KeyedTagger;
  serverUrl: string;
  smartAccountAddress: string;
  /** Chain to write to — resolved verbatim from billing chain_id (#439). */
  chainId: number;
  /** DataEdge contract — resolved verbatim from billing data_edge_address (#439). Undefined ⇒ env/default. */
  dataEdgeAddress?: string;
  /**
   * #689: true once a billing lookup succeeded (or TOTALRECLAW_DATA_EDGE_ADDRESS
   * is set). While false, `writeConfigFor` re-runs the lookup before any
   * write and fails the write if it still can't resolve — it never sends a
   * write to the production default DataEdge.
   */
  chainResolved: boolean;
  /** Set while the registration has not succeeded; a repeated lookup runs it first. */
  register?: () => Promise<unknown>;
}

/**
 * Build the getSubgraphConfig override for a managed-service write, threading
 * the billing-resolved chain + DataEdge onto every on-chain write site (#439),
 * and the correct signing source (mnemonic vs bundle-mode private key, #581
 * P2-13) onto every on-chain SIGNING site.
 */
function stateWriteOverrides(state: SubgraphState): Partial<SubgraphStoreConfig> {
  return buildSubgraphOverrides({
    relayUrl: state.serverUrl,
    mnemonic: state.mnemonic,
    ownerPrivateKeyHex: state.ownerPrivateKeyHex,
    auth: state.login,
    walletAddress: state.smartAccountAddress,
    chainId: state.chainId,
    dataEdgeAddress: state.dataEdgeAddress,
    chainResolved: state.chainResolved,
  });
}

/** Billing lookup for a state, with retries; shared by init and the lazy write path. */
function lookupChainConfig(
  state: Pick<SubgraphState, 'serverUrl' | 'smartAccountAddress' | 'login' | 'chainId'>,
  label: string,
  retry = WRITE_BILLING_RETRY,
): Promise<FetchedChainConfig> {
  return fetchChainConfigWithRetry(
    {
      serverUrl: state.serverUrl,
      smartAccountAddress: state.smartAccountAddress,
      auth: state.login,
      headers: buildRelayHeaders(),
      fallbackChainId: state.chainId,
      onResolved: (billing, resolved) => {
        console.error(
          `TotalReclaw: ${label}tier=${billing.tier ?? 'unknown'}, chain=${resolved.chainId}` +
            (resolved.dataEdgeAddress ? `, dataEdge=${resolved.dataEdgeAddress}` : '') + '.',
        );
      },
      onBillingUnavailable: (reason) => {
        console.error(`TotalReclaw: ${label}billing lookup failed (${reason}).`);
      },
    },
    retry,
  );
}

/**
 * The write config for a managed-service write (#439 chain/DataEdge + #581
 * signing source). #689: resolves chain + DataEdge first if startup could
 * not, and throws `DataEdgeUnresolvedError` (write not sent) if it still
 * can't. Every on-chain write site goes through here.
 */
async function writeConfigFor(state: SubgraphState): Promise<SubgraphStoreConfig> {
  await ensureWriteChainResolved(
    state,
    () => lookupAfterRegistration(state, (retry) => lookupChainConfig(state, 'write-time ', retry)),
    process.env.TOTALRECLAW_DATA_EDGE_ADDRESS,
    state.serverUrl,
  );
  return getSubgraphConfig(stateWriteOverrides(state));
}

/** One uncached billing lookup, no retries: the DataEdge re-read after a sponsorship rejection (internal#871). */
const DATA_EDGE_REFRESH_RETRY = { attempts: 1, timeoutMs: 8000, backoffMs: [] as number[] };

/**
 * Send a batch (one payload goes the single-fact path inside the store). If the
 * relay rejects it as `sponsorship_call_not_allowed` (the DataEdge changed
 * since startup), re-read the address once and retry the same payloads on it.
 */
function submitBatchForState(state: SubgraphState, payloads: Buffer[], beforeSend?: () => void) {
  let sent = false;
  return submitWithDataEdgeRefresh({
    state,
    buildConfig: () => writeConfigFor(state),
    submit: (config) => submitFactBatchOnChain(payloads, {
      ...config,
      beforeSend: () => {
        sent = true;
        beforeSend?.();
      },
    }),
    sent: () => sent,
    refetch: () => lookupChainConfig(state, 'DataEdge re-read: ', DATA_EDGE_REFRESH_RETRY),
    envOverride: () => process.env.TOTALRECLAW_DATA_EDGE_ADDRESS,
  });
}

/**
 * Every write of a new fact row goes through here: the row is pending while it
 * is sent, so that a forget running beside it sees it (#934).
 */
/** A record the core cannot encode was never sent. */
function encodeAll(records: FactPayload[]): Buffer[] {
  try {
    return records.map(encodeRecordKeyed);
  } catch (error) {
    markNotSent(error);
    throw error;
  }
}

function sendTracked(
  state: SubgraphState,
  records: FactPayload[],
  payloads: Buffer[] = encodeAll(records),
  stop: { replaces?: string; blocked?: () => boolean } = {},
) {
  return submitTracked({
    cache: recentWrites,
    owner: state.smartAccountAddress,
    records,
    ...stop,
    outcome: submitOutcome,
    submit: (beforeSend) => submitBatchForState(state, payloads, beforeSend),
  });
}

let subgraphState: SubgraphState | null = null;

/**
 * Initialize subgraph state from the BIP-39 mnemonic.
 * Derives all cryptographic keys and creates the LSH hasher.
 */
async function initSubgraphState(
  mnemonic: string,
  phraseWarning?: PhraseWarning,
): Promise<SubgraphState> {
  const { authKey, encryptionKey, dedupKey, salt } = deriveKeys(mnemonic);

  // Derive LSH seed and create hasher
  const lshSeed = deriveLshSeed(mnemonic, salt);
  const dims = getEmbeddingDims(); // 640 for Harrier-OSS-v1-270M
  const lshHasher = new LSHHasher(lshSeed, dims);

  // Derive Smart Account address via CREATE2 (deterministic, same on all chains).
  // First derive on Base Sepolia (free tier default), then query billing to detect
  // Pro tier and switch to Gnosis if needed.
  const smartAccountAddress = await deriveSmartAccountAddress(mnemonic);

  // Resolve chain + DataEdge from the relay's billing response, verbatim (#439).
  // The relay is authoritative: it returns `chain_id` + `data_edge_address` in
  // GET /v1/billing/status. After ops-1 both tiers run on Gnosis (chain 100);
  // the legacy Free → Base Sepolia (84532) mapping was retired. Consuming the
  // relay's values verbatim means a future chain move needs zero client release.
  // (The client `TOTALRECLAW_CHAIN_ID` override was removed in v1.)
  //
  // #581 P2-13: the billing lookup is shared with `initSubgraphStateFromBundle`
  // (`fetchChainConfig`, here via `lookupChainConfig`'s retry wrapper), so no
  // code path can independently "forget" to make this call.
  //
  // Register auth key with relay (idempotent — relay returns 200 for existing users).
  // Without this, all relay queries return 401 when using env var mnemonic path
  // (the setup wizard handles registration, but the env var path previously skipped it).
  //
  // MNEMONIC-MODE ONLY. Bundle-mode construction (`initSubgraphStateFromBundle`)
  // MUST NOT call this — derived-bundle-v1.md §4.5's normative rule: "clients
  // configured from a bundle MUST NOT call POST /v1/register. The vault is
  // registered by the provisioning origin, which holds the root." A bundle
  // client calling register() would be attempting to register with no salt
  // of its own (bundle mode carries none — see the `SubgraphState.salt` doc
  // comment) and would violate the spec even if it somehow succeeded.
  const login = relayLoginOf({
    serverUrl: SERVER_URL,
    smartAccount: smartAccountAddress,
    authKeyHex: Buffer.from(authKey).toString('hex'),
    signingKeyHex: () => ownerKeyOfPhrase(mnemonic),
    headers: buildRelayHeaders,
    onFallback: () => registerAccount(),
  });
  const registerAccount = () =>
    registerWithServer(SERVER_URL, computeAuthKeyHash(authKey), Buffer.from(salt).toString('hex'), 5000);
  // A relay with sign-in makes the account at the first sign-in; only one without it is registered with.
  const register = async () => {
    if ((await login.ready()) === 'legacy') {
      await registerAccount();
    }
  };
  let registered = false;
  try {
    await register();
    registered = true;
  } catch {
    // Best-effort — if the relay is unreachable, the billing lookup below may fail too.
    // The server returns 200 for already-registered users, so this only fails on network errors.
    console.error('TotalReclaw: Sign-in or registration with relay failed (best-effort, will retry with the next save).');
  }

  // #689: registration runs first (above) so a just-created account's billing
  // lookup doesn't fail on "unknown wallet". The lookup is retried with
  // backoff; if it still fails, the state stays UNRESOLVED and the first
  // write re-runs it (writeConfigFor). There is NO fallback to the production
  // default DataEdge any more: before #689 a staging server on a cold relay
  // wrote to production for its whole lifetime.
  const envDataEdge = process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
  const { chainId, dataEdgeAddress, billingResolved } = await lookupChainConfig(
    { serverUrl: SERVER_URL, smartAccountAddress, login, chainId: 100 }, // Gnosis default until billing answers
    '',
    STARTUP_BILLING_RETRY,
  );
  if (!billingResolved && !envDataEdge) {
    console.error(
      'TotalReclaw: DataEdge not confirmed yet (billing lookup failed). Recall works; the first ' +
        'write will retry the lookup and is refused if it still fails. Writes never fall back to ' +
        `the production default (${DEFAULT_DATA_EDGE_ADDRESS}).`,
    );
  }

  return {
    mode: 'subgraph',
    credentialKind: 'mnemonic',
    ownerAddress: eoaOf(mnemonic),
    mnemonic,
    phraseWarnings: phraseWarning ? [phraseWarning] : [],
    authKey,
    login,
    encryptionKey,
    dedupKey,
    salt,
    lshHasher,
    tagger: new KeyedTagger(encryptionKey, dedupKey, lshHasher),
    serverUrl: SERVER_URL,
    smartAccountAddress,
    chainId,
    dataEdgeAddress,
    chainResolved: billingResolved || !!envDataEdge,
    ...(registered ? {} : { register }),
  };
}

/**
 * Initialize subgraph state from an already-validated `derived-bundle-v1`
 * bundle (Option E Phase 2 / #581, P2-13).
 *
 * Contrasts with `initSubgraphState` (mnemonic mode) in exactly the ways
 * derived-bundle-v1.md §4.6 requires:
 *
 *   1. No mnemonic anywhere — the four vault keys come directly from
 *      `bundle.vault` (already validated by `parseBundleV1`'s §4.7 checks),
 *      never re-derived.
 *   2. `wallet_address` (`smartAccountAddress`) is computed from the signing
 *      key, never read from the file. Only `owner-eoa` bundles get this far; a
 *      future `session-key` bundle has no owner key and will need another rule.
 *   3. `registerWithServer` is NEVER called — the normative rule in
 *      derived-bundle-v1.md §4.5: the provisioning origin, which holds the
 *      root, is the only party able to register correctly.
 *   4. Chain/DataEdge resolution still calls `fetchChainConfig` — the exact
 *      same function `initSubgraphState` calls above — with `fallbackChainId`
 *      seeded from `bundle.account.chain_id` rather than the free-tier
 *      default 100. This closes the SKIPPED-BILLING-CALL variant of the bug
 *      found in the Hermes round (2026-08-03, S1): an earlier revision
 *      treated the bundle's own `chain_id` as sufficient and skipped the
 *      billing call entirely, which left `dataEdgeAddress` unset and
 *      silently defaulted every write to core's PRODUCTION DataEdge — even
 *      when running against a staging relay. The bundle has no
 *      `data_edge_address` field at all; that value ONLY ever comes from
 *      `/v1/billing/status`. See
 *      `python/src/totalreclaw/client.py::from_bundle`'s docstring for the
 *      identical bug + fix on the Python side, and
 *      `mcp/tests/chain-config.test.ts`'s "REGRESSION (Lesson 1)" test for
 *      the automated check.
 *
 *      A SIBLING variant survived that fix (#618 adversarial review): the
 *      billing call being MADE but FAILING (network error, timeout,
 *      non-200) still fell through to the same silent PROD-default outcome,
 *      because `fetchChainConfig`'s failure branch always returned
 *      `dataEdgeAddress: undefined` with no signal that the fetch itself
 *      never succeeded. Below, `billingResolved === false` with no
 *      `TOTALRECLAW_DATA_EDGE_ADDRESS` override now throws rather than
 *      proceeding — bundle mode has no other way to learn which DataEdge
 *      belongs to this environment, so guessing "production" is never
 *      acceptable. Mnemonic mode (`initSubgraphState` above) no longer falls
 *      back to the prod default either (#689): it starts unresolved and
 *      resolves on the first write, refusing the write if it can't.
 *
 * Only `signing.kind === "owner-eoa"` is supported (Phase 2's shipping
 * configuration). A `session-key` bundle is parsed and validated fine at
 * the core layer (forward-compatible schema) but this function cannot yet
 * configure a server from one — that lands with the signing-delegation
 * phase (Phase 3). Throws rather than guessing or silently downgrading to
 * `owner-eoa` semantics.
 */
async function initSubgraphStateFromBundle(bundle: DerivedBundleV1): Promise<SubgraphState> {
  if (bundle.signing.kind !== 'owner-eoa') {
    throw new Error(
      `derived-bundle-v1: signing.kind=${JSON.stringify(bundle.signing.kind)} is not supported yet — ` +
        'session-key signing requires the signing-delegation phase (Phase 3). Only ' +
        "'owner-eoa' bundles can configure the MCP server today.",
    );
  }

  const vault = bundleVaultToBuffers(bundle);
  const dims = getEmbeddingDims();
  const lshHasher = new LSHHasher(vault.lshSeed, dims);

  // The account of the signing key, computed. The file's account.smart_account
  // is not used (some Hermes versions wrote the key's own address there).
  const smartAccountAddress = smartAccountAddressOfKey(bundle.signing.private_key);
  const accountNote = fileAddressNote(bundle.account.smart_account, bundle.signing.address, smartAccountAddress);
  if (accountNote) console.error(`TotalReclaw: ${accountNote}`);

  // See the docstring above, point 4 — the load-bearing fix. #689: retried
  // with backoff like mnemonic mode; bundle mode still fails closed below if
  // every attempt fails (it has no other source for the DataEdge).
  // A bundle signs in with its signing key.
  const login = relayLoginOf({
    serverUrl: SERVER_URL,
    smartAccount: smartAccountAddress,
    authKeyHex: Buffer.from(vault.authKey).toString('hex'),
    signingKeyHex: () => bundle.signing.private_key,
    headers: buildRelayHeaders,
  });
  const { chainId, dataEdgeAddress, billingResolved, signInRefusal } = await lookupChainConfig(
    { serverUrl: SERVER_URL, smartAccountAddress, login, chainId: bundle.account.chain_id },
    'bundle-mode, ',
    STARTUP_BILLING_RETRY,
  );

  // FAIL CLOSED (#618 adversarial review — the sibling variant of the S1
  // bug, see the docstring above, point 4). A bundle carries no
  // `data_edge_address` of its own — the ONLY source is this billing call.
  // If the call failed outright and no explicit env override exists, this
  // process has literally no confirmed environment to write to. Proceeding
  // would silently fall through to `getSubgraphConfig`'s
  // DEFAULT_DATA_EDGE_ADDRESS, which is the PRODUCTION contract — exactly
  // the outcome this whole function exists to prevent. Refuse to guess.
  // Extracted to `assertDataEdgeResolvable` (chain-config.ts) so this exact
  // decision is directly unit-tested — see the regression test named for
  // it in mcp/tests/chain-config.test.ts.
  assertDataEdgeResolvable({
    billingResolved,
    signInRefusal,
    envDataEdgeOverride: process.env.TOTALRECLAW_DATA_EDGE_ADDRESS,
    serverUrl: SERVER_URL,
  });

  console.error(
    `TotalReclaw: configured from derived-bundle-v1 — ${JSON.stringify(redactedBundleSummary(bundle))}`,
  );

  // NO registerWithServer() call here — see the docstring above, point 3.

  return {
    mode: 'subgraph',
    credentialKind: 'bundle',
    ownerAddress: bundle.signing.address,
    // `mnemonic` deliberately omitted (not set to `undefined` explicitly) —
    // `SubgraphState.mnemonic` is optional and omission reads back
    // identically to `undefined`. Also keeps the compiled dist/ free of a
    // `mnemonic:` object-key emission for phrase-safety-dist.test.ts's
    // static scanner to flag (it does not special-case an explicit
    // `undefined` value the way its sibling `.recovery_phrase = undefined`
    // allowance does for property-assignment shape).
    ownerPrivateKeyHex: bundle.signing.private_key,
    authKey: vault.authKey,
    login,
    encryptionKey: vault.encryptionKey,
    dedupKey: vault.dedupKey,
    // Bundle mode carries no salt — see the SubgraphState.salt doc comment.
    salt: Buffer.alloc(0),
    lshHasher,
    tagger: new KeyedTagger(vault.encryptionKey, vault.dedupKey, lshHasher),
    serverUrl: SERVER_URL,
    smartAccountAddress,
    ...(accountNote ? { accountNote } : {}),
    chainId,
    dataEdgeAddress,
    // assertDataEdgeResolvable above guarantees billing succeeded or an env override is set.
    chainResolved: true,
  };
}

// ── Subgraph handlers ───────────────────────────────────────────────────────

/**
 * Encrypt an embedding vector for on-chain storage.
 *
 * The pre-encryption payload is canonical f16 when @totalreclaw/core exposes
 * the codec (encodeEmbeddingPayload returns the canonical base64), else the
 * legacy little-endian f32 packing the MCP server has always used (signaled by
 * the LEGACY_F32_MARKER — the f32→f16 rounding stays in core, never here; see
 * embedding-codec.ts, #479 Part B). Either payload is then XChaCha20-Poly1305
 * encrypted; the subgraph stores the ciphertext as a string field.
 */
function encryptEmbedding(embedding: number[], encryptionKey: Buffer): string {
  const payload = encodeEmbeddingPayload(embedding);
  const preEncryption =
    payload === LEGACY_F32_MARKER ? packLegacyF32(embedding) : payload;
  return encrypt(preEncryption, encryptionKey);
}

/** Legacy f32-binary packing (the historical MCP/Python write). */
function packLegacyF32(embedding: number[]): string {
  const buf = Buffer.alloc(embedding.length * 4);
  for (let i = 0; i < embedding.length; i++) {
    buf.writeFloatLE(embedding[i], i * 4);
  }
  return buf.toString('base64');
}

/**
 * Decrypt an encrypted embedding back to a number array.
 *
 * Universal decode (#479 Part B): reads canonical f16, legacy JSON array (TS
 * plugin), and legacy f32 binary (old Python / MCP) — so a mixed-client vault
 * no longer silently degrades foreign-format facts to word-index matching.
 */
function decryptEmbedding(encryptedEmbedding: string, encryptionKey: Buffer): number[] {
  return openVector(encryptedEmbedding, (sealed) => decrypt(sealed, encryptionKey));
}

/** A row this process removed is no proof that a memory is stored. */
function mayBeRemoved(state: SubgraphState, id: string): boolean {
  return recentWrites.mayBeRemoved(state.smartAccountAddress, toPayloadId(state.smartAccountAddress, id));
}

/**
 * Why the automatic path must not replace `targetId` (subgraph/protected-target.ts).
 * The stored fact is read by id only when it is not among the loaded candidates
 * and the new fact is one the user did not say.
 */
async function keptFromAutoReplace(
  state: SubgraphState,
  item: { text: string; autoSource?: string },
  targetId: string,
  loaded: DecryptedCandidate[],
): Promise<string | null> {
  const hit = loaded.find((c) => c.id === targetId);
  let targetText: string | null = hit?.text ?? null;
  let targetSource: string | null = hit?.source ?? null;
  if (!hit && item.autoSource && item.autoSource !== 'user') {
    try {
      const row = await fetchFactForForget(
        state.smartAccountAddress, targetId, state.serverUrl, state.login,
      );
      if (row && row.isActive !== false) {
        const hex = row.encryptedBlob.replace(/^0x/i, '');
        const plain = decrypt(Buffer.from(hex, 'hex').toString('base64'), state.encryptionKey);
        targetText = readClaimFromBlob(plain).text;
        targetSource = blobSource(plain);
      }
    } catch {
      // unknown: the stored fact stays
    }
  }
  return protectedTargetReason({
    newSource: item.autoSource,
    newText: item.text,
    targetText,
    targetSource,
    textAllowed: (t) => piiDecision(t).decision === 'allow',
  });
}

/**
 * Decrypt the subgraph hits for a new fact into dedup candidates (text,
 * embedding, pin state). Undecryptable and digest blobs are skipped.
 */
async function loadDedupCandidates(
  state: SubgraphState,
  allIndices: string[],
  onPartial?: () => void,
): Promise<DecryptedCandidate[]> {
  // A failed search must not skip the comparison with this server's latest writes below.
  const candidates = await searchSubgraph(
    state.smartAccountAddress,
    allIndices,
    STORE_DEDUP_MAX_CANDIDATES,
    state.serverUrl,
    state.login,
    onPartial,
  ).catch((error): Awaited<ReturnType<typeof searchSubgraph>> => {
    if (!(error instanceof RelayReadError)) throw error;
    onPartial?.();
    console.error(`Store-time dedup search failed: ${error.message}`);
    return [];
  });
  const rows = await recentWrites.candidates(state.smartAccountAddress, candidates, {
    payloadId: (id) => toPayloadId(state.smartAccountAddress, id),
    forgotten: forgottenOf(state).list.entries().map((e) => e.id),
    known: (ids) => readKnownIds(
      state.smartAccountAddress, ids, state.serverUrl, state.login,
    ),
    failed: (error) => {
      onPartial?.();
      console.error(`Store-time gate: could not check the latest writes (${shortErrorMessage(error)})`);
    },
  });
  const decryptedCandidates: DecryptedCandidate[] = [];
  // Without the vectors: far cheaper for core to read.
  const forgotten = forgottenOf(state).list.entries().map(({ embedding: _, ...e }) => e);
  for (const c of rows) {
    try {
      const blobHex = c.encryptedBlob.startsWith('0x') ? c.encryptedBlob.slice(2) : c.encryptedBlob;
      const blobBase64 = Buffer.from(blobHex, 'hex').toString('base64');
      const decryptedBlob = decrypt(blobBase64, state.encryptionKey);
      if (isDigestBlob(decryptedBlob)) continue;
      // Search hides a copy of a forgotten fact, so it is no stored memory.
      if (forgotten.length > 0 && copiesForgotten(forgetCore(), decryptedBlob, forgotten)) continue;
      const doc = readClaimFromBlob(decryptedBlob);
      const text = doc.text;
      const candPinned = blobIsPinned(decryptedBlob);

      let candEmbedding: number[] | null = null;
      if (c.encryptedEmbedding) {
        try {
          // Base64 as written: it may well start with "0x".
          candEmbedding = decryptEmbedding(c.encryptedEmbedding, state.encryptionKey);
        } catch { /* skip */ }
      }

      if (candEmbedding && candEmbedding.length !== getEmbeddingDims()) {
        try {
          candEmbedding = await generateEmbedding(text);
        } catch { candEmbedding = null; }
      }

      decryptedCandidates.push({
        id: c.id,
        text,
        source: blobSource(decryptedBlob),
        embedding: candEmbedding,
        importance: doc.importance,
        decayScore: liveDecayScore(), // liveness flag only; importance is doc.importance (#789)
        createdAt: parseInt(c.timestamp) || 0,
        version: 1,
        pinned: candPinned,
      });
    } catch { /* skip undecryptable */ }
  }
  return decryptedCandidates;
}

/**
 * Handle remember in subgraph mode: encrypt, generate indices, submit on-chain.
 */
async function handleRememberSubgraph(
  state: SubgraphState,
  args: unknown,
  opts: { internalAuto?: boolean; onWriteFailure?: (failure: WriteFailure) => void } = {},
): Promise<{ content: Array<{ type: string; text: string }> }> {
  // A yes for sensitive data is taken while this call uses it. What stays in
  // this map when the call ends was not sent: its yes is put back.
  const putBacks = new Map<object, () => void>();
  try {
    return await rememberSubgraph(state, acceptTextAsFact(args), opts, putBacks);
  } finally {
    for (const putBack of putBacks.values()) putBack();
  }
}

async function rememberSubgraph(
  state: SubgraphState,
  args: unknown,
  opts: { internalAuto?: boolean; onWriteFailure?: (failure: WriteFailure) => void },
  putBacks: Map<object, () => void>,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const input = args as Record<string, unknown>;
  // The trajectory poller (OpenClaw trajectory files, not the host) calls this
  // handler with an extraction batch: auto mode (core plan -> judge with the
  // server's own LLM -> resolve), never the explicit host contract.
  const internalAuto = opts.internalAuto === true;
  const judgeComplete = internalAuto ? resolveJudgeComplete() : null;
  const judgeBudget = newJudgeBudget();

  // Support both single fact and batch mode (single only for subgraph for now)
  const inputError = rememberInputError(input);
  if (inputError) {
    return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: inputError }) }] };
  }
  const factText = (input?.fact as string) || '';
  const factsArray = input?.facts as Array<{
    text: string;
    importance?: number;
    type?: string;
    scope?: string;
    reasoning?: string;
    force?: unknown;
    replaces?: unknown;
    /** Set by the automatic path only. */
    source?: unknown;
  }> | undefined;

  // Phase 2.2.6 + v1: accept both legacy 8-type and v1 6-type inputs. The
  // managed-service path always writes v1 inner blobs (protobuf wrapper v4).
  // The legacy `MemoryType` is still tracked for backward compat with any
  // downstream reader that consults the v0 short-key value.
  const textsToStore: Array<{
    text: string;
    importance: number;
    type: MemoryType;         // v0 short-key (for legacy fallback)
    typeV1: MemoryTypeV1;     // v1 canonical type
    scope: MemoryScope;
    reasoning?: string;
    /** Keep both facts on a near duplicate (explicit path only). */
    force: boolean;
    /** Id of the stored fact this one replaces (explicit path only). */
    replaces?: string;
    /** Place in the `facts` array of the call. */
    position: number;
    /** The extractor's source (automatic path only): guards what it may replace. */
    autoSource?: string;
  }> = [];

  const resolveType = (raw: unknown): MemoryType =>
    isValidMemoryType(raw) ? raw : 'fact';

  if (factsArray && Array.isArray(factsArray) && factsArray.length > 0) {
    for (const [position, f] of factsArray.entries()) {
      if (f.text && typeof f.text === 'string' && f.text.trim().length > 0) {
        textsToStore.push({
          position,
          text: wellFormed(f.text.trim()),
          importance: f.importance ?? 5,
          type: resolveType(f.type),
          typeV1: normalizeTypeToV1(f.type),
          scope: normalizeScope(f.scope),
          reasoning: typeof f.reasoning === 'string' && f.reasoning.trim().length > 0
            ? wellFormed(f.reasoning.trim())
            : undefined,
          force: normalizeForce(f.force),
          replaces: normalizeReplaces(f.replaces),
          ...(internalAuto && typeof f.source === 'string' ? { autoSource: f.source } : {}),
        });
      }
    }
  } else if (factText && typeof factText === 'string' && factText.trim().length > 0) {
    const singleMetadata = input?.metadata as {
      type?: unknown;
      scope?: unknown;
      reasoning?: unknown;
    } | undefined;
    const topLevelScope = typeof (input as Record<string, unknown>)?.scope === 'string'
      ? (input as Record<string, unknown>).scope
      : undefined;
    const topLevelReasoning = typeof (input as Record<string, unknown>)?.reasoning === 'string'
      ? (input as Record<string, unknown>).reasoning as string
      : undefined;
    const resolvedScope = normalizeScope(topLevelScope ?? singleMetadata?.scope);
    const resolvedReasoning =
      topLevelReasoning ?? (typeof singleMetadata?.reasoning === 'string' ? singleMetadata.reasoning : undefined);
    textsToStore.push({
      position: 0,
      text: wellFormed(factText.trim()),
      importance: (input?.importance as number) ?? 5,
      type: resolveType(singleMetadata?.type),
      typeV1: normalizeTypeToV1(singleMetadata?.type),
      scope: resolvedScope,
      reasoning: resolvedReasoning && resolvedReasoning.trim().length > 0
        ? wellFormed(resolvedReasoning.trim())
        : undefined,
      force: normalizeForce(input?.force),
      replaces: normalizeReplaces(input?.replaces),
    });
  }

  // An exact repeat is one fact: two copies would ask for a yes without end.
  const seen = new Set<string>();
  for (let i = 0; i < textsToStore.length; i++) {
    const key = JSON.stringify({ ...textsToStore[i], position: 0 });
    if (seen.has(key)) textsToStore.splice(i--, 1);
    else seen.add(key);
  }

  if (textsToStore.length === 0) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          error: 'Invalid input: provide either a "fact" string or a "facts" array',
        }),
      }],
    };
  }

  // PRD-04 DEP-4 block-and-tell. Runs before anything else touches the text,
  // so a blocked value never reaches a log line below. The automatic path
  // (trajectory poller) drops non-`allow` facts before it calls this handler,
  // so everything arriving here is an explicit tool call.
  const allowSensitive = parseAllowSensitive(input?.allow_sensitive);
  const confirmToken = input?.confirm_token;
  const blockedResults: Array<{ index: number; result: Record<string, unknown> }> = [];
  const screenedItems: typeof textsToStore = [];
  // #934: what this process forgot must not come back. The explicit path asks
  // first (before the screen, so that two confirmations cannot loop); the
  // poller path is checked in the loop below.
  const forgetState = new Map<(typeof textsToStore)[number], { exemptIds: Set<string>; releaseIds: string[] }>();
  const embeddings = new Map<(typeof textsToStore)[number], number[]>();
  for (const [itemIndex, item] of textsToStore.entries()) {
    if (!internalAuto) {
      let gateEmbedding: number[] | null = null;
      if (forgottenOf(state).list.size > 0) {
        try {
          gateEmbedding = await generateEmbedding(item.text);
          embeddings.set(item, gateEmbedding);
        } catch { /* the word rules still apply */ }
      }
      const verdict = forgottenOf(state).gate.check(item.text, gateEmbedding, confirmToken, item.reasoning);
      if (verdict.kind === 'stop') {
        blockedResults.push({ index: itemIndex, result: { success: false, fact_id: '', action: 'skipped', ...verdict.result } });
        continue;
      }
      forgetState.set(item, verdict);
    }
    const screened = screenExplicit(item, allowSensitive, confirmToken, confirmations, true);
    if (screened.putBack) putBacks.set(item, screened.putBack);
    if (screened.notice) {
      blockedResults.push({ index: itemIndex, result: { success: false, fact_id: '', action: 'skipped', ...screened.notice } });
    } else {
      screenedItems.push(item);
    }
  }
  if (screenedItems.length === 0) {
    // Single fact: the notice itself, same shape as Hermes. Batch: per-fact notices.
    if (!factsArray && blockedResults.length === 1) {
      const { success: _s, fact_id: matchedId, action: _a, ...notice } = blockedResults[0].result;
      return { content: [{ type: 'text', text: JSON.stringify({ ...notice, ...(matchedId ? { fact_id: matchedId } : {}) }) }] };
    }
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: false,
          complete: false,
          results: blockedResults.map((b) => b.result),
          total: textsToStore.length,
          created: 0,
          skipped: textsToStore.length,
          dedup_skipped: 0,
          dedup_superseded: 0,
          possible_duplicates: 0,
          replaced: 0,
          mode: 'subgraph',
        }),
      }],
    };
  }

  const results: Array<{ success: boolean; fact_id: string; tx_hash?: string; action?: string; error?: string; status?: FactResult['status']; index?: number }> = [];
  // The place of a result in the call, so that `results` keeps the call's order.
  const positions = new Map<object, number>();
  // #689: why the batch was not sent (e.g. DataEdge unresolved), returned to the caller, not just logged.
  let batchError: string | undefined;
  let batchFields: { message?: string; upgrade_url?: string } = {};
  let dedupSkipped = 0;
  let dedupSuperseded = 0;

  // Collect protobuf payloads for batch submission (tombstones + facts)
  const pendingPayloads: Buffer[] = [];
  const pendingRecords: FactPayload[] = [];
  const pendingFactMeta: Array<{ factId: string; action: string; replacedFactId?: string }> = [];
  let possibleDuplicates = 0;
  const replacedIds = new Set<string>();
  // One group per new fact: its payloads and the tombstones queued with it,
  // so that the check before submit can take a fact out whole (#934).
  type RememberGroup = FactGroup & {
    item: (typeof textsToStore)[number];
    replaceId?: string;
    pinned?: boolean;
    superseded: boolean;
  };
  const factGroups: RememberGroup[] = [];
  // Ids with a tombstone already queued in this call, so contradiction
  // resolution, dedup and `replaces` never queue the same id twice.
  const queuedTombstones = new Map<string, number>();
  // The ids the fact being prepared wants gone, also those already queued.
  let wantedTombstones: string[] = [];
  /** Where the tombstones of this fact are that another fact queued before `start`. */
  const sharedTombstones = (start: number): number[] =>
    wantedTombstones.map((id) => queuedTombstones.get(id) as number).filter((i) => i < start);
  /** True when a tombstone was queued; false when this call already queued one for `id`. */
  const queueTombstone = (id: string, source: string): boolean => {
    wantedTombstones.push(id);
    if (queuedTombstones.has(id)) return false;
    queuedTombstones.set(id, pendingPayloads.length);
    const tombstonePayload: FactPayload = {
      id,
      timestamp: new Date().toISOString(),
      owner: state.smartAccountAddress,
      encryptedBlob: TOMBSTONE_BLOB_HEX,
      blindIndices: [],
      decayScore: 0,
      source,
      contentFp: '',
      agentId: 'mcp-server',
    };
    pendingPayloads.push(encodeRecordKeyed(tombstonePayload));
    pendingRecords.push(tombstonePayload);
    return true;
  };
  /** Facts stored without a full duplicate check, because a read failed. */
  const uncheckedIds = new Set<string>();
  const explicitDepsFor = (queryIndices: string[], onPartial: () => void): ExplicitItemDeps => ({
    loadCandidates: () => loadDedupCandidates(state, queryIndices, onPartial),
    lookupFact: createForgetLookup({
      owner: state.smartAccountAddress,
      cache: recentWrites,
      fetchForForget: (id) => fetchFactForForget(
        state.smartAccountAddress,
        id,
        state.serverUrl,
        state.login,
      ),
    }),
    decryptBlob: (hex) => decrypt(Buffer.from(hex, 'hex').toString('base64'), state.encryptionKey),
    logError: logWriteError,
    log: (line) => console.error(line),
  });

  for (const item of screenedItems) {
    wantedTombstones = [];
    const before = { results: results.length, payloads: pendingPayloads.length };
    try {
      // 1. Embedding
      const embedding = embeddings.get(item) ?? await generateEmbedding(item.text);

      // #934: an automatic write that would bring a forgotten fact back is
      // dropped; a forgotten reason is left out and the fact is kept.
      if (internalAuto && checkWrite(forgetCore(), item.text, embedding, forgottenOf(state).list.entries())) {
        results.push({ success: false, fact_id: '', action: 'skipped_forgotten' } as typeof results[number]);
        continue;
      }
      if (internalAuto && item.reasoning && checkWrite(forgetCore(), item.reasoning, null, forgottenOf(state).list.entries())) {
        item.reasoning = undefined;
      }

      // 3. The stored tags, and the trapdoors of the write-gate candidate query
      const allIndices = state.tagger.factTags(item.text, embedding);
      const gateQueryIndices = state.tagger.queryTrapdoors(item.text, embedding);

      // Explicit remember (single fact or host batch): validate `replaces`,
      // then core decideWrite. A close match writes nothing and returns the
      // existing fact; the host decides (replaces / force / nothing). Never a
      // silent replace.
      let replaceId: string | undefined;
      let pinnedReplace = false;
      let unchecked = false;
      if (!internalAuto) {
        // `replaces` as a payload id, from either form (DataEdge V1 and V2).
        // Another account's id is refused before anything is read or written.
        let itemReplaces = item.replaces;
        if (itemReplaces) {
          const own = ownPayloadIdOrRefusal(state.smartAccountAddress, itemReplaces);
          if (own.error) {
            results.push({
              success: false,
              fact_id: '',
              action: 'skipped',
              replaces: itemReplaces,
              error: own.error,
            } as unknown as typeof results[number]);
            continue;
          }
          itemReplaces = own.id;
        }
        if (!STORE_DEDUP_ENABLED && itemReplaces) {
          results.push(replacesNotFoundResult(itemReplaces, 'missing') as unknown as typeof results[number]);
          continue;
        }
        const outcome: ExplicitItemOutcome = STORE_DEDUP_ENABLED
          ? await gateExplicitItem(
              explicitDepsFor(gateQueryIndices, () => { unchecked = true; }),
              {
                text: item.text,
                embedding,
                force: item.force,
                replaces: itemReplaces,
              },
              input?.confirm_token,
              getStoreDedupThreshold(),
            )
          : { kind: 'proceed' };
        if (outcome.kind === 'stop') {
          results.push(outcome.result as unknown as typeof results[number]);
          if (outcome.result.action === 'already_stored') {
            releaseStored(state, item, forgetState.get(item)?.releaseIds);
            dedupSkipped++;
          }
          else if (outcome.result.action === 'possible_duplicate') possibleDuplicates++;
          continue;
        }
        replaceId = outcome.replaceId;
        pinnedReplace = !!outcome.pinned;
        unchecked = unchecked || !!outcome.unchecked;
      }

      // Poller path (auto mode): core plan -> judge with the server's own LLM
      // -> resolve. The rules decide with no LLM, the kill switch off, or no
      // answer. A supersede tombstones the matched unpinned fact after the new
      // fact is queued (below).
      let supersedeId: string | undefined;
      let dedupCandidates: DecryptedCandidate[] = [];
      if (internalAuto && STORE_DEDUP_ENABLED) {
        const outcome = await decideAutoItem(
          {
            core: require('@totalreclaw/core') as unknown as AutoCore,
            loadCandidates: async () => (dedupCandidates = await loadDedupCandidates(state, gateQueryIndices)),
            complete: judgeComplete,
            budget: judgeBudget,
            log: (line) => console.error(line),
          },
          { text: item.text, embedding, source: item.autoSource },
          getStoreDedupThreshold(),
        );
        if (outcome.kind === 'skip') {
          results.push({
            success: true,
            fact_id: '',
            action: 'skipped_dedup',
            ...(outcome.pinned ? { pinned: true } : {}),
          } as typeof results[number]);
          dedupSkipped++;
          continue;
        }
        supersedeId = outcome.supersedeId;
      }

      // 4. Build the blob.
      //
      // Memory Taxonomy v1 (MCP server v3.0.0+): the managed-service write
      // path unconditionally emits v1 inner blobs. Outer protobuf wrapper is
      // v4 so readers know the inner payload is v1 JSON (see
      // protobuf-v4-design.md). The v0 `{t,c,i,...}` canonical and raw-text
      // legacy blobs are no longer produced — `TOTALRECLAW_CLAIM_FORMAT`
      // was removed in v1.
      //
      // `source`: `user` for the host's call, with `fact` or with `facts[]`;
      // `user-inferred` for what the server's own extraction stores.
      const source = internalAuto ? 'user-inferred' : 'user';
      const buildBlob = (reasoning: string | undefined) => buildV1ClaimBlob({
        text: item.text,
        type: item.typeV1,
        source,
        scope: item.scope,
        reasoning,
        importance: item.importance,
        pinStatus: pinnedReplace ? 'pinned' : undefined,
      });
      const blobPlaintext = buildBlob(item.reasoning);

      // Build the fact id up-front so contradiction detection can reference it.
      const factId = crypto.randomUUID();
      if (unchecked) uncheckedIds.add(factId);

      // Phase 2 Slice 2d: contradiction detection + auto-resolution.
      //
      // Mirrors the plugin's pattern at `skill/plugin/index.ts:1661-1754`. Runs
      // only when the new claim has entities (the core contradiction primitive
      // is entity-anchored), and only emits decisions when Rust core's
      // `resolve_with_candidates` identifies a contradiction in the
      // [threshold_lower, threshold_upper) similarity band.
      //
      // Pin respect is handled inside the Rust core via
      // `respect_pin_in_resolution` — when an existing claim's status is
      // pinned, the action emitted is `skip_new` with reason `existing_pinned`
      // and the new write is dropped.
      //
      // Returns one decision per candidate contradicting claim:
      //   - supersede_existing → queue a tombstone + proceed with the new write
      //   - skip_new → do not write the new fact; record the skip reason
      //   - empty list → no contradiction, proceed unchanged
      //
      // Never throws: on any error (subgraph, decrypt, WASM), returns [] and
      // falls back to pre-Phase-2 behaviour.
      let contradictionSkipNew = false;
      // Queued only with the new fact: a later decision may still skip it, and
      // a tombstone without its replacement removes a memory.
      const contradicted: Array<Extract<ResolutionDecision, { action: 'supersede_existing' }>> = [];
      // The fact's group starts here: its tombstones go or stay with it.
      const groupStart = pendingPayloads.length;
      try {
        const newClaimObj = JSON.parse(blobPlaintext) as Record<string, unknown>;
        const decisions: ResolutionDecision[] = await detectAndResolveContradictions({
          newClaim: newClaimObj,
          newClaimId: factId,
          newEmbedding: embedding,
          subgraphOwner: state.smartAccountAddress,
          auth: state.login,
          encryptionKey: state.encryptionKey,
          deps: {
            entityTag: (name) => state.tagger.entityTag(name),
            searchSubgraph: (owner, trapdoors, maxCandidates, auth) =>
              searchSubgraph(owner, trapdoors, maxCandidates, state.serverUrl, auth).then((rows) =>
                rows.filter((r) => !mayBeRemoved(state, r.id)).map((r) => ({
                  id: r.id,
                  encryptedBlob: r.encryptedBlob,
                  encryptedEmbedding: r.encryptedEmbedding ?? null,
                  timestamp: r.timestamp,
                  isActive: r.isActive,
                })),
              ),
            decryptFromHex: (hex, key) => {
              const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
              const base64 = Buffer.from(clean, 'hex').toString('base64');
              return decrypt(base64, key);
            },
          },
          logger: {
            info: (m) => console.error(m),
            warn: (m) => console.error(m),
          },
        });

        for (const decision of decisions) {
          if (decision.action === 'supersede_existing') {
            contradicted.push(decision);
          } else if (decision.action === 'skip_new') {
            if (decision.reason === 'existing_pinned') {
              console.error(
                `Auto-resolve: skipped new write — existing claim ${decision.existingFactId.slice(0, 10)}… is pinned ` +
                  `(sim=${decision.similarity.toFixed(3)})`,
              );
            } else {
              console.error(
                `Auto-resolve: skipped new write — existing ${decision.existingFactId.slice(0, 10)}… wins ` +
                  `(sim=${decision.similarity.toFixed(3)})`,
              );
            }
            contradictionSkipNew = true;
          }
        }
      } catch (crErr) {
        // detectAndResolveContradictions is supposed to never throw — if it
        // does, we log and continue with pre-Phase-2 behaviour.
        const name = crErr instanceof Error ? crErr.name : typeof crErr;
        console.error(`Contradiction detection failed (proceeding with store): ${name}`);
      }

      // The automatic path keeps what the user said here too.
      if (internalAuto) {
        for (const decision of [...contradicted]) {
          const reason = await keptFromAutoReplace(state, item, decision.existingFactId, dedupCandidates);
          if (!reason) continue;
          console.error(`Auto-resolve: ${decision.existingFactId.slice(0, 10)}… not replaced (reason=${reason})`);
          contradicted.splice(contradicted.indexOf(decision), 1);
        }
      }

      if (contradictionSkipNew) {
        results.push({ success: true, fact_id: factId, action: 'skipped_contradiction' });
        continue;
      }

      const encryptedBlob = encrypt(blobPlaintext, state.encryptionKey);

      // 5. Generate content fingerprint for dedup (over plaintext text, not blob)
      const contentFp = state.tagger.contentFp(item.text);

      // 6. Encrypt the embedding for on-chain storage
      const encryptedEmb = encryptEmbedding(embedding, state.encryptionKey);

      // 7. Build fact payload
      const factPayload: FactPayload = {
        id: factId,
        timestamp: new Date().toISOString(),
        owner: state.smartAccountAddress,
        encryptedBlob: Buffer.from(encryptedBlob, 'base64').toString('hex'),
        blindIndices: allIndices,
        decayScore: liveDecayScore(), // constant 1.0, no importance (#789)
        source: 'mcp_remember',
        contentFp,
        agentId: 'mcp-server',
        encryptedEmbedding: encryptedEmb,
      };

      // 8. Encode as protobuf and queue for batch submission
      const protobuf = encodeRecordKeyed(factPayload);
      const factIndex = pendingPayloads.length;
      pendingPayloads.push(protobuf);
      pendingRecords.push(factPayload);
      for (const decision of contradicted) {
        queueTombstone(decision.existingFactId, 'mcp_contradiction');
        console.error(
          `Auto-resolve: queued supersede for ${decision.existingFactId.slice(0, 10)}… ` +
            `(sim=${decision.similarity.toFixed(3)})`,
        );
      }
      // `replaces`: tombstone the old fact in the same UserOp, after the new
      // fact is queued. Not a user forget, so nothing else is recorded.
      if (replaceId) {
        queueTombstone(replaceId, 'mcp_replace');
        replacedIds.add(replaceId);
      }
      // Judge supersede (poller path): same UserOp, after the new fact.
      let supersededNow = false;
      if (supersedeId && queueTombstone(supersedeId, 'mcp_judge')) {
        // Not counted when contradiction resolution already tombstoned the same id in this call.
        supersededNow = true;
        dedupSuperseded++;
      }
      factGroups.push({
        item,
        text: item.text,
        embedding,
        reasoning: item.reasoning,
        exemptIds: forgetState.get(item)?.exemptIds,
        releaseIds: forgetState.get(item)?.releaseIds,
        // An automatic write can be rebuilt without a reason forgotten meanwhile.
        ...(internalAuto
          ? {
              dropReason: () => {
                const rebuilt: FactPayload = {
                  ...factPayload,
                  encryptedBlob: Buffer.from(encrypt(buildBlob(undefined), state.encryptionKey), 'base64').toString('hex'),
                };
                pendingPayloads[factIndex] = encodeRecordKeyed(rebuilt);
                pendingRecords[factIndex] = rebuilt;
              },
            }
          : {}),
        start: groupStart,
        end: pendingPayloads.length,
        needs: sharedTombstones(groupStart),
        factId,
        replaceId,
        pinned: pinnedReplace,
        superseded: supersededNow,
      });
      pendingFactMeta.push({
        factId,
        action: replaceId ? 'replaced' : supersededNow ? 'superseded' : 'created',
        ...(replaceId ? { replacedFactId: replaceId } : {}),
      });
    } catch (error) {
      const message = shortErrorMessage(error);
      // Nothing of this fact goes out, also no tombstone it had queued.
      pendingPayloads.length = before.payloads;
      pendingRecords.length = before.payloads;
      for (const [id, at] of queuedTombstones) if (at >= before.payloads) queuedTombstones.delete(id);
      results.push({
        success: false,
        fact_id: '',
        tx_hash: undefined,
        status: 'not_stored',
        index: item.position,
        error: `Could not prepare this fact (${message}). Not stored; send it again.`,
      });
      console.error(`Failed to prepare fact for on-chain storage: ${message}`);
    } finally {
      for (const r of results.slice(before.results)) positions.set(r, item.position);
    }
  }

  if (internalAuto && (judgeBudget.judged > 0 || judgeBudget.fallback > 0)) {
    console.error(
      `same-fact judge: judged=${judgeBudget.judged} superseded=${judgeBudget.superseded} fallback=${judgeBudget.fallback}`,
    );
  }

  // #934: every writer checks again right before it submits (a forget may
  // have run since). A dropped fact takes its tombstones with it, so the
  // memory it would have replaced stays.
  const drop = (g: RememberGroup): void => {
    pendingFactMeta.splice(pendingFactMeta.findIndex((m) => m.factId === g.factId), 1);
    // Not while another fact of this call still replaces it.
    if (g.replaceId && !pendingFactMeta.some((m) => m.replacedFactId === g.replaceId)) {
      replacedIds.delete(g.replaceId);
    }
    if (g.superseded) dedupSuperseded--;
    const result = { success: false, fact_id: '', action: 'skipped_forgotten' };
    positions.set(result, g.item.position);
    results.push(result);
  };

  // Submit all payloads (tombstones + facts), in as many UserOps as their size
  // needs (the bundler refuses one over 120,000 bytes of calldata).
  const metaOf = (g: RememberGroup) => pendingFactMeta.find((m) => m.factId === g.factId)!;
  /** Where the fact stood in the call, so that the host can send it again. */
  const inputIndex = (g: RememberGroup) => g.item.position;
  const notWritten = (g: RememberGroup): void => {
    if (g.superseded) dedupSuperseded--;
  };
  try {
    // Checked again before each send: a forget may run while it is prepared.
    const out = await sendFactGroups({
      core: forgetCore(),
      list: forgottenOf(state).list,
      groups: factGroups,
      payloadCount: pendingPayloads.length,
      size: (i) => pendingPayloads[i].length,
      tooLarge: (g) => {
        pendingFactMeta.splice(pendingFactMeta.indexOf(metaOf(g)), 1);
        notWritten(g);
        const result = { success: false, fact_id: '', action: 'skipped', index: inputIndex(g), error: FACT_TOO_LARGE };
        positions.set(result, g.item.position);
        results.push(result);
      },
      isBlocked: (id) => recentWrites.isBlocked(state.smartAccountAddress, id),
      dropped: drop,
      stored: (g) => {
        forgottenOf(state).gate.stored(g.item.text, g.item.reasoning);
        putBacks.delete(g.item);
      },
      send: (keep, blocked) =>
        sendTracked(
          state,
          pendingRecords.filter((_p, i) => keep(i)),
          pendingPayloads.filter((_p, i) => keep(i)),
          { blocked },
        ),
    });
    if (out) {
      // Sent without a clear answer: it may be stored, so a kept yes is used up.
      for (const g of out.unknown) putBacks.delete(g.item);
      // The whole call refused for the quota: the same answer as for one operation.
      if (out.batches.length === 0) rethrowIfQuota(out.error);
      const report = reportBatches({ out, meta: metaOf, index: inputIndex, notWritten });
      if (report.failed || out.removalsFailed) {
        if (out.error !== undefined) logWriteError('Batch submission failed', out.error);
        else console.error('Batch submission failed: the operation reverted on-chain');
        opts.onWriteFailure?.(writeFailure(out.error));
      }
      if (!report.failed && out.removalsFailed) {
        batchError = removalFailure(out.error, () => quotaExceededMessage(billingCache));
      }
      if (report.failed) {
        const failure = batchFailure(
          out.error,
          { results: report.results, failed: report.failed },
          () => quotaExceededMessage(billingCache),
        );
        batchError = failure.error;
        batchFields = failure;
      }
      for (const b of out.batches) {
        console.error(`Batch submitted ${b.sent.length} facts in 1 UserOp (tx=${b.result.txHash.slice(0, 10)}...)`);
      }
      // A fact that took a pinned one's place is pinned: the answer says so.
      const pinned = new Set(factGroups.filter((g) => g.pinned).map((g) => g.factId));
      results.push(...(report.results.map((r) => (r.success && pinned.has(r.fact_id) ? { ...r, pinned: true } : r)) as typeof results));
    }
  } catch (error) {
    rethrowIfQuota(error);
    const message = shortErrorMessage(error);
    batchError = message;
    opts.onWriteFailure?.(writeFailure(error));
    const status = submitOutcome(error) === 'refused' ? 'not_stored' : 'unconfirmed';
    if (status === 'unconfirmed') {
      for (const g of factGroups) putBacks.delete(g.item);
    }
    for (const meta of pendingFactMeta) {
      const index = factGroups.find((g) => g.factId === meta.factId)?.item.position;
      results.push({ success: false, fact_id: meta.factId, tx_hash: undefined, status, index, error: message });
    }
    logWriteError('Batch submission failed', error);
  }

  const created = results.filter(r => r.success && r.action !== 'skipped_dedup' && !isGateStopAction(r.action)).length;
  // Only what a stored fact replaced counts as replaced.
  const written = new Set(results.filter((r) => r.success).map((r) => r.fact_id));
  for (const id of replacedIds) {
    if (!factGroups.some((g) => g.replaceId === id && written.has(g.factId))) replacedIds.delete(id);
  }
  const byFactId = new Map(factGroups.map((g) => [g.factId, g.item.position]));
  const place = (r: (typeof results)[number]) => positions.get(r) ?? byFactId.get(r.fact_id) ?? 0;
  results.sort((a, b) => place(a) - place(b));
  const answers = mergeBlockedResults(results, blockedResults);
  const notChecked = results.some((r) => r.success && uncheckedIds.has(r.fact_id));
  // The automatic capture answers nobody: one line, without text (#1075).
  const leftOut = internalAuto ? results.filter((r) => r.action === 'skipped_forgotten').length : 0;
  if (leftOut > 0) console.error(`[forget] left out ${leftOut} captured memories that state forgotten ones`);

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        success: created > 0,
        // `success` says that something was stored, not that everything was.
        ...(answers.every((r) => r.success) ? {} : { complete: false }),
        results: answers,
        total: textsToStore.length,
        created,
        skipped: textsToStore.length - created,
        dedup_skipped: dedupSkipped,
        dedup_superseded: dedupSuperseded,
        possible_duplicates: possibleDuplicates,
        replaced: replacedIds.size,
        mode: 'subgraph',
        ...(notChecked
          ? {
              duplicate_check: 'not_done',
              note: 'Stored, but the existing memories could not be read, so it was not checked for duplicates.',
            }
          : {}),
        ...(batchError ? { ...batchFields, error: batchError } : {}),
      }),
    }],
  };
}

/** What preparing a debrief summary needs. */
function summaryDepsFor(state: SubgraphState): SummaryDeps {
  return {
    core: forgetCore(),
    list: forgottenOf(state).list,
    owner: state.smartAccountAddress,
    embed: (text) => generateEmbedding(text),
    tags: (text, embedding) => state.tagger.factTags(text, embedding),
    fingerprint: (text) => state.tagger.contentFp(text),
    encryptBlob: (plaintext) => Buffer.from(encrypt(plaintext, state.encryptionKey), 'base64').toString('hex'),
    encryptEmbedding: (embedding) => encryptEmbedding(embedding, state.encryptionKey),
    newId: () => crypto.randomUUID(),
    decayScore: liveDecayScore(), // constant 1.0, no importance (#789)
  };
}

/**
 * Handle debrief in subgraph mode: validate, encrypt, submit on-chain.
 *
 * Follows the same pipeline as handleRememberSubgraph but simpler:
 * no dedup (debrief items are high-level summaries), source 'mcp_debrief'.
 */
async function handleDebriefSubgraph(
  state: SubgraphState,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const input = args as Record<string, unknown>;
  const allowSensitive = parseAllowSensitive(input?.allow_sensitive);

  // ── Crystal path (am-1, preferred) ──────────────────────────────────────
  const cut = (value: string, length: number): string => wellFormed(value.slice(0, length));
  if (input?.crystal !== undefined) {
    const raw = input.crystal as Record<string, unknown>;
    // Cut only after the sensitive-data check: a cut can hide part of a value.
    const narrative = typeof raw?.narrative === 'string' ? wellFormed(raw.narrative.trim()) : '';
    if (narrative.length < 10) {
      return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'crystal.narrative (10+ chars) is required' }) }] };
    }

    const strList = (key: string): string[] => {
      const v = (raw as Record<string, unknown>)[key];
      if (!Array.isArray(v)) return [];
      return v.map((x) => wellFormed(String(x).trim())).filter((x) => x.length > 0).slice(0, 10);
    };
    let importance = typeof raw?.importance === 'number' ? raw.importance : 8;
    importance = Math.max(1, Math.min(10, Math.round(importance)));

    const crystalMetadata: Record<string, unknown> = {
      subtype: 'session_crystal',
      key_outcomes: strList('key_outcomes'),
      open_threads: strList('open_threads'),
      lessons: strList('lessons'),
    };
    const filesAffected = strList('files_affected');
    if (filesAffected.length > 0) crystalMetadata.files_affected = filesAffected;
    if (typeof raw?.session_id === 'string' && raw.session_id) crystalMetadata.session_id = wellFormed(raw.session_id);

    // Asked before the summary is embedded or cleaned: a blocked text stops here.
    const screened = screenDebrief(narrative, crystalMetadata, allowSensitive, input.confirm_token);
    if (screened.notice) {
      return { content: [{ type: 'text', text: JSON.stringify({ success: false, ...screened.notice }) }] };
    }
    if (screened.failed) {
      const error = 'The sensitive-data check could not run on the list entries, so the summary was not stored.';
      return { content: [{ type: 'text', text: JSON.stringify({ success: false, stored: 0, error }) }] };
    }

    const forgottenReply = () => ({
      content: [{ type: 'text', text: JSON.stringify({ success: true, stored: 0, skipped_forgotten: 1, crystal: true }) }],
    });
    let sending: string | undefined; // the id of a summary that may have left
    try {
      // #934: a new summary loses the sentences about what was forgotten.
      const prepared = await prepareSummary(
        summaryDepsFor(state),
        buildV1ClaimBlob({
          text: cut(narrative, 512),
          type: 'summary',
          source: 'derived',
          importance,
          metadata: Object.fromEntries(Object.entries(screened.metadata).map(([key, value]) => [
            key,
            Array.isArray(value) ? value.map((v) => cut(String(v), 512))
              : key === 'session_id' ? cut(String(value), 256) : value,
          ])),
        }),
      );
      if (!prepared) return forgottenReply();
      const { payload: factPayload, text, embedding, blob } = prepared;
      const factId = factPayload.id;
      const forgotten = () =>
        mustDrop(forgetCore(), { text, embedding, summaryBlob: blob }, forgottenOf(state).list.entries());

      if (forgotten()) return forgottenReply();
      sending = factId;
      const batchResult = await sendTracked(state, [factPayload], undefined, { blocked: forgotten });
      console.error(`Crystal debrief stored (tx=${batchResult.txHash.slice(0, 10)}...)`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: batchResult.success, ...(batchResult.success ? {} : { error: WRITE_NOT_ACCEPTED }), stored: batchResult.success ? 1 : 0, fact_id: factId, tx_hash: batchResult.txHash, crystal: true, ...(screened.removed ? { removed_sensitive: screened.removed, removed_categories: screened.categories } : {}) }) }],
      };
    } catch (error) {
      // Stopped right before the send: it was forgotten meanwhile.
      if (error instanceof MemoryBeingForgottenError) return forgottenReply();
      rethrowIfQuota(error);
      const message = shortErrorMessage(error);
      logWriteError('Crystal debrief failed', error);
      if (sending && submitOutcome(error) === 'unknown') {
        return { content: [{ type: 'text', text: JSON.stringify({ success: false, status: 'unconfirmed', stored: 0, fact_id: sending, error: UNCONFIRMED_TEXT }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: message }) }] };
    }
  }

  // ── Legacy facts array path (backward compat) ────────────────────────────
  const factsInput = input?.facts;
  if (!Array.isArray(factsInput) || factsInput.length === 0) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ success: false, error: 'Provide either "crystal" (preferred) or "facts" array' }),
      }],
    };
  }

  const validated = parseDebriefResponse(JSON.stringify(factsInput));
  if (validated.length === 0) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ success: true, stored: 0, message: 'No valid debrief items to store (filtered by validation)' }) }],
    };
  }

  const pendingPayloads: Buffer[] = [];
  const pendingRecords: FactPayload[] = [];
  const pendingFactMeta: Array<{ factId: string; text: string; embedding: number[]; blob: string }> = [];
  // #934: items left out because they are about something this process forgot.
  let skippedForgotten = 0;

  const results: Array<{ success: boolean; fact_id: string; index?: number; tx_hash?: string; error?: string; status?: 'unconfirmed' }> = [];
  let batchError: string | undefined;

  for (const item of validated) {
    const blocked = blockedDebriefItem(item.text, factsInput, allowSensitive, input.confirm_token);
    if (blocked) {
      results.push(blocked);
      continue;
    }
    try {
      const prepared = await prepareSummary(
        summaryDepsFor(state),
        buildV1ClaimBlob({
          text: item.text,
          type: 'summary',
          source: 'derived',
          importance: item.importance,
        }),
      );
      if (!prepared) {
        skippedForgotten++;
        continue;
      }
      const { payload, text, embedding, blob } = prepared;
      pendingPayloads.push(encodeRecordKeyed(payload));
      pendingRecords.push(payload);
      pendingFactMeta.push({ factId: payload.id, text, embedding, blob });
    } catch (error) {
      console.error(`Failed to prepare debrief item (${error instanceof Error ? error.name : 'error'})`);
      // The place of the item in `facts`, as for a sensitive one. No error text:
      // it can quote the item.
      const index = factsInput.findIndex((s) => String((s as { text?: unknown } | null)?.text).startsWith(item.text));
      results.push({ success: false, fact_id: '', index, error: 'This item could not be prepared and was not stored.' });
    }
  }

  const items = pendingFactMeta.map((meta, i) => ({ meta, payload: pendingPayloads[i], record: pendingRecords[i] }));
  const unsent = new Set(items);
  let sending = false;
  try {
    // Checked right before each send: a forget may run while it is prepared.
    const out = await sendUnblocked({
      items,
      forgotten: ({ meta: m }) =>
        recentWrites.isBlocked(state.smartAccountAddress, m.factId) ||
        mustDrop(forgetCore(), { text: m.text, embedding: m.embedding, summaryBlob: m.blob }, forgottenOf(state).list.entries()),
      dropped: (item) => {
        unsent.delete(item);
        skippedForgotten++;
      },
      send: (kept, blocked) => {
        sending = true;
        return sendTracked(state, kept.map((k) => k.record), kept.map((k) => k.payload), { blocked });
      },
    });
    if (out) {
      const batchResult = out.result;
      for (const { meta } of out.sent) {
        results.push({ success: batchResult.success, fact_id: meta.factId, tx_hash: batchResult.txHash, ...(batchResult.success ? {} : { error: WRITE_NOT_ACCEPTED }) });
      }
      console.error(`Debrief: submitted ${batchResult.batchSize} items (tx=${batchResult.txHash.slice(0, 10)}...)`);
    }
  } catch (error) {
    rethrowIfQuota(error);
    const unconfirmed = sending && submitOutcome(error) === 'unknown';
    batchError = unconfirmed ? UNCONFIRMED_TEXT : shortErrorMessage(error);
    for (const { meta } of unsent) {
      results.push({ success: false, fact_id: meta.factId, ...(unconfirmed ? { status: 'unconfirmed' } : {}), error: batchError });
    }
    logWriteError('Debrief batch submission failed', error);
  }

  const stored = results.filter((r) => r.success).length;
  const success = stored > 0 || skippedForgotten === validated.length;
  const error = batchError ?? (success ? undefined : results.find((r) => r.error)?.error);
  return {
    content: [{ type: 'text', text: JSON.stringify({ success, stored, total: validated.length, results, ...(skippedForgotten ? { skipped_forgotten: skippedForgotten } : {}), ...(error ? { error } : {}) }) }],
  };
}

/**
 * Handle recall in subgraph mode: search subgraph, decrypt, rerank.
 */
async function handleRecallSubgraph(
  state: SubgraphState,
  args: unknown,
): Promise<ToolResponse> {
  const input = args as Record<string, unknown>;
  const query = (input?.query as string) || '';
  const startTime = Date.now();
  const timer = createRecallTimer('managed');
  let candidateCount = 0;

  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    timer.emit({ candidates: 0, outcome: 'invalid' });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          memories: [],
          latency_ms: 0,
          error: 'Invalid input: query is required',
        }),
      }],
    };
  }

  const defaultK = getRecallTopK();
  let k = (input?.k as number) ?? defaultK;
  if (k < 1) k = defaultK;
  if (k > 50) k = 50;

  try {
    // 1. Query embedding, for the similarity trapdoors and cosine reranking
    const queryEmbedding = await generateEmbedding(query.trim(), { isQuery: true });
    timer.mark('embedding');

    // 2. Trapdoors
    const allTrapdoors = state.tagger.queryTrapdoors(query.trim(), queryEmbedding);
    timer.mark('trapdoors');

    // 4. Search the subgraph
    const maxCandidates = getMaxCandidatePool(k);
    // Set when a query failed: the rows may not be all of them.
    let incomplete = false;
    let failedRead: unknown;
    let candidates: Awaited<ReturnType<typeof searchSubgraph>> = [];
    try {
      candidates = await searchSubgraph(
        state.smartAccountAddress,
        allTrapdoors,
        maxCandidates,
        state.serverUrl,
        state.login,
        () => { incomplete = true; },
      );
    } catch (searchErr) {
      if (searchErr instanceof RelayReadBlocked) throw searchErr;
      // A relay that did not answer is not asked again: the wait would add up.
      if (searchErr instanceof RelayReadFailed && searchErr.timedOut && !searchErr.answered) throw searchErr;
      // The recent memories below may still answer.
      incomplete = true;
      failedRead = searchErr;
    }

    timer.mark('search');

    // Always run broadened search and merge — ensures vocabulary mismatches
    // (e.g., "preferences" vs "prefer") don't cause recall failures.
    // The reranker handles scoring; extra cost is ~1 GraphQL query per recall.
    try {
      const fallbackCandidates = await searchSubgraphBroadened(
        state.smartAccountAddress,
        maxCandidates,
        state.serverUrl,
        state.login,
      );
      // Merge broadened results with existing candidates (deduplicate by ID)
      const existingIds = new Set(candidates.map(c => c.id));
      for (const fc of fallbackCandidates) {
        if (!existingIds.has(fc.id)) {
          candidates.push(fc);
        }
      }
    } catch (broadenedErr) {
      // A read denial is never "no results", even when the trapdoor search
      // answered just before the pause began.
      if (broadenedErr instanceof RelayReadBlocked) throw broadenedErr;
      // Non-fatal — trapdoor results still work
      incomplete = true;
      failedRead = broadenedErr;
    }

    // Rows surely removed here a moment ago; the index may still list them.
    candidates = candidates.filter(
      (c) => !recentWrites.hides(state.smartAccountAddress, toPayloadId(state.smartAccountAddress, c.id)),
    );

    timer.mark('broadened_search');
    candidateCount = candidates.length;

    if (candidates.length === 0) {
      // Nothing found and a failed read is not an empty vault.
      if (incomplete) throw failedRead ?? new RelayReadFailed('a query failed');
      timer.emit({ candidates: 0, k, outcome: 'empty' });
      return buildRecallResponse({ memories: [], latency_ms: Date.now() - startTime, mode: 'subgraph' }, []);
    }

    // 5. Decrypt candidates. Surfaces v1 provenance (`source`) when the blob
    //    carries it so Retrieval v2 Tier 1 can apply the source-weighted
    //    multiplier in core's `rerankWithConfig`.
    const decryptedCandidates = [];
    const typeMap = new Map<string, MemoryTypeV1>();
    const sourceMap = new Map<string, string>(); // v1 source, when available
    const scopeMap = new Map<string, string>();
    const pinnedIds = new Set<string>(); // PRD-04 DEP-5: user-pinned facts
    for (const c of candidates) {
      try {
        const blobHex = c.encryptedBlob.startsWith('0x') ? c.encryptedBlob.slice(2) : c.encryptedBlob;
        const blobBase64 = Buffer.from(blobHex, 'hex').toString('base64');
        const decryptedBlob = decrypt(blobBase64, state.encryptionKey);
        if (isDigestBlob(decryptedBlob)) continue;
        const doc = readBlobUnified(decryptedBlob);
        const text = doc.text;

        let embedding: number[] | undefined;
        if (c.encryptedEmbedding) {
          try {
            embedding = decryptEmbedding(c.encryptedEmbedding, state.encryptionKey);
          } catch {
            // Skip embedding if decryption fails
          }
        }

        if (embedding && embedding.length !== getEmbeddingDims()) {
          try {
            embedding = await generateEmbedding(text);
          } catch {
            embedding = undefined;
          }
        }

        typeMap.set(c.id, recallType(doc));
        if (doc.v1) {
          sourceMap.set(c.id, doc.v1.source);
          if (doc.v1.scope) scopeMap.set(c.id, doc.v1.scope);
        }
        const pinned = blobIsPinned(decryptedBlob);
        if (pinned) pinnedIds.add(c.id);

        decryptedCandidates.push({
          id: c.id,
          text,
          embedding,
          importance: doc.importance, // blob importance 1-10, not decayScore (#789)
          // The date shown; core's ranking takes no date into account.
          createdAt: memoryUnix(decryptedBlob, c),
          source: sourceMap.get(c.id),
          pinned,
        });
      } catch {
        // Skip candidates that fail to decrypt (e.g., wrong key, corrupt data)
      }
    }

    timer.mark('decrypt');

    // 6. Detect query intent for dynamic weight selection
    const intent = detectQueryIntent(query.trim());
    const weights = INTENT_WEIGHTS[intent];

    // 7. Rerank via core's `rerankWithConfig` (BM25 + cosine + intent-weighted
    //    RRF + Tier 1 source weighting in one shot). The legacy `weights`
    //    argument is accepted for API stability but ignored -- core handles
    //    intent-weighting internally based on per-candidate cosine scores.
    const reranked = rerank(
      query.trim(),
      queryEmbedding,
      decryptedCandidates,
      k,
      weights,
      /* applySourceWeights (Retrieval v2 Tier 1) */ false,
      /* pinBoost (PRD-04 DEP-5): core's default multiplier for pinned facts */ defaultPinBoost(),
    );

    timer.mark('rerank');

    // 8. Format results
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const subgraphCore = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
    const memories = reranked.map((r) => ({
      fact_id: r.id,
      memory_id: r.id,
      fact_text: r.text,
      type: typeMap.get(r.id) ?? 'claim',
      source: sourceMap.get(r.id),
      scope: scopeMap.get(r.id),
      score: r.rrfScore,
      rrf_score: r.rrfScore,
      source_weight: r.sourceWeight ?? 1.0,
      cosine_similarity: r.cosineSimilarity ?? 0,
      // Key omitted when not pinned, like Hermes.
      ...(pinnedIds.has(r.id) ? { pinned: true } : {}),
      importance: r.importance ?? 5, // blob importance 1-10 (#789)
      age_days: r.createdAt
        ? Math.floor((Date.now() / 1000 - r.createdAt) / 86400)
        : 0,
      date: recallDate(r.createdAt ?? 0, (unix) => subgraphCore.formatMemoryDate(unix)),
    }));

    timer.mark('format');
    timer.emit({ candidates: candidateCount, k });

    return buildRecallResponse(
      {
        memories,
        latency_ms: Date.now() - startTime,
        candidates_searched: candidates.length,
        broadened_search: true,
        mode: 'subgraph',
        query_intent: intent,
        ...(incomplete
          ? { incomplete: true, note: 'Some memories could not be read just now, so this list may be missing some.' }
          : {}),
      },
      reranked.map((r) => ({
        type: typeMap.get(r.id) ?? 'claim',
        text: r.text,
        createdAtUnix: r.createdAt ?? 0,
      })),
    );
  } catch (error) {
    if (error instanceof RelayReadBlocked) {
      timer.emit({ candidates: candidateCount, k, outcome: 'read_blocked' });
      return readBlockToolResult(error, state.smartAccountAddress, {
        latency_ms: Date.now() - startTime,
        mode: 'subgraph',
      });
    }
    timer.emit({ candidates: candidateCount, k, outcome: 'error' });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ...recallFailurePayload(error),
          latency_ms: Date.now() - startTime,
          mode: 'subgraph',
        }),
      }],
      isError: true,
    };
  }
}

/** Export on the managed service: every active memory, or an error. */
function exportDepsFor(state: SubgraphState): ExportDeps {
  const owner = state.smartAccountAddress;
  const auth = state.login;
  return {
    owner,
    stateDir: stateDirPath(),
    readPage: (after, size) => readActiveRowsPage(owner, after, size, state.serverUrl, auth),
    readNewest: (size) => searchSubgraphBroadened(owner, size, state.serverUrl, auth),
    ownRows: () => recentWrites.entriesFor(owner),
    pendingRows: () => recentWrites.pendingFor(owner),
    knownIds: (ids) => readKnownIds(owner, ids, state.serverUrl, auth),
    // Not `removals`: a change with no known outcome leaves the old row active.
    removed: () => {
      const listed = new Set(forgottenOf(state).list.entries().map((e) => toPayloadId(owner, e.id)));
      return (id) => listed.has(id) || recentWrites.hides(owner, id);
    },
    forgottenUnread: () => forgottenOf(state).list.unreadable,
    decryptBlob: (hex) =>
      decrypt(Buffer.from(hex.startsWith('0x') ? hex.slice(2) : hex, 'hex').toString('base64'), state.encryptionKey),
    log: (line) => console.error(line),
  };
}

/** The plan as the relay says it now: no cached answer decides an import. */
/** The rows this process holds, as memories; a row that cannot be read is left out. */
function storedIn(
  rows: Array<{ encryptedBlob: string }>,
  decryptBlob: (blob: string) => string,
): StoredMemory[] {
  return rows.flatMap((row) => {
    try {
      const claim = JSON.parse(decryptBlob(row.encryptedBlob)) as Exclude<StoredMemory, string> & { pin_status?: string };
      return typeof claim.text === 'string' ? [{ ...claim, pinned: claim.pin_status === 'pinned' }] : [];
    } catch {
      return [];
    }
  });
}

async function readPlanNow(state: SubgraphState): Promise<Plan | null> {
  try {
    const response = await state.login.fetch(
      `${state.serverUrl.replace(/\/+$/, '')}/v1/billing/status?wallet_address=${encodeURIComponent(state.smartAccountAddress)}`,
      {
        headers: buildRelayHeaders(),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return null;
    const raw = (await response.json()) as Record<string, unknown>;
    const count = (v: unknown): number | undefined => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
    return {
      tier: typeof raw.tier === 'string' ? raw.tier : undefined,
      limit: count(raw.free_writes_limit),
      used: count(raw.free_writes_used),
    };
  } catch {
    return null;
  }
}

// One at a time: two imports of one file would both see it as not yet stored.
const oneImportAtATime = createSerial();

/** `totalreclaw_import`: a TotalReclaw export file, back into the account. */
async function handleImportSubgraph(state: SubgraphState, args: unknown): Promise<ToolResponse> {
  const owner = state.smartAccountAddress;
  const core = require('@totalreclaw/core') as unknown as ImportDeps['core'];
  // A stop does not queue behind the call that is running.
  const inTurn = (args as { stop?: unknown } | undefined)?.stop === true
    ? <T,>(task: () => Promise<T>): Promise<T> => task()
    : oneImportAtATime;
  try {
    return await inTurn(() =>
      importOwnExport(
        {
          core,
          guard: forgetCore(),
          owner,
          eoa: state.ownerAddress,
          stateDir: stateDirPath(),
          plan: () => readPlanNow(state),
          existing: async () => {
            const deps = exportDepsFor(state);
            const all = await collectMemories(deps);
            // Writes with no answer: not written again, and not reported as stored.
            const pending = storedIn(deps.pendingRows(), deps.decryptBlob);
            return { texts: all.memories, pending, unreadable: all.unreadable, changed: all.changed };
          },
          embed: (text) => generateEmbedding(text),
          forgotten: forgottenOf(state).list,
          // `unreadable` also covers a damaged list that was set aside earlier.
          forgottenCannotRead: () => forgottenOf(state).list.cannotRead || forgottenOf(state).list.unreadable,
          isBlocked: (id) => recentWrites.isBlocked(owner, id),
          tagger: state.tagger,
          encryptionKey: state.encryptionKey,
          encryptEmbedding: (embedding) => encryptEmbedding(embedding, state.encryptionKey),
          send: (records, payloads, blocked) => sendTracked(state, records, payloads, { blocked }),
          writtenMeanwhile: () => {
            const { decryptBlob } = exportDepsFor(state);
            return {
              stored: storedIn(recentWrites.entriesFor(owner), decryptBlob),
              pending: storedIn(recentWrites.pendingFor(owner), decryptBlob),
            };
          },
          log: (line) => console.error(line),
          // The import goes on after the answer, but not after the app is gone.
          closed: () => hostGone || process.stdin.readableEnded,
        },
        (args ?? {}) as Record<string, unknown>,
      ),
    );
  } catch (error) {
    if (error instanceof RelayReadBlocked) {
      return readBlockToolResult(error, owner, { mode: 'subgraph', import_note: 'Nothing was imported. Tell the user to ask again later.' });
    }
    console.error(`[import] failed (${shortErrorMessage(error)})`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ ...recallFailurePayload(error), message: 'Nothing was imported.', mode: 'subgraph' }),
      }],
      isError: true,
    };
  }
}

async function handleExportSubgraph(state: SubgraphState, args: unknown): Promise<ToolResponse> {
  const owner = state.smartAccountAddress;
  const auth = state.login;
  try {
    return await exportMemories(
      exportDepsFor(state),
      (args ?? {}) as Record<string, unknown>,
    );
  } catch (error) {
    if (error instanceof RelayReadBlocked) {
      return readBlockToolResult(error, owner, { mode: 'subgraph', export_note: 'Nothing was exported: there is no export file. Tell the user to ask again later.' });
    }
    console.error(`[export] failed (${shortErrorMessage(error)})`);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ ...recallFailurePayload(error), message: 'Nothing was exported.', mode: 'subgraph' }),
      }],
      isError: true,
    };
  }
}

/**
 * Handle forget in subgraph mode: submit a tombstone fact with isActive=false.
 *
 * On-chain facts are immutable, so we submit a new record that marks the
 * original fact as inactive. The subgraph mapping updates isActive accordingly.
 */
async function handleForgetSubgraph(
  state: SubgraphState,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const input = args as Record<string, unknown>;
  const givenId = pickMemoryId(input);

  if (!givenId) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          deleted_count: 0,
          fact_ids: [],
          error: 'memory_id (or its alias fact_id, from a recall result) is required for forget; query-based forget is not supported with the managed service',
        }),
      }],
    };
  }

  // The payload id, from either form (DataEdge V1 and V2). Another account's
  // id is refused here, before any lookup or write.
  const own = ownPayloadIdOrRefusal(state.smartAccountAddress, givenId);
  if (own.error) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ deleted_count: 0, fact_ids: [], error: own.error, mode: 'subgraph' }),
      }],
    };
  }
  const factId = own.id;
  const auth = state.login;
  const decryptHex = (hex: string): string =>
    decrypt(Buffer.from(hex.startsWith('0x') ? hex.slice(2) : hex, 'hex').toString('base64'), state.encryptionKey);
  const respond = (body: Record<string, unknown>) => ({
    content: [{ type: 'text', text: JSON.stringify({ ...body, mode: 'subgraph' }) }],
  });

  // In turn: a second forget of this account reads what the first one changed.
  const forgetNow = async () => {
    try {
      // Existence check first: never tombstone (or report deleted_count: 1 for)
      // an id that isn't an active fact of this owner.
      let lookup: 'exists' | 'missing' | 'inactive';
      let lookedUpFact: { isActive?: boolean; encryptedBlob?: string | null } | null = null;
      const forgetLookup = createForgetLookup({
        owner: state.smartAccountAddress,
        cache: recentWrites,
        fetchForForget: (id) => fetchFactForForget(state.smartAccountAddress, id, state.serverUrl, auth),
      });
      try {
        lookup = await classifyForgetTarget(
          async () => {
            lookedUpFact = await forgetLookup(factId);
            return lookedUpFact;
          },
        );
      } catch (lookupErr) {
        logWriteError('Forget existence check failed', lookupErr);
        const signIn = state.login.problem();
        return forgetLookupFailedResponse({
          reason: 'reads_unavailable',
          complete: false,
          user_note: forgetCore().forgetUserNote(false, 'reads_unavailable'),
          ...(signIn ? { error: 'sign_in_failed', message: signIn, user_note: `Nothing was deleted. ${signIn}` } : {}),
          ...(refusalIn(lookupErr) ? { error: 'client_unsupported', message: TOO_OLD, user_note: `Nothing was deleted. ${TOO_OLD}` } : {}),
          ...(lookupErr instanceof RelayReadBlocked && lookupErr.retryAfterS !== null
            ? { retry_after: lookupErr.retryAfterS }
            : {}),
        });
      }
      // The list of this account, also if the account changes while this runs.
      const { list } = forgottenOf(state);
      // Not active, but forgotten before: go on, another forget of the
      // same id can remove what is left.
      if (lookup !== 'exists' && !mayForget(lookup, list, factId)) {
        // A replaced memory is not active, but the decision log still has it.
        // A missing one is left alone: it may only not be indexed yet.
        if (lookup === 'inactive') removeDecisionRows({ ids: [factId], owner: state.smartAccountAddress });
        return forgetNotFoundResponse(factId, lookup);
      }

      const droppedBefore = list.dropped;
      const result = await completeForget(
        {
          owner: state.smartAccountAddress,
          core: forgetCore(),
          list,
          crypto: {
            decryptBlob: decryptHex,
            // Base64 as written: it may well start with "0x".
            decryptEmbedding: (enc) => decryptEmbedding(enc, state.encryptionKey),
            encryptBlob: (plaintext) => Buffer.from(encrypt(plaintext, state.encryptionKey), 'base64').toString('hex'),
            encryptEmbedding: (embedding) => encryptEmbedding(embedding, state.encryptionKey),
            embed: (text) => generateEmbedding(text),
            tags: (text, embedding, entityNames) => state.tagger.factTags(text, embedding ?? undefined, entityNames),
            fingerprint: (text) => state.tagger.contentFp(text),
            cosine: cosineSimilarity,
            newId: () => crypto.randomUUID(),
          },
          readPage: (after, size) => readActiveRowsPage(state.smartAccountAddress, after, size, state.serverUrl, auth),
          recentRows: () => recentWrites.entriesFor(state.smartAccountAddress),
          isRemoved: (id) => recentWrites.hides(state.smartAccountAddress, id),
          removedElsewhere: async (id) => {
            const row = await fetchFactForForget(state.smartAccountAddress, id, state.serverUrl, auth);
            const gone = row?.isActive === false;
            if (gone) recentWrites.recordTombstone(state.smartAccountAddress, id);
            return gone;
          },
          submit: (payloads) => sendTracked(state, payloads),
          pendingRows: () => recentWrites.pendingFor(state.smartAccountAddress),
          block: (ids) => recentWrites.blockUnsent(state.smartAccountAddress, ids),
          markRemoving: (ids) => recentWrites.markRemoving(state.smartAccountAddress, ids),
          submitOutcome,
          isQuotaError: isQuotaExceededError,
          log: (line) => console.error(line),
        },
        { id: factId, active: lookup === 'exists', encryptedBlob: (lookedUpFact as { encryptedBlob?: string | null } | null)?.encryptedBlob, confirmToken: input.confirm_token },
      );
      if ('response' in result) return result.response;

      // The decision log keeps replaced memories: theirs go too (#1020).
      const listed = list.get(factId);
      const { unopened } = removeDecisionRows({
        ids: [...(result.deleted || listed ? [factId] : []), ...result.also_removed],
        owner: state.smartAccountAddress,
        text: listed?.text,
        open: (enc) => decrypt(enc, state.encryptionKey),
      });
      if (unopened > 0) console.error(`[forget] ${unopened} decision log rows could not be opened and stay`);

      // Read-after-write: poll the subgraph until the fact is no longer
      // active (forget flips isActive=false). On timeout we still report
      // deleted_count: 1 — the chain write IS acknowledged — but flag
      // `partial: true` so callers know the indexer is still propagating.
      let indexed = true;
      if (result.tombstonedTarget) {
        const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${state.serverUrl}/v1/subgraph`;
        try {
          const r = await confirmIndexed(factId, {
            subgraphUrl,
            auth,
            walletAddress: state.smartAccountAddress,
            expect: 'inactive',
          });
          indexed = r.indexed;
        } catch {
          indexed = false;
        }
      }

      const { deleted, tombstonedTarget: _t, ...report } = result;
      // First: it saves what is waiting, which can take entries off the full list.
      const saved = list.isSaved();
      const shown = withListState(
        { deleted, ...report },
        { saved, dropped: list.dropped - droppedBefore, partly: list.unreadable },
        (gone) => forgetCore().forgetUserNote(gone, 'ledger'),
      );
      const { deleted: _d, ...answer } = shown;
      return respond({
        deleted_count: deleted ? 1 : 0,
        fact_ids: deleted ? [factId] : [],
        ...answer,
        ...forgetQuotaFields(result.reason, billingCache),
        ...forgetBusyFields(result.reason, result.retry_after),
        ...(indexed ? {} : { partial: true }),
      });
    } catch (error) {
      logWriteError('Forget failed', error);
      const message = shortErrorMessage(error);
      return respond({ deleted_count: 0, fact_ids: [], error: `Failed to forget memory: ${message}` });
    }
  };
  // Held from before the first await, also while another forget runs: no pin,
  // unpin, retype or set_scope copies the target meanwhile.
  const release = recentWrites.markRemoving(state.smartAccountAddress, [factId]);
  return oneForgetAtATime(() => forgetNow()).finally(release);
}

/** Build PinOpDeps bound to the live subgraph state + relay transport. */
function buildPinDepsFromState(state: SubgraphState): PinOpDeps {
  return {
    owner: state.smartAccountAddress,
    sourceAgent: 'mcp-server',
    fetchFactById: createRewriteLookup({
      owner: state.smartAccountAddress,
      cache: recentWrites,
      lookupSubgraph: (factId: string) => lookupFactById(
        state.smartAccountAddress,
        factId,
        state.serverUrl,
        state.login,
      ),
    }),
    recordWrites: (records) => recordSubmittedPayloads(recentWrites, state.smartAccountAddress, records, { success: true }),
    // internal#573: facts this process wrote skip the query (keyed by
    // construction); everything else is checked on the subgraph.
    fetchIndexScheme: createIndexSchemeLookup({
      owner: state.smartAccountAddress,
      cache: recentWrites,
      lookupSubgraph: (factId: string) => lookupFactIndexScheme(
        state.smartAccountAddress,
        factId,
        state.serverUrl,
        state.login,
      ),
    }),
    decryptBlob: (hexEncryptedBlob: string) => {
      const base64 = Buffer.from(hexEncryptedBlob, 'hex').toString('base64');
      return decrypt(base64, state.encryptionKey);
    },
    encryptBlob: (plaintext: string) => {
      const base64 = encrypt(plaintext, state.encryptionKey);
      return Buffer.from(base64, 'base64').toString('hex');
    },
    submitBatch: async (payloads: Buffer[], rewrite: Rewrite) => {
      const batchResult = await submitRewrite({
        core: forgetCore(),
        cache: recentWrites,
        owner: state.smartAccountAddress,
        list: forgottenOf(state).list,
        rewrite,
        payloadBytes: payloads.reduce((n, p) => n + p.length, 0),
        submit: (beforeSend) => submitBatchForState(state, payloads, beforeSend),
        outcome: submitOutcome,
      });
      return { txHash: batchResult.txHash, success: batchResult.success };
    },
    contentFingerprint: (text: string) => state.tagger.contentFp(text),
    generateIndices: async (text: string, entityNames: string[], storedEmbedding?: string | null) => {
      if (!text) return { blindIndices: [] };
      const vector = await vectorForRewrite(
        storedEmbedding,
        (enc) => decryptEmbedding(enc, state.encryptionKey),
        getEmbeddingDims(),
        () => generateEmbedding(text),
        (embedding) => encryptEmbedding(embedding, state.encryptionKey),
      );
      return {
        blindIndices: state.tagger.factTags(text, vector?.embedding, entityNames),
        encryptedEmbedding: vector?.encryptedEmbedding,
      };
    },
    confirmIndexed: async (factId: string, expect?: 'active' | 'inactive') => {
      const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${state.serverUrl}/v1/subgraph`;
      const confirmation = await confirmIndexed(factId, {
        subgraphUrl,
        auth: state.login,
        walletAddress: state.smartAccountAddress,
        expect,
      });
      return confirmation.indexed;
    },
  };
}

/** Build MetadataOpDeps (retype + set_scope) bound to the live subgraph state. */
function buildMetadataOpDepsFromState(state: SubgraphState): MetadataOpDeps {
  // MetadataOpDeps is structurally compatible with PinOpDeps (minus the
  // status-flip specifics). Reuse the pin deps factory and narrow to the
  // fields `executeMetadataOp` needs.
  const pinDeps = buildPinDepsFromState(state);
  return {
    owner: pinDeps.owner,
    sourceAgent: pinDeps.sourceAgent,
    fetchFactById: pinDeps.fetchFactById,
    decryptBlob: pinDeps.decryptBlob,
    encryptBlob: pinDeps.encryptBlob,
    submitBatch: pinDeps.submitBatch,
    generateIndices: pinDeps.generateIndices,
    contentFingerprint: pinDeps.contentFingerprint,
    fetchIndexScheme: pinDeps.fetchIndexScheme,
    confirmIndexed: pinDeps.confirmIndexed,
    recordWrites: pinDeps.recordWrites,
  };
}

/** Handle pin/unpin in subgraph mode. */
async function handlePinSubgraph(
  state: SubgraphState,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const deps = buildPinDepsFromState(state);
  return await handlePinSubgraphWithDeps(args, deps);
}

async function handleUnpinSubgraph(
  state: SubgraphState,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const deps = buildPinDepsFromState(state);
  return await handleUnpinSubgraphWithDeps(args, deps);
}

// ── Auth error helper ────────────────────────────────────────────────────────

const AUTH_HINT_MESSAGE =
  'Authentication failed. If using a recovery phrase, check that all 12 words are in the correct order and spelled correctly.';

/**
 * Check if an error is a 401 authentication error and return a helpful message.
 */
function isAuthError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message;
    return (
      msg.includes('401') ||
      msg.includes('UNAUTHORIZED') ||
      msg.includes('Not authenticated') ||
      msg.includes('AUTH_FAILED') ||
      msg.includes('Invalid credentials')
    );
  }
  return false;
}

// ── Quota error helper ──────────────────────────────────────────────────────

function quotaExceededResponse(): { content: Array<{ type: string; text: string }>; isError: true } {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: 'quota_exceeded',
        // Tier-aware copy from the cached billing snapshot; no TTL check —
        // any snapshot (even stale) beats none. Numbers come from the relay
        // (Stripe), never hardcoded here (spec: write-quota source of truth).
        message: quotaExceededMessage(billingCache),
        upgrade_url: 'Use totalreclaw_upgrade tool to get a checkout link',
      }),
    }],
    isError: true,
  };
}

// ── Setup tool — REMOVED in 3.2.1 (security: phrase-safety) ─────────────────
// The `totalreclaw_setup` MCP tool was removed because its response payload
// returned the BIP-39 mnemonic via the `recovery_phrase` field, which crossed
// the LLM's context window every time an agent invoked the tool. That violated
// the phrase-safety invariant ("the recovery phrase MUST NEVER cross the LLM
// context"). Onboarding is now pair-first: an unconfigured server tells the
// agent to call `totalreclaw_pair`, which returns a link + PIN. The user opens
// the link and creates a new recovery phrase, or enters an existing one, in
// the browser only; the phrase reaches this server encrypted, straight from
// the browser, and never appears in a tool response or in the chat. No tool
// path exists for the agent to ever see the phrase.

// ── Server wiring ─────────────────────────────────────────────────────────
// The MCP `Server` is constructed in `main()` via `createTotalReclawServer`
// (see `./server-setup.js`) and its request routing is delegated to the single
// dispatch table in `./dispatch.js`. This section builds the mode-appropriate
// handler bundles + cross-cutting deps the dispatcher needs.

let server: ReturnType<typeof createTotalReclawServer> | undefined;
/** True once the connection of the serving host has closed. */
let hostGone = false;

// ── Client identification (resolved after initialize handshake) ──────────────

function getClientIdentifier(): string {
  if (!clientIdentifierResolved) {
    const clientInfo = getClientInfo(server);
    if (clientInfo?.name) {
      const name = clientInfo.name.toLowerCase().replace(/\s+/g, '-');
      setClientId(`mcp-server:${name}`);
    }
    clientIdentifierResolved = true;
    console.error(`Client identified as: ${getClientId()}`);
  }
  return getClientId();
}

let clientLogged = false;
/** Log `client: <name> <version>` once (support diagnostic), from initialize or the first tool call, whichever sees clientInfo first. */
function logClientOnce(): void {
  if (clientLogged) return;
  const ci = getClientInfo(server);
  if (!ci?.name) return;
  clientLogged = true;
  console.error(`client: ${ci.name} ${ci.version ?? 'unknown'}`);
}

// ── Cross-cutting dispatch deps ──────────────────────────────────────────────

/** Tell subscribed clients that the memory-context resource changed. */
function onMutate(): void {
  server
    ?.sendResourceUpdated({ uri: memoryContextResource.uri })
    .catch((err) => console.error('Failed to send resource update:', err));
}

/** Standard authentication-failure envelope (shared quota → auth funnel). */
function authHintResponse(): ToolResponse {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: AUTH_HINT_MESSAGE }) }],
    isError: true,
  };
}

// ── Mode-independent tool handlers (status / upgrade / account) ───────────────
// These talk to the relay directly. `subgraphState` supplies the auth key + wallet when present.

/** With an account, a tool asks about that account, never about a typed address. */
function withOwnAccount(args: unknown): Record<string, unknown> {
  const own = subgraphState?.smartAccountAddress;
  return { ...(args as Record<string, unknown>), ...(own ? { wallet_address: own } : {}) };
}

async function statusHandler(args: unknown): Promise<ToolResponse> {
  const generation = accountGeneration;
  const statusResult = await handleStatus(
    {
      serverUrl: SERVER_URL,
      auth: subgraphState?.login,
      phraseWarnings: subgraphState?.phraseWarnings,
      accountNote: subgraphState?.accountNote,
    },
    withOwnAccount(args),
  );

  // Cache billing features for candidate-pool sizing. handleStatus stores the
  // raw response; extract max_candidate_pool from it.
  try {
    const raw = getLastBillingResponse();
    if (raw?.features && generation === accountGeneration) {
      billingCache = {
        max_candidate_pool: raw.features.max_candidate_pool,
        tier: raw.tier,
        free_writes_limit: raw.free_writes_limit,
        upgrade_writes_limit: raw.upgrade_writes_limit,
        checked_at: Date.now(),
      };
      setServerRecallTopK(raw.features.recall_top_k);
    }
  } catch {
    // Best-effort cache — don't fail the status call.
  }

  return withTooOldNotice(withCaptureNotice(withReadPauseNotice(statusResult, subgraphState?.smartAccountAddress)));
}

type CaptureState =
  | { enabled: false; reason: string }
  | { enabled: true; last_failure: string }
  | { enabled: true; agents_off: string[] };

/** What is wrong with the automatic capture, or null. Set when the poller starts. */
let captureState: (() => CaptureState | null) | undefined;

/** The last failed extraction in plain words. Never a text of the provider or of the chat. */
function failureReason(failure: Error): string {
  if (failure.name === 'LLMUpstreamOutageError') return 'The model provider did not answer (rate limit, server error, time-out or no connection).';
  if (failure.name === 'LLMTruncatedError') return 'The answer of the model was cut off at its length limit.';
  const { reason, status } = failure as { reason?: string; status?: number };
  if (reason === 'model_refused') return `The model provider refused the call (HTTP ${status}).`;
  if (reason === 'empty') return 'The model gave an empty answer.';
  if (reason === 'refused') return 'The model refused to answer.';
  if (reason === 'unreadable') return 'The answer of the model could not be read.';
  return status ? `The call to the model failed (HTTP ${status}).` : 'The call to the model failed.';
}

const modelRefusedReason = (status: number): string =>
  `The model provider refused the call (HTTP ${status}): check the API key, the credit and the model name. ` +
  'The chats are not marked as read. The server asks again in 30 minutes, or at once when the key or model changes.';

/** The capture reads OpenClaw's `.trajectory.jsonl` files only. Null while one of them was written lately. */
function sessionFilesNotice(): { session_files: 'none' | 'old'; reason: string } | null {
  const { findTrajectoryFiles } = require('./trajectory-poller.js') as typeof import('./trajectory-poller.js');
  const files = findTrajectoryFiles();
  const recent = files.some((file) => {
    try {
      return Date.now() - fs.statSync(file).mtimeMs <= 7 * 24 * 60 * 60 * 1000;
    } catch {
      return false;
    }
  });
  if (recent) return null;
  const found =
    files.length === 0
      ? 'No OpenClaw session file (.trajectory.jsonl) is on this computer.'
      : 'No OpenClaw session file (.trajectory.jsonl) has changed in the last 7 days. If you chatted with OpenClaw since then, those chats were not captured.';
  return {
    session_files: files.length === 0 ? 'none' : 'old',
    reason:
      `${found} The automatic capture of this server reads only these files, and newer OpenClaw versions ` +
      '(2026.9.2 and later) do not write them: with those, it captures nothing. The TotalReclaw OpenClaw plugin ' +
      '(@totalreclaw/totalreclaw) captures by itself; use it in place of this server, not beside it. ' +
      'totalreclaw_remember still works.',
  };
}

/** Captured facts that could not be written yet: the reader drops them after 24 hours. */
function waitingNotice(stateFile: string): string | null {
  const { HELD_MAX_MS } = require('./trajectory-poller.js') as typeof import('./trajectory-poller.js');
  let waiting: Array<{ since: number; count: number }>;
  try {
    const marks = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as Record<string, { waiting?: { since: number; count: number } }>;
    waiting = Object.values(marks).flatMap((mark) => (mark?.waiting ? [mark.waiting] : []));
  } catch {
    return null;
  }
  if (waiting.length === 0) return null;
  const count = waiting.reduce((sum, w) => sum + w.count, 0);
  const until = new Date(Math.min(...waiting.map((w) => w.since)) + HELD_MAX_MS).toISOString();
  return `${count} captured memories wait to be written (a used-up monthly allowance is one cause). The first of them are dropped if not written by ${until}.`;
}

/** The capture reads OpenClaw chats, in managed mode only. Without OpenClaw there is nothing to say. */
function withCaptureNotice(result: ToolResponse): ToolResponse {
  if (!subgraphState || !captureState || !fs.existsSync(path.join(os.homedir(), '.openclaw', 'agents'))) return result;
  const state = sessionFilesNotice() ?? captureState();
  const { hookMarker } = require('./capture/capture-state.js') as typeof import('./capture/capture-state.js');
  const gate = require('./capture/chat-gate.js') as typeof import('./capture/chat-gate.js');
  const dir = path.join(os.homedir(), '.totalreclaw');
  const skipped = gate.skippedGroups(dir);
  // What of the capture is not saved, and why.
  const notSaved = gate.marksNotUsable()
    ? 'Nothing is captured: groups-marks.json in ~/.totalreclaw cannot be read or written. Check that file and its folder.'
    : gate.jobsNotSaved(dir)
      ? 'Scheduled jobs, heartbeats and turns that name no source are not saved. To allow them, the owner runs ' +
        '`npx @totalreclaw/mcp-server groups allow jobs` in their own terminal.'
      : null;
  const held =
    hookMarker() === 'hold'
      ? 'The OpenClaw plugin cannot store right now (the monthly allowance is used up), so nothing is captured from OpenClaw chats until it can.'
      : null;
  const why = [notSaved, held, waitingNotice(path.join(dir, 'extract-state.json'))].filter(Boolean).join(' ') || null;
  if (state === null && skipped.length === 0 && why === null) return result;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
  } catch {
    return result;
  }
  if (state !== null) parsed.automatic_capture = state;
  if (state !== null && typeof parsed.formatted === 'string') {
    // `in`, not `state.enabled`: the tests compile without strict null checks, which cannot narrow on it.
    const said =
      'session_files' in state
        ? `no recent chat file to read. ${state.reason}`
        : 'reason' in state
          ? `off. ${state.reason}`
          : 'agents_off' in state
            ? `on. ${state.agents_off.join(' ')}`
            : `on. Last failure: ${state.last_failure}`;
    parsed.formatted += `\nAutomatic capture of OpenClaw chats: ${said}`;
  }
  if (why !== null) {
    parsed.automatic_capture = { ...(state ?? { enabled: true }), not_saved: why };
    if (typeof parsed.formatted === 'string') parsed.formatted += `\n${why}`;
  }
  if (skipped.length > 0) {
    // As the owner's list prints them: the files can hold what another program wrote.
    const { shownId } = require('./chat-groups/owner-list.js') as typeof import('./chat-groups/owner-list.js');
    const { cleanName } = require('./chat-groups/files.js') as typeof import('./chat-groups/files.js');
    const shown = skipped.map(({ id, name }) => ({ id: shownId(id), name: cleanName(name) }));
    parsed.groups_not_saved = shown;
    if (typeof parsed.formatted === 'string') {
      const named = shown.map(({ id, name }) => (name ? `"${name}" (${id})` : id)).join(', ');
      parsed.formatted +=
        `\nNothing is saved from these groups: ${named}. ` +
        'To save one, the owner runs `npx @totalreclaw/mcp-server groups` in their own terminal.';
    }
  }
  return { ...result, content: [{ ...result.content[0], text: JSON.stringify(parsed) }, ...result.content.slice(1)] };
}

async function upgradeHandler(args: unknown): Promise<ToolResponse> {
  return handleUpgrade({ serverUrl: SERVER_URL, auth: subgraphState?.login }, withOwnAccount(args));
}

async function accountHandler(args: unknown): Promise<ToolResponse> {
  if (!subgraphState) return accountUnavailableResponse();
  const state = subgraphState;
  const auth = state.login;
  return handleAccount(
    accountContextFromState(state, {
      serverUrl: SERVER_URL,
      getFactCount: () => getOwnerFactCount(state.smartAccountAddress, state.serverUrl, auth),
    }),
    args,
  );
}

/** The status also says that an import is still running. */
function withImportNote(answer: ToolResponse): ToolResponse {
  const running = importProgress();
  if (!running) return answer;
  const [first, ...rest] = answer.content;
  const body = JSON.parse(first.text) as Record<string, unknown>;
  const import_running = { ...running, note: 'NOT finished. Keep the app open until it is done.' };
  return { ...answer, content: [{ ...first, text: JSON.stringify({ ...body, import_running }) }, ...rest] };
}

const commonHandlers: HandlerBundle = {
  totalreclaw_status: async (args) => withSetupNote(withImportNote(await statusHandler(args)), getClientInfo(server)?.name),
  totalreclaw_upgrade: upgradeHandler,
  totalreclaw_account: async (args) => withSetupNote(await accountHandler(args), getClientInfo(server)?.name),
};

// ── Managed-service (subgraph) tool bundle ───────────────────────────────────
// Tools with no managed-service equivalent say so and name what works now, so
// every listed tool is callable and tells the host plainly why it refuses.

function unsupportedInSubgraph(message: string): ToolResponse {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

const IMPORT_ELSEWHERE =
  'Import is not available through this server on the managed service yet. Hermes and the OpenClaw plugin import with a Pro plan: ' +
  'https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/importing-memories.md';

function subgraphBundle(state: SubgraphState): HandlerBundle {
  return {
    // One store cycle each: the duplicate checks of its facts load each row once.
    totalreclaw_remember: async (args) => withForgottenCheck(await sharingPayloads(() => handleRememberSubgraph(state, args)), forgottenOf(state).list),
    totalreclaw_recall: (args) => handleRecallSubgraph(state, args),
    totalreclaw_forget: (args) => handleForgetSubgraph(state, args),
    totalreclaw_debrief: async (args) => withForgottenCheck(await sharingPayloads(() => handleDebriefSubgraph(state, args)), forgottenOf(state).list),
    totalreclaw_pin: (args) => handlePinSubgraph(state, args),
    totalreclaw_unpin: (args) => handleUnpinSubgraph(state, args),
    totalreclaw_retype: (args) => handleRetypeWithDeps(args, buildMetadataOpDepsFromState(state)),
    totalreclaw_set_scope: (args) => handleSetScopeWithDeps(args, buildMetadataOpDepsFromState(state)),
    totalreclaw_export: (args) => handleExportSubgraph(state, args),
    totalreclaw_import: (args) => handleImportSubgraph(state, args),
    totalreclaw_import_from: async () =>
      unsupportedInSubgraph(IMPORT_ELSEWHERE),
    totalreclaw_import_batch: async () =>
      unsupportedInSubgraph(IMPORT_ELSEWHERE),
    totalreclaw_consolidate: async () =>
      unsupportedInSubgraph('Consolidation is not supported with the managed service. On-chain facts require tombstone-based dedup which is handled automatically at store time.'),
  };
}

// ── Credential activation (startup + hot-load, 3.6.1) ────────────────────────
// `main()` activates once at startup; a finished `totalreclaw_pair` (Trigger A)
// and a tool call on an unconfigured server whose credentials.json changed
// (Trigger B) activate again, so the memory tools work without a host restart.
// See `./credential-activation.ts`.

const credentialActivator = createCredentialActivator<SubgraphState>({
  credentialsPath: CREDENTIALS_PATH,
  resolveCredential: () => resolveManagedCredential(),
  initFromBundle: (bundle) => initSubgraphStateFromBundle(bundle),
  initFromMnemonic: (mnemonic, phraseWarning) => initSubgraphState(mnemonic, phraseWarning),
  isUsableMnemonic: (mnemonic) => isDerivablePhrase(mnemonic.trim()),
  ownerAddress: (state) => state.smartAccountAddress,
  getState: () => subgraphState,
  commit: (next, { phase, hadState }) => {
    if (phase === 'reload' && next) armSetupNote();
    if (hadState) resetPerAccountState();
    void subgraphState?.login.close();
    // The host has gone: whatever this account signs in with is signed out after its use.
    if (next && (hostGone || process.stdin.readableEnded)) void next.login.close();
    subgraphState = next;
    // Rows an older client left readable in the decision log (#1020).
    if (next) sealDecisionLog(next.encryptionKey);
    currentMode = next ? 'subgraph' : 'unconfigured';
    if (hadState) onMutate();
  },
  getUnusable: () => unusableCredentials,
  setUnusable: (u) => { unusableCredentials = u; },
});

// ── The single CallTool router ───────────────────────────────────────────────

const callToolHandlerInner = createCallToolHandler({
  getMode: () => currentMode,
  handleSupport: (args) =>
    handleSupport({ walletAddress: subgraphState?.smartAccountAddress ?? null }, args),
  handlePair: (args) =>
    handlePair({}, args as Record<string, unknown> | undefined, {
      isConfigured: () => currentMode !== 'unconfigured',
      getUnusableCredentials: () => unusableCredentials,
      // Trigger A: the pair task wrote credentials.json; load it now. No
      // arguments: the reload re-reads the file from disk.
      onCredentialsWritten: () => credentialActivator.reloadAfterPair(),
    }),
  common: commonHandlers,
  resolveBundle: async () => subgraphBundle(subgraphState!),
  isQuotaExceededError,
  quotaExceededResponse,
  isAuthError,
  authHintResponse,
  onMutate,
  getUnusableCredentials: () => unusableCredentials,
  // Trigger B: credentials.json written by another process since startup.
  tryReload: () => credentialActivator.tryReload(),
});

const callToolHandler: typeof callToolHandlerInner = (name, args) => {
  logClientOnce();
  return holdingSessions(() => callToolHandlerInner(name, args));
};

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  if (process.argv[2] === 'setup') {
    const { runSetup } = await import('./cli/setup.js');
    await runSetup();
    return;
  }

  if (process.argv[2] === 'show-phrase') {
    const { showPhrase } = await import('./cli/show-phrase.js');
    process.exitCode = showPhrase({
      env: process.env,
      stdin: process.stdin,
      stdout: process.stdout,
      credentialsPath: CREDENTIALS_PATH,
      print: (line) => console.log(line),
      fail: (line) => console.error(line),
    });
    return;
  }

  if (process.argv[2] === 'groups') {
    const { runGroups } = await import('./cli/groups.js');
    process.exitCode = runGroups({
      env: process.env,
      stdin: process.stdin,
      stdout: process.stdout,
      dir: path.join(os.homedir(), '.totalreclaw'),
      args: process.argv.slice(3),
      print: (line) => console.log(line),
      fail: (line) => console.error(line),
    });
    return;
  }

  // Self-hosted mode is not available yet (#951). Before anything that reads a
  // credential, derives a key, sends a request or reads a chat file.
  if (isSelfHostedRequested()) {
    console.error(`TotalReclaw: ${SELF_HOSTED_MESSAGE}`);
    serveTotalReclawStdio({
      callTool: async () => selfHostedResponse(),
      isManagedMode: () => false,
      unconfiguredReason: () => SELF_HOSTED_MESSAGE,
    });
    return;
  }

  // Managed-service (subgraph) mode: resolve either a mnemonic OR a
  // derived-bundle-v1 bundle, per the four-state precedence in
  // subgraph/credentials.ts (mirrors
  // python/src/totalreclaw/agent/state.py::_try_auto_configure).
  //
  // Moved verbatim into `credential-activation.ts` in 3.6.1 so a pairing
  // that finishes while the host is running can run the same code. At
  // startup it behaves exactly as before: an unusable-but-honest file
  // (keychain / unknown version) starts UNCONFIGURED with the reason on
  // every tool call, and a bundle that fails validation is FATAL (rethrown,
  // never a silent downgrade).
  //
  // Not awaited before serving: with an account, activation asks the relay
  // (with retries), and a host that waits for `initialize` gives up first.
  // Tool calls wait for it.
  const activation = credentialActivator.activate('startup');
  activation.catch(() => {}); // handled by the `await` below

  // Serve MCP over stdio in both protocol eras (DEP-15): the SDK's stdio
  // entry reads the client's opening message (`initialize` → 2025-11-25,
  // `server/discover` / per-request `_meta` → 2026-07-28) and builds the
  // server from this factory. Started here (not at module load) so importing
  // this file in tests does not stand up a server or connect a transport.
  // The host closes stdin when it is done with the server: sign out (1 s at most).
  process.stdin.once('end', () => void subgraphState?.login.close());

  serveTotalReclawStdio(
    {
      callTool: async (name, args) => {
        // Help must answer while the account lookup is still waiting.
        if (name !== 'totalreclaw_support') await activation;
        return callToolHandler(name, args);
      },
      isManagedMode: () => !!subgraphState,
      unconfiguredReason: () => unusableCredentials?.message,
      ready: () => activation,
    },
    {
      onServerCreated: (created) => {
        server = created;
        hostGone = false;
        const prevClose = created.onclose;
        created.onclose = () => {
          if (server === created) {
            hostGone = true;
            void subgraphState?.login.close();
          }
          prevClose?.();
        };
        const prevInit = created.oninitialized;
        created.oninitialized = () => {
          logClientOnce();
          prevInit?.();
        };
      },
    },
  );

  // ── Trajectory poller (mcp-server 3.3.0-rc.3) ─────────────────────────
  // Auto-extraction without relying on OpenClaw plugin's `agent_end` hook
  // (which 2026.5.4+ silently blocks for non-bundled plugins). The poller
  // scans `~/.openclaw/agents/<agent>/sessions/*.trajectory.jsonl` every
  // 60s, parses new prompt.submitted + model.completed events into
  // {role, content}[] turns, and calls runExtraction() when the turn-
  // accumulator threshold is met.
  //
  // 3.3.0-rc.3: real LLM-driven extraction wired in. The plugin's
  // extractor + llm-client + auth-profile reader were ported into
  // `src/extraction/` and feed the poller's `runExtraction` dep.
  // Persistence routes through `handleRememberSubgraph` so the on-chain
  // pipeline (protobuf v4 + store-time dedup + batch UserOp) is shared
  // with the explicit `totalreclaw_remember` tool. Phrase-safety: the
  // recovery phrase never crosses into the extraction LLM — see the
  // top-of-file rationale in `extraction/extractor.ts`.
  await activation;
  startPollerSafely();
}

function startPollerSafely(): void {
  try {
    // Lazy-require so test environments that import this file (without
    // calling main()) don't pay the import cost.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { startTrajectoryPoller, FactsNotStoredError } = require('./trajectory-poller.js') as typeof import('./trajectory-poller.js');
    // 3.3.0-rc.3: live LLM-driven extraction wired in. The plugin's
    // extractor + llm-client + auth-profile reader were ported into
    // `mcp/src/extraction/` and are imported here.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const extraction = require('./extraction/extractor.js') as typeof import('./extraction/extractor.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const llmClient = require('./extraction/llm-client.js') as typeof import('./extraction/llm-client.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const profileReader = require('./extraction/llm-profile-reader.js') as typeof import('./extraction/llm-profile-reader.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const openclawConfig = require('./extraction/openclaw-config.js') as typeof import('./extraction/openclaw-config.js');

    const logger = {
      info: (m: string) => console.error(`[trajectory-poller] ${m}`),
      warn: (m: string) => console.error(`[trajectory-poller] WARN ${m}`),
      error: (m: string) => console.error(`[trajectory-poller] ERROR ${m}`),
    };

    // ── Initialize the extraction LLM client ────────────────────────────────
    // The chat text goes only to the provider of OpenClaw's main model, or to
    // the one set in the plugin's `extraction.llm` (both from openclaw.json).
    const modelSettings = () => {
      const settings = openclawConfig.readOpenClawModelSettings();
      useUserTimeZone(settings.agents);
      return {
        ...settings,
        authProfileKeys: profileReader.readAllProfileKeys({
          root: profileReader.defaultAuthProfilesRoot(os.homedir()),
        }),
      };
    };
    llmClient.initLLMClient({ ...modelSettings(), logger });
    // Read again each time, without the log line: a key can be added or changed later.
    captureState = () => {
      llmClient.initLLMClient(modelSettings());
      if (!llmClient.resolveLLMConfig()) {
        return { enabled: false, reason: `${llmClient.noModelReason()} totalreclaw_remember still works.` };
      }
      const status = llmClient.modelRefusedStatus();
      if (status !== null) return { enabled: false, reason: modelRefusedReason(status) };
      const failure = llmClient.lastExtractionFailure();
      if (failure) return { enabled: true, last_failure: failureReason(failure) };
      const notes = llmClient.agentsOffNotes();
      return notes.length ? { enabled: true, agents_off: notes } : null;
    };

    startTrajectoryPoller({
      logger,
      ensureInitialized: async () => {
        // No-op: subgraphState is already resolved before main() finishes.
      },
      // Block extraction until the user has paired (no credentials.json).
      isPairingPending: () => !subgraphState,
      // No import-flow tracking in mcp-server today.
      isImportActive: () => false,
      isRefused: relayTooOld,
      // Asked before every file: only openclaw.json is read.
      isSwitchedOff: () => llmClient.extractionSwitchedOff(openclawConfig.readOpenClawModelSettings().pluginConfig),
      hasModel: () => captureState!()?.enabled !== false,
      // The agent is the folder: agents/<id>/sessions/.
      agentOff: (file) => llmClient.agentMemoryOff(path.basename(path.dirname(path.dirname(file)))) !== null,
      reopenModel: () => llmClient.forgetModelRefused(),
      getExtractInterval: () => {
        const raw = process.env.TOTALRECLAW_EXTRACT_INTERVAL;
        const parsed = raw ? parseInt(raw, 10) : NaN;
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
      },
      getMaxFactsPerExtraction: () => {
        const raw = process.env.TOTALRECLAW_MAX_FACTS_PER_EXTRACTION;
        const parsed = raw ? parseInt(raw, 10) : NaN;
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 6;
      },
      // Dedup-via-existing-memories is OFF for rc.3. Turn-extraction always
      // sees the full conversation + the importance bumps, so we drop a
      // few "did we already store this?" UPDATE/NOOP signals; downstream
      // store-time dedup (in handleRememberSubgraph) catches the actual
      // duplicates via cosine-similarity. Wiring an MCP-side dedup pass is
      // a follow-up — would call handleRecallSubgraph(state, {query: convText, k: 20})
      // and pass the decrypted candidates here.
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      // ── runExtraction: the real LLM-driven extractor ──
      // Phrase-safety: `messages` is `{role, content}[]` parsed by the
      // poller from OpenClaw's trajectory JSONL — user prompts +
      // assistant replies only. The recovery phrase NEVER crosses this
      // boundary; it lives in `subgraphState.mnemonic` (different call
      // stack, used only for HD wallet derivation in subgraph/store.ts).
      runExtraction: async (messages, mode) => {
        const facts = await extraction.extractFacts(
          messages,
          mode,
          undefined, // existingMemories — wired via getDedupCandidates path when isDedupEnabled() flips to true
          undefined, // profileContext (no plugin profile in MCP-only mode)
          logger,
        );
        return facts as unknown as Array<{ text: string; importance?: number; [k: string]: unknown }>;
      },
      filterByImportance: (facts) => {
        // The extractor already filters at parse-time (importance >= 6 unless
        // DELETE). Trust that floor here — only drop the obvious noise that
        // slipped through (e.g. 0/NaN sentinels). Same shape as the plugin's
        // hook-side filter.
        const kept: typeof facts = [];
        let dropped = 0;
        for (const f of facts) {
          const imp = typeof f.importance === 'number' && Number.isFinite(f.importance) ? f.importance : 0;
          if (imp >= 6) kept.push(f);
          else dropped++;
        }
        return { kept, dropped };
      },
      isStored: async (factId) => {
        if (!subgraphState) throw new Error('the vault is not set up yet');
        // By its own id, also when it was superseded since. Throws when the read fails.
        return (await fetchFactForForget(subgraphState.smartAccountAddress, factId, subgraphState.serverUrl, subgraphState.login)) !== null;
      },
      // ── persistFacts: route through handleRememberSubgraph ──
      // Encryption + protobuf v4 + on-chain submit + store-time dedup all
      // live there. `internalAuto` (not the form of the arguments) selects the
      // extraction batch's dedup logic (skip vs supersede heuristics) and the
      // `user-inferred` source. Returns the `created` count for the
      // poller log line.
      persistFacts: async (facts) => {
        // A throw keeps the poller's mark, so the messages are read again.
        if (!subgraphState) throw new Error('the vault is not set up yet');
        // Map ExtractedFact → handleRememberSubgraph's batch-fact shape.
        const factsArray = facts.map((f) => {
          const fact = f as Record<string, unknown>;
          return {
            text: String(fact.text),
            importance: typeof fact.importance === 'number' ? fact.importance : 5,
            type: typeof fact.type === 'string' ? fact.type : 'claim',
            scope: typeof fact.scope === 'string' ? fact.scope : 'unspecified',
            reasoning: typeof fact.reasoning === 'string' ? fact.reasoning : undefined,
            source: typeof fact.source === 'string' ? fact.source : undefined,
          };
        });
        let res: Awaited<ReturnType<typeof handleRememberSubgraph>>;
        let failure: WriteFailure | undefined;
        try {
          res = await sharingPayloads(async () => {
            if (!subgraphState) throw new Error('the vault is not set up yet');
            return handleRememberSubgraph(subgraphState, { facts: factsArray }, {
              internalAuto: true,
              onWriteFailure: (f) => { failure = f; },
            });
          });
        } catch (err) {
          // The whole call refused for the monthly limit.
          if (isQuotaExceededError(err)) throw new FactsNotStoredError(facts, { why: 'quota' });
          throw err;
        }
        // handleRememberSubgraph returns MCP tool-response shape; parse
        // the inner JSON to recover `created`.
        const inner = res.content?.[0]?.text;
        if (typeof inner !== 'string') return 0;
        const parsed = JSON.parse(inner) as {
          created?: number;
          error?: string;
          results?: Array<{ success?: boolean; action?: string; status?: string; index?: number; fact_id?: string }>;
        };
        // A status is a fact that did not land, not one refused for good.
        const open = (parsed.results ?? []).filter(
          (r) => (r.status === 'not_stored' || r.status === 'unconfirmed') && r.index !== undefined,
        );
        // An error without any result is a call that was not taken at all.
        if (open.length > 0 || (parsed.error && !parsed.results?.length)) {
          throw new FactsNotStoredError(
            open.length > 0 ? open.map((r) => facts[r.index!]) : facts,
            failure,
            new Map(open.filter((r) => r.status === 'unconfirmed').map((r) => [facts[r.index!], r.fact_id!])),
            // Stored, or dropped for good: the forgotten list does not outlive a restart.
            (parsed.results ?? []).some((r) => r.success || r.action === 'skipped_forgotten'),
          );
        }
        return typeof parsed.created === 'number' ? parsed.created : 0;
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[trajectory-poller] failed to start: ${msg}`);
  }
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
