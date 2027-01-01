/**
 * The one way to get a `VerifiedEnclave` (connect page) or a `VerifiedServer`
 * (Settings): fetch the proof, fetch Intel's
 * collateral, check quote, session binding, event log and compose hash, then
 * look the version up in the approved list. Any failure gives a typed error
 * and neither, so nothing can be sent.
 *
 * The type brand can be forged with a cast, so the same rule also holds at
 * run time: every result is frozen and kept in a module-private WeakSet, and
 * the send path calls `assertVerified` first.
 */
import { findApproved } from "./approved";
import {
  expectedReportData,
  fetchAttestation,
  fetchSettingsProof,
  settingsReportData,
  verifyMachine,
} from "./attestation";
import { b64urlToBytesStrict, hexToBytesStrict } from "./bytes";
import { assistantName, enclaveBaseUrl } from "./config";
import { fetchCollateral } from "./dcap";
import {
  err,
  ok,
  type ConnectProfile,
  type ConnectTarget,
  type MachineProof,
  type Result,
  type Verified,
  type VerifiedEnclave,
  type VerifiedServer,
  type VerifyError,
} from "./types";

const VERIFIED_ENCLAVES = new WeakSet<object>();

/** Throws unless `runAttestationCheck` returned this very object. */
export function assertVerified(enclave: VerifiedEnclave): void {
  if (typeof enclave !== "object" || enclave === null || !VERIFIED_ENCLAVES.has(enclave)) {
    throw new Error("not a checked server; nothing was sent");
  }
}

/** Is this a quote over `reportData` from an approved version? */
async function checkMachine(
  proof: MachineProof,
  reportData: Uint8Array,
  collateralUrl: string,
  profile: ConnectProfile,
  nowSecs: number,
): Promise<Result<{ verified: Verified; measurementId: string }, VerifyError>> {
  // A local build only: the build drops these lines everywhere else.
  if (__CONNECT_STANDIN__ !== "") {
    const { verifyStandInQuote } = await import("./standin");
    const standIn = verifyStandInQuote(proof, reportData);
    return standIn.ok ? ok({ verified: standIn.value, measurementId: "stand-in" }) : standIn;
  }

  const quote = hexToBytesStrict(proof.quote);
  if (!quote) return err({ code: "attestation-malformed", detail: "quote/nonce/eph_pub" });
  const collateral = await fetchCollateral(quote, collateralUrl, profile.policy);
  if (!collateral.ok) return collateral;

  const verified = await verifyMachine(proof, reportData, profile.policy, collateral.value, nowSecs);
  if (!verified.ok) return verified;

  const approved = findApproved(verified.value, proof, profile.approved);
  if (!approved) {
    return err({ code: "measurement-not-approved", detail: `compose hash ${verified.value.composeHash}` });
  }

  return ok({ verified: verified.value, measurementId: approved.id });
}

export async function runAttestationCheck(
  target: ConnectTarget,
  profile: ConnectProfile,
  nowSecs: number = Math.floor(Date.now() / 1000),
): Promise<Result<VerifiedEnclave, VerifyError>> {
  const att = await fetchAttestation(target);
  if (!att.ok) return att;

  const nonce = b64urlToBytesStrict(att.value.nonce, 32);
  const ephPub = b64urlToBytesStrict(att.value.eph_pub, 32);
  if (!nonce || !ephPub) return err({ code: "attestation-malformed", detail: "quote/nonce/eph_pub" });
  // A build with account code takes only a server with a key of its own: it
  // never sends the owner key. A build without could not add such a key.
  const sessionKey = att.value.session_key?.toLowerCase() ?? null;
  if (Boolean(sessionKey) !== Boolean(profile.accountImplementation)) {
    return err({ code: "attestation-malformed", detail: "session_key" });
  }

  const checked = await checkMachine(
    att.value,
    expectedReportData(target.cs, ephPub, att.value.assistant, nonce, att.value.session_key),
    `${enclaveBaseUrl(target)}/connect/${encodeURIComponent(target.cs)}/collateral`,
    profile,
    nowSecs,
  );
  if (!checked.ok) return checked;

  const enclave = Object.freeze({
    target,
    ephPub,
    ...checked.value,
    assistant: assistantName(att.value.assistant)!,
    sessionKey,
  }) as unknown as VerifiedEnclave;
  VERIFIED_ENCLAVES.add(enclave);
  return ok(enclave);
}

const VERIFIED_SERVERS = new WeakSet<object>();

/** Throws unless `runSettingsCheck` returned this very object. */
export function assertVerifiedServer(server: VerifiedServer): void {
  if (typeof server !== "object" || server === null || !VERIFIED_SERVERS.has(server)) {
    throw new Error("not a checked server; nothing was sent");
  }
}

/** The same checks without a connect session, over a nonce made here. */
export async function runSettingsCheck(
  host: string,
  profile: ConnectProfile,
  nowSecs: number = Math.floor(Date.now() / 1000),
): Promise<Result<VerifiedServer, VerifyError>> {
  const base = enclaveBaseUrl({ cs: "", host });
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const proof = await fetchSettingsProof(base, nonce);
  if (!proof.ok) return proof;
  const ephPub = b64urlToBytesStrict(proof.value.eph_pub, 32)!; // parsed above

  const checked = await checkMachine(
    proof.value,
    settingsReportData(ephPub, nonce),
    `${base}/connections/collateral`,
    profile,
    nowSecs,
  );
  if (!checked.ok) return checked;

  const server = Object.freeze({ base, host, ephPub }) as unknown as VerifiedServer;
  VERIFIED_SERVERS.add(server);
  return ok(server);
}
