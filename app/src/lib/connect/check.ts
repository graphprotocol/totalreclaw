/**
 * The one way to get a `VerifiedEnclave`: fetch the proof, fetch Intel's
 * collateral, check quote, session binding, event log and compose hash, then
 * look the version up in the approved list. Any failure gives a typed error
 * and no `VerifiedEnclave`, so nothing can be sent.
 *
 * The type brand can be forged with a cast, so the same rule also holds at
 * run time: every result is frozen and kept in a module-private WeakSet, and
 * the send path calls `assertVerified` first.
 */
import { findApproved } from "./approved";
import { fetchAttestation, verifyEnclaveAttestation } from "./attestation";
import { b64urlToBytesStrict, hexToBytesStrict } from "./bytes";
import { assistantName } from "./config";
import { fetchCollateral } from "./dcap";
import {
  err,
  ok,
  type ConnectProfile,
  type ConnectTarget,
  type Result,
  type Verified,
  type VerifiedEnclave,
  type VerifyError,
} from "./types";

const VERIFIED_ENCLAVES = new WeakSet<object>();

/** Throws unless `runAttestationCheck` returned this very object. */
export function assertVerified(enclave: VerifiedEnclave): void {
  if (typeof enclave !== "object" || enclave === null || !VERIFIED_ENCLAVES.has(enclave)) {
    throw new Error("not a checked server; nothing was sent");
  }
}

export async function runAttestationCheck(
  target: ConnectTarget,
  profile: ConnectProfile,
  nowSecs: number = Math.floor(Date.now() / 1000),
): Promise<Result<VerifiedEnclave, VerifyError>> {
  const att = await fetchAttestation(target);
  if (!att.ok) return att;

  const quote = hexToBytesStrict(att.value.quote);
  const nonce = b64urlToBytesStrict(att.value.nonce, 32);
  const ephPub = b64urlToBytesStrict(att.value.eph_pub, 32);
  if (!quote || !nonce || !ephPub) return err({ code: "attestation-malformed", detail: "quote/nonce/eph_pub" });
  // A build with account code takes only a server with a key of its own: it
  // never sends the owner key. A build without could not add such a key.
  const sessionKey = att.value.session_key?.toLowerCase() ?? null;
  if (Boolean(sessionKey) !== Boolean(profile.accountImplementation)) {
    return err({ code: "attestation-malformed", detail: "session_key" });
  }

  const give = (verified: Verified, measurementId: string): Result<VerifiedEnclave, VerifyError> => {
    const enclave = Object.freeze({
      target,
      ephPub,
      verified,
      measurementId,
      assistant: assistantName(att.value.assistant)!,
      sessionKey,
    }) as unknown as VerifiedEnclave;
    VERIFIED_ENCLAVES.add(enclave);
    return ok(enclave);
  };

  // A local build only: the build drops these lines everywhere else.
  if (__CONNECT_STANDIN__ !== "") {
    const { verifyStandIn } = await import("./standin");
    const standIn = verifyStandIn(att.value, { id: target.cs, nonce });
    return standIn.ok ? give(standIn.value, "stand-in") : standIn;
  }

  const collateral = await fetchCollateral(quote, target, profile.policy);
  if (!collateral.ok) return collateral;

  const verified = await verifyEnclaveAttestation(
    att.value,
    { id: target.cs, nonce },
    profile.policy,
    collateral.value,
    nowSecs,
  );
  if (!verified.ok) return verified;

  const approved = findApproved(verified.value, att.value, profile.approved);
  if (!approved) {
    return err({ code: "measurement-not-approved", detail: `compose hash ${verified.value.composeHash}` });
  }

  return give(verified.value, approved.id);
}
