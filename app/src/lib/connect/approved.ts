/**
 * Is the checked server an approved version? Every measured value must equal
 * one entry of the list that is fixed in the app.
 */
import type { ApprovedMeasurement, AttestationResp, Verified } from "./types";

/** `name` of a dstack key-provider event payload (`{"name":"kms","id":"…"}`), or null. */
export function keyProviderName(payload: string | undefined): string | null {
  if (!payload) return null;
  try {
    const name = (JSON.parse(payload) as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

export function findApproved(
  v: Verified,
  att: AttestationResp,
  approved: readonly ApprovedMeasurement[],
): ApprovedMeasurement | null {
  // No key-provider event, an unreadable one, or another provider: not approved.
  const keyProvider = keyProviderName(v.keyProvider);
  return (
    approved.find(
      (m) =>
        m.mrtd === v.mrtd &&
        m.rtmr0 === v.rtmr[0] &&
        m.rtmr1 === v.rtmr[1] &&
        m.rtmr2 === v.rtmr[2] &&
        m.compose_hash === v.composeHash &&
        m.os_image_hash === att.os_image_hash &&
        (v.osImageHash === undefined || m.os_image_hash === v.osImageHash) &&
        m.key_provider === keyProvider &&
        (m.app_id === undefined || m.app_id === v.appId),
    ) ?? null
  );
}
