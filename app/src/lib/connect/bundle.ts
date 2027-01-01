/**
 * L3 — phrase-safety. What the page sends: a `derived-bundle-v1` with the four
 * vault keys, the account and the owner key, or, to a server with a key of its
 * own, `vault-keys-v1` with no key that signs. Never the phrase or its seed.
 *
 * From a typed phrase core builds it. From a saved vault there is no phrase,
 * so it is put together here in core's field order and checked by core.
 * bundle.test.ts holds the two to the same bytes.
 *
 * Both return UTF-8 bytes that `sendBundle` consumes and wipes. The JSON
 * strings made on the way cannot be wiped; they stay local to these
 * functions and are never logged or stored.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { isMnemonicValid } from "../crypto";
import { loadCore } from "../wasm";
import { toHex } from "./bytes";

/** Lowercase, one space between words; 12 or 24 words with a valid checksum, else null. */
export function normalizeMnemonic(input: string): string | null {
  const normalized = input.trim().toLowerCase().split(/\s+/).join(" ");
  const count = normalized === "" ? 0 : normalized.split(" ").length;
  if (count !== 12 && count !== 24) return null;
  return isMnemonicValid(normalized) ? normalized : null;
}

/** The four vault keys and the account: all that `vault-keys-v1` holds. */
export interface VaultKeyBytes {
  encryptionKey: Uint8Array;
  dedupKey: Uint8Array;
  authKey: Uint8Array;
  lshSeed: Uint8Array;
  smartAccount: string;
  chainId: number;
}

/** EIP-55 casing, which the bundle requires. */
function checksummed(address: string): string {
  const lower = address.replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(lower)) throw new Error("not an address");
  const hash = toHex(keccak_256(new TextEncoder().encode(lower)));
  return "0x" + [...lower].map((c, i) => (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
}

function hexKey(key: Uint8Array): string {
  if (key.length !== 32) throw new Error("a vault key has a wrong length");
  return toHex(key);
}

const nowRfc3339 = () => `${new Date().toISOString().slice(0, 19)}Z`;

async function checkedBytes(json: string): Promise<Uint8Array> {
  const core = await loadCore();
  core.validateBundleV1(json);
  return new TextEncoder().encode(json);
}

const vaultOf = (k: VaultKeyBytes) => ({
  encryption_key: hexKey(k.encryptionKey),
  dedup_key: hexKey(k.dedupKey),
  auth_key: hexKey(k.authKey),
  lsh_seed: hexKey(k.lshSeed),
});

const accountOf = (k: VaultKeyBytes) => ({ smart_account: checksummed(k.smartAccount), chain_id: k.chainId });

export async function vaultKeysFromKeys(k: VaultKeyBytes, provisionedAt = nowRfc3339()): Promise<Uint8Array> {
  const json = JSON.stringify({
    version: 1,
    schema: "vault-keys-v1",
    vault: vaultOf(k),
    account: accountOf(k),
    provisioned_at: provisionedAt,
    provisioned_by: "spa",
  });
  const core = (await loadCore()) as unknown as { validateVaultKeysV1(json: string): void };
  core.validateVaultKeysV1(json);
  return new TextEncoder().encode(json);
}

export async function bundleFromKeys(
  k: VaultKeyBytes & { ownerKey: Uint8Array },
  provisionedAt = nowRfc3339(),
): Promise<Uint8Array> {
  const owner = keccak_256(secp256k1.getPublicKey(k.ownerKey, false).slice(1)).slice(-20);
  return checkedBytes(
    JSON.stringify({
      version: 2,
      schema: "derived-bundle-v1",
      vault: vaultOf(k),
      signing: { kind: "owner-eoa", private_key: hexKey(k.ownerKey), address: checksummed(toHex(owner)) },
      account: accountOf(k),
      provisioned_at: provisionedAt,
      provisioned_by: "spa",
    }),
  );
}

export async function bundleFromPhrase(mnemonic: string, smartAccount: string, chainId: number): Promise<Uint8Array> {
  const normalized = normalizeMnemonic(mnemonic);
  if (!normalized) throw new Error("not a recovery phrase");
  const core = await loadCore();
  return checkedBytes(core.deriveBundleFromMnemonic(normalized, BigInt(chainId), "spa", smartAccount));
}
