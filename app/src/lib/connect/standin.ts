/**
 * LOCAL BUILDS ONLY (config.ts `hasStandIn`). The server on this machine has no
 * Intel quote: it sends `tr-dev-quote` followed by the report_data. This checks
 * that the server bound this session, key and assistant, and nothing else. It
 * proves nothing about the machine. check.ts loads it in a local build only,
 * and src/connectBuild.test.ts reads the other builds for it.
 */
import { expectedReportData } from "./attestation";
import { b64urlToBytesStrict, bytesEqual, concatBytes, hexToBytesStrict } from "./bytes";
import { err, ok, type AttestationResp, type Result, type Verified, type VerifyError } from "./types";

const PREFIX = "tr-dev-quote";

export function verifyStandIn(
  att: AttestationResp,
  expect: { id: string; nonce: Uint8Array },
): Result<Verified, VerifyError> {
  const quote = hexToBytesStrict(att.quote);
  const ephPub = b64urlToBytesStrict(att.eph_pub, 32);
  if (!quote || !ephPub) return err({ code: "attestation-malformed", detail: "quote/eph_pub" });
  const want = concatBytes(
    new TextEncoder().encode(PREFIX),
    expectedReportData(expect.id, ephPub, att.assistant, expect.nonce, att.session_key),
  );
  if (!bytesEqual(quote, want)) return err({ code: "report-data-mismatch" });
  const none = "00".repeat(48);
  return ok({
    tcb: "UpToDate",
    advisories: [],
    tcbEvalNum: 0,
    mrtd: none,
    rtmr: [none, none, none, none],
    appId: "",
    composeHash: att.compose_hash,
  });
}
