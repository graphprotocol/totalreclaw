/**
 * ERC-4337 v0.7 UserOp assembly for Keeper curation writes (A.2).
 *
 * Byte-for-byte mirrors the plugin/mcp write path (`skill/plugin/subgraph/
 * subgraph-store.ts`): WASM core encodes the calldata (`encodeSingleCallTo` /
 * `encodeBatchCallTo`) + hashes the UserOp (`hashUserOp`); the relay proxies
 * bundler/paymaster JSON-RPC. The ONE deviation from the plugin: the SPA never
 * touches the mnemonic — signing goes through the caller-supplied `sign`, which
 * is `CryptoContext.withMasterKey` (transient PRF-unwrap of the master key).
 *
 * WRITE-path module: reached only via a dynamic `import()` from `api.ts` so the
 * 2.3 MB WASM stays out of the initial read chunk. See `wasm.ts`.
 */
import { SessionKeys } from "./types";
import { bytesToHex } from "./crypto";
import { loadCore } from "./wasm";
import { toWriteId } from "./factId";
import {
  getUserOperationGasPrice,
  estimateUserOperationGas,
  sponsorUserOperation,
  sendUserOperation,
  getUserOperationReceipt,
  // Node reads (eth_call nonce + eth_getCode) — served by the relay since relay#37.
  getNonce,
  getCode,
} from "./bundler";
import { PageError } from "./pageError";

/**
 * Signs a 32-byte UserOp hash (hex, no 0x) and returns the 65-byte ECDSA
 * signature (r+s+v). Implemented by `withMasterKey` → WASM `signUserOp`.
 */
export type SignUserOpHash = (userOpHashHex: string) => Promise<string>;

export interface WriteContext {
  keys: SessionKeys;
  /** Authoritative DataEdge for the wallet's chain (relay billing
   *  `data_edge_address` — staging Gnosis 0xE7a4… ≠ prod 0xC445…). */
  dataEdgeAddress: string;
  chainId: number;
  sign: SignUserOpHash;
}

export interface SubmitResult {
  userOpHash: string;
  txHash: string;
  success: boolean;
}

// Structurally-valid stub signature for gas estimation / sponsorship. ecrecover
// yields a non-owner (SIG_VALIDATION_FAILED, not a revert) — same constant the
// plugin + permissionless/viem use so simulation gas matches the real op.
const DUMMY_SIGNATURE =
  "0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c";

const SPONSOR_FIELDS = [
  "callGasLimit",
  "verificationGasLimit",
  "preVerificationGas",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "paymaster",
  "paymasterData",
  "paymasterVerificationGasLimit",
  "paymasterPostOpGasLimit",
] as const;

/** A 20-byte address. All zeros means "no paymaster" to the EntryPoint. */
const PAYMASTER_ADDRESS = /^0x(?!0{40})[0-9a-fA-F]{40}$/;
const HEX_NUMBER = /^0x[0-9a-fA-F]{1,64}$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const NUMBER_FIELDS = [
  "callGasLimit",
  "verificationGasLimit",
  "preVerificationGas",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "paymasterVerificationGasLimit",
  "paymasterPostOpGasLimit",
] as const;
const NOT_SPONSORED = "The relay did not sponsor this write. Nothing was signed.";

/** A nonce answer must be a hex value of nonce key 0 (below 2^64). Empty means 0. */
function checkedNonce(answer: unknown, outcome = "Nothing was signed."): string {
  const nonce = !answer || answer === "0x" ? "0x0" : answer;
  if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(nonce) || BigInt(nonce) >= 1n << 64n) {
    throw new PageError(`The account nonce is not usable. ${outcome}`);
  }
  return nonce;
}

const RECEIPT_POLL_ATTEMPTS = 60;
const RECEIPT_POLL_INTERVAL_MS = 2000;
/** No more asking after this long, however slowly the relay answers. */
const RECEIPT_POLL_FOR_MS = 150_000;

/** A signature that took longer than this is not sent: the fee and the
 *  sponsorship in the operation are old by then. */
const SIGN_WITHIN_MS = 120_000;
const TOO_LATE = "Nothing was changed: this waited too long, or your vault changed meanwhile. Try again.";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Assemble, sponsor, sign, submit, and confirm one v0.7 UserOp carrying N
 * protobuf calls (1 = `execute`, N = `executeBatch`) to the DataEdge.
 *
 * The Smart Account must already be deployed — curation edits target existing
 * on-chain memories, so a counterfactual (undeployed) account has nothing to
 * modify. This also means the SPA never needs the EOA address (only available
 * via the seed, which stays sealed) to build `initCode`.
 */
export async function submitUserOp(
  payloads: Uint8Array[],
  ctx: WriteContext,
): Promise<SubmitResult> {
  if (payloads.length === 0) throw new Error("submitUserOp: no payloads");
  const core = await loadCore();

  // 1. Calldata (execute / executeBatch → DataEdge fallback()).
  const calldataBytes =
    payloads.length === 1
      ? core.encodeSingleCallTo(payloads[0], ctx.dataEdgeAddress)
      : core.encodeBatchCallTo(
          JSON.stringify(payloads.map((p) => bytesToHex(p))),
          ctx.dataEdgeAddress,
        );
  // Batches: estimate gas before sponsorship.
  return submitCall({ callData: `0x${bytesToHex(calldataBytes)}` }, ctx, payloads.length > 1);
}

/** What one UserOp does: the call of the account, and its factory while it does not exist. */
export interface AccountCall {
  callData: string;
  factory?: string;
  factoryData?: string;
}

/**
 * Sponsor, sign with the owner key, submit and confirm one v0.7 UserOp whose
 * call this client built.
 */
export async function submitCall(
  call: AccountCall,
  ctx: Pick<WriteContext, "keys" | "chainId" | "sign">,
  estimateFirst = false,
): Promise<SubmitResult> {
  const core = await loadCore();
  const entryPoint = core.getEntryPointAddress();
  const sender = ctx.keys.walletAddress;

  // 2. Gas price.
  const gas = await getUserOperationGasPrice(ctx.keys);
  const fast = gas.fast;

  // 3. Without a factory the account must exist (see doc comment). Node read via relay.
  if (!call.factory) {
    const code = await getCode(ctx.keys, sender);
    if (!code || code === "0x" || code === "0x0") {
      throw new PageError(
        "This vault has no on-chain memories yet, so there is nothing to modify.",
      );
    }
  }

  // 4. Nonce (node read via relay).
  const nonce = checkedNonce(await getNonce(ctx.keys, entryPoint, sender));

  // 5. Unsigned op (v0.7, camelCase for the Rust serde in hashUserOp).
  const unsignedOp: Record<string, unknown> = {
    sender,
    nonce,
    // The factory fields are left out by JSON when there are none.
    factory: call.factory,
    factoryData: call.factoryData,
    callData: call.callData,
    callGasLimit: "0x0",
    verificationGasLimit: "0x0",
    preVerificationGas: "0x0",
    maxFeePerGas: fast.maxFeePerGas,
    maxPriorityFeePerGas: fast.maxPriorityFeePerGas,
    signature: DUMMY_SIGNATURE,
  };

  // 6. Estimate gas before sponsorship where asked (can't bump after — invalidates
  //    the paymaster signature → AA34). Else the paymaster fills it.
  if (estimateFirst) {
    try {
      const est = await estimateUserOperationGas(ctx.keys, unsignedOp, entryPoint);
      if (est.callGasLimit) unsignedOp.callGasLimit = est.callGasLimit;
      if (est.verificationGasLimit) unsignedOp.verificationGasLimit = est.verificationGasLimit;
      if (est.preVerificationGas) unsignedOp.preVerificationGas = est.preVerificationGas;
    } catch {
      /* fall back to paymaster-provided limits */
    }
  }

  // 7. Paymaster sponsorship (fills gas limits + paymaster fields).
  const sponsor = await sponsorUserOperation(ctx.keys, unsignedOp, entryPoint);
  // The client signs only the call that it built itself: nothing but these
  // fields of the answer goes into the op.
  for (const field of SPONSOR_FIELDS) {
    const value = sponsor?.[field];
    if (value != null) unsignedOp[field] = value;
  }
  if (typeof unsignedOp.paymaster !== "string" || !PAYMASTER_ADDRESS.test(unsignedOp.paymaster)) {
    throw new PageError(NOT_SPONSORED);
  }
  // The finished operation is checked: a gas price or estimate value stays in it
  // when the sponsor answer does not set that field.
  for (const field of NUMBER_FIELDS) {
    const value = unsignedOp[field];
    // The two paymaster limits are absent until a sponsor answer sets them.
    if (value === undefined && field.startsWith("paymaster")) continue;
    // EntryPoint v0.7 packs gas and fee values in 128 bits.
    if (typeof value !== "string" || !HEX_NUMBER.test(value) || BigInt(value) >= 1n << 128n) throw new PageError(NOT_SPONSORED);
  }
  const data = unsignedOp.paymasterData;
  if (data !== undefined && (typeof data !== "string" || !HEX_BYTES.test(data))) throw new PageError(NOT_SPONSORED);

  // 8. Hash (WASM) → sign (withMasterKey → WASM signUserOp) → attach.
  const hashHex = core.hashUserOp(JSON.stringify(unsignedOp), entryPoint, BigInt(ctx.chainId));
  const askedAt = Date.now();
  const sigHex = await ctx.sign(hashHex);
  // The passkey step can take any time: a refused question waits for a press.
  // What was signed goes out only while its fee is not old, and the account is
  // as it was when the change was built: every change of a vault raises its
  // nonce. A lower answer is a node that is behind.
  if (
    Date.now() - askedAt > SIGN_WITHIN_MS ||
    BigInt(checkedNonce(await getNonce(ctx.keys, entryPoint, sender), "Nothing was sent.")) > BigInt(nonce)
  ) {
    throw new PageError(TOO_LATE);
  }
  unsignedOp.signature = sigHex.startsWith("0x") ? sigHex : `0x${sigHex}`;

  // 9. Submit.
  const userOpHash = await sendUserOperation(ctx.keys, unsignedOp, entryPoint);

  // 10. Confirm on-chain (poll up to ~120s).
  let receipt = null;
  const askUntil = Date.now() + RECEIPT_POLL_FOR_MS;
  for (let i = 0; i < RECEIPT_POLL_ATTEMPTS && Date.now() < askUntil; i++) {
    await sleep(RECEIPT_POLL_INTERVAL_MS);
    try {
      receipt = await getUserOperationReceipt(ctx.keys, userOpHash);
      if (receipt) break;
    } catch {
      /* not mined yet */
    }
  }

  return {
    userOpHash,
    txHash: receipt?.receipt?.transactionHash ?? "",
    success: receipt?.success ?? false,
  };
}

/**
 * Tombstone (soft-delete) N facts in a single UserOp. Ids are payload ids
 * (`VaultItem.id`); either form is accepted and normalised, and an id of
 * another account throws before anything is encoded.
 */
export async function submitTombstones(
  factIds: string[],
  ctx: WriteContext,
): Promise<SubmitResult> {
  if (factIds.length === 0) throw new Error("submitTombstones: no fact ids");
  const core = await loadCore();
  const owner = ctx.keys.walletAddress.toLowerCase();
  const writeIds = factIds.map((id) => toWriteId(owner, id));
  const payloads = writeIds.map((id) => core.encodeTombstoneProtobufKeyed(id, owner));
  return submitUserOp(payloads, ctx);
}

/** The re-encrypted superseding claim, ready for the on-chain protobuf. */
export interface SupersedingFact {
  /** Fresh claim UUID (protobuf field 1 / subgraph Fact.id). */
  id: string;
  /** Public date of the row: the old row's, so a rewrite keeps it. Default now. */
  timestamp?: string;
  /** Hex wire-format blob (nonce||tag||ct) from `encryptBlob`. */
  encryptedBlobHex: string;
  /** Keyed search tags, built again from the memory (see `tags.ts`). */
  blindIndices: string[];
  /** Keyed content fingerprint (v2) of the text. */
  contentFp: string;
  /** Encrypted embedding copied forward from the old on-chain fact. */
  encryptedEmbedding?: string;
  /** Provenance tag for the write (e.g. "spa_pin" / "spa_unpin"). */
  source: string;
}

/**
 * Pin/unpin (A.2 Phase 2): atomic 2-call `executeBatch` supersession —
 * `[tombstone(oldFactId), newClaim]` in ONE UserOp (one nonce, one
 * submission), mirroring `mcp/src/tools/pin.ts` / Python `_change_claim_status`.
 * Batching is what makes the status flip atomic on-chain: sequential ops raced
 * a Pimlico mempool quirk that could tombstone the old fact and drop the new.
 *
 * decay_score = 1.0 on the new fact (pins are top-priority; unpins revert to
 * active at full decay). The encrypted embedding is copied forward — the text
 * never changes on a pin, so it stays exact (no embedding model in the
 * browser). Both payloads are keyed (index scheme 1).
 */
export async function submitSupersession(
  oldFactId: string,
  newFact: SupersedingFact,
  ctx: WriteContext,
): Promise<SubmitResult> {
  const core = await loadCore();
  const owner = ctx.keys.walletAddress.toLowerCase();
  const tombstone = core.encodeTombstoneProtobufKeyed(toWriteId(owner, oldFactId), owner);
  const claim = core.encodeFactProtobufKeyed(
    JSON.stringify({
      id: newFact.id,
      timestamp: newFact.timestamp ?? new Date().toISOString(),
      owner,
      encrypted_blob_hex: newFact.encryptedBlobHex,
      blind_indices: newFact.blindIndices,
      decay_score: 1.0,
      source: newFact.source,
      content_fp: newFact.contentFp,
      agent_id: "ts-spa-vault",
      encrypted_embedding: newFact.encryptedEmbedding ?? null,
      version: 4,
    }),
  );
  return submitUserOp([tombstone, claim], ctx);
}
