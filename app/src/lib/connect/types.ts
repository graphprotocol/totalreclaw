/**
 * Connect page of the hosted version: shared types.
 * Wire contract: docs/specs/totalreclaw/hosted-connect.md.
 *
 * L3 — phrase-safety. Nothing in this file holds key material.
 */

/** A value or a typed error. Checking code does not throw for an expected failure. */
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

/** Lowercase hex, no `0x` prefix. */
export type Hex = string;

/** Intel TCB status strings, as `@phala/dcap-qvl` reports them. */
export type TcbStatus =
  | "UpToDate"
  | "SWHardeningNeeded"
  | "ConfigurationNeeded"
  | "ConfigurationAndSWHardeningNeeded"
  | "OutOfDate"
  | "OutOfDateConfigurationNeeded"
  | "TDRelaunchAdvised"
  | "TDRelaunchAdvisedConfigurationNeeded"
  | "Revoked"
  | "Unknown";

/** Why the page refuses to send anything. Each stops the flow. */
export type VerifyErrorCode =
  | "bad-link"
  | "host-not-allowed"
  | "link-dead"
  | "attestation-unreachable"
  | "attestation-malformed"
  | "collateral-unavailable"
  | "quote-invalid"
  | "clock-skew"
  | "tcb-rejected"
  | "stale-collateral"
  | "debug-or-seam"
  | "report-data-mismatch"
  | "event-log-invalid"
  | "rtmr3-mismatch"
  | "compose-hash-mismatch"
  | "storage-not-encrypted"
  | "measurement-not-approved";

/** `detail` is public diagnostics for the console: never a phrase, key or ciphertext. */
export interface VerifyError {
  code: VerifyErrorCode;
  detail?: string;
}

/** A quote of the server's machine and what it is compared with. */
export interface MachineProof {
  /** TDX quote, hex (dstack GetQuote form). */
  quote: Hex;
  /** JSON string: array of TDX events (dstack GetQuote `event_log`). */
  event_log: string;
  /** 32-byte compose hash. Must equal the `compose-hash` RTMR3 event. */
  compose_hash: Hex;
  /** 32-byte OS image hash. */
  os_image_hash: Hex;
  /** X25519 public key of the server, base64url without padding, 32 bytes. */
  eph_pub: string;
  /** The nonce in the report_data, base64url without padding, 32 bytes. */
  nonce: string;
}

/** `GET https://{host}/connect/{cs}/attestation`: `eph_pub` and `nonce` are per session. */
export interface AttestationResp extends MachineProof {
  /** Which assistant connects: an id from the page's own list (config.ts). */
  assistant: string;
  /** The address of the server's key for this session, from a server that has one. */
  session_key?: string;
}

/** One entry of a dstack TDX event log. */
export interface TdxEvent {
  imr: number;
  event_type: number;
  digest: Hex;
  event: string;
  event_payload: Hex;
  /** dstack runtime-event digest version: absent or 1 = V1, 2 = V2 (JCS). */
  version?: number;
  /** V2 only: hex of the exact bytes hashed into `digest`. */
  preimage?: Hex;
}

export interface Policy {
  allowedTcb: readonly TcbStatus[];
  minTcbEvalNum: number;
  pccs: "phala" | "proxy" | "phala-then-proxy";
}

/** What a passed quote and event-log check proves. All hex lowercase. */
export interface Verified {
  tcb: TcbStatus;
  advisories: string[];
  tcbEvalNum: number;
  mrtd: Hex;
  rtmr: [Hex, Hex, Hex, Hex];
  appId: Hex;
  composeHash: Hex;
  osImageHash?: Hex;
  keyProvider?: string;
}

/** One version of the server that the page may send keys to. */
export interface ApprovedMeasurement {
  id: string;
  compose_hash: Hex;
  os_image_hash: Hex;
  mrtd: Hex;
  rtmr0: Hex;
  rtmr1: Hex;
  rtmr2: Hex;
  /** The `name` of the dstack `key-provider` event, for example "kms". */
  key_provider: string;
  /** The `id` of that event: which key service gives the server its disk key. */
  key_provider_id: string;
  /** The dstack app id. */
  app_id: Hex;
}

/** The `#cs=…&host=…` part of the link the server sends the browser to. */
export interface ConnectTarget {
  /** Connect-session id, base64url. */
  cs: string;
  /** Server host, lowercase, from the profile's list. */
  host: string;
}

export interface ConnectProfile {
  /** "local": a build for runs on one machine, with the stand-in proof. */
  env: "staging" | "local";
  enclaveHosts: readonly string[];
  policy: Policy;
  approved: readonly ApprovedMeasurement[];
  /**
   * The accounts whose owner key may be sent, since the key opens the whole
   * vault. Nobody else gets past the test-page sentence, and no new vault is
   * offered: it could not be on the list. null: no list is in force.
   */
  ownerKeyAccounts: readonly string[] | null;
  /**
   * The account code that takes server keys. null: this build has no server
   * keys. Only a local build has one until that code has been reviewed.
   */
  accountImplementation: string | null;
  /** The one contract that a server key may write to. */
  dataContract: string;
  chainId: number;
}

declare const verifiedEnclaveBrand: unique symbol;

/**
 * A server that passed every check. Only `runAttestationCheck` (check.ts)
 * makes one, and the send functions take only this type.
 */
export type VerifiedEnclave = {
  readonly target: ConnectTarget;
  /** The X25519 key bound into the checked quote's report_data. */
  readonly ephPub: Uint8Array;
  readonly verified: Verified;
  readonly measurementId: string;
  /** The name the page shows, from its own list. */
  readonly assistant: string;
  /**
   * The address of the server's key for this session, bound into the proof and
   * lower case. Null: the server works with the owner's key.
   */
  readonly sessionKey: string | null;
} & { readonly [verifiedEnclaveBrand]: true };

declare const verifiedServerBrand: unique symbol;

/**
 * A server whose proof for Settings passed every check. Only `runSettingsCheck`
 * (check.ts) creates it, and nothing signed is sent without it.
 */
export type VerifiedServer = {
  /** `https://host`, or the local server of a local build. */
  readonly base: string;
  readonly host: string;
  /** The X25519 key bound into the checked quote's report_data. */
  readonly ephPub: Uint8Array;
} & { readonly [verifiedServerBrand]: true };
