/**
 * dstack RTMR3 replay. Written here rather than taken from a
 * library: `@phala/dstack-sdk` `replayRtmrs` is Node-only and trusts the
 * supplied digests, and `@phala/aci-verifier` reads `compose-hash` from an
 * unverified field.
 *
 * Algorithm (dstack `cc-eventlog/src/runtime_events.rs`):
 *   mr = 48 zero bytes
 *   for each IMR-3 event:  mr = SHA-384(mr ‖ digest)
 * Every IMR-3 event must be a dstack runtime event (type 0x08000001), and its
 * digest is RECOMPUTED from the event's name + payload, never read from the
 * log. The digest:
 *   V1: SHA-384(u32le(0x08000001) ‖ ":" ‖ name ‖ ":" ‖ payload)
 *   V2: SHA-384(JCS({"name","payload": hex,"type": 134217729}))
 * and must also equal the advertised `digest` (a mismatch is a tampered log).
 *
 * `app-id`, `compose-hash`, `key-provider`, `os-image-hash` and
 * `storage-encrypted` are captured only from events BEFORE `system-ready`
 * (later events are application-controlled), so a log without `system-ready`
 * is rejected; so is a duplicate of any of them.
 */
import { sha384 } from "@noble/hashes/sha512";
import { bytesEqual, concatBytes, hexToBytesStrict, toHex } from "./bytes";
import { err, ok, type Result, type TdxEvent, type VerifyError } from "./types";

export const DSTACK_RUNTIME_EVENT_TYPE = 0x08000001;
export const CAPTURED_EVENTS = ["app-id", "compose-hash", "key-provider", "os-image-hash", "storage-encrypted"] as const;
const RTMR_BYTES = 48;

function invalid(detail: string): { ok: false; error: VerifyError } {
  return err({ code: "event-log-invalid", detail });
}

/** Parse and shape-check a dstack `event_log` JSON string. */
export function parseEventLog(eventLogJson: string): Result<TdxEvent[], VerifyError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(eventLogJson);
  } catch {
    return invalid("event_log is not JSON");
  }
  if (!Array.isArray(parsed)) return invalid("event_log is not an array");
  const events: TdxEvent[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const e = parsed[i] as Record<string, unknown> | null;
    if (typeof e !== "object" || e === null) return invalid(`event ${i} is not an object`);
    const { imr, event_type, digest, event, event_payload, version, preimage } = e;
    if (typeof imr !== "number" || !Number.isInteger(imr) || imr < 0 || imr > 3) return invalid(`event ${i}: bad imr`);
    if (typeof event_type !== "number" || !Number.isInteger(event_type) || event_type < 0 || event_type > 0xffffffff) {
      return invalid(`event ${i}: bad event_type`);
    }
    if (typeof digest !== "string" || typeof event !== "string" || typeof event_payload !== "string") {
      return invalid(`event ${i}: bad field types`);
    }
    if (version !== undefined && version !== 1 && version !== 2) return invalid(`event ${i}: unknown version`);
    if (preimage !== undefined && typeof preimage !== "string") return invalid(`event ${i}: bad preimage`);
    events.push({
      imr,
      event_type,
      digest,
      event,
      event_payload,
      ...(version !== undefined ? { version } : {}),
      ...(preimage !== undefined ? { preimage } : {}),
    });
  }
  return ok(events);
}

/** V1 digest pre-image: u32le(type) ‖ ":" ‖ name ‖ ":" ‖ payload. */
export function runtimeEventPreimageV1(name: string, payload: Uint8Array): Uint8Array {
  const typeLe = new Uint8Array(4);
  new DataView(typeLe.buffer).setUint32(0, DSTACK_RUNTIME_EVENT_TYPE, true);
  const colon = new Uint8Array([0x3a]);
  return concatBytes(typeLe, colon, new TextEncoder().encode(name), colon, payload);
}

/** V2 digest pre-image: RFC 8785 (JCS) form — keys sorted name, payload, type. */
export function runtimeEventCanonicalV2(name: string, payload: Uint8Array): string {
  return `{"name":${JSON.stringify(name)},"payload":"${toHex(payload)}","type":${DSTACK_RUNTIME_EVENT_TYPE}}`;
}

export function replayRtmr3(
  events: TdxEvent[],
): Result<{ rtmr3: Uint8Array; events: Map<string, Uint8Array> }, VerifyError> {
  let mr: Uint8Array = new Uint8Array(RTMR_BYTES);
  const captured = new Map<string, Uint8Array>();
  let beforeSystemReady = true;

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.imr !== 3) continue;
    const advertised = hexToBytesStrict(e.digest, RTMR_BYTES);
    if (!advertised) return invalid(`event ${i}: digest is not 48 bytes of hex`);

    if (e.event_type !== DSTACK_RUNTIME_EVENT_TYPE) return invalid(`event ${i}: not a dstack runtime event`);
    const payload = hexToBytesStrict(e.event_payload);
    if (!payload) return invalid(`event ${i}: payload is not hex`);
    let preimage: Uint8Array;
    if ((e.version ?? 1) === 1) {
      // ":" separates the parts of the pre-image.
      if (e.event.includes(":")) return invalid(`event ${i}: ":" in an event name`);
      preimage = runtimeEventPreimageV1(e.event, payload);
    } else {
      preimage = new TextEncoder().encode(runtimeEventCanonicalV2(e.event, payload));
      if (e.preimage !== undefined && e.preimage.toLowerCase() !== toHex(preimage)) {
        return invalid(`event ${i}: V2 preimage is not canonical`);
      }
    }
    const digest = sha384(preimage);
    if (!bytesEqual(digest, advertised)) return invalid(`event ${i} (${e.event}): digest does not match its content`);

    if (beforeSystemReady) {
      if (e.event === "system-ready") {
        beforeSystemReady = false;
      } else if ((CAPTURED_EVENTS as readonly string[]).includes(e.event)) {
        if (captured.has(e.event)) return invalid(`duplicate ${e.event} event`);
        captured.set(e.event, payload);
      }
    }
    mr = sha384(concatBytes(mr, digest));
  }
  if (beforeSystemReady) return invalid("no system-ready event");
  return ok({ rtmr3: mr, events: captured });
}
