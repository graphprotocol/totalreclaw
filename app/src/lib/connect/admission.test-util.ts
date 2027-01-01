/** Reads a first call as the server does (docs/specs/totalreclaw/hosted-connect.md). */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

/** The address that signed the four lines for this host and sign-in. */
export function ownerOfAdmission(
  { owner, signature }: { owner: string; signature: string },
  host: string,
  cs: string,
): string {
  const message = new TextEncoder().encode(
    `totalreclaw-invitation-v1\nserver: ${host}\nsession: ${cs}\nowner: ${owner}`,
  );
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${message.length}`);
  const raw = Uint8Array.from(Buffer.from(signature.slice(2), "hex"));
  const point = secp256k1.Signature.fromCompact(raw.subarray(0, 64))
    .addRecoveryBit(raw[64] - 27)
    .recoverPublicKey(keccak_256(new Uint8Array([...prefix, ...message])));
  return "0x" + Buffer.from(keccak_256(point.toRawBytes(false).slice(1)).slice(-20)).toString("hex");
}
