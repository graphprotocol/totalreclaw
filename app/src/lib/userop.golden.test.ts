/**
 * Frozen golden vectors for the A.2 write wire format (defense in depth, PR-C
 * bip39-parity spirit).
 *
 * These are PINNED constants, NOT a live core-vs-core comparison. They exercise
 * the exact web-target `@totalreclaw/core` WASM the browser ships (the npm
 * `./web` subpath export), so a future core bump that shifts the wire format —
 * ABI `execute`/`executeBatch` calldata, the tombstone shape, the ERC-4337 v0.7
 * UserOp hash, or the ECDSA signature — fails LOUDLY here in the SPA's own CI,
 * not silently at the paymaster. On an intentional wire change, regenerate with
 * `scripts/gen-golden-pin.mjs` and update these constants with a note on why.
 *
 * The hashUserOp + signUserOp vectors are independent viem-derived references
 * (verbatim from `rust/totalreclaw-core/src/userop.rs`), so they also cross-
 * check the shipped WASM against viem's `getUserOperationHash` / `signMessage`.
 * The signing key is the public "abandon…about" Hardhat test key — NOT a secret.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// npm web-target core (`./web` subpath), initialized synchronously from disk
// bytes (node) — the browser's `default()` fetch init doesn't apply here.
type Core = typeof import("@totalreclaw/core/web");
let core: Core;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const dir = dirname(require.resolve("@totalreclaw/core/web"));
  core = (await import("@totalreclaw/core/web")) as unknown as Core;
  (core as unknown as { initSync: (m: { module: Uint8Array }) => void }).initSync({
    module: readFileSync(join(dir, "totalreclaw_core_bg.wasm")),
  });
});

const toHex = (u8: Uint8Array) => Buffer.from(u8).toString("hex");
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

// --- frozen inputs ---
const STAGING_DATA_EDGE = "0xE7a4D2677B686e13775Ba9092631089e35F0BB91";
const PROD_DATA_EDGE = "0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca";
const ID = "a2golden00000000000000000000dead";
const ID2 = "a2golden11111111111111111111beef";
const OWNER = "0x2c0cf74b2b76110708ca431796367779e3738250";

// A tombstone as `encodeTombstoneProtobufKeyed(ID, OWNER)` writes it: version 4
// and field 14 = 1 (field 2 = a capture-time RFC3339 timestamp, frozen here).
const GOLDEN_TOMBSTONE_HEX =
  "0a206132676f6c64656e303030303030303030303030303030303030303064656164121d323032362d30372d30395432323a30383a35342e3331332b30303a30301a2a3078326330636637346232623736313130373038636134333137393633363737373965333733383235302200310000000000000000380040047001";
const GOLDEN_TOMBSTONE2_HEX =
  "0a206132676f6c64656e313131313131313131313131313131313131313162656566121d323032362d30372d30395432323a30383a35342e3331342b30303a30301a2a3078326330636637346232623736313130373038636134333137393633363737373965333733383235302200310000000000000000380040047001";

// Fixture (a): single-call execute() calldata over the delete tombstone → staging DataEdge.
const GOLDEN_SINGLE_CALLDATA_HEX =
  "b61d27f6000000000000000000000000e7a4d2677b686e13775ba9092631089e35f0bb9100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000007e0a206132676f6c64656e303030303030303030303030303030303030303064656164121d323032362d30372d30395432323a30383a35342e3331332b30303a30301a2a30783263306366373462326237363131303730386361343331373936333637373739653337333832353022003100000000000000003800400470010000";

// Fixture (b): 2-call executeBatch() calldata over two tombstones → staging DataEdge.
const GOLDEN_BATCH_CALLDATA_HEX =
  "47e1da2a000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000e7a4d2677b686e13775ba9092631089e35f0bb91000000000000000000000000e7a4d2677b686e13775ba9092631089e35f0bb910000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000007e0a206132676f6c64656e303030303030303030303030303030303030303064656164121d323032362d30372d30395432323a30383a35342e3331332b30303a30301a2a30783263306366373462326237363131303730386361343331373936333637373739653337333832353022003100000000000000003800400470010000000000000000000000000000000000000000000000000000000000000000007e0a206132676f6c64656e313131313131313131313131313131313131313162656566121d323032362d30372d30395432323a30383a35342e3331342b30303a30301a2a30783263306366373462326237363131303730386361343331373936333637373739653337333832353022003100000000000000003800400470010000";

describe("golden vectors — tombstone shape (fixture a input is a real delete)", () => {
  it("the frozen tombstone is keyed and v4 (is_active=false, empty blob, field 14)", () => {
    const h = GOLDEN_TOMBSTONE_HEX;
    expect(h.startsWith("0a20" + Buffer.from(ID).toString("hex"))).toBe(true); // field 1 = id
    expect(h.includes("2200")).toBe(true); // field 4 = empty encrypted_blob
    expect(h.endsWith("380040047001")).toBe(true); // is_active=0, version=4, index_scheme=1
  });

  it("the LIVE encoder still emits the same tombstone shape (only field-2 timestamp differs)", () => {
    const live = toHex(core.encodeTombstoneProtobufKeyed(ID, OWNER));
    const field1 = "0a20" + Buffer.from(ID).toString("hex");
    const tail =
      "1a2a" + Buffer.from(OWNER).toString("hex") + "2200" + "31" + "00".repeat(8) + "3800" + "4004" + "7001";
    expect(live.startsWith(field1)).toBe(true);
    expect(live.endsWith(tail)).toBe(true);
  });
});

describe("golden vectors — calldata (execute / executeBatch) → staging DataEdge", () => {
  it("(a) single-call execute() over the delete tombstone is byte-frozen", () => {
    const got = toHex(core.encodeSingleCallTo(fromHex(GOLDEN_TOMBSTONE_HEX), STAGING_DATA_EDGE));
    expect(got).toBe(GOLDEN_SINGLE_CALLDATA_HEX);
    expect(got.slice(0, 8)).toBe("b61d27f6"); // execute(address,uint256,bytes)
    expect(got).toContain("e7a4d2677b686e13775ba9092631089e35f0bb91"); // staging DataEdge
  });

  it("(b) 2-call executeBatch() over two tombstones is byte-frozen", () => {
    const got = toHex(
      core.encodeBatchCallTo(
        JSON.stringify([GOLDEN_TOMBSTONE_HEX, GOLDEN_TOMBSTONE2_HEX]),
        STAGING_DATA_EDGE,
      ),
    );
    expect(got).toBe(GOLDEN_BATCH_CALLDATA_HEX);
    expect(got.slice(0, 8)).toBe("47e1da2a"); // executeBatch(address[],uint256[],bytes[])
  });

  it("a different DataEdge (prod) yields different calldata — no silent wrong-target write", () => {
    const staging = toHex(core.encodeSingleCallTo(fromHex(GOLDEN_TOMBSTONE_HEX), STAGING_DATA_EDGE));
    const prod = toHex(core.encodeSingleCallTo(fromHex(GOLDEN_TOMBSTONE_HEX), PROD_DATA_EDGE));
    expect(staging).not.toBe(prod);
    expect(prod).toContain("c445af1d4eb9fce4e1e61fe96ea7b8febf03c5ca");
  });

  it("distinct ids produce distinct tombstones (batch fixture isn't a duplicate)", () => {
    expect(GOLDEN_TOMBSTONE_HEX).not.toBe(GOLDEN_TOMBSTONE2_HEX);
    expect(GOLDEN_TOMBSTONE_HEX).toContain(Buffer.from(ID).toString("hex"));
    expect(GOLDEN_TOMBSTONE2_HEX).toContain(Buffer.from(ID2).toString("hex"));
  });
});

describe("golden vectors — UserOp hash + signature (viem-derived references)", () => {
  const VIEM_USEROP = {
    sender: "0x949bc374325a4f41e46e8e78a07d910332934542",
    nonce: "0x0",
    factory: "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985",
    factoryData:
      "0x5fbfb9cf0000000000000000000000008eb626f727e92a73435f2b85dd6fd0c6da5dbb720000000000000000000000000000000000000000000000000000000000000000",
    callData: "0xb61d27f6",
    callGasLimit: "0x186a0",
    verificationGasLimit: "0x30d40",
    preVerificationGas: "0xc350",
    maxFeePerGas: "0xf4240",
    maxPriorityFeePerGas: "0x7a120",
    paymaster: "0x0000000000000039cd5e8ae05257ce51c473ddd1",
    paymasterVerificationGasLimit: "0x186a0",
    paymasterPostOpGasLimit: "0xc350",
    paymasterData: "0xabcd",
    signature: "0x" + "00".repeat(65),
  };

  it("hashUserOp matches viem's getUserOperationHash (v0.7)", () => {
    const hash = core.hashUserOp(
      JSON.stringify(VIEM_USEROP),
      "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
      84532n,
    );
    expect(hash).toBe("4525d2a8a555a1a56f6313735b83fe3ee55f81d504d905ea85613524973f97c2");
  });

  it("signUserOp matches viem's signMessage for the public abandon-mnemonic test key", () => {
    // NOT a real vault key — the universally-known Hardhat/abandon test key.
    const sig = core.signUserOp(
      "6de60c2ca586227294ffce39e30a3c6ec8ddf6ae01d0d579344e8d2e2dbf8b26",
      "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727",
    );
    expect(sig).toBe(
      "a5ad7388dd018236a6cfc25556f35d0d05fff7a9a59ef29fef65b1855298f767107418521a5ca48e56a4d5de67e954df5d6dd49fe98eba3d1c45ad22eeae3fd11c",
    );
  });
});

// ---------------------------------------------------------------------------
// Fixture (b) made REAL (A.2 Phase 2): a frozen 2-call PIN supersession batch —
// [tombstone(old fact), superseding pinned claim] — with pinned protobuf,
// executeBatch calldata, and v0.7 userOpHash. Regenerate deliberately with
// `scripts/gen-golden-pin.mjs` on an intentional wire change (note why).
// ---------------------------------------------------------------------------

const NEW_PIN_ID = "a2golden22222222222222222222feed";
const GOLDEN_ENC_KEY_HEX =
  "a58fdc56e1d768461d95cd46b49e03727b2eb342ac558b9f3ebf1255b871f703";

// The exact canonical claim JSON inside the frozen encrypted blob below
// (validate-then-reattach output — schema_version + Crystal metadata present).
const GOLDEN_PIN_CLAIM_JSON =
  "{\"id\":\"a2golden22222222222222222222feed\",\"text\":\"A2 golden pin fixture — keep me byte-stable\",\"type\":\"claim\",\"source\":\"user\",\"created_at\":\"2026-06-01T10:20:30.000Z\",\"scope\":\"work\",\"importance\":8,\"superseded_by\":\"a2golden00000000000000000000dead\",\"pin_status\":\"pinned\",\"schema_version\":\"1.0\",\"metadata\":{\"subtype\":\"session_crystal\",\"session_id\":\"0197f000-aaaa-7000-8000-abcdefabcdef\",\"key_outcomes\":[\"golden vector shipped\"]}}";

// Captured ONCE from encryptBlob(GOLDEN_PIN_CLAIM_JSON) with the public
// all-zeros-mnemonic test key — frozen because the XChaCha20 nonce is random.
const GOLDEN_PIN_BLOB_HEX =
  "8e5f5449fd3c7471d8fcd7fde8e6cd2eae01d6a175b36ae00533be6005feafb59dc09e490da8c36ca89d5a93a1e388b41a2f19b50340d856bad349f09d66f0db49aa9ca36d3a5acba2ca78cf6826918cbca485a62e024d9135630dd3cde55970250e20c9464648e4a940edc4fd311c170c7842dd333e60cbfa4da556aded18905311967e6f3fba8ca5efe0b689c6b47b8798084fe64b29f96a6615a10ae0fc6ef1fabd5bf8117330dd23903e51f2ca456e2c4955942a17fc14086a09869d40fc3d5d765598b34ef2e1a0b47e5bbf8bbd55d837a15b9a11dcf3875810add3454a0e148c1a823bc69b1786290671ff1faf98a9af799618197f6aa6891ae9ce8ffd8712989371da7d6c6d0439b82552c0182922c4091b609eda86260fc86b913bf9b9e2aea48e4dcead571512793f7799503236bdcffacd0c395ff1bd8bda765d44de4a7910f1ec46d82fb866e675d2437e31cbc489c28a589e2947e3f9e5b5df57ef539a5b3e8f0cc83d4216fbe81414ec4ed2a6549db2e8b417609a8b7c60ed8b83e7c5a24d055991f40daaea843387224069203f3c13153b0566f01eade64a33635045fcd585d65d197296200eb28d04bf1f79f89be4e501ed026f38c698beefcb52dd3313f2f4103992ba4ec8832d3a9f943a";

// Frozen keyed fact payload over that blob: word tags and fingerprint of the
// claim's text, encrypted embedding COPIED FORWARD, field 14 = 1,
// decay_score=1.0, source=spa_pin, agent_id=ts-spa-vault, frozen timestamp.
const GOLDEN_PIN_FACT_TS = "2026-07-15T00:00:00.000+00:00";
const GOLDEN_PIN_BLIND_INDICES = [
  "1756d68c08f43b5a5fbc0ea3edbea13104e9d8af5145dc6e737f5b6810827937",
  "360c291d7c6e47882578b2690bd932cd5def4e90cf71f15cf2cd72c636bbe0e6",
  "446012595ae5ca215c0641a993acdeb2b91678f3362a797d3aa6783c90faad2a",
  "6a3645bcb4f26553437679a87e8745e8c8f7efd5b8a2c694471a9095e8755f12",
  "710ba49347a1cb9c2febf724424421d98f6904984b988bee5de610cc2d57fa75",
  "bc9a3dda294207553e4ccb7bbf6aca948663cdc1d46b9631a79d9a2a36e78b9a",
  "ebe315ba46693a9ac6f5f883524e2f5d6a839a2e37f72fed4840d825fad07a5b",
];
const GOLDEN_PIN_CONTENT_FP =
  "fb4a4a19a721db6a0692594941320f1bcae3e9ea62a5e446212b751c931b431d";
const GOLDEN_PIN_EMBEDDING = "a2goldenembeddingcopiedforward00";
const GOLDEN_PIN_FACT_PROTOBUF_HEX =
  "0a206132676f6c64656e323232323232323232323232323232323232323266656564121d323032362d30372d31355430303a30303a30302e3030302b30303a30301a2a30783263306366373462326237363131303730386361343331373936333637373739653337333832353022d3038e5f5449fd3c7471d8fcd7fde8e6cd2eae01d6a175b36ae00533be6005feafb59dc09e490da8c36ca89d5a93a1e388b41a2f19b50340d856bad349f09d66f0db49aa9ca36d3a5acba2ca78cf6826918cbca485a62e024d9135630dd3cde55970250e20c9464648e4a940edc4fd311c170c7842dd333e60cbfa4da556aded18905311967e6f3fba8ca5efe0b689c6b47b8798084fe64b29f96a6615a10ae0fc6ef1fabd5bf8117330dd23903e51f2ca456e2c4955942a17fc14086a09869d40fc3d5d765598b34ef2e1a0b47e5bbf8bbd55d837a15b9a11dcf3875810add3454a0e148c1a823bc69b1786290671ff1faf98a9af799618197f6aa6891ae9ce8ffd8712989371da7d6c6d0439b82552c0182922c4091b609eda86260fc86b913bf9b9e2aea48e4dcead571512793f7799503236bdcffacd0c395ff1bd8bda765d44de4a7910f1ec46d82fb866e675d2437e31cbc489c28a589e2947e3f9e5b5df57ef539a5b3e8f0cc83d4216fbe81414ec4ed2a6549db2e8b417609a8b7c60ed8b83e7c5a24d055991f40daaea843387224069203f3c13153b0566f01eade64a33635045fcd585d65d197296200eb28d04bf1f79f89be4e501ed026f38c698beefcb52dd3313f2f4103992ba4ec8832d3a9f943a2a40313735366436386330386634336235613566626330656133656462656131333130346539643861663531343564633665373337663562363831303832373933372a40333630633239316437633665343738383235373862323639306264393332636435646566346539306366373166313563663263643732633633366262653065362a40343436303132353935616535636132313563303634316139393361636465623262393136373866333336326137393764336161363738336339306661616432612a40366133363435626362346632363535333433373637396138376538373435653863386637656664356238613263363934343731613930393565383735356631322a40373130626134393334376131636239633266656266373234343234343231643938663639303439383462393838626565356465363130636332643537666137352a40626339613364646132393432303735353365346363623762626636616361393438363633636463316434366239363331613739643961326133366537386239612a406562653331356261343636393361396163366635663838333532346532663564366138333961326533376637326665643438343064383235666164303761356231000000000000f03f380140045240666234613461313961373231646236613036393235393439343133323066316263616533653965613632613565343436323132623735316339333162343331646a206132676f6c64656e656d62656464696e67636f70696564666f727761726430307001";

// executeBatch([tombstone, pinnedClaim]) → an old staging DataEdge (a vector input, not a target).
const GOLDEN_PIN_BATCH_CALLDATA_HEX =
  "47e1da2a000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000e7a4d2677b686e13775ba9092631089e35f0bb91000000000000000000000000e7a4d2677b686e13775ba9092631089e35f0bb910000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000007e0a206132676f6c64656e303030303030303030303030303030303030303064656164121d323032362d30372d30395432323a30383a35342e3331332b30303a30301a2a3078326330636637346232623736313130373038636134333137393633363737373965333733383235302200310000000000000000380040047001000000000000000000000000000000000000000000000000000000000000000004840a206132676f6c64656e323232323232323232323232323232323232323266656564121d323032362d30372d31355430303a30303a30302e3030302b30303a30301a2a30783263306366373462326237363131303730386361343331373936333637373739653337333832353022d3038e5f5449fd3c7471d8fcd7fde8e6cd2eae01d6a175b36ae00533be6005feafb59dc09e490da8c36ca89d5a93a1e388b41a2f19b50340d856bad349f09d66f0db49aa9ca36d3a5acba2ca78cf6826918cbca485a62e024d9135630dd3cde55970250e20c9464648e4a940edc4fd311c170c7842dd333e60cbfa4da556aded18905311967e6f3fba8ca5efe0b689c6b47b8798084fe64b29f96a6615a10ae0fc6ef1fabd5bf8117330dd23903e51f2ca456e2c4955942a17fc14086a09869d40fc3d5d765598b34ef2e1a0b47e5bbf8bbd55d837a15b9a11dcf3875810add3454a0e148c1a823bc69b1786290671ff1faf98a9af799618197f6aa6891ae9ce8ffd8712989371da7d6c6d0439b82552c0182922c4091b609eda86260fc86b913bf9b9e2aea48e4dcead571512793f7799503236bdcffacd0c395ff1bd8bda765d44de4a7910f1ec46d82fb866e675d2437e31cbc489c28a589e2947e3f9e5b5df57ef539a5b3e8f0cc83d4216fbe81414ec4ed2a6549db2e8b417609a8b7c60ed8b83e7c5a24d055991f40daaea843387224069203f3c13153b0566f01eade64a33635045fcd585d65d197296200eb28d04bf1f79f89be4e501ed026f38c698beefcb52dd3313f2f4103992ba4ec8832d3a9f943a2a40313735366436386330386634336235613566626330656133656462656131333130346539643861663531343564633665373337663562363831303832373933372a40333630633239316437633665343738383235373862323639306264393332636435646566346539306366373166313563663263643732633633366262653065362a40343436303132353935616535636132313563303634316139393361636465623262393136373866333336326137393764336161363738336339306661616432612a40366133363435626362346632363535333433373637396138376538373435653863386637656664356238613263363934343731613930393565383735356631322a40373130626134393334376131636239633266656266373234343234343231643938663639303439383462393838626565356465363130636332643537666137352a40626339613364646132393432303735353365346363623762626636616361393438363633636463316434366239363331613739643961326133366537386239612a406562653331356261343636393361396163366635663838333532346532663564366138333961326533376637326665643438343064383235666164303761356231000000000000f03f380140045240666234613461313961373231646236613036393235393439343133323066316263616533653965613632613565343436323132623735316339333162343331646a206132676f6c64656e656d62656464696e67636f70696564666f72776172643030700100000000000000000000000000000000000000000000000000000000";

// v0.7 UserOp over the batch calldata (Gnosis chainId 100) — frozen hash.
const GOLDEN_PIN_USEROP_HASH =
  "513319536d108c8bd9ae8908fdaff491f3f7d4093bc0c95a3331ae9bc69fe995";

describe("golden vectors — fixture (b) REAL: 2-call pin supersession batch", () => {
  it("the frozen encrypted blob still decrypts to the exact pinned claim (metadata intact)", async () => {
    const { decryptBlob } = await import("./crypto");
    const key = fromHex(GOLDEN_ENC_KEY_HEX);
    const plaintext = decryptBlob(GOLDEN_PIN_BLOB_HEX, key);
    expect(plaintext).toBe(GOLDEN_PIN_CLAIM_JSON);
    const claim = JSON.parse(plaintext);
    expect(claim.pin_status).toBe("pinned");
    expect(claim.superseded_by).toBe(ID);
    expect(claim.metadata.subtype).toBe("session_crystal");
    expect(claim.metadata.session_id).toBe("0197f000-aaaa-7000-8000-abcdefabcdef");
  });

  it("the pinned-claim fact protobuf (keyed, embedding copied forward) is byte-frozen", () => {
    const got = toHex(
      core.encodeFactProtobufKeyed(
        JSON.stringify({
          id: NEW_PIN_ID,
          timestamp: GOLDEN_PIN_FACT_TS,
          owner: OWNER,
          encrypted_blob_hex: GOLDEN_PIN_BLOB_HEX,
          blind_indices: GOLDEN_PIN_BLIND_INDICES,
          decay_score: 1.0,
          source: "spa_pin",
          content_fp: GOLDEN_PIN_CONTENT_FP,
          agent_id: "ts-spa-vault",
          encrypted_embedding: GOLDEN_PIN_EMBEDDING,
          version: 4,
        }),
      ),
    );
    expect(got).toBe(GOLDEN_PIN_FACT_PROTOBUF_HEX);
    // Copy-forward is visible on the wire: field 13 carries the old embedding.
    expect(got).toContain(Buffer.from(GOLDEN_PIN_EMBEDDING).toString("hex"));
  });

  it("executeBatch([tombstone(old), pinnedClaim(new)]) calldata is byte-frozen", () => {
    const got = toHex(
      core.encodeBatchCallTo(
        JSON.stringify([GOLDEN_TOMBSTONE_HEX, GOLDEN_PIN_FACT_PROTOBUF_HEX]),
        STAGING_DATA_EDGE,
      ),
    );
    expect(got).toBe(GOLDEN_PIN_BATCH_CALLDATA_HEX);
    expect(got.slice(0, 8)).toBe("47e1da2a"); // executeBatch(address[],uint256[],bytes[])
    // Both inner calls target the staging DataEdge.
    expect(got.split("e7a4d2677b686e13775ba9092631089e35f0bb91").length - 1).toBe(2);
  });

  it("the v0.7 userOpHash over the pin batch (Gnosis, chainId 100) is byte-frozen", () => {
    const op = {
      sender: OWNER,
      nonce: "0x1",
      callData: `0x${GOLDEN_PIN_BATCH_CALLDATA_HEX}`,
      callGasLimit: "0x30d40",
      verificationGasLimit: "0x186a0",
      preVerificationGas: "0xc350",
      maxFeePerGas: "0xf4240",
      maxPriorityFeePerGas: "0x7a120",
      paymaster: "0x0000000000000039cd5e8ae05257ce51c473ddd1",
      paymasterVerificationGasLimit: "0x186a0",
      paymasterPostOpGasLimit: "0xc350",
      paymasterData: "0xabcd",
      signature: "0x" + "00".repeat(65),
    };
    const hash = core.hashUserOp(
      JSON.stringify(op),
      "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
      100n,
    );
    expect(hash).toBe(GOLDEN_PIN_USEROP_HASH);
  });
});
