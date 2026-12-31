/**
 * Unlock / recovery error taxonomy (spa-passkey-unlock.md §9, G-5).
 *
 * Replaces the raw `e.message` banner UnlockPage used to render — users
 * could not tell "you cancelled" from "your device can't do this" from
 * internal exception text. Pure + fully unit-testable; UnlockPage is thin
 * wiring around this.
 */
import { PrfUnsupportedError } from "./auth/passkey";
import { SignInError } from "./auth/signIn";
import { OtherVaultOnDeviceError } from "./vault/idb";
import { ServiceError } from "./pageError";

export type UnlockErrorKind =
  | "cancelled"
  | "prf-unsupported"
  | "unwrap-failed"
  | "other-vault"
  | "sign-in"
  | "service"
  | "offline"
  | "unknown";

export interface MappedUnlockError {
  kind: UnlockErrorKind;
  /** User-facing sentence — never the raw exception message except where it already is one (PrfUnsupportedError). */
  message: string;
}

const UNWRAP_FAILED_MESSAGE = "Couldn’t unlock on this device. Try your recovery phrase.";

/** Map an exception thrown by unlock() / unlockWithPhrase() to a taxonomy entry. */
export function mapUnlockError(e: unknown): MappedUnlockError {
  if (e instanceof PrfUnsupportedError) {
    // §5.2 of webauthn-prf-support-matrix.md specs a fuller platform-detected
    // variant of this message; out of Phase 1's explicit step list (design
    // memo §9) — this surfaces the existing PrfUnsupportedError sentence.
    return { kind: "prf-unsupported", message: e.message };
  }
  // The relay refused the sign-in, or could not be reached for it.
  if (e instanceof SignInError) {
    return { kind: "sign-in", message: e.message };
  }
  if (e instanceof OtherVaultOnDeviceError) {
    return { kind: "other-vault", message: e.message };
  }
  // A request failed, so this is not about the record or the phrase.
  if (e instanceof ServiceError) {
    return { kind: "service", message: e.message };
  }
  // Cancellation / timeout: the DOMException the WebAuthn API throws, or the
  // existing null-credential path in passkey.ts, which raises a plain Error
  // whose message contains "cancelled".
  if (e instanceof DOMException && e.name === "NotAllowedError") {
    return { kind: "cancelled", message: "Unlock cancelled." };
  }
  if (e instanceof Error && /cancelled/i.test(e.message)) {
    return { kind: "cancelled", message: "Unlock cancelled." };
  }
  // `fetch()` rejects with a TypeError when the network is unreachable
  // (Chrome: "Failed to fetch"; Firefox: "NetworkError when attempting to
  // fetch resource"). A relay-side non-2xx surfaces as a thrown Error with
  // a status code instead, which falls through to the context default below
  // rather than being misreported as "offline".
  if (e instanceof TypeError) {
    return { kind: "offline", message: "We can’t reach TotalReclaw right now." };
  }
  // Everything else reaching here is, by elimination, an AEAD failure
  // (tamper/corruption/wrong key).
  return { kind: "unwrap-failed", message: UNWRAP_FAILED_MESSAGE };
}
