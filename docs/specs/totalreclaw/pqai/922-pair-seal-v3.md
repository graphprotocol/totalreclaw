# #922 — Hybrid post-quantum pairing seal (`pair-v3`)

Issue: [#922](https://github.com/graphprotocol/totalreclaw/issues/922). Status: implementation spec, draft 2026-12-18.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P20, §5c). Depends on: [`923-pair-seal-in-core.md`](923-pair-seal-in-core.md) Part A.

## 1. Goal

Replace the X25519-only pairing seal with a seal that stays confidential if **any one** of these holds:
- X25519 is unbroken;
- ML-KEM-768 is unbroken;
- the link's pre-shared key was not recorded.

The seal carries the recovery phrase today and the `derived-bundle-v1` bundle after passkey-first pairing. It is the only harvest-now-decrypt-later path to a vault root (plan §3, T1).

## 2. Non-goals

- **Not** a signature or authentication change. Who may pair is still decided by the PIN, the session token and its TTL. Those do not change.
- **Not** the local-mode pairing pages. `python/src/totalreclaw/pair/http_server.py` and `skill/plugin/pairing/pair-http.ts` stay on v2. Their traffic stays on the host or the local network, and their inline-JS pages cannot load the core WASM module under the current CSP. Revisit if local mode is kept after launch.
- **Not** a change to how the relay authorises sessions.

## 3. Construction

### 3.1 Primitives

| Role | Choice | Reference |
|---|---|---|
| KEM | **X-Wing**: ML-KEM-768 + X25519, SHA3-256 combiner, SHAKE256 key expansion. Decapsulation key = 32-byte seed. Encapsulation key 1,216 bytes. Ciphertext 1,120 bytes. Shared secret 32 bytes. | draft-connolly-cfrg-xwing-kem |
| Non-contributory X25519 | **Reject** (all-zero X25519 output fails decapsulation) | RFC 7748 §6.1. Matches v2 (WebCrypto, OpenSSL and `cryptography` all reject) |
| KDF | HKDF-SHA256, concatenation combiner over (X-Wing shared secret ‖ PSK) | RFC 5869; draft-ietf-tls-hybrid-design §3.2 |
| Commitment and transcript hash | SHA3-256 with domain-separation prefixes | FIPS 202 |
| AEAD | XChaCha20-Poly1305, 24-byte random nonce | draft-irtf-cfrg-xchacha; already in core (`crypto.rs:221-298`) |

**Why XChaCha20-Poly1305 and not AES-GCM as in v2.** v2 used AES-GCM because WebCrypto has no ChaCha. Every v3 sealer runs core (WASM), which already ships XChaCha20-Poly1305. That means one AEAD for the whole system, and no WebCrypto dependency.

### 3.2 Constants (ASCII, no terminator)

```
SEAL_ID          = "pair-v3"
DS_EK_COMMIT     = "totalreclaw-pair-v3/ek-commit"
DS_TRANSCRIPT    = "totalreclaw-pair-v3/transcript"
HKDF_INFO        = "totalreclaw-pair-v3/aead-key"
ENVELOPE_VERSION = 0x03
PAYLOAD_LEGACY_MNEMONIC   = 0x01   # UTF-8 phrase
PAYLOAD_DERIVED_BUNDLE_V1 = 0x02   # UTF-8 JSON, derived-bundle-v1
```

Every string is new. None collides with an existing label: the full list of HKDF labels is in plan §4.1 (P6–P8) and `pair-v2`. The #923 Part B review re-checks this.

### 3.3 Gateway: session setup

```
dk     = 32 random bytes                        # X-Wing decapsulation key (seed)
ek     = XWing.PublicKey(dk)                    # 1216 bytes
psk    = 32 random bytes                        # never sent to the relay
c      = SHA3-256(DS_EK_COMMIT || ek)           # 32 bytes
```

The gateway keeps `dk`, `psk`, `c` and the session token in its session record, under the same protection as the v2 private key today. It zeroizes them when the session ends: success, failure or expiry.

### 3.4 Pair link

```
https://<pair host>/pair/p/<token>#v=3&c=<b64url(c)>&s=<b64url(psk)>
```

- The fragment holds three parameters in this order. `c` and `s` are each exactly 43 characters of unpadded base64url. The sealer rejects a v3 fragment with any other parameter, a missing parameter or a wrong length.
- The fragment never reaches the relay. Browsers do not send fragments. The page must not send it either: no analytics, no `Referer` that includes it. Today the relay-served page reads `#pk=` the same way.
- The link is about 150 characters, the same order as today's v2 link with `#pk=`. QR codes stay small. This is why the 1,216-byte key travels through the relay with a commitment, rather than in the link.
- The pair host is the relay today, and may be the vault app after passkey-first pairing. The fragment format is the same for both.

### 3.5 Sealer (browser)

Input: the fragment, the session token, the payload type and the payload. Steps:

1. Parse the fragment as in §3.4. If `v=3`, use v3 only. **Never fall back to v2 on a v3 link** (§5.2).
2. Get `ek` for this token from the pair host (§4.2). Treat the bytes as untrusted.
3. Check `len(ek) == 1216` and `SHA3-256(DS_EK_COMMIT || ek) == c`. On mismatch, stop and show: "This pairing link does not match the session. Ask your agent for a new link." Send nothing.
4. `(kem_ct, ss) = XWing.Encapsulate(ek, eseed)`, with `eseed` = 64 bytes from the platform CSPRNG.
5. `th = SHA3-256(DS_TRANSCRIPT || u16be(len(sid)) || sid || ek || kem_ct)`. Here `sid` is the session token as UTF-8 bytes, 16–64 bytes (`python/src/totalreclaw/pair/pair_page.py:71`).
6. `k = HKDF-SHA256(salt = th, ikm = ss || psk, info = HKDF_INFO, L = 32)`.
7. `envelope = ENVELOPE_VERSION || payload_type_byte || payload`.
8. `nonce` = 24 random bytes. `ct = XChaCha20-Poly1305.Seal(k, nonce, aad = th, envelope)`. The tag is appended (core's internal `ciphertext || tag` order; see §3.7).
9. Send the forward body (§4.3). Zeroize `ss`, `k`, `psk`, `eseed` and the envelope.

### 3.6 Gateway: open

1. Accept a forward only if the session was opened with seal `pair-v3` **and** the frame says `"seal": "pair-v3"`. Anything else: nack `seal_mismatch`, end the session.
2. Decode with `pair_b64url_decode` (#923): `kem_ct` exactly 1,120 bytes, `nonce` exactly 24 bytes, `ciphertext` at least 16 + 2 bytes and at most 64 KiB.
3. `ss = XWing.Decapsulate(dk, kem_ct)`, using the reject-non-contributory variant. On failure: nack `decrypt_failed`.
4. Recompute `th` from the gateway's own `sid` and `ek`. Do not use any `th` sent on the wire.
5. Derive `k` (§3.5 step 6). Open with `aad = th`. On failure: nack `decrypt_failed`. The message is the same as for step 3.
6. Parse the envelope:
   - byte 0 must be `0x03`;
   - byte 1 must be a known payload type;
   - the rest is the payload.
   An unknown type: nack `unknown_payload_type`.
7. Hand the payload to the existing completion path:
   - `legacy-mnemonic`: today's phrase normalisation and validation (`remote_client.py:609-631`), plus the strict BIP-39 check from [#926](926-bip39-checksum.md).
   - `derived-bundle-v1`: `parse_bundle_v1` / `validate_bundle_v1`.
8. **One attempt per session.** Any failure ends the session (v2 behaviour today). Zeroize `dk`, `psk`, `ss`, `k` and the envelope.

The payload type now travels **inside** the sealed envelope. A v3 pairing therefore does not depend on the relay forwarding a cleartext `payload_type` field (the P2-11 gap in CLAUDE.md, "Pair-time bundle provisioning"). If a cleartext `payload_type` is present, it is informational. A mismatch with the envelope is a nack (`payload_type_mismatch`).

### 3.7 Core API

In `rust/totalreclaw-core/src/pair_seal.rs`, next to v2 (#923):

```rust
pub const PAIR_V3_EK_LEN: usize = 1216;
pub const PAIR_V3_CT_LEN: usize = 1120;
pub const PAIR_V3_NONCE_LEN: usize = 24;

pub enum PairPayloadType { LegacyMnemonic = 0x01, DerivedBundleV1 = 0x02 }

/// Gateway. All randomness from the caller (dk_seed, psk).
pub struct PairV3GatewaySession { /* dk, ek, psk, c, sid — Zeroize on drop */ }
pub fn pair_v3_gateway_new(dk_seed: [u8; 32], psk: [u8; 32], sid: &str) -> Result<PairV3GatewaySession>;
impl PairV3GatewaySession {
    pub fn encapsulation_key(&self) -> &[u8; 1216];
    pub fn commitment(&self) -> [u8; 32];
    pub fn link_fragment(&self) -> String;               // "v=3&c=...&s=..."
    pub fn open(self, kem_ct: &[u8], nonce: &[u8], ct: &[u8])
        -> Result<(PairPayloadType, Zeroizing<Vec<u8>>)>; // consumes: one attempt
}

/// Sealer. eseed (64) and nonce (24) from the caller.
pub fn pair_v3_parse_fragment(fragment: &str) -> Result<([u8; 32] /*c*/, Zeroizing<[u8; 32]> /*psk*/)>;
pub fn pair_v3_seal(
    fragment: &str, sid: &str, ek: &[u8],
    payload_type: PairPayloadType, payload: &[u8],
    eseed: &[u8; 64], nonce: &[u8; 24],
) -> Result<PairV3Sealed /* kem_ct, nonce, ct */>;
```

Implementation notes:
- **Crates.**
  - `x-wing = "0.1.1"` with default features off and `zeroize` on. It pulls in `ml-kem` ^0.3 (0.3.8 at the time of writing), `sha3` ^0.12, `x25519-dalek` ^3 and `kem` ^0.3.
  - Add `sha3 = "0.12"` directly, for the commitment and the transcript.
  - Use the existing `chacha20poly1305` 0.10 and `hkdf` 0.12 for the AEAD and the KDF.
- **Randomness without `getrandom` 0.4.** `x-wing` takes a `rand_core` 0.10 RNG. Do not enable its `getrandom` feature: that pulls `getrandom` 0.4 and a second WASM randomness backend. Instead:
  - build the key with `DecapsulationKeyRejectNonContrib::from(dk_seed)`;
  - encapsulate with a one-shot RNG over the caller's 64 bytes, implementing `rand_core::TryRng + TryCryptoRng` the way the crate's own KAT harness does (`x-wing` `tests/kats.rs` `SeedRng`);
  - if the encapsulation asks for more than 64 bytes, fail;
  - add `rand_core = "0.10"` as a direct dependency for the trait.
  - Do **not** use `encapsulate_deterministic`: it is behind the `hazmat` feature.
- **AEAD byte order.** Core's `encrypt_with_nonce` reorders the output to `nonce || tag || ct` (`crypto.rs:247-261`). The pairing wire sends `nonce` separately and `ct || tag` as `ciphertext`, which is the crate's native order. Write a small internal helper. Do not reuse `encrypt_with_nonce`, and do not accept the vault-blob layout.
- Where WASM and PyO3 expose randomness parameters, they do so only through a `*_with_randomness` function marked "tests only" in its doc comment. The normal binding functions draw randomness inside the adapter: `crypto.getRandomValues` in WASM through core's existing `getrandom` 0.2 `js` source, and `secrets.token_bytes` in Python.

### 3.8 Bindings

- **WASM:**
  - `pairV3GatewayNew(sid) -> handle`, with `encapsulationKey()`, `linkFragment()` and `open(kemCt, nonce, ct) -> { payloadType, payload }`;
  - `pairV3Seal(fragment, sid, ekB64url, payloadType, payload: Uint8Array) -> { kemCt, nonce, ciphertext }`.
- **PyO3:** the same names in snake_case. The gateway handle is a Python class whose `open` consumes it (a second call raises).
- Base64url in and out follows #923 §4.1. Only the strict decoder is used.

## 4. Wire changes

### 4.1 Open frame (gateway → relay)

Add to `{type: "open", ...}` (today at `python/src/totalreclaw/pair/remote_client.py:283-293`):

```json
{
  "type": "open",
  "seal_versions": ["pair-v3"],
  "gateway_kem_pk": "<b64url(ek), 1622 chars>",
  "gateway_pubkey": "<only when pair-v2 is also offered>",
  "pin": "...", "client_id": "...", "mode": "...", "replace": true
}
```

- `seal_versions` lists what this gateway will accept, most preferred first: `["pair-v3"]`, or `["pair-v3", "pair-v2"]` during the transition (§6).
- `gateway_pubkey` is sent only when `pair-v2` is in the list.

### 4.2 Opened reply and key delivery (relay → gateway, relay → sealer)

- `opened` must echo `seal_versions`: the subset the relay's page or the vault app can seal. A relay that predates v3 sends no `seal_versions`, which the gateway treats as `["pair-v2"]`.
- The gateway uses v3 only if `pair-v3` is in **both** lists. It then builds the v3 link (§3.4).
- **Relay change, described by interface:** the relay stores `gateway_kem_pk` with the session and gives it to the sealer for that token: in the served page, or through a token-scoped `GET`. The exact endpoint is a relay decision.
- The key is public. Its integrity comes from the commitment `c` in the fragment, not from the relay.

### 4.3 Forward frame (relay → gateway)

```json
{ "type": "forward", "seal": "pair-v3",
  "kem_ct": "<b64url, 1494 chars>", "nonce": "<b64url, 32 chars>", "ciphertext": "<b64url>" }
```

- There is no `client_pubkey`.
- **Relay change:** forward `seal`, `kem_ct`, `nonce` and `ciphertext` verbatim.

### 4.4 Sizes

- The open frame grows by about 1.6 KB, the forward frame by about 1.5 KB.
- Both are one-off WebSocket messages, so there is no performance concern.

## 5. Compatibility and downgrade protection

### 5.1 Coexistence

| Gateway | Relay / sealer | Result |
|---|---|---|
| v2 only (today's releases) | v3-capable | v2. The relay keeps serving v2 to links with `#pk=`. |
| v3, mode `auto` | v2 only | v2, with a one-line notice in the gateway log. |
| v3, mode `auto` | v3-capable | v3. |
| v3, mode `v3` | v2 only | **Refuse**: "This TotalReclaw relay does not support post-quantum pairing yet. Update or try again later." |
| v3, any mode | v3-capable, but a v2 forward arrives | nack `seal_mismatch` |

### 5.2 Why the relay cannot silently downgrade

- **A v3 link cannot be downgraded.** The fragment says `v=3`. The relay never sees it, and it cannot rewrite a link that the agent showed the user. The sealer refuses v2 on a v3 link. The gateway refuses any seal other than the one it put in its link.
- **A relay can still refuse to advertise v3** (§4.2). Gateways in `auto` mode then fall back to v2. This is accepted for the transition only, and it gives a malicious relay nothing new: during the transition a malicious relay can already serve a page that reads the phrase directly (plan §3, T3c). The fix is the default change in §6 step 3, after which the gateway refuses instead.
- **Key substitution fails.** The relay could substitute `ek`, but the sealer checks `c`.

## 6. Rollout and kill switch

Environment variable, read by every gateway: `TOTALRECLAW_PAIR_SEAL` = `auto` | `v3` | `v2`.
- `auto`: v3 if both sides support it, else v2.
- `v3`: v3 or refuse.
- `v2`: emergency rollback; never offer v3.
Unknown values: treat as the default and log a warning.

1. Core minor with v3. Gateway releases (Hermes, MCP) with the default **`auto`**.
2. Relay and sealer changes deploy to staging, then production. Run the §7 staging E2E.
3. Next gateway releases change the default to **`v3`**. Pair docs say pairing is post-quantum.
4. Core 3.0 removes `pair_v2_open` from the default gateway path. v2 stays only for the local-mode pages, if they are kept.

**Relay-side kill switch:** stop advertising `pair-v3` in `opened`. `auto` gateways fall back to v2. `v3` gateways refuse with the message above. Users can set `TOTALRECLAW_PAIR_SEAL=v2` to pair during an incident.

## 7. Tests

### 7.1 Fixture

`tests/parity/fixtures/pair-seal-v3.json`, written by a Rust example `rust/totalreclaw-core/examples/gen_pair_seal_v3_fixture.rs`. The example uses the tests-only `*_with_randomness` functions.

Accept cases:
- the X-Wing draft test vector (the same `seed` and `eseed` as the `x-wing` crate's `tests/test-vectors.json`), so the KEM layer is pinned to the draft;
- a phrase payload (the BIP-39 test phrase), a bundle payload (synthetic), and an empty payload;
- a 16-byte and a 64-byte sid.

Each case records:
- inputs: `dk_seed`, `psk`, `sid`, `eseed`, `nonce`, `payload_type`, `payload`;
- intermediate values: `ek`, `c`, `fragment`, `kem_ct`, `ss`, `th`, `k`;
- output: `ciphertext`.

Reject cases (each names the expected error):
- a bit flip in `kem_ct` (ML-KEM part), in `kem_ct` (X25519 part), in `nonce`, in `ciphertext` and in the tag;
- the wrong `psk`;
- the wrong `sid`;
- a substituted `ek` (commitment mismatch, sealer side);
- an all-zero X25519 component of `kem_ct` (non-contributory);
- an unknown envelope version and an unknown payload type;
- fragments that are truncated, padded, use the wrong alphabet, have an extra parameter or have parameters out of order;
- `seal` = `pair-v2` on a v3 session.

### 7.2 Test levels

| Level | What |
|---|---|
| Rust unit | Every fixture case. The X-Wing KAT. Property test: random payloads round-trip; any single-bit flip in `kem_ct`, `nonce` or `ciphertext` fails. `open` consumes the session (compile-time). |
| Cross-library check | A Node test that runs `@noble/post-quantum` 0.8.0 `ml_kem768_x25519` (X-Wing per its README) on the fixture's `dk_seed` and `eseed` and gets the same `ek`, `kem_ct` and `ss`. This guards against a fault in the KEM crate. The check was run by hand on 2026-12-18 and matched. |
| WASM / PyO3 parity | Every fixture case through the bindings (`tests/wasm_parity.mjs`, `tests/python_parity_test.py`). |
| Cross-client | `tests/parity/pair-seal-v3-parity.test.ts` and `test_pair_seal_v3_parity.py`: seal with WASM, open with Python, and the reverse. |
| Adapter unit | Python `remote_client.py` and MCP `pair-remote-client.ts`, with a mock relay: negotiation table §5.1 (all five rows); `TOTALRECLAW_PAIR_SEAL` values; the `seal_mismatch` and `payload_type_mismatch` nacks; no secret in any log line (capture logs, search for the `psk` and the payload). |
| Fuzz | `pair_v3_parse_fragment`, `PairV3GatewaySession::open` (add to the #923 fuzz set). |
| Local cross-repo E2E | Gateway, relay branch and the sealer page in a real browser. Tamper tests that staging cannot run: the relay substitutes `ek` (the sealer must refuse); the relay drops `seal_versions` (`auto` falls back, `v3` refuses). |
| Staging E2E | Hermes and MCP pair through `api-staging.totalreclaw.xyz` with `TOTALRECLAW_PAIR_SEAL=v3`: a new account (phrase payload), an existing account, and a bundle payload once the bundle pairing path is live. After pairing: remember → recall round trip; the ack carries `wallet_address`. Repeat with `auto` against a relay build without v3 to confirm the v2 fallback. |

## 8. Documentation

- `docs/specs/totalreclaw/flows/01-identity-setup.md`: a pairing section with the v3 construction and the link format.
- `docs/SECURITY.md`: the pairing seal is post-quantum hybrid once the `v3` default ships (step 3). Not before.
- `docs/guides/env-vars-reference.md`: `TOTALRECLAW_PAIR_SEAL`.
- Client changelogs.

## 9. Feature-matrix rows (CLAUDE.md)

| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| Hybrid post-quantum pairing seal (`pair-v3`, X-Wing + link PSK) | Pending (parked client) | Yes | n/a | Yes | n/a | n/a | Default `auto` until the relay and sealer are live, then `v3`. Kill switch `TOTALRECLAW_PAIR_SEAL`. Local-mode pages stay v2. |

Add a Known Gaps row while the default is `auto`: "Pairing seal not yet post-quantum by default".

## 10. Open questions for the maintainer

1. **PSK in the link.** It adds a hash-only third component (plan §5c), but it puts a secret into the chat and the agent's context. Keep it (recommended), or ship X-Wing alone?
2. **Sealer at launch.** The relay-served page or the vault app? Either must run core WASM. A JS re-implementation (`@noble/post-quantum`) is the fallback only. It is self-audited and makes no constant-time claim.
3. **Default at launch:** `auto` (recommended until the relay and sealer are verified in production) or `v3`?
4. **Local-mode pairing:** keep it on v2 and document that, or retire it?
5. **X-Wing RFC.** CFRG has not finished choosing the non-contributory behaviour. If the final RFC chooses "accept", keep "reject" (safer, and consistent with v2) or follow the RFC?
