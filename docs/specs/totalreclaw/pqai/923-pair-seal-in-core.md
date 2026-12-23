# #923 — One pairing seal in core, then an AI review of crypto glue

Issue: [#923](https://github.com/graphprotocol/totalreclaw/issues/923). Status: implementation spec, draft 2026-12-18.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P20, T3b).

## 1. Goal

1. **Part A.** Move the gateway half of the `totalreclaw-pair-v2` seal into `rust/totalreclaw-core` with **no wire change**. Expose it through WASM and PyO3. Make the Python, MCP and plugin gateways thin adapters over it. Pin it with one shared fixture.
2. **Part B.** Run a structured AI-assisted review of the crypto glue code: wire formats, parsers, encodings, key handling. The primitives themselves are out of scope.

Part A makes [#922](922-pair-seal-v3.md) a single implementation: v3 is added in the same core module and nowhere else.

## 2. Non-goals

- No change to the v2 wire format, constants or behaviour as seen by an honest peer.
- No change to the browser-side v2 sealers:
  - The local-mode pages (`python/src/totalreclaw/pair/pair_page.py`, `skill/plugin/pairing/pair-page.ts`) keep their inline WebCrypto code.
  - The relay-served page is outside this repository.
- No review of XChaCha20, AES, X25519 or ML-KEM implementations themselves.

## 3. Current state (verified at `f6fe3594`)

Gateway copies (decrypt side):

| Client | File | Notes |
|---|---|---|
| Python (Hermes) | `python/src/totalreclaw/pair/crypto.py:67-371` | `cryptography` package; hand-written HKDF (`:201-218`). |
| MCP | `mcp/src/pair-crypto.ts:48-303` | Node `crypto`: `generateKeyPairSync('x25519')`, `hkdfSync`, `aes-256-gcm`. |
| OpenClaw plugin | `skill/plugin/crypto/vault-crypto.ts:244-710`; re-exported by `skill/plugin/pairing/pair-crypto.ts` | Same as MCP. The plugin is parked. |

Browser copies (encrypt side): `pair_page.py:382,429-446`, `pair-page.ts:348,457-509`, and the relay-served page.

v2 construction (all copies):

```
shared = X25519(sk_gateway, pk_device)                  # 32 bytes
k_enc  = HKDF-SHA256(salt = UTF8(sid), ikm = shared,
                     info = "totalreclaw-pair-v2", L = 32)
ct     = AES-256-GCM(key = k_enc, nonce = 12 random bytes,
                     aad = UTF8(sid), pt = payload)     # tag (16) appended
wire   = base64url without padding for pk_device, nonce, ct
```

In relay mode, `sid` is the session token (`python/src/totalreclaw/pair/remote_client.py:511-517`).

## 4. Part A — design

### 4.1 Core module

New file `rust/totalreclaw-core/src/pair_seal.rs`, `pub mod pair_seal;` in `lib.rs`. Not behind a feature flag.

```rust
pub const PAIR_V2_HKDF_INFO: &[u8] = b"totalreclaw-pair-v2";
pub const PAIR_V2_KEY_LEN: usize = 32;   // X25519 sk, pk, shared secret, AEAD key
pub const PAIR_V2_NONCE_LEN: usize = 12;
pub const PAIR_V2_TAG_LEN: usize = 16;

/// Public key for a 32-byte X25519 secret (RFC 7748 clamping applied inside).
pub fn pair_v2_public_key(secret: &[u8; 32]) -> [u8; 32];

/// Gateway side. Returns the plaintext. Fails on: wrong lengths,
/// an all-zero shared secret (non-contributory X25519), AEAD failure.
pub fn pair_v2_open(
    gateway_secret: &[u8; 32],
    device_public: &[u8; 32],
    sid: &str,
    nonce: &[u8; 12],
    ciphertext_and_tag: &[u8],
) -> Result<Zeroizing<Vec<u8>>>;

/// Sealer side. Used by tests and fixture generation; exposed in the
/// bindings so a future sealer can use it. Returns (device_public, ct||tag).
pub fn pair_v2_seal(
    device_secret: &[u8; 32],
    gateway_public: &[u8; 32],
    sid: &str,
    nonce: &[u8; 12],
    plaintext: &[u8],
) -> Result<([u8; 32], Vec<u8>)>;

/// v2 only. Base64url alphabet, canonical trailing bits, exact length.
/// Accepts unpadded input, or input with exactly the correct padding,
/// because today's Python decoder accepts both (`pair/crypto.py:112-117`).
pub fn pair_b64url_decode(s: &str, expected_len: Option<usize>) -> Result<Vec<u8>>;
/// v3 (#922) and every new field. The same checks, but any '=' is an error.
pub fn pair_b64url_decode_unpadded(s: &str, expected_len: Option<usize>) -> Result<Vec<u8>>;
pub fn pair_b64url_encode(bytes: &[u8]) -> String;   // no padding
```

Core exposes **no** raw primitive for pairing: no bare X25519, HKDF or AES-GCM function. Only the three high-level functions above plus the encoders. Raw primitives in the bindings would widen the misuse surface.

Rules:
- **Error type.** Add a verbatim variant to `crate::Error` (`lib.rs:90-115`), next to `Parse` (`:113-114`):
  ```rust
  /// Pairing errors. Surfaced verbatim (no prefix): adapters match on "pair: ".
  #[error("{0}")]
  Pair(String),
  ```
  Every error in `pair_seal.rs` is `Error::Pair("pair: …".into())`. Not `Error::Crypto`: its `#[error("crypto error: {0}")]` would turn `pair: decrypt failed` into `crypto error: pair: decrypt failed` in Rust, WASM (`to_js_error`, `wasm.rs:119-121`) and Python (`to_pyerr`, `python.rs:40-42`), and the fixture's `error` strings (§4.5) would not match.
- `sid` must be non-empty. Otherwise `Error::Pair("pair: sid is required")`.
- **Reject an all-zero X25519 output**: compare with `[0u8; 32]` in constant time (`subtle` or `x25519_dalek::SharedSecret::was_contributory`). Python `cryptography`, OpenSSL and WebCrypto already reject it, so honest peers never send it.
- **Randomness.** Callers pass the 32-byte secrets and 12-byte nonces. Core draws nothing in this module. Adapters draw from their platform CSPRNG: Python `secrets.token_bytes`, Node `crypto.randomBytes`.
- **Zeroize** the shared secret, `k_enc` and the plaintext buffer on drop (`zeroize::Zeroizing`).
- **Error text** never includes key, nonce or ciphertext bytes. `pair_v2_open` returns the **same** error value and string, `"pair: decrypt failed"`, for an all-zero (non-contributory) shared secret and for every AEAD failure, so the error cannot act as an oracle. Only checks that run before any secret is used have their own errors: field lengths, base64url form, an empty `sid`.

### 4.2 Dependencies

Add to `rust/totalreclaw-core/Cargo.toml`:

```toml
x25519-dalek = { version = "3", default-features = false, features = ["static_secrets", "zeroize", "precomputed-tables"] }
aes-gcm      = { version = "0.10.3", default-features = false, features = ["aes", "alloc"] }
zeroize      = "1.8"
```

- **x25519-dalek 3.0.0** (2026-07-06) is the version `x-wing` 0.1.1 depends on. #922 then reuses it with no second copy.
- **aes-gcm ≥ 0.10.3.** GHSA-423w-p2w9-r7vq affects 0.10.0–0.10.2. It uses `aead` 0.5, the same as the `chacha20poly1305` 0.10 that core already uses.
- `getrandom` stays disabled on these crates. The WASM build keeps its single `getrandom` 0.2 `js` source.
- MSRV: x25519-dalek 1.85; the pinned toolchain is 1.98.1 (`rust/totalreclaw-core/rust-toolchain.toml`).

### 4.3 Bindings

- **WASM**, `src/wasm/bind_pair_seal.rs`. Keys, nonces and ciphertexts cross as **unpadded base64url `string`s**, the same form the adapters already send and receive. Plaintexts cross as `Uint8Array`. Objects are plain JS objects built with `js_sys::Object`, as `keys_to_js` does in `wasm.rs`.

  | Function | Arguments | Returns |
  |---|---|---|
  | `pairV2PublicKey(secret)` | `string` | `string` |
  | `pairV2Open(gatewaySecret, devicePublic, sid, nonce, ciphertext)` | five `string` | `Uint8Array` |
  | `pairV2Seal(deviceSecret, gatewayPublic, sid, nonce, plaintext)` | four `string`, `Uint8Array` | `{ devicePublic: string, ciphertext: string }` |
  | `pairB64urlDecode(s, expectedLen?)` | `string`, `number \| undefined` | `Uint8Array` |
  | `pairB64urlDecodeUnpadded(s, expectedLen?)` | `string`, `number \| undefined` | `Uint8Array` |
  | `pairB64urlEncode(bytes)` | `Uint8Array` | `string` |

  Inputs to the `pairV2*` functions are decoded with `pair_b64url_decode` (v2). Errors are `Error` objects with the core string.
- **PyO3**, `src/python/bind_pair_seal.rs`:
  - `pair_v2_public_key(secret: bytes) -> bytes`
  - `pair_v2_open(gateway_secret, device_public, sid, nonce, ciphertext) -> bytes`
  - `pair_v2_seal(...) -> tuple[bytes, bytes]`
  - `pair_b64url_decode(s: str, expected_len: int | None = None) -> bytes` and `pair_b64url_decode_unpadded(s: str, expected_len: int | None = None) -> bytes`, each with `#[pyo3(signature = (s, expected_len = None))]` so a one-argument call works (`test_pair_http.py:294` makes one); `pair_b64url_encode(b: bytes) -> str`
  - PyO3 takes raw `bytes` for keys, nonces and ciphertexts, because the Python adapter already decodes before it calls (`decrypt_pairing_payload`).
  - Errors raise `ValueError` with the core message.
- Register both in `wasm.rs` and `python.rs`, following the existing `bind_*` files.

### 4.4 Adapters

**Decision: adapters keep only the high-level functions.** Core exposes no raw primitive (§4.1), so the adapters cannot keep their intermediate helpers once their crypto library goes. No production code calls those helpers. The only users are five test files (`python/tests/test_pair_crypto.py`, `python/tests/test_pair_http.py`, `mcp/tests/pair-crypto.test.ts`, `skill/plugin/pairing/pair-crypto.test.ts`, `skill/plugin/crypto/vault-crypto.test.ts`), the Python package re-export in `python/src/totalreclaw/pair/__init__.py:40-43,91-97`, and the plugin re-export module `skill/plugin/pairing/pair-crypto.ts:29,34-37,39`.

| Kept (body replaced) | Removed |
|---|---|
| Python: `generate_gateway_keypair`, `derive_public_from_private`, `encrypt_pairing_payload`, `decrypt_pairing_payload`, `compare_secondary_codes_ct`, `GatewayKeypair`, the constants (`HKDF_INFO`, `AEAD_*`, `X25519_KEY_BYTES`) | `_b64url_decode`, `_b64url_encode` (replaced by core's), `_hkdf_sha256`, `compute_shared_secret`, `derive_session_keys`, `derive_aead_key_from_ecdh`, `aead_decrypt`, `aead_encrypt_with_session_key`; and their re-exports in `pair/__init__.py` |
| MCP `mcp/src/pair-crypto.ts`: `generateGatewayKeypair`, `derivePublicFromPrivate`, `encryptPairingPayload`, `decryptPairingPayload`, `compareSecondaryCodesCT`, the constants | `computeSharedSecret`, and every other ECDH, HKDF or AEAD step helper in the file |
| Plugin `skill/plugin/crypto/vault-crypto.ts` (re-exported by `pairing/pair-crypto.ts`): the same five functions and the constants | `computeSharedSecret`, `deriveSessionKeys`, `deriveAeadKeyFromEcdh`, `aeadDecrypt`, `aeadEncryptWithSessionKey`, and their re-exports in `skill/plugin/pairing/pair-crypto.ts:29,34-37,39` |
| The `SessionKeys` type in all three adapters (`pair/crypto.py:101`, `mcp/src/pair-crypto.ts:68`, `vault-crypto.ts:323`, and the `type SessionKeys` re-export in `pairing/pair-crypto.ts:29`) | removed: nothing uses it once the step helpers are gone |

Removing the Python re-exports is a public-API change of the `totalreclaw.pair` package. Record it in the Python changelog.

- **Python, `python/src/totalreclaw/pair/crypto.py`:**
  - `generate_gateway_keypair`: `secrets.token_bytes(32)` plus `totalreclaw_core.pair_v2_public_key`.
  - `decrypt_pairing_payload`: `pair_b64url_decode` plus `pair_v2_open`.
  - `encrypt_pairing_payload`: keep the optional `nonce` argument. **When it is not given, the adapter draws 12 bytes with `secrets.token_bytes`** and passes them to `pair_v2_seal`, which takes a mandatory nonce. Same in TypeScript with `crypto.randomBytes(12)`.
  - The `cryptography` import leaves this module. Check other users before touching `pyproject.toml`.
  - **Error types change.** Today two places import `cryptography.exceptions.InvalidTag` and catch `(InvalidTag, ValueError)`:
    - `python/src/totalreclaw/pair/remote_client.py:45` (import) and `:518` (except);
    - `python/src/totalreclaw/pair/http_server.py:45` (import) and `:368` (except).
    After the change only `ValueError` is raised. Update both except clauses and remove both imports, or `http_server.py` fails at import time once `cryptography` is removed. Keep the nack and HTTP error codes unchanged (`decrypt_failed`).
- **MCP, `mcp/src/pair-crypto.ts`:** the same, through `@totalreclaw/core`.
- **Plugin, `skill/plugin/crypto/vault-crypto.ts`:** the same change. The plugin is parked. Land the change if its tests run green; otherwise record it as a known gap until it is un-parked.
- **Base64url tightening.** Node's `Buffer.from(s, 'base64url')` silently skips invalid characters. Core rejects them. Every honest encoder emits canonical unpadded base64url, so nothing legitimate breaks. Record the change in the MCP and Python changelogs.

### 4.5 Test vectors

New `tests/parity/fixtures/pair-seal-v2.json`, generated by the new `tests/parity/fixtures/generate-pair-seal-v2.py`.

The generator uses the **existing** Python implementation (`cryptography`, from a pinned git revision of `python/src/totalreclaw/pair/crypto.py`), not core. The fixture is therefore an independent cross-check of the new core code.

```json
{
  "version": 1,
  "construction": "totalreclaw-pair-v2: X25519 + HKDF-SHA256(salt=sid, info) + AES-256-GCM(aad=sid)",
  "cases": [
    {
      "name": "phrase payload",
      "gateway_secret": "<b64url 32>", "gateway_public": "<b64url 32>",
      "device_secret": "<b64url 32>",  "device_public": "<b64url 32>",
      "sid": "<token>", "nonce": "<b64url 12>",
      "shared_secret_hex": "<hex 32>", "k_enc_hex": "<hex 32>",
      "plaintext_utf8": "abandon abandon ... about",
      "ciphertext": "<b64url>"
    }
  ],
  "reject_cases": [
    { "name": "tag bit flip", "...": "...", "error": "pair: decrypt failed" }
  ]
}
```

Required cases:
- **Accept:**
  - a 12-word phrase payload;
  - a `derived-bundle-v1` JSON payload (generate the bundle from the BIP-39 test phrase `abandon … about`, never a real one);
  - an empty plaintext;
  - a 64-character sid;
  - a sid with non-ASCII UTF-8.
- **Reject:**
  - a bit flip in the tag, the ciphertext and the nonce;
  - the wrong sid;
  - an all-zero device public key and a low-order device public key (all-zero shared secret);
  - a truncated ciphertext (< 16 bytes);
  - a 31-byte and a 33-byte key;
  - an empty sid;
  - base64url with `+` or `/`;
  - base64url with non-canonical trailing bits.
- Test plaintexts only: the BIP-39 test phrase and synthetic bundles. Never a real phrase.

### 4.6 Tests

| Level | What |
|---|---|
| Rust unit (`pair_seal.rs`) | Round trip. Every fixture case. RFC 7748 §6.1 X25519 vectors for `pair_v2_public_key`. Zeroize-on-drop compiles (type check only). |
| WASM parity (`rust/totalreclaw-core/tests/wasm_parity.mjs`) | Every fixture case through `pairV2Open` / `pairV2Seal`. |
| PyO3 parity (`rust/totalreclaw-core/tests/python_parity_test.py`) | The same. |
| Cross-client (`tests/parity/pair-seal-v2-parity.test.ts`, `tests/parity/test_pair_seal_v2_parity.py`) | MCP adapter and Python adapter against the fixture. Seal in one, open in the other. |
| Existing tests | Changed as listed in §4.6.1. |
| Browser seal vs core | Node 22 ships WebCrypto X25519. Add a Node test that runs the same WebCrypto calls as `pair-page.ts:457-509` and opens the result with core. The Python page's inline JS has no JS test harness; record that as a known gap. |
| Staging E2E | Pair Hermes and the MCP server through the staging relay (new account and existing account) with the new adapters. Confirm `credentials.json` is written, the ack carries `wallet_address`, and a remember→recall round trip works. |

#### 4.6.1 Existing adapter tests: what stays, what the fixture replaces

| File | Keep (rewritten against the kept API) | Delete; covered by the fixture or Rust unit tests |
|---|---|---|
| `python/tests/test_pair_crypto.py` | `TestConstants`; `TestBase64url` (now testing core's encoder and both decoders); `TestKeypairGeneration` (3 tests); `TestRoundTrip` (4 tests, through `encrypt_pairing_payload` / `decrypt_pairing_payload`; expect `ValueError` where they expect `InvalidTag`); `TestPinCompare` (4 tests) | `TestECDH` (2 tests: RFC 7748 vectors move to the Rust unit tests; symmetry is covered by every fixture round trip); `TestHKDF.test_rfc5869_vector` (HKDF is no longer adapter code); `TestSessionKeys` (4 tests: sid binding and empty-sid rejection become fixture reject cases "wrong sid" and "empty sid") |
| `mcp/tests/pair-crypto.test.ts` | "RFC 7748 vectors": `derivePublicFromPrivate gives Alice and Bob public keys`; "keypair" (1); "encrypt/decrypt": the first three as they are; `throws on a wrong-length key` (`:107-115`) **rewritten**: a 31-byte private key to `derivePublicFromPrivate`, and a 31-byte gateway key or device key to `decryptPairingPayload` / `encryptPairingPayload`, each expecting core's length error string instead of the Node messages (`/private key must be 32 bytes/`, `/public key must be 32 bytes/`) | "RFC 7748 vectors": `computeSharedSecret gives the known secret in both directions` (moves to the Rust unit tests); the two `computeSharedSecret` calls inside `throws on a wrong-length key` |
| `skill/plugin/pairing/pair-crypto.test.ts` | sections 1, 2, 7–11 and 13–16, rewritten against `encryptPairingPayload` / `decryptPairingPayload` where they called step helpers; section 12: the short-public-key and short-nonce checks, rewritten against `decryptPairingPayload` | sections 3 (ECDH symmetry), the shared-secret half of section 4 (its public-key half stays), 5 (HKDF determinism and sid binding), 6 (`deriveAeadKeyFromEcdh`), and the short-AEAD-key check in section 12 (`:299-305`; there is no AEAD key in the kept API) |
| `skill/plugin/crypto/vault-crypto.test.ts` | the `derivePublicFromPrivate` RFC 7748 check (`:154`); the `encryptPairingPayload` / `decryptPairingPayload` round trip (`:206-221`); all vault (non-pairing) tests | the `computeSharedSecret` RFC 7748 shared-secret check (`:145`), the `deriveAeadKeyFromEcdh` checks (`:168-173`) and the `aeadEncryptWithSessionKey` / `aeadDecrypt` round trip (`:190-196`); and their imports (`:40-42,45`; `AEAD_KEY_BYTES` and `AEAD_NONCE_BYTES` at `:47-48` go too, because only the deleted checks use them, `:182-186`) |
| `python/tests/test_pair_http.py` | everything; only the imports change: `_b64url_encode` (`:26`) and the local `_b64url_decode` import (`:293`) become core's `pair_b64url_encode` and `pair_b64url_decode` (from `totalreclaw_core`), used the same way in the tamper test (`:294-296`) | nothing |

Add the fixture reject case **"empty sid"** (§4.5) so `test_reject_empty_sid` keeps a home.

### 4.7 Rollout and kill switch

- Ships in the next core minor (additive), then MCP and Python releases that depend on it.
- **No kill switch.** The wire is unchanged, and an old client pairs with a new one. Roll back by reverting the adapter release.
- The relay-served page needs no change. Publish the fixture so the relay repository can add its own test against it.

### 4.8 Docs

- **Replace `docs/specs/totalreclaw/crypto-modules.md`.** It is stale: it describes AES-GCM vault encryption and `client/` as canonical. The replacement is a short table of which primitive lives in core and which client still has a local copy, and why.
- Add a `pair_seal` section to `docs/SECURITY.md`.

## 5. Part B — AI review of crypto glue

### 5.1 Scope

| Area | Files |
|---|---|
| Pairing | `rust/totalreclaw-core/src/pair_seal.rs` (new); the three adapters; `python/src/totalreclaw/pair/remote_client.py`, `http_server.py`, `completion_sidecar.py`; `mcp/src/pair-remote-client.ts`, `mcp/src/tools/pair.ts`; both local pages' inline JS |
| Outer protobuf | `rust/totalreclaw-core/src/protobuf.rs`; `python/src/totalreclaw/protobuf.py`; `client/src/api/protobuf.ts`; the subgraph mapping that decodes it (`subgraph/src/`) |
| ABI and UserOps | `rust/totalreclaw-core/src/userop.rs`; `python/src/totalreclaw/userop.py`; `python/src/totalreclaw/grant.py`; `app/src/lib/userop.ts`, `app/src/lib/bundler.ts`; `TotalReclawAccount.sol` `_tryDecodeInstallSig`, `_isCallDataInScope`, `_decodeExecuteBatch` |
| Credentials | `rust/totalreclaw-core/src/bundle.rs` (`parse_bundle_v1`, `validate_bundle_v1`); `mcp/src/subgraph/credentials.ts`; `python/src/totalreclaw/credentials_wrap.py`, `credential_provider.py`; `skill/plugin/keychain-marker.ts` |
| Encodings | `rust/totalreclaw-core/src/embedding_codec.rs` and the TS/Python fallbacks; fact ids (`fact_id.rs`, `app/src/lib/factId.ts`); hex and base64 helpers in every adapter |
| Key derivation glue | `mcp/src/subgraph/crypto.ts`; `skill/plugin/crypto/vault-crypto.ts:59-140`; `app/src/lib/crypto.ts`; `app/src/lib/auth/wrap.ts`, `passkey.ts` |
| Key reuse in local stores | `python/src/totalreclaw/forget_guard.py:472-545` (`forgotten-<eoa>.enc`) and `python/src/totalreclaw/agent/pending_store.py:113-179` (`pending-store-<eoa>.enc`): both encrypt with the raw vault `encryptionKey`, no HKDF subkey, no AAD ([#945](https://github.com/graphprotocol/totalreclaw/issues/945); since built as core `local_file.rs`). `app/src/lib/auth/wrap.ts:30-47` with `app/src/contexts/CryptoContext.tsx:179-184`: the raw WebAuthn PRF output is the XChaCha20-Poly1305 key for `wrapped_vault_key` and `wrapped_auth_key`, and is also the HKDF input for `wrapped_master_key`; no AAD binds a wrapped value to its field name or Smart Account, so the two wrapped values can be swapped by anyone who can write IndexedDB. |

### 5.2 Method

1. **Two independent reviewers.** Each is a different model family. Neither is the model that wrote the code under review. Each gets the files and the checklist below, not the authors' conclusions.
2. **Checklist.** Every finding must cite file:line and one item:
   - [ ] Length checks on every decoded field; exact lengths for keys, nonces and tags.
   - [ ] Canonical encodings: base64 alphabet, padding, trailing bits; hex case; leading zeros; integer widths.
   - [ ] Nonce generation: source, length, reuse across retries.
   - [ ] Domain separation: every HKDF `info`, hash prefix and EIP-712 type string is unique. Produce the full list.
   - [ ] Version and downgrade handling: unknown versions fail closed; no silent fallback.
   - [ ] Error oracles: distinct errors or timing for different failures of a secret-dependent check.
   - [ ] Constant-time comparison where a secret is compared.
   - [ ] Secrets in logs, exceptions, `repr`/`Debug`/`toString`, telemetry or crash reports.
   - [ ] Zeroization and lifetime of secrets (best effort in Python and JS; record, do not block).
   - [ ] `H(secret || data)` used as a MAC or KDF (plan §5a).
   - [ ] Unicode normalisation of phrases and sids (NFKC versus NFC; whitespace).
   - [ ] Parser robustness: integer overflow, recursion depth, oversized inputs, duplicate JSON keys, unknown fields.
   - [ ] ABI decoding: offsets, dynamic-array bounds, the `abi.decode` revert-versus-try behaviour in validation code.
   - [ ] Cross-implementation divergence: the same input accepted by one client and rejected by another.
3. **Fuzzing** (CI only, not on low-memory hosts). Add `cargo-fuzz` targets for:
   - `pair_v2_open`, and `pair_v3_open` once #922 lands;
   - `pair_b64url_decode` and `pair_b64url_decode_unpadded`;
   - `parse_bundle_v1`;
   - `decode_embedding_universal`;
   - `to_subgraph_id` / `to_payload_id`.
   Run each for 10 minutes per CI run on the default branch. Commit any crashing input as a regression test.
4. **Triage.** A maintainer accepts or rejects each finding with a reason. Every accepted finding gets a regression test before its fix.

### 5.3 Output

- One GitHub issue with the triaged findings. No secrets, no plaintext, no real phrases.
- Fixes in separate PRs, each linking its finding.
- **Time box:** two days of review, plus fixes.

## 6. Feature-matrix rows (CLAUDE.md)

Add under "Credential Material" or a new "Pairing" group:

| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| Pairing seal from core (`pair_v2_*`) | Pending (parked client) | Yes | n/a | Yes | n/a | n/a | One implementation; fixture `tests/parity/fixtures/pair-seal-v2.json`. Browser sealers keep WebCrypto for v2. |

## 7. Decisions (maintainer, 2026-12-22)

1. Port the OpenClaw plugin adapter now, with the other clients.
2. The Python local-mode page has no JS test harness. Accept the gap: local mode on v2 is retired after launch.
3. Part B reviewers: GLM and Gemini Neon, run independently. The launch coordinator triages; every accepted finding gets a regression test first.
