/**
 * Test-only stand-in for the server (imported by *.test.ts only).
 *
 * It serves `/connect/{cs}/attestation`, `/invitation` and `/complete`, and
 * opens what is sent with its own private key, as the server would. A real Intel signature
 * cannot be made here, so tests that use it also mock `./dcap`'s
 * `verifyQuote` to return `mock.quoteCheck`; the real path is covered by
 * dcap.test.ts with Intel's sample quote.
 *
 * The server's X25519 key is the RFC 7748 §6.1 "Bob" public test vector.
 */
import { vi } from "vitest";
import { x25519 } from "@noble/curves/ed25519";
import { sha384 } from "@noble/hashes/sha512";
import { expectedReportData } from "./attestation";
import { DSTACK_RUNTIME_EVENT_TYPE, replayRtmr3, runtimeEventPreimageV1 } from "./rtmr3";
import { toHex } from "./bytes";
import { openPairV2WithNodeCrypto } from "./pair-open.test-util";
import { STAGING_PROFILE } from "./config";
import type { QuoteCheck } from "./dcap";
import type { ApprovedMeasurement, AttestationResp, ConnectProfile, TdxEvent } from "./types";

export const MOCK_CS = "Q0FGRUNBRkVDQUZFQ0FGRQ";
export const MOCK_HOST = "enclave-staging.totalreclaw.xyz";
export const MOCK_ENCLAVE_SECRET = new Uint8Array(
  Buffer.from("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb", "hex"),
);
export const MOCK_NONCE = new Uint8Array(32).fill(7);
export const MOCK_COMPOSE_HASH = "c0".repeat(32);
export const MOCK_OS_IMAGE_HASH = "05".repeat(32);
export const MOCK_MRTD = "d1".repeat(48);
export const MOCK_RTMR = ["e0".repeat(48), "e1".repeat(48), "e2".repeat(48)] as const;
export const MOCK_APP_ID = "a1".repeat(20);
/** The token the stand-in's /complete returns (32 bytes, 0x01…0x20). */
export const MOCK_CONTINUE_TOKEN = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64url");
export const MOCK_KEY_PROVIDER = '{"name":"kms","id":"6d6f636b"}';

export const MOCK_APPROVED: ApprovedMeasurement = {
  id: "test",
  compose_hash: MOCK_COMPOSE_HASH,
  os_image_hash: MOCK_OS_IMAGE_HASH,
  mrtd: MOCK_MRTD,
  rtmr0: MOCK_RTMR[0],
  rtmr1: MOCK_RTMR[1],
  rtmr2: MOCK_RTMR[2],
  key_provider: "kms",
  key_provider_id: "6d6f636b",
  app_id: MOCK_APP_ID,
};

/** The account the page tests' relay answers with. */
export const MOCK_ACCOUNT = "0x2c0cf74b2b76110708ca431796367779e3738250";

/** The staging profile with the stand-in's version approved and the test account listed. */
export const MOCK_PROFILE: ConnectProfile = {
  ...STAGING_PROFILE,
  approved: [MOCK_APPROVED],
  ownerKeyAccounts: [MOCK_ACCOUNT],
};

export function v1Event(name: string, payloadHex: string): TdxEvent {
  const payload = new Uint8Array(Buffer.from(payloadHex, "hex"));
  return {
    imr: 3,
    event_type: DSTACK_RUNTIME_EVENT_TYPE,
    digest: toHex(sha384(runtimeEventPreimageV1(name, payload))),
    event: name,
    event_payload: payloadHex,
  };
}

export interface MockEnclave {
  att: AttestationResp;
  quoteCheck: QuoteCheck;
}

const hexOf = (text: string) => Buffer.from(text).toString("hex");

export function buildMockEnclave(
  opts: {
    composeHashInEvents?: string;
    bindCs?: string;
    storageEncrypted?: string | null;
    assistant?: string;
    /** The server's key for this session, as a server with server keys names it. */
    sessionKey?: string;
  } = {},
): MockEnclave {
  const ephPub = x25519.getPublicKey(MOCK_ENCLAVE_SECRET);
  const storage = opts.storageEncrypted === undefined ? "1" : opts.storageEncrypted;
  const events = [
    v1Event("system-preparing", ""),
    v1Event("app-id", MOCK_APP_ID),
    v1Event("compose-hash", opts.composeHashInEvents ?? MOCK_COMPOSE_HASH),
    v1Event("key-provider", hexOf(MOCK_KEY_PROVIDER)),
    ...(storage === null ? [] : [v1Event("storage-encrypted", hexOf(storage))]),
    v1Event("system-ready", ""),
  ];
  const replay = replayRtmr3(events);
  if (!replay.ok) throw new Error("mock event log does not replay");
  const att: AttestationResp = {
    quote: "04000200" + "00".repeat(60),
    event_log: JSON.stringify(events),
    compose_hash: MOCK_COMPOSE_HASH,
    os_image_hash: MOCK_OS_IMAGE_HASH,
    eph_pub: Buffer.from(ephPub).toString("base64url"),
    nonce: Buffer.from(MOCK_NONCE).toString("base64url"),
    assistant: opts.assistant ?? "grok",
    ...(opts.sessionKey ? { session_key: opts.sessionKey } : {}),
  };
  const quoteCheck: QuoteCheck = {
    tcb: "UpToDate",
    advisories: [],
    tcbEvalNum: 20,
    mrtd: MOCK_MRTD,
    rtmr: [MOCK_RTMR[0], MOCK_RTMR[1], MOCK_RTMR[2], toHex(replay.value.rtmr3)],
    reportData: expectedReportData(opts.bindCs ?? MOCK_CS, ephPub, att.assistant, MOCK_NONCE, opts.sessionKey),
  };
  return { att, quoteCheck };
}

export interface MockServer {
  /** What the server could read of each /complete. */
  received: string[];
  calls: { url: string; method: string; body: string }[];
}

/** Answer the server's requests; every other URL goes to `rest` (404 without it). */
export function stubEnclaveFetch(
  mock: MockEnclave,
  opts: {
    completeStatus?: number;
    /** Raw 200 body of /complete. */
    completeBody?: string;
    attestation?: () => Response;
    /** One answer per /complete, in order; null or past the end: as usual. */
    completes?: (Response | null)[];
    /** One answer per /invitation, in order; null or past the end: 204, go on. */
    admits?: (Response | null)[];
    rest?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  } = {},
): MockServer {
  const server: MockServer = { received: [], calls: [] };
  let asked = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      server.calls.push({ url, method: init?.method ?? "GET", body });
      const base = `https://${MOCK_HOST}/connect/${MOCK_CS}`;
      if (url === `${base}/attestation`) {
        return opts.attestation ? opts.attestation() : new Response(JSON.stringify(mock.att), { status: 200 });
      }
      if (url === `${base}/invitation`) {
        return opts.admits?.[asked++]?.clone() ?? new Response(null, { status: 204 });
      }
      if (url === `${base}/complete`) {
        const sent = JSON.parse(body) as { client_pubkey: string; nonce: string; ciphertext: string };
        server.received.push(
          openPairV2WithNodeCrypto({
            enclavePrivateKey: MOCK_ENCLAVE_SECRET,
            clientPubB64: sent.client_pubkey,
            sid: MOCK_CS,
            nonceB64: sent.nonce,
            ciphertextB64: sent.ciphertext,
          }).toString("utf8"),
        );
        const scripted = opts.completes?.[server.received.length - 1];
        if (scripted) return scripted.clone();
        const status = opts.completeStatus ?? 200;
        if (status !== 200) return new Response(null, { status });
        return new Response(opts.completeBody ?? JSON.stringify({ v: 1, continue_token: MOCK_CONTINUE_TOKEN }), {
          status,
        });
      }
      return opts.rest ? opts.rest(url, init) : new Response("not found", { status: 404 });
    }),
  );
  return server;
}
