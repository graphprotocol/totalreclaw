/**
 * The server's proof. For one connect session:
 *   1. the TDX quote is Intel-signed and meets our TCB policy (dcap.ts),
 *   2. its report_data binds THIS session, one-time key and assistant:
 *        report_data = SHA-256("tr-connect-v2" ‖ cs ‖ eph_pub ‖ assistant) ‖ nonce
 *      A server with a key of its own per session names it (`session_key`) and
 *      binds its 20 bytes too:
 *        report_data = SHA-256("tr-connect-v3" ‖ cs ‖ eph_pub ‖ key ‖ assistant) ‖ nonce
 *   3. the event log replays to the quote's RTMR3 (rtmr3.ts),
 *   4. the compose hash in the response is the one measured into RTMR3, and
 *   5. the machine's disk is encrypted.
 * For Settings, without a session: report_data = SHA-256("tr-settings-v1" ‖
 * eph_pub) ‖ nonce, with a nonce of this page; 1, 3, 4 and 5 are the same.
 * Whether that version is approved is checked in check.ts. All fail closed.
 */
import { sha256 } from "@noble/hashes/sha256";
import { assistantName, enclaveBaseUrl } from "./config";
import { verifyQuote, type Collateral } from "./dcap";
import { parseEventLog, replayRtmr3 } from "./rtmr3";
import { b64urlEncode } from "../base64url";
import { b64urlToBytesStrict, bytesEqual, concatBytes, hexToBytesStrict, toHex } from "./bytes";
import {
  err,
  ok,
  type AttestationResp,
  type ConnectTarget,
  type MachineProof,
  type Policy,
  type Result,
  type Verified,
  type VerifyError,
} from "./types";

export const CONNECT_REPORT_DATA_DOMAIN = "tr-connect-v2";

export const SESSION_KEY_REPORT_DATA_DOMAIN = "tr-connect-v3";

/**
 * The 64-byte report_data the enclave's per-session quote must carry.
 * `sessionKey` is the server's key address (`0x` and 40 hex), when it has one.
 */
export function expectedReportData(
  cs: string,
  ephPub: Uint8Array,
  assistant: string,
  nonce: Uint8Array,
  sessionKey?: string,
): Uint8Array {
  const enc = new TextEncoder();
  const key = sessionKey === undefined ? new Uint8Array(0) : hexToBytesStrict(sessionKey.slice(2).toLowerCase())!;
  const domain = sessionKey === undefined ? CONNECT_REPORT_DATA_DOMAIN : SESSION_KEY_REPORT_DATA_DOMAIN;
  const binding = sha256(concatBytes(enc.encode(domain), enc.encode(cs), ephPub, key, enc.encode(assistant)));
  return concatBytes(binding, nonce);
}

export const SETTINGS_REPORT_DATA_DOMAIN = "tr-settings-v1";

/** The report_data of the server's proof for Settings. */
export function settingsReportData(ephPub: Uint8Array, nonce: Uint8Array): Uint8Array {
  return concatBytes(sha256(concatBytes(new TextEncoder().encode(SETTINGS_REPORT_DATA_DOMAIN), ephPub)), nonce);
}

const HEX64_RE = /^[0-9a-f]{64}$/;

/** Strict shape check of the fields every proof has. */
export function parseMachineProof(json: unknown): Result<MachineProof, VerifyError> {
  const bad = (detail: string) => err<VerifyError>({ code: "attestation-malformed", detail });
  if (typeof json !== "object" || json === null) return bad("not an object");
  const r = json as Record<string, unknown>;
  const str = (k: string): string | null => (typeof r[k] === "string" ? (r[k] as string) : null);

  const quoteRaw = str("quote");
  if (!quoteRaw) return bad("quote");
  const quote = (quoteRaw.startsWith("0x") ? quoteRaw.slice(2) : quoteRaw).toLowerCase();
  if (quote.length < 2 || !hexToBytesStrict(quote)) return bad("quote");

  const event_log = str("event_log");
  if (event_log === null) return bad("event_log");

  const compose_hash = str("compose_hash")?.toLowerCase() ?? "";
  if (!HEX64_RE.test(compose_hash)) return bad("compose_hash");
  const os_image_hash = str("os_image_hash")?.toLowerCase() ?? "";
  if (!HEX64_RE.test(os_image_hash)) return bad("os_image_hash");

  const eph_pub = str("eph_pub") ?? "";
  if (!b64urlToBytesStrict(eph_pub, 32)) return bad("eph_pub");
  const nonce = str("nonce") ?? "";
  if (!b64urlToBytesStrict(nonce, 32)) return bad("nonce");

  return ok({ quote, event_log, compose_hash, os_image_hash, eph_pub, nonce });
}

/** Strict shape check of the attestation JSON. */
export function parseAttestationResp(json: unknown): Result<AttestationResp, VerifyError> {
  const bad = (detail: string) => err<VerifyError>({ code: "attestation-malformed", detail });
  const machine = parseMachineProof(json);
  if (!machine.ok) return machine;
  const r = json as Record<string, unknown>;

  const assistant = typeof r.assistant === "string" ? r.assistant : "";
  if (!assistantName(assistant)) return bad("assistant");

  const sessionKey = r.session_key;
  if (sessionKey !== undefined && !(typeof sessionKey === "string" && /^0x[0-9a-fA-F]{40}$/.test(sessionKey))) {
    return bad("session_key");
  }

  return ok({
    ...machine.value,
    assistant,
    ...(sessionKey === undefined ? {} : { session_key: sessionKey }),
  });
}

async function getProof(url: string, timeoutMs: number): Promise<Result<Response, VerifyError>> {
  try {
    return ok(
      await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
  } catch (e) {
    return err({ code: "attestation-unreachable", detail: e instanceof Error ? e.message : String(e) });
  }
}

async function readProof<T>(res: Response, parse: (json: unknown) => Result<T, VerifyError>): Promise<Result<T, VerifyError>> {
  if (!res.ok) return err({ code: "attestation-unreachable", detail: `HTTP ${res.status}` });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return err({ code: "attestation-malformed", detail: "body is not JSON" });
  }
  return parse(json);
}

/** `GET https://{host}/connect/{cs}/attestation`. */
export async function fetchAttestation(
  target: ConnectTarget,
  timeoutMs = 15_000,
): Promise<Result<AttestationResp, VerifyError>> {
  const url = `${enclaveBaseUrl(target)}/connect/${encodeURIComponent(target.cs)}/attestation`;
  const res = await getProof(url, timeoutMs);
  if (!res.ok) return res;
  const { status } = res.value;
  // The server answers 404 or 410 for a session it does not have.
  if (status === 404 || status === 410) return err({ code: "link-dead", detail: `HTTP ${status}` });
  return readProof(res.value, parseAttestationResp);
}

/** `GET {base}/connections/proof?nonce=`: the proof for Settings, over this page's nonce. */
export async function fetchSettingsProof(
  base: string,
  nonce: Uint8Array,
  timeoutMs = 15_000,
): Promise<Result<MachineProof, VerifyError>> {
  const res = await getProof(`${base}/connections/proof?nonce=${b64urlEncode(nonce)}`, timeoutMs);
  return res.ok ? readProof(res.value, parseMachineProof) : res;
}

/**
 * Verify an attestation for connect session `expect.id`. `collateral` and
 * `nowSecs` are explicit so tests can pin them; production passes the
 * collateral from `fetchCollateral` and `Date.now()/1000`.
 */
export async function verifyEnclaveAttestation(
  att: AttestationResp,
  expect: { id: string; nonce: Uint8Array },
  policy: Policy,
  collateral: Collateral,
  nowSecs: number,
): Promise<Result<Verified, VerifyError>> {
  const ephPub = b64urlToBytesStrict(att.eph_pub, 32);
  if (!ephPub || expect.nonce.length !== 32) {
    return err({ code: "attestation-malformed", detail: "quote/eph_pub/nonce" });
  }
  const want = expectedReportData(expect.id, ephPub, att.assistant, expect.nonce, att.session_key);
  return verifyMachine(att, want, policy, collateral, nowSecs);
}

/** Checks 1 and 3 to 5 of a proof whose report_data must be `wantReportData`. */
export async function verifyMachine(
  att: MachineProof,
  wantReportData: Uint8Array,
  policy: Policy,
  collateral: Collateral,
  nowSecs: number,
): Promise<Result<Verified, VerifyError>> {
  const quoteBytes = hexToBytesStrict(att.quote);
  if (!quoteBytes) return err({ code: "attestation-malformed", detail: "quote/eph_pub/nonce" });

  const quote = await verifyQuote(quoteBytes, collateral, nowSecs, policy);
  if (!quote.ok) return quote;

  if (!bytesEqual(quote.value.reportData, wantReportData)) {
    return err({ code: "report-data-mismatch" });
  }

  const events = parseEventLog(att.event_log);
  if (!events.ok) return events;
  const replay = replayRtmr3(events.value);
  if (!replay.ok) return replay;
  if (toHex(replay.value.rtmr3) !== quote.value.rtmr[3]) {
    return err({ code: "rtmr3-mismatch" });
  }

  const composeHash = replay.value.events.get("compose-hash");
  if (!composeHash || composeHash.length !== 32) {
    return err({ code: "event-log-invalid", detail: "no 32-byte compose-hash event before system-ready" });
  }
  if (toHex(composeHash) !== att.compose_hash) return err({ code: "compose-hash-mismatch" });

  const appId = replay.value.events.get("app-id");
  if (!appId || appId.length === 0) return err({ code: "event-log-invalid", detail: "no app-id event" });

  const storage = replay.value.events.get("storage-encrypted");
  if (!storage || new TextDecoder().decode(storage) !== "1") return err({ code: "storage-not-encrypted" });

  const osImage = replay.value.events.get("os-image-hash");
  const keyProvider = replay.value.events.get("key-provider");

  return ok({
    tcb: quote.value.tcb,
    advisories: quote.value.advisories,
    tcbEvalNum: quote.value.tcbEvalNum,
    mrtd: quote.value.mrtd,
    rtmr: quote.value.rtmr,
    appId: toHex(appId),
    composeHash: toHex(composeHash),
    ...(osImage ? { osImageHash: toHex(osImage) } : {}),
    ...(keyProvider ? { keyProvider: new TextDecoder().decode(keyProvider) } : {}),
  });
}
