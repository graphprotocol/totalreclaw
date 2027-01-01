/**
 * Is the checked server an approved version? Every measured value must equal
 * one entry of the list that is fixed in the app.
 */
import type { ApprovedMeasurement, AttestationResp, Verified } from "./types";

/** A dstack key-provider event payload, `{"name":"kms","id":"…"}`, or null. */
function parseKeyProvider(payload: string | undefined): { name: string; id: string } | null {
  if (!payload) return null;
  try {
    const { name, id } = JSON.parse(payload) as { name?: unknown; id?: unknown };
    return typeof name === "string" && typeof id === "string" ? { name, id } : null;
  } catch {
    return null;
  }
}

export function findApproved(
  v: Verified,
  att: AttestationResp,
  approved: readonly ApprovedMeasurement[],
): ApprovedMeasurement | null {
  // No key-provider event, an unreadable one, or another key service: not approved.
  const keyProvider = parseKeyProvider(v.keyProvider);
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
        m.key_provider === keyProvider?.name &&
        m.key_provider_id === keyProvider.id &&
        m.app_id === v.appId,
    ) ?? null
  );
}
