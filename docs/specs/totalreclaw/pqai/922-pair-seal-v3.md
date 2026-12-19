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
- **Not** the local-mode pairing pages. `python/src/totalreclaw/pair/http_server.py` and `skill/plugin/pairing/pair-http.ts` stay on v2 in this spec. Their inline-JS pages cannot load the core WASM module under the current CSP.
  - **Exposure.** v2 is only safe from recording when the page is reached over loopback or through a tunnel that is already post-quantum (for example SSH to `127.0.0.1`). It is **not** safe on a LAN. `pair-http.ts` registers on the OpenClaw gateway HTTP server, which may be exposed on a LAN or behind a reverse proxy. `http_server.py` documents LAN and SSH-forwarded use. A passive observer who records a plain-HTTP local pairing gets the same harvest-now-decrypt-later exposure as v2 over the relay.
  - The pairing docs must say this: use local mode only over loopback or an SSH tunnel.
  - **Open decision (maintainer): local-mode v2 policy.** Keep local mode on v2 with the loopback-only rule above, move it to v3 (the page must then load core WASM), or retire it after launch. See §10 item 4.
- **Not** a change to how the relay authorises sessions.

## 3. Construction

### 3.1 Primitives

| Role | Choice | Reference |
|---|---|---|
| KEM | **X-Wing**: ML-KEM-768 + X25519, SHA3-256 combiner, SHAKE256 key expansion. Decapsulation key = 32-byte seed. Encapsulation key 1,216 bytes. Ciphertext 1,120 bytes. Shared secret 32 bytes. | draft-connolly-cfrg-xwing-kem |
| Non-contributory X25519 | **Reject** (all-zero X25519 output fails decapsulation) | RFC 7748 §6.1. Matches v2 (WebCrypto, OpenSSL and `cryptography` all reject) |
| KDF | HKDF-SHA256 in the TLS 1.3 shape: the PSK is the Extract salt, the X-Wing shared secret is the Extract input, and the transcript hash goes into Expand's `info` (§3.5 step 6) | RFC 5869 §2; RFC 8446 §7.1 |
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

Setup has two steps, because the gateway must send `ek` in the open frame **before** the relay returns the session token `sid` in `opened` (`remote_client.py:276-318`, `pair-remote-client.ts:276-341`).

Step 1, **prepare** (before the open frame):

```
dk     = 32 random bytes                        # X-Wing decapsulation key (seed)
ek     = XWing.PublicKey(dk)                    # 1216 bytes
psk    = 32 random bytes                        # never sent to the relay
c      = SHA3-256(DS_EK_COMMIT || ek)           # 32 bytes
```

The gateway sends `ek` in the open frame (§4.1).

Step 2, **bind** (when `opened` arrives): check `sid` (§3.5 step 5) and store it with `dk`, `psk` and `c`. Only a bound session can open a forward.

The gateway keeps `dk`, `psk`, `c` and `sid` in its session record, under the same protection as the v2 private key today. It zeroizes them when the session ends: success, failure or expiry.

**Key lifecycle in `auto` mode.** The gateway does not know yet which seal the relay supports. So it prepares **both** a v3 pending session and a v2 X25519 key pair before the open frame, and offers both (§4.1). When `opened` arrives:
- if v3 is selected (§4.2), it binds the v3 session and drops the v2 private key at once;
- if v2 is selected, it drops the v3 pending session (`dk`, `psk`) at once and continues with v2;
- if nothing it offered is selected (§4.2), it drops both and closes the session;
- if `opened` never arrives (timeout, socket error), it drops both.

"Drop" means: the v3 handle is dropped, and core zeroizes it (§3.7); the v2 secret is adapter-held bytes, so the adapter drops every reference to it (best effort in Python and JavaScript, as today). The adapter keeps no other copy of either. In mode `v3` the gateway prepares only v3. In mode `v2` it prepares only v2.

### 3.4 Pair link

```
https://<pair host>/pair/p/<token>#v=3&c=<b64url(c)>&s=<b64url(psk)>
```

- The fragment holds three parameters in this order. `c` and `s` are each exactly 43 characters of unpadded base64url. The sealer rejects a v3 fragment with any other parameter, a missing parameter or a wrong length.
- **The `#` character.** `link_fragment()` returns the fragment **without** `#` (`v=3&c=...&s=...`); the adapter adds `#` when it builds the URL. `pair_v3_parse_fragment` accepts the input with or without **one** leading `#`, because browsers return `window.location.hash` with it. It strips that one `#` and then requires the exact form above. A second `#` is an error.
- No percent-decoding. The base64url alphabet needs none, so any `%` is an error.
- The fragment never reaches the relay. Browsers do not send fragments. The page must not send it either: no analytics, no `Referer` that includes it. Today the relay-served page reads `#pk=` the same way.
- The link is about 150 characters, the same order as today's v2 link with `#pk=`. QR codes stay small. This is why the 1,216-byte key travels through the relay with a commitment, rather than in the link.
- The pair host is the relay today, and may be the vault app after passkey-first pairing. The fragment format is the same for both.

### 3.5 Sealer (browser)

Input: the fragment, the session token, the payload type and the payload. Steps:

1. Parse the fragment as in §3.4. If `v=3`, use v3 only. **Never fall back to v2 on a v3 link** (§5.2).
2. Get `ek` for this token from the pair host (§4.2). Treat the bytes as untrusted.
3. Check `len(ek) == 1216` and `SHA3-256(DS_EK_COMMIT || ek) == c`, with `pair_v3_verify_ek` **when the page loads**, before it asks for or generates a phrase. `pair_v3_seal` repeats the check. On mismatch, stop and show: "This pairing link does not match the session. Ask your agent for a new link." Send nothing.
4. `(kem_ct, ss) = XWing.EncapsulateDerand(ek, eseed)`, with `eseed` = 64 fresh bytes from the platform CSPRNG (§3.7, "Randomness").
5. `th = SHA3-256(DS_TRANSCRIPT || u8(len(sid)) || sid || ek || kem_ct)`. Here `sid` is the session token as ASCII bytes. Core checks it before any other step, in the sealer and in the gateway's bind step: 16 to 64 bytes, every byte in `[A-Za-z0-9_-]`. This is the pattern the pair page already uses (`python/src/totalreclaw/pair/pair_page.py:71`). Any other `sid` is an error, so the one-byte length prefix cannot overflow.
6. Key derivation, in the TLS 1.3 shape:
   ```
   prk = HKDF-Extract(salt = psk, ikm = ss)                    # HMAC-SHA256(key = psk, msg = ss)
   k   = HKDF-Expand(prk, info = HKDF_INFO || th, L = 32)
   ```
   `HKDF_INFO` (28 bytes) and `th` (32 bytes) both have a fixed length, so `info` is unambiguous.

   **Why this shape.** Each of the three conditions in §1 then rests on a standard assumption:
   - X-Wing broken, `psk` secret: `prk` is HMAC keyed by a uniform secret, a standard PRF.
   - `psk` known (for example from the chat), X-Wing secret: `prk` is HKDF-Extract with a known salt over a secret input. This is the normal use of HKDF (RFC 5869 §3.1), and the same step TLS 1.3 uses for its (EC)DHE input (RFC 8446 §7.1: the PSK-derived secret is the salt, the (EC)DHE secret is the input).
   - The transcript is bound in Expand's `info`, which an attacker may know or choose. It is not used as an HMAC key. TLS 1.3 also binds its transcript hash in the Expand step, not in the Extract salt (RFC 8446 §7.1, `Derive-Secret`).

   An earlier draft put `th` in the Extract salt and `ss || psk` in the input. That made the HMAC key depend on `kem_ct`, which the attacker chooses, so the "X-Wing broken, `psk` secret" case rested on a non-standard assumption. The independent review flagged it.
7. `envelope = ENVELOPE_VERSION || payload_type_byte || payload`.
8. `nonce` = 24 random bytes. `ct = XChaCha20-Poly1305.Seal(k, nonce, aad = th, envelope)`. The tag is appended (core's internal `ciphertext || tag` order; see §3.7).
9. Send the forward body (§4.3). Zeroize `ss`, `k`, `psk`, `eseed` and the envelope.

### 3.6 Gateway: open

1. Accept a forward only if the session was opened with seal `pair-v3` **and** the frame says `"seal": "pair-v3"`. Anything else: nack `seal_mismatch`, end the session. **Do not run today's cleartext `payload_type` check before opening** (`remote_client.py:484-495`, `pair-remote-client.ts:426-431`). On v3 the cleartext field is checked only after step 6 (see below).
2. Size checks, twice:
   - Any failure in this step, or a missing or non-string field: nack `bad_forward_body`, end the session.
   - **Adapter, before any decoding:** the string lengths must be exact for `kem_ct` (1,494 characters) and `nonce` (32 characters). `ciphertext` must be 24 to 87,382 characters (`ceil(65,536 × 4 / 3)`). A longer frame is rejected without allocating a decode buffer.
   - **Core, after decoding** with the strict v3 decoder `pair_b64url_decode_unpadded` (#923 §4.1): `kem_ct` exactly 1,120 bytes, `nonce` exactly 24 bytes, `ciphertext` 18 to 65,536 bytes (16-byte tag + 2-byte envelope header, at least). Core checks this whatever the adapter did.
3. `ss = XWing.Decapsulate(dk, kem_ct)`, using the reject-non-contributory variant. On failure: nack `decrypt_failed`.
4. Recompute `th` from the gateway's own `sid` and `ek`. Do not use any `th` sent on the wire.
5. Derive `k` (§3.5 step 6). Open with `aad = th`. On failure: nack `decrypt_failed`.
   - **One error for steps 3 and 5.** Core returns the same error value and the same string, `"pair: decrypt failed"`, for a non-contributory X25519 component, any other decapsulation failure and an AEAD failure. Only the pre-crypto checks (step 2 sizes, `sid`, frame fields) have their own errors.
6. Parse the envelope:
   - byte 0 must be `0x03`; otherwise nack `unknown_envelope_version`;
   - byte 1 must be a known payload type;
   - the rest is the payload.
   An unknown type: nack `unknown_payload_type`.
7. Hand the payload to the existing completion path:
   - `legacy-mnemonic`: today's phrase normalisation and validation (`remote_client.py:609-631`), plus the strict BIP-39 check from [#926](926-bip39-checksum.md).
   - `derived-bundle-v1`: `parse_bundle_v1` / `validate_bundle_v1`.
8. **One attempt per session.** Any failure ends the session (v2 behaviour today). Zeroize `dk`, `psk`, `ss`, `k` and the envelope.

The payload type now travels **inside** the sealed envelope. A v3 pairing therefore does not depend on the relay forwarding a cleartext `payload_type` field (the P2-11 gap in CLAUDE.md, "Pair-time bundle provisioning").

Cleartext `payload_type` on a v3 forward, checked after step 6:

| Cleartext `payload_type` | Envelope byte 1 | Result |
|---|---|---|
| absent | any known type | accept; the envelope decides |
| `"legacy-mnemonic"` | `0x01` | accept |
| `"derived-bundle-v1"` | `0x02` | accept |
| `"legacy-mnemonic"` or `"derived-bundle-v1"` | the other known type | nack `payload_type_mismatch` |
| any other string, or not a string | any | nack `payload_type_mismatch` |

The string names are the ones today's clients use (`_KNOWN_PAYLOAD_TYPES`, `KNOWN_PAYLOAD_TYPES`).

### 3.7 Core API

In `rust/totalreclaw-core/src/pair_seal.rs`, next to v2 (#923):

```rust
pub const PAIR_V3_EK_LEN: usize = 1216;
pub const PAIR_V3_CT_LEN: usize = 1120;
pub const PAIR_V3_NONCE_LEN: usize = 24;
pub const PAIR_V3_MAX_CIPHERTEXT: usize = 65_536;
/// Largest payload `pair_v3_seal` accepts: MAX_CIPHERTEXT - 16 (tag) - 2 (envelope header).
pub const PAIR_V3_MAX_PAYLOAD: usize = 65_518;

#[repr(u8)]
pub enum PairPayloadType { LegacyMnemonic = 0x01, DerivedBundleV1 = 0x02 }

/// Gateway, step 1 (before the open frame). All randomness from the caller.
pub struct PairV3PendingGateway { /* dk, ek, psk, c — Zeroize on drop */ }
pub fn pair_v3_gateway_prepare(dk_seed: [u8; 32], psk: [u8; 32]) -> PairV3PendingGateway;
impl PairV3PendingGateway {
    pub fn encapsulation_key(&self) -> &[u8; 1216];
    pub fn commitment(&self) -> [u8; 32];                // Rust tests only; not bound
    /// Gateway, step 2 (when `opened` delivers the token). Checks sid (§3.5 step 5).
    pub fn bind_session(self, sid: &str) -> Result<PairV3GatewaySession>;
}

pub struct PairV3GatewaySession { /* dk, ek, psk, c, sid — Zeroize on drop */ }
impl PairV3GatewaySession {
    /// Only after bind: the link needs the token anyway, and the PSK must not
    /// leave core before v3 is selected and sid has passed its check.
    pub fn link_fragment(&self) -> Zeroizing<String>;    // "v=3&c=...&s=..." (no '#')
    pub fn open(self, kem_ct: &[u8], nonce: &[u8], ct: &[u8])
        -> Result<(PairPayloadType, Zeroizing<Vec<u8>>)>; // consumes: one attempt
}

/// Sealer pre-check, for the page before it asks for a phrase. Checks the
/// fragment form, the ek length and the commitment. Never returns the PSK.
pub fn pair_v3_verify_ek(fragment: &str, ek: &[u8]) -> Result<()>;

/// Sealer. eseed (64) and nonce (24) from the caller.
pub fn pair_v3_parse_fragment(fragment: &str) -> Result<([u8; 32] /*c*/, Zeroizing<[u8; 32]> /*psk*/)>;
pub fn pair_v3_seal(
    fragment: &str, sid: &str, ek: &[u8],
    payload_type: PairPayloadType, payload: &[u8],
    eseed: &[u8; 64], nonce: &[u8; 24],
) -> Result<PairV3Sealed /* kem_ct: [u8; 1120], nonce: [u8; 24], ct: Vec<u8> */>;
```

`bind_session` consumes the pending gateway, so the same `dk` cannot be bound to two tokens. An error from `bind_session` (bad `sid`) drops and zeroizes the pending gateway. `link_fragment` exists only on the bound session: the link is built after `opened` (it contains the token), so the PSK never crosses into the adapter before v3 is selected and `sid` is checked. The adapter drops its copy of the fragment string once the link is shown.

Implementation notes:
- **Crates.**
  - `x-wing = "=0.1.1"`, an exact pin, with default features off and `zeroize` on. It pulls in `ml-kem` ^0.3 (0.3.8 at the time of writing), `sha3` ^0.12, `x25519-dalek` ^3 and `kem` ^0.3. A version bump is a reviewed change that must keep the KAT below green.
  - Add `sha3 = "0.12"` directly, for the commitment and the transcript.
  - Use the existing `chacha20poly1305` 0.10 and `hkdf` 0.12 for the AEAD and the KDF.
- **Randomness.** Core takes all randomness from the caller and does not use an RNG trait for X-Wing:
  - build the key with `DecapsulationKeyRejectNonContrib::from(dk_seed)`;
  - encapsulate with `EncapsulationKey::encapsulate_deterministic(&eseed)`. In `x-wing` 0.1.1 this is the draft's `EncapsulateDerand`: the first 32 bytes go to ML-KEM, the last 32 bytes are the X25519 ephemeral secret (`x-wing` 0.1.1 `src/lib.rs:101-131`). The crate's own `encapsulate_with_rng` draws exactly 64 bytes and calls this same function.
  - The function is `pub` but `#[doc(hidden)]`, and its docs warn to call it only with 64 uniform random bytes. That is why the crate is pinned exactly, and why every `eseed` comes fresh from a CSPRNG in the adapter (or from the fixture in tests). Never derive `eseed` from other data.
  - **Mandatory CI gate:** a Rust unit test runs the X-Wing draft test vector (`seed`, `eseed` → `ek`, `kem_ct`, `ss`) through `pair_v3_gateway_prepare` and `encapsulate_deterministic`. It must pass on every core CI run. If a dependency update changes the split or the order, this test fails the build.
  - This keeps core free of a second RNG source for X-Wing. (Core's lockfile already carries `getrandom` 0.4.2 through `uuid` 1.23.0, so this is about one randomness path for pairing, not about the lockfile.)
- **AEAD byte order.** Core's `encrypt_with_nonce` reorders the output to `nonce || tag || ct` (`crypto.rs:247-261`). The pairing wire sends `nonce` separately and `ct || tag` as `ciphertext`, which is the crate's native order. Write a small internal helper. Do not reuse `encrypt_with_nonce`, and do not accept the vault-blob layout.
- **Errors.** Every pairing error is the new verbatim variant `Error::Pair(String)` (#923 §4.1), so `e.to_string()`, the WASM `Error` message and the Python `ValueError` text all start with `pair: `. Do not use `Error::Crypto` here: its `#[error("crypto error: {0}")]` (`lib.rs:91-92`) would prefix every string with `crypto error: ` and break the matching. Adapters map them to nack codes by **prefix**, with this table and nothing else. The part after the prefix (shown as `…`) is a short fixed field name, never input data.

  | Core error string | Raised by | Gateway nack |
  |---|---|---|
  | `pair: bad forward body: …` (`kem_ct`, `nonce` or `ciphertext`: bad b64url, wrong length, too long) | `open` (§3.6 step 2), including the base64url decoding the bindings do before they call core | `bad_forward_body` |
  | `pair: decrypt failed` (exact) | `open` (§3.6 steps 3 and 5) | `decrypt_failed` |
  | `pair: unknown envelope version` (exact) | `open` (§3.6 step 6, byte 0) | `unknown_envelope_version` |
  | `pair: unknown payload type` (exact) | `open` (§3.6 step 6, byte 1); `pair_v3_seal` given a `payload_type` string it does not know | `unknown_payload_type` (gateway); none (sealer) |
  | `pair: handle already used` (exact) | any handle method after the value was taken | `completion_failed` (an adapter bug; log it) |
  | `pair: bad sid` (exact) | `bind_session`, `pair_v3_seal` | gateway: close the session, no nack (nothing was forwarded) |
  | `pair: bad fragment: …` | `pair_v3_parse_fragment`, `pair_v3_verify_ek`, `pair_v3_seal` | none (sealer side; the page shows "This pairing link is damaged. Start pairing again.") |
  | `pair: ek mismatch` (exact) | `pair_v3_verify_ek`, `pair_v3_seal`: bad base64url, wrong length or wrong commitment for `ek` | none (sealer side; the page shows the §3.5 step 3 message) |
  | `pair: payload too large` (exact) | `pair_v3_seal`, payload longer than `PAIR_V3_MAX_PAYLOAD` | none (sealer side) |

  **Binding-layer decoding.** The WASM and Python bindings take base64url strings and decode them with `pair_b64url_decode_unpadded` before calling core. A decode failure must not pass the decoder's own error through. The binding maps it: in `session.open`, to `pair: bad forward body: kem_ct` / `nonce` / `ciphertext` (the field that failed); in `pair_v3_verify_ek` and `pair_v3_seal`, a bad `ek` to `pair: ek mismatch`. A `payload_type` string other than `legacy-mnemonic` or `derived-bundle-v1` is `pair: unknown payload type`. Test each mapping in the binding tests.

  `pair_v3_seal` checks the payload length before it does any cryptography. Any other error from `open` (there should be none) maps to `completion_failed`.
- **Randomness in the bindings** (§3.8). WASM draws it inside the binding through core's existing `getrandom` 0.2 `js` source (`crypto.getRandomValues`); its `*WithRandomness` variants are marked "tests only". PyO3 takes it as arguments, which the Python adapter fills from `secrets.token_bytes`, because core's `python` feature does not enable `getrandom`.

### 3.8 Bindings

All wire fields cross the binding as **unpadded base64url strings**, because that is how the adapters send and receive them. Payloads cross as raw bytes. The payload type crosses as its string name: `"legacy-mnemonic"` or `"derived-bundle-v1"`.

**WASM** (plain JS objects built with `js_sys::Object`, as `keys_to_js` does in `wasm.rs`):

| Function or method | Arguments | Returns |
|---|---|---|
| `pairV3GatewayPrepare()` | none (randomness from `crypto.getRandomValues` through core's `getrandom` `js` source) | `PairV3PendingGateway` handle |
| `pending.encapsulationKey()` | none | `string` (b64url, 1,622 characters) |
| `pending.bindSession(sid)` | `string` | `PairV3GatewaySession` handle; the pending handle is consumed |
| `session.linkFragment()` | none | `string` (no `#`) |
| `session.open(kemCt, nonce, ciphertext)` | three `string` (b64url) | `{ payloadType: string, payload: Uint8Array }`; the handle is consumed |
| `pending.free()`, `session.free()` | none | generated by `wasm-bindgen` (no Rust method of that name); drops the struct, which zeroizes it |
| `pairV3VerifyEk(fragment, ek)` | `string`, `string` (b64url) | `undefined`; throws on a bad fragment, a wrong `ek` length or a commitment mismatch |
| `pairV3Seal(fragment, sid, ek, payloadType, payload)` | `string`, `string`, `string` (b64url), `string`, `Uint8Array` | `{ kemCt: string, nonce: string, ciphertext: string }` (b64url) |
| `pairV3GatewayPrepareWithRandomness(dkSeed, psk)` *(tests only)* | `Uint8Array` (32), `Uint8Array` (32) | `PairV3PendingGateway` handle |
| `pairV3SealWithRandomness(fragment, sid, ek, payloadType, payload, eseed, nonce)` *(tests only)* | as `pairV3Seal`, plus `Uint8Array` (64), `Uint8Array` (24) | as `pairV3Seal` |

**PyO3:** the same names in snake_case, with one difference: **Python supplies the randomness** as `bytes` from `secrets.token_bytes`, as in #923 §4.3. Core's `python` feature does not enable `getrandom`. So there is no `*_with_randomness` variant in PyO3; the normal functions take it:
- `pair_v3_gateway_prepare(dk_seed: bytes, psk: bytes) -> PairV3PendingGateway` (32 bytes each);
- `pair_v3_seal(fragment: str, sid: str, ek: str, payload_type: str, payload: bytes, eseed: bytes, nonce: bytes) -> tuple[str, str, str]` (`kem_ct`, `nonce`, `ciphertext`, b64url);
- `pair_v3_verify_ek(fragment: str, ek: str) -> None`;
- `session.open(...)` returns a `(str, bytes)` tuple.
Wire fields are `str` (b64url), payloads are `bytes`, `payload_type` is `str`. Errors are `ValueError` with the core error string.

**Handle lifecycle (both bindings).**
- Each handle holds its core value in an `Option`. `bindSession` / `bind_session` and `open` take `&mut self` and **take** the value at entry, before any argument check. So a call with a bad argument still consumes and zeroizes the value, and a later call on the same handle returns `pair: handle already used`.
- **WASM.** Do not define a Rust method called `free`: `wasm-bindgen` already generates a JavaScript `free()` for every exported struct, and a second one would clash with it. The generated `free()` drops the Rust struct, so the `Option` and its `ZeroizeOnDrop` contents are dropped and zeroized. `wasm-bindgen` never frees an exported struct on its own when JavaScript drops its last reference. Taking the value out (`bindSession`, `open`) leaves an empty wrapper in WASM memory. So the adapter frees **every handle exactly once, on every path, including normal completion**: `try { … } finally { handle.free() }`. After `free()`, any call throws `wasm-bindgen`'s own null-pointer error, not `pair: handle already used`; adapters must not depend on either text there.
  - MCP `openRemotePairSession`: `const pending = pairV3GatewayPrepare(); try { … bind … } finally { pending.free() }`. Check `replace` (the `opened` reply must echo `replace: true` when asked; today's check is `pair-remote-client.ts:346-352`) **before** `bindSession`. If anything throws after `bindSession` and before the function returns its session object, free the bound session in a `catch` and rethrow.
  - `RemotePairSession` holds the bound WASM handle in a private field `_v3` (v3 mode only). `awaitPhraseUpload` ends with `finally { const h = session._v3; session._v3 = undefined; h?.free(); }`, on success too. Clearing the field first means a second cleanup cannot free the handle twice.
  - Add `RemotePairSession.close()`, which does the same and closes the socket, for a caller that gives up before `awaitPhraseUpload` (a timeout, a user cancel).
- **PyO3.** Each handle class has `close()`, which takes the value (a no-op on an empty handle). `__del__` calls `close()`. The adapter calls `close()` in a `finally` on every path, success included, and does not rely on `__del__`, because a traceback can keep the object alive. `bind_session` and `open` take the value as above.

Base64url: v3 uses only the strict unpadded decoder (#923 §4.1, `pair_b64url_decode_unpadded`) for every field: `ek`, `c`, `s`, `kem_ct`, `nonce`, `ciphertext`. The lenient decoder is for v2 only.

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
- In mode `v2`, the open frame is exactly today's frame: no `seal_versions` and no `gateway_kem_pk`. Older relays then see nothing new.
- The gateway builds this frame from `pair_v3_gateway_prepare` (and, in `auto` mode, a v2 key pair too). It has no `sid` yet. See §3.3 for when each key is dropped.

### 4.2 Opened reply and key delivery (relay → gateway, relay → sealer)

- `opened` must echo `seal_versions`: the subset the relay's page or the vault app can seal. A relay that predates v3 sends no `seal_versions`, which the gateway treats as `["pair-v2"]`.
- **Selection:** the gateway takes the first entry of its own offered list that is also in the relay's `seal_versions`. An absent `seal_versions` counts as `["pair-v2"]`. If the intersection is empty (for example `[]`, or only a future `pair-v4`), the gateway closes the session and tells the user to update. It never picks a seal it did not offer. With v3 selected it binds the session and builds the v3 link (§3.4).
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

1. Core minor with v3. Gateway releases (Hermes, MCP) with the default **`auto`**. Whether step 3 happens before launch is an open decision (§10 item 1).
2. Relay and sealer changes deploy to staging, then production. Run the §7 staging E2E.
3. Next gateway releases change the default to **`v3`**. Pair docs say pairing is post-quantum.
4. Core 3.0 removes `pair_v2_open` from the default gateway path. v2 stays only for the local-mode pages, if they are kept.

**Relay-side kill switch:** stop advertising `pair-v3` in `opened`. `auto` gateways fall back to v2. `v3` gateways refuse with the message above. Users can set `TOTALRECLAW_PAIR_SEAL=v2` to pair during an incident.

## 7. Tests

### 7.1 Fixture

`tests/parity/fixtures/pair-seal-v3.json`, written by a Rust example `rust/totalreclaw-core/examples/gen_pair_seal_v3_fixture.rs`. The example calls the core functions directly; they already take explicit randomness. The WASM parity test uses the tests-only `*WithRandomness` functions; the PyO3 parity test passes the fixture's bytes to the normal functions.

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
- fragments that are truncated, padded, use the wrong alphabet, have an extra parameter, have parameters out of order, have two leading `#`, or contain `%`;
- a fragment with one leading `#` is an **accept** case (same result as without it);
- padded base64url in `ek`, `kem_ct`, `nonce` or `ciphertext`;
- `sid` of 15 and 65 bytes, and a `sid` with a character outside `[A-Za-z0-9_-]` (in `bind_session` and in `pair_v3_seal`);
- `ciphertext` of 17 bytes and of 65,537 bytes;
- a cleartext `payload_type` that differs from the envelope, and one that is unknown (§3.6 table);
- `seal` = `pair-v2` on a v3 session.

### 7.2 Test levels

| Level | What |
|---|---|
| Rust unit | Every fixture case. The X-Wing KAT (mandatory, §3.7). One test checks that a non-contributory `kem_ct` and a tag failure return the identical error. Property test: random payloads round-trip; any single-bit flip in `kem_ct`, `nonce` or `ciphertext` fails. `open` and `bind_session` consume their value (compile-time). |
| Cross-library check | A Node test that runs `@noble/post-quantum` 0.8.0 `ml_kem768_x25519` (X-Wing per its README) on the fixture's `dk_seed` and `eseed` and gets the same `ek`, `kem_ct` and `ss`. This guards against a fault in the KEM crate. The check was run by hand on 2026-12-18 and matched. |
| WASM / PyO3 parity | Every fixture case through the bindings (`tests/wasm_parity.mjs`, `tests/python_parity_test.py`). |
| Cross-client | `tests/parity/pair-seal-v3-parity.test.ts` and `test_pair_seal_v3_parity.py`: seal with WASM, open with Python, and the reverse. |
| Adapter unit | Python `remote_client.py` and MCP `pair-remote-client.ts`, with a mock relay: negotiation table §5.1 (all five rows); in `auto` mode the unused key is dropped after `opened` and both are dropped on timeout; an empty seal intersection closes the session; every path, success included, calls `free()` / `close()` exactly once on every v3 handle (spy on it); in MCP, `replace` is checked before `bindSession`; each row of the §3.7 error table produces its nack; `pair_v3_seal` refuses a 65,519-byte payload and accepts a 65,518-byte one; a handle used twice raises; oversized `ciphertext` strings are refused before decoding; `TOTALRECLAW_PAIR_SEAL` values; the `seal_mismatch` and `payload_type_mismatch` nacks; no secret in any log line (capture logs, search for the `psk` and the payload). |
| Fuzz | `pair_v3_parse_fragment`, `pair_v3_verify_ek`, `PairV3GatewaySession::open` (add to the #923 fuzz set). |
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

## 10. Open decisions for the maintainer

These are **open decisions**. The spec does not settle them.

1. **Open decision: launch scope and default.** Is v3 in the launch scope, and is its launch default `auto` or `v3`?
   - `auto` is safer to operate until the relay and sealer are verified in production.
   - But in `auto` mode, every user who pairs before the default flips to `v3` pairs on v2, and launch day is the largest wave of new pairings. The independent review recommends shipping v3 as the default at launch, or, if the relay work cannot make it, shipping the core and gateway work before launch, the relay change right after, and making no post-quantum claim for pairing until `v3` is the default (plan §8).
2. **Open decision: the PSK in the link.** It adds a hash-only third component (plan §5c), but it puts a secret into the chat and the agent's context. Keep it (recommended), or ship X-Wing alone?
3. **Sealer at launch.** The relay-served page or the vault app? Either must run core WASM. A JS re-implementation (`@noble/post-quantum`) is the fallback only. It is self-audited and makes no constant-time claim.
4. **Open decision: local-mode v2 policy.** Keep local mode on v2 with the loopback-or-SSH rule (§2), move it to v3, or retire it?
5. **X-Wing RFC.** CFRG has not finished choosing the non-contributory behaviour. If the final RFC chooses "accept", keep "reject" (safer, and consistent with v2) or follow the RFC?
