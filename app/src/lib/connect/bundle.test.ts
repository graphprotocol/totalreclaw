// @vitest-environment node
/**
 * The key bundle the page sends. From a phrase it comes from core; from the
 * saved vault the page puts it together from the unlocked keys. Both must be
 * the same bytes, and core must accept them.
 *
 * The phrase is the public BIP-39 "abandon ... about" test vector.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../wasm", () => import("./core-wasm.test-util"));

import { loadCore } from "../wasm";
import { deriveEoaPrivateKey, deriveSessionKeys } from "../crypto";
import { bundleFromKeys, bundleFromPhrase, normalizeMnemonic, vaultKeysFromKeys } from "./bundle";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ACCOUNT = "0x2c0cf74b2b76110708ca431796367779e3738250";
const AT = "2027-01-01T00:00:00Z";
const text = (b: Uint8Array) => new TextDecoder().decode(b);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("normalizeMnemonic", () => {
  it("trims, lower-cases and collapses spaces", () => {
    expect(normalizeMnemonic(`  ${PHRASE.toUpperCase().replace(/ /g, "  \n ")} `)).toBe(PHRASE);
  });

  it.each([["", "empty"], [PHRASE.replace(/about$/, "abandon"), "bad checksum"], ["abandon about", "short"]])(
    "refuses %j (%s)",
    (input) => {
      expect(normalizeMnemonic(input)).toBeNull();
    },
  );
});

describe("the vault keys for a server with a key of its own", () => {
  it("are the bundle's four keys and account, with no key that signs", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: ACCOUNT }))));
    const vault = await deriveSessionKeys(PHRASE, "https://relay.test", 100);
    const full = JSON.parse(text(await bundleFromPhrase(PHRASE, ACCOUNT, 100)));
    const json = text(
      await vaultKeysFromKeys(
        {
          encryptionKey: vault.encryptionKey,
          dedupKey: vault.tagKeys!.dedupKey,
          authKey: vault.authKey,
          lshSeed: vault.tagKeys!.lshSeed,
          smartAccount: ACCOUNT,
          chainId: 100,
        },
        AT,
      ),
    );
    expect(JSON.parse(json)).toStrictEqual({
      version: 1,
      schema: "vault-keys-v1",
      vault: full.vault,
      account: full.account,
      provisioned_at: AT,
      provisioned_by: "spa",
    });
    expect(json).not.toContain(full.signing.private_key);
    expect(json).not.toContain("abandon");
  });

  it("carry a time in the form that core takes", async () => {
    const key = new Uint8Array(32).fill(1);
    const json = text(
      await vaultKeysFromKeys({
        encryptionKey: key,
        dedupKey: key,
        authKey: key,
        lshSeed: key,
        smartAccount: ACCOUNT,
        chainId: 100,
      }),
    );
    expect(JSON.parse(json).provisioned_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });
});

describe("the two ways to a bundle", () => {
  it("the saved vault's keys give the same bytes as core gives from the phrase", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: ACCOUNT }))));
    const vault = await deriveSessionKeys(PHRASE, "https://relay.test", 100);
    const ownerKey = await deriveEoaPrivateKey(PHRASE);

    const fromPhrase = JSON.parse(text(await bundleFromPhrase(PHRASE, ACCOUNT, 100))) as Record<string, unknown>;
    const fromVault = text(
      await bundleFromKeys(
        {
          encryptionKey: vault.encryptionKey,
          dedupKey: vault.tagKeys!.dedupKey,
          authKey: vault.authKey,
          lshSeed: vault.tagKeys!.lshSeed,
          ownerKey,
          smartAccount: ACCOUNT,
          chainId: 100,
        },
        AT,
      ),
    );

    expect(fromVault).toBe(JSON.stringify({ ...fromPhrase, provisioned_at: AT }));
    (await loadCore()).validateBundleV1(fromVault);
    const parsed = JSON.parse(fromVault);
    expect(parsed.signing.kind).toBe("owner-eoa");
    expect(parsed.account.chain_id).toBe(100);
    // Neither the phrase nor its seed is in it.
    expect(fromVault).not.toContain("abandon");
    expect(Object.keys(parsed).sort()).toEqual([
      "account",
      "provisioned_at",
      "provisioned_by",
      "schema",
      "signing",
      "version",
      "vault",
    ].sort());
  });

  it("writes the time without fractions", async () => {
    const bundle = JSON.parse(text(await bundleFromKeys(keys())));
    expect(bundle.provisioned_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });

  it("refuses keys of a wrong length", async () => {
    await expect(bundleFromKeys({ ...keys(), dedupKey: new Uint8Array(31) })).rejects.toThrow();
  });

  it("refuses a phrase that is not one", async () => {
    await expect(bundleFromPhrase("abandon about", ACCOUNT, 100)).rejects.toThrow();
  });
});

function keys() {
  const key = (n: number) => new Uint8Array(32).fill(n);
  return {
    encryptionKey: key(1),
    dedupKey: key(2),
    authKey: key(3),
    lshSeed: key(4),
    ownerKey: key(5),
    smartAccount: ACCOUNT,
    chainId: 100,
  };
}
