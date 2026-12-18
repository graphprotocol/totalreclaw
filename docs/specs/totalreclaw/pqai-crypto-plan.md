# PQAI crypto plan: post-quantum and post-AI readiness

Status: draft for review, 2026-12-18. Code references are to `main` at `f6fe3594`.
Scope: the client-side cryptography in this repository (Rust core, the TypeScript clients, the Python client, the vault app, the contracts). The relay is described only by the interface that the clients in this repository use.

Implementation specs for the pre-launch items are in [`pqai/`](pqai/README.md).

## 1. Summary

- **Stored memories are already quantum-safe.** They are encrypted with XChaCha20-Poly1305 under 256-bit keys that come from the recovery phrase through PBKDF2 and HKDF. No public-key cryptography protects them at rest. A recording of the chain does not become readable when a quantum computer arrives.
- **One asymmetric key protects secrets in transit: the X25519 pairing seal.** It carries the recovery phrase today and the derived bundle after passkey-first pairing. A recording of a pairing session is the only harvest-now-decrypt-later path to a whole vault. [#922](https://github.com/graphprotocol/totalreclaw/issues/922) replaces it with a hybrid seal (X25519 + ML-KEM-768, plus an out-of-band symmetric key).
- **secp256k1 keys authenticate; they do not encrypt.** A quantum attacker who breaks them can forge writes and deletes and take over the Smart Account. The attacker cannot read memories. The fix is an account-level post-quantum signer; §4(e) says what to design into `TotalReclawAccount` now.
- **The largest confidentiality problem today is classical.** The live search tags are unkeyed SHA-256 of words, stems and entity names. A word list reverses them. The keyed scheme exists in core (`blind.rs:146-230`), but no client writes it yet (PRs [#847](https://github.com/graphprotocol/totalreclaw/pull/847) and [#848](https://github.com/graphprotocol/totalreclaw/pull/848) are drafts). This stays the first priority.
- **Two classical bugs surfaced while writing these specs** (both in the MCP server, both found by reading the code, neither confirmed by a test yet). See §6 and [`pqai/926-bip39-checksum.md`](pqai/926-bip39-checksum.md).

## 2. Sources and how much weight they carry

- Code: every file:line reference in this document was checked against `f6fe3594`.
- Measured on 2026-12-18 from this repository's build host:
  - The system Python (3.12.3, OpenSSL 3.0.13) negotiates `X25519` only.
  - A uv-managed CPython 3.13.17 (OpenSSL 3.5.9) negotiates `X25519MLKEM768` with a default `ssl` context and no code change.
  - Node 22.22.0 (OpenSSL 3.5.4) negotiates `X25519MLKEM768` with plain `fetch`.
  - Method: `GET https://pq.cloudflareresearch.com/cdn-cgi/trace`, which reports the negotiated key exchange.
- Library facts were read from crates.io, npm and the crate sources (§5 of each spec gives versions). The RustCrypto `x-wing` 0.1.1 known-answer vector was cross-checked against `@noble/post-quantum` 0.8.0 (`ml_kem768_x25519`). Public key, ciphertext and shared secret all match.
- Ethereum Foundation posts (primary sources, read 2026-12-18):
  - [PQAI #1](https://blog.ethereum.org/2026/11/24/pqai-1) picks Keccak-256 and SHAKE256 for Ethereum's hash-based cryptography. It says SHA2-256 needs extra care where a scheme treats the hash as a random oracle, because length extension distinguishes it from one.
  - [PQAI #2](https://blog.ethereum.org/2026/12/08/pqai-2) puts the EF in "war mode". It targets Hegotá on Mainnet in Q1 2027 for in-protocol PQAI security on the execution layer, says leanSPHINCS and leanXMSS parameters are being frozen, and points to ERC-4337 PQ smart accounts as the path before Hegotá.
- Secondary coverage only (direction, not proof): the BN254 and BLS12-381 statements, the lattice-algorithm result and the commentary on it. We did not read the underlying papers.
- An earlier internal crypto audit (2026-12-15) produced issues [#921](https://github.com/graphprotocol/totalreclaw/issues/921)–[#927](https://github.com/graphprotocol/totalreclaw/issues/927). This plan re-verifies its public-repo claims and does not depend on its private parts.

## 3. Threat model

| Threat | What the attacker has | What matters for TotalReclaw |
|---|---|---|
| **T1 Harvest now, decrypt later (HNDL)** | Recordings made today (chain data, relay traffic, network captures) and a quantum computer later. | Only data protected by a classical **key exchange or public-key encryption**. For us: the pairing seal (P20) and classical TLS sessions (P22, P23). Symmetric ciphertext on chain is not affected. |
| **T2 Quantum forgery** | A quantum computer and any public key that has been revealed. | Authority, not confidentiality. secp256k1 owner and session keys (P16–P18). Every account that has signed a UserOp has a recoverable public key on chain, so the attacker has no time pressure. The migration must finish **before** the attack is possible: after that, the attacker can race the owner's upgrade. |
| **T3 AI-accelerated attacks** | (a) Faster cryptanalysis. (b) Faster discovery of implementation bugs. (c) Agents that run tools next to keys. | (a) Use cryptographic diversity: do not rest on one assumption (§4c). (b) Our glue code is the realistic target, not the primitives: wire formats, parsers, encodings, the five copies of the pairing seal ([#923](https://github.com/graphprotocol/totalreclaw/issues/923)). (c) Keys on agent hosts and memory-borne prompt injection ([#924](https://github.com/graphprotocol/totalreclaw/issues/924)). |
| **T4 Classical breaks of curves** | New classical cryptanalysis of pairing-friendly curves (secondary reports: BN254 treated as insecure, BLS12-381 "no longer comfortably safe"). | Nothing in this repository uses a pairing-friendly curve today. Gate any future use (§4f). X25519, secp256k1 and P-256 are not affected by these reports. |

Out of scope: denial of service, relay availability, and the relay's own code.

## 4. Inventory

Status legend:
- **safe**: no change needed.
- **hybridise**: add a post-quantum component next to the classical one.
- **replace**: remove or swap the primitive.
- **monitor**: no change now; recheck when the named trigger fires.

"Protects" says whether the primitive keeps something **secret** (confidentiality) or proves who **acted** (authentication). Only the first kind is exposed to T1.

### 4.1 Root secret and key derivation

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P1 | BIP-39 phrase, 12 words, 128-bit entropy | Generation: `app/src/lib/crypto.ts:76-78`; `python/src/totalreclaw/hermes/cli.py:171`; `mcp/src/cli/setup.ts:240`; `skill/plugin/pairing/onboarding-cli.ts:384,587`; `python/src/totalreclaw/pair/pair_page.py:463-481` | Secret (root) | safe | 128 bits is NIST Category 1. A Grover search runs PBKDF2, BIP-32, secp256k1 and Keccak inside every oracle call. See §5(b). |
| P2 | BIP-39 checksum, strict | `rust/totalreclaw-core/src/crypto.rs:59-69`; `app/src/lib/crypto.ts:67-69`; `client/src/crypto/seed.ts:155-160` | Input check | safe | Rejects typos and made-up phrases. |
| P3 | BIP-39 checksum **skipped** ("lenient") | `crypto.rs:71-101,119-126` (+ `wasm/bind_crypto.rs:23-28`, `python/bind_crypto.rs:22-28`); `skill/plugin/crypto/vault-crypto.ts:69-72,91-110`; `mcp/src/index.ts:248-262,533-541`; `mcp/src/subgraph/credentials.ts:87-92` | Input check | **replace** | A made-up phrase can have far less than 128 bits of entropy, and the public Smart Account address lets anyone test guesses offline. [#926](https://github.com/graphprotocol/totalreclaw/issues/926). |
| P4 | Argon2id (t=3, m=64 MiB, p=4) + HKDF-SHA256, password path | `mcp/src/subgraph/crypto.ts:44-47,93-127`; `client/src/crypto/kdf.ts:50-90` | Secret | **replace** in managed mode; safe in self-hosted mode | Managed MCP falls into it with a random salt for a bad-checksum phrase (§6). Self-hosted mode depends on it by design. |
| P5 | PBKDF2-HMAC-SHA512, 2048 iterations | `crypto.rs:103-109` | Secret | safe | BIP-39 standard. HMAC-based. Its strength comes from the phrase's entropy, not from the iteration count. |
| P6 | HKDF-SHA256 (salt = seed[0..32]): auth, encryption, dedup and LSH-seed keys | `crypto.rs:28-31,129-145,153-157,212-219`; `app/src/lib/crypto.ts:21-44,162-181` | Secret | safe | HMAC-based extract and expand. 256-bit outputs. Not affected by length extension (§5a). |
| P7 | HKDF-SHA256 (empty salt): keyed-tag subkeys | `crypto.rs:33-39,191-210` | Secret | safe | As P6. |
| P8 | Chunked HKDF-SHA256 (LSH hyperplanes) | `crypto.rs:302-329` | Secret | safe | As P6. |

### 4.2 Data on chain or on the self-hosted server

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P9 | XChaCha20-Poly1305, 256-bit key, random 192-bit nonce | `crypto.rs:221-298`; vault app decrypt `app/src/lib/crypto.ts:207-235` | Secret (memory blobs and embeddings, on chain forever) | safe | Symmetric. Grover leaves about 128-bit security. |
| P10 | **Unkeyed** SHA-256 search tags: word, `stem:`, `entity:`, `type:digest` | `rust/totalreclaw-core/src/blind.rs:27-57,141-144`; `python/src/totalreclaw/claims_helper.py:420,769`; `mcp/src/claims-helper.ts:287-305`; `skill/plugin/extraction/claims-helper.ts:844-862`; self-hosted `client/src/crypto/blind.ts:47-64` | Was meant to keep words secret | **replace** | Reversible today with a word list. Classical, permanent. Managed: keyed tags (internal#573). Self-hosted: [#927](https://github.com/graphprotocol/totalreclaw/issues/927). |
| P11 | Unkeyed SHA-256 of LSH bucket ids | `rust/totalreclaw-core/src/lsh.rs:91-103` | Secret (similarity) | **replace** | Not reversible without the LSH seed, but it links similar facts. The keyed variant fixes it. |
| P12 | HMAC-SHA256 keyed tags (index scheme 1) | `blind.rs:146-230`; `lsh.rs:105-115`; `crypto.rs:166-185` | Secret | safe | Keyed, so a word list does not help. No client writes these yet. |
| P13 | HMAC-SHA256 content fingerprint v1 and v2 | `rust/totalreclaw-core/src/fingerprint.rs:69-86` | Secret | safe | Keyed. |
| P14 | SHA-256(authKey) | `crypto.rs:159-164` | Credential hash | safe | Needs only preimage resistance. The raw authKey crosses TLS on each call, so classical TLS (P22, P23) exposes it to T1. Impact: relay access, not decryption. |
| P15 | SHA-256 truncated to 64 bits (entity id) | `rust/totalreclaw-core/src/claims.rs:485-491` | Matching inside the encrypted blob | monitor | A crafted collision costs about 2^32 work. Low impact (knowledge-graph confusion). Trigger: entity ids used for any security decision. |
| P16 | Plaintext metadata: `decay_score` (importance) on chain; `decay_score`, `source`, `agent_id` on the self-hosted server | `rust/totalreclaw-core/src/protobuf.rs:99-100`; `server/src/db/schema.sql:48-58` | Not protected | monitor | Metadata leak, not a primitive. Documented in [`pqai/927-self-hosted-keywords-doc.md`](pqai/927-self-hosted-keywords-doc.md). |

### 4.3 Authority (signing)

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P17 | BIP-32/44 secp256k1 owner key, address = Keccak-256 | `rust/totalreclaw-core/src/wallet.rs:53-96`; `app/src/lib/crypto.ts:87-125`; `mcp/src/smart-account-address.ts:18-20` (viem) | Authentication | **replace** (long term) | Shor recovers the key from any revealed public key. The vault keys come from HKDF over the seed, not from this key, so breaking it does not decrypt anything. §5(e). |
| P18 | ECDSA secp256k1 + EIP-191 UserOp signature | `rust/totalreclaw-core/src/userop.rs:301-329`; `skill/plugin/crypto/vault-crypto.ts:224`; `python/src/totalreclaw/userop.py:812-822` | Authentication | **replace** (long term) | As P17. |
| P19 | Session keys: ECDSA over the raw UserOp hash, EIP-712 grant signed by the owner | `python/src/totalreclaw/userop.py:2184-2243`; `python/src/totalreclaw/grant.py:223-304`; `contracts/account/contracts/TotalReclawAccount.sol:166-176,325-460` (not deployed) | Authentication | **replace** (long term) | As P17. Scoped and revocable, which limits the damage. |
| P19b | `derived-bundle-v1` signing key (`owner-eoa`) | `rust/totalreclaw-core/src/bundle.rs:163-210,306-345` | Authentication | monitor | A host-compromise question ([#924](https://github.com/graphprotocol/totalreclaw/issues/924)), not a quantum one. |
| P21 | `EventfulDataEdge` / `EventfulDataEdgeV2` | `contracts/contracts/EventfulDataEdge.sol`, `EventfulDataEdgeV2.sol` | — | safe | No cryptography. Integrity comes from the sender's account signature. |

### 4.4 Transport and pairing

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P20 | **Pairing seal `totalreclaw-pair-v2`**: X25519 + HKDF-SHA256 (salt = session id) + AES-256-GCM (AAD = session id) | Gateway: `python/src/totalreclaw/pair/crypto.py:67,128-283`; `mcp/src/pair-crypto.ts:48-52,97-98,171-226`; `skill/plugin/crypto/vault-crypto.ts:286,378-379,531-596`. Browser (local mode): `python/src/totalreclaw/pair/pair_page.py:382,429-446`; `skill/plugin/pairing/pair-page.ts:348,457-509`. Browser (relay mode): the page the relay serves (not in this repository). | **Secret** (phrase or bundle) | **hybridise** | T1: the only asymmetric key that protects a vault root. [#922](https://github.com/graphprotocol/totalreclaw/issues/922), [#923](https://github.com/graphprotocol/totalreclaw/issues/923). |
| P22 | TLS 1.3 key exchange, Python clients | System OpenSSL through `ssl` (httpx, websockets) | Secret (authKey, trapdoors, ciphertext in transit) | **hybridise** | Classical on OpenSSL < 3.5 (measured). [#925](https://github.com/graphprotocol/totalreclaw/issues/925). |
| P23 | TLS 1.3 key exchange, ZeroClaw | `rust/totalreclaw-memory/Cargo.toml:43` (reqwest, `rustls-tls`); `Cargo.lock`: rustls 0.23.37 with `ring` 0.17.14, no `aws-lc-rs` | As P22 | **hybridise** (after launch) | Inferred from the dependency graph, not tested with a handshake: the `ring` provider has no ML-KEM group. |
| P24 | TLS 1.3 key exchange, browsers and Node | Node 22.22 / OpenSSL 3.5.4; browsers | As P22 | safe | Measured: `X25519MLKEM768`. Note: `mcp/package.json` allows Node ≥ 20; older Node builds link older OpenSSL. |
| P25 | TLS server certificates (ECDSA or RSA) | Third party | Authentication | monitor | Forgery needs a live attack after Q-day. No HNDL. Trigger: post-quantum certificates offered by our hosting providers. |

### 4.5 Vault app local keys

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P26 | WebAuthn PRF (hmac-secret) | `app/src/lib/auth/passkey.ts:74-102` | Secret (local unlock) | safe | Symmetric inside the authenticator. The roaming-authenticator transport uses P-256 ECDH, which is outside our control and needs the local wrapped blob too. |
| P27 | XChaCha20-Poly1305 + HKDF-SHA256 wrap (`tr-master-wrap-v1`) | `app/src/lib/auth/wrap.ts:15-58` | Secret (IndexedDB) | safe | Symmetric. |
| P28 | Passkey credential algorithms ES256 / RS256 | `app/src/lib/auth/passkey.ts:56-58` | — | monitor | The app reads only the PRF output. No code in this repository verifies a passkey signature. Trigger: any server-side passkey verification. |
| P29 | OS keychain or chmod 600 `credentials.json` | `python/src/totalreclaw/credentials_wrap.py` | Secret at rest on hosts | monitor | Classical host security, [#924](https://github.com/graphprotocol/totalreclaw/issues/924). |

## 5. Answers

### (a) Does any SHA-256 use rely on random-oracle behaviour that length extension breaks?

**No.** Length extension lets an attacker who knows `SHA-256(m)` and the length of `m` compute `SHA-256(m || padding || x)`. It breaks constructions that use raw `SHA-256(secret || message)` as a MAC, or that need the hash to behave like a random oracle. We have neither:

- **HMAC and HKDF are not affected.** The outer hash call hides the inner state. This covers P5–P8, P12, P13, the pairing KDF (P20), BIP-32 (HMAC-SHA512) and PBKDF2. PQAI #1 makes the same point indirectly: SLH-DSA-SHA2 "uses HMAC and MGF1" to avoid the problem.
- **Unkeyed SHA-256 tags (P10, P11)** rely on preimage resistance. Length extension gives tags for strings no client ever writes. The real break is the word list, and it is classical.
- **`SHA-256(authKey)` (P14)** relies on preimage resistance. A 256-bit random preimage is not at risk.
- **Other uses** need only collision resistance or no security at all: the BIP-39 checksum (error detection), the 64-bit entity id (P15), CSP hashes (`pair_page.py:75-77`, `pair-page.ts:824`), dedup and cache keys (`hermes/hooks.py:1368`, `hermes/memory_reconcile.py:128`, `hermes/consent_tokens.py:37`, `embedder-cache.ts:151`).
- Keccak-256 (addresses, EIP-191, EIP-712) and SHA3-256 (X-Wing) are sponge constructions and have no length extension.

Rules for new code, also part of the [#923](https://github.com/graphprotocol/totalreclaw/issues/923) review checklist:
- Never use `H(secret || data)` as a MAC or KDF. Use HMAC, HKDF, KMAC or SHAKE.
- New hash-only constructions (commitments, transcripts) use SHA3-256, as X-Wing already does.
- Do not migrate HKDF-SHA256 to SHAKE256 for its own sake. It would re-key every vault for no security gain.

### (b) Should new setups use 24-word (256-bit) phrases?

**Not for launch. Accept 24 words everywhere and offer them later as an option.**

- **12 words are enough.** 128 bits matches NIST Category 1. Grover would need about 2^64 sequential evaluations of a large circuit (PBKDF2 ×2048, BIP-32, a secp256k1 multiplication, Keccak). Grover parallelises badly. Classical search over 2^128 is out of reach.
- **The phrase is not the weak link.**
  - The owner key falls to Shor directly, whatever the phrase length (P17).
  - A made-up phrase with a bad checksum can have far less entropy than either length ([#926](https://github.com/graphprotocol/totalreclaw/issues/926)).
- **24 words would only satisfy a policy we do not have to follow.** CNSA 2.0 asks for 256-bit secrets. We are not a National Security System.
- **The change costs usability.** Twice the words to write down and type, at every generation site listed under P1.
- **Gap to fix after launch.** Some entry paths reject 24-word phrases today. For example, the plugin's local pair page accepts 12 words only (`skill/plugin/pairing/pair-page.ts:435-450`), and the Python local pair page has a 12-word input grid (`python/src/totalreclaw/pair/pair_page.py:637,672-677`). Core already accepts both lengths. Make every path accept 24 words. Then decide whether to offer a "24-word phrase" option.

### (c) Is X25519 + ML-KEM-768 still the right pairing seal?

**Yes, with one addition: a third, hash-only input.** The seal key comes from three independent sources:

1. X25519, classical elliptic curve, as part of X-Wing.
2. ML-KEM-768, a module lattice, as part of X-Wing.
3. A 256-bit pre-shared key that travels only in the pair link fragment. The relay never sees the fragment.

Why this and not the alternatives:

- **ML-KEM-1024 adds no diversity.** It rests on the same module-LWE assumption as ML-KEM-768. A structural lattice break defeats both sizes; an incremental one leaves 768 with margin. X-Wing is defined for ML-KEM-768 only. The standard 1024-level hybrids pair ML-KEM-1024 with P-384, not X25519 (draft-irtf-cfrg-concrete-hybrid-kems, as implemented in `@noble/post-quantum` 0.8.0). They are less mature in Rust: `x-wing` 0.1.1 is 768-only.
- **A third public-key KEM is not ready.**
  - HQC (code-based) is a draft; NIST expects the final standard in 2027.
  - Classic McEliece public keys are 261 KB to 1 MB.
  - FrodoKEM is still a lattice scheme.
  - Revisit when HQC is final.
- **The pre-shared key is the conservative option.**
  - It needs only HMAC-SHA256 as an extractor, so no public-key assumption.
  - It defeats the realistic HNDL attacker: one who records relay or network traffic but not the chat where the link was shown.
  - It costs 43 characters in the link.
  - Limit: the key travels through the chat surface and the agent's context. It adds nothing against an attacker who records that channel as well. X-Wing still protects that case.
- **Construction.** The shared secrets are concatenated into HKDF-Extract (the concatenation combiner of draft-ietf-tls-hybrid-design). The full transcript is the salt and the AEAD's associated data. Details: [`pqai/922-pair-seal-v3.md`](pqai/922-pair-seal-v3.md).

### (d) Which classical keys protect data at rest, and which only authenticate?

**Protect secrets (T1 applies):**
- The pairing seal's X25519 (P20). It is the only one that guards a vault root.
- TLS key exchange where it is classical (P22 Python on OpenSSL < 3.5; P23 ZeroClaw). It guards the authKey, query trapdoors (readable words while tags are unkeyed) and ciphertext in transit.
- The P-256 channel to roaming passkeys (P26). It guards the PRF output and is outside our control.

**No asymmetric key protects data at rest.** Vault ciphertext, keyed tags, fingerprints and the vault app's IndexedDB wrap are all symmetric.

**Only authenticate (T2 applies, T1 does not):**
- secp256k1 owner and session keys and EIP-712 grants (P17–P19).
- The bundle's signing key (P19b).
- TLS certificates (P25).
- Passkey signatures (P28, not verified by us anyway).

An attacker who later breaks these gains the power to act (forge writes, tombstone facts, take over the account), not to read.

### (e) The owner key: how should `TotalReclawAccount` prepare for a hash-based signer?

Facts:
- `TotalReclawAccount` (`contracts/account/contracts/TotalReclawAccount.sol:131`) subclasses eth-infinitism `SimpleAccount` v0.7.0. The account is a UUPS proxy.
- `owner` is the single address in storage slot 0.
- `_validateSignature` (`:325-349`) tries the owner (ECDSA over the EIP-191 hash), then the session-key path (`:368-460`).
- Session-key state lives in the ERC-7201 namespace `totalreclaw.account.sessionkeys` (`:203-224`).
- In `SimpleAccount` v0.7.0, `_onlyOwner()` accepts `msg.sender == owner || msg.sender == address(this)`. `_requireFromEntryPointOrOwner()` accepts the EntryPoint or the owner. `execute` and `executeBatch` are not `virtual`, and neither are these two checks. `_authorizeUpgrade` calls `_onlyOwner()`.

**What a quantum attacker can do with the owner key.** All three routes must be closed by a migration:
1. Sign UserOps through the owner path.
2. Call `execute` or `upgradeToAndCall` **directly from the owner EOA**, outside the EntryPoint. The attacker only needs to fund the EOA with gas.
3. Sign new EIP-712 session-key grants.

**Design rules to adopt now.** They cost almost nothing and keep the post-quantum path open:

1. **"Recovered address(0) never matches" is an invariant.**
   - Setting `owner = address(0)` is the cleanest way for a future implementation to disable every ECDSA owner route at once: the EOA route, the EntryPoint route and grant installs.
   - The current code already holds this. The owner path checks `RecoverError.NoError` (`:336-338`). The grant path rejects `master == address(0)` before comparing with `owner` (`:444-445`). Write the invariant into the contract NatSpec.
   - Add a fork test: with `owner` forced to `address(0)`, no signature validates and no direct call passes `onlyOwner`.
2. **No new authority routes outside the ERC-7201 namespaces or the documented entry points.** A later implementation must be able to list every authority route. Write that list into the NatSpec now: the owner signature, the owner EOA direct call, self-calls, session keys, and the EntryPoint.
3. **Leave a signature discriminator for later.** The future post-quantum validator should be selected by the **ERC-4337 nonce key** (the upper 192 bits of `userOp.nonce`). That field is part of the signed hash, so it cannot be changed in transit. Do not select by signature length or prefix: the current code already treats 65 bytes and ABI-encoded grants differently. Phase 3 needs no code change for this. Do not give any nonce key a meaning in Phase 3.
4. **Owner key for the post-quantum era: a stateless hash-based signature, derived from the phrase.**
   - Use the SLH-DSA family, or leanSPHINCS once its parameters are final. Do not use a stateful scheme (XMSS, leanXMSS) for a key that several agent hosts might hold: reusing a state index allows forgery.
   - Derive the key from the existing seed with a new domain-separated label, e.g. `SHAKE256(seed || "totalreclaw-pq-owner-v1")`. Users then need no new backup.
   - Keep day-to-day writes on session keys. The owner key signs rarely: grants, upgrades, recovery.
5. **The migration itself is a later upgrade.** It sets the post-quantum signer in a new namespace, sets `owner = address(0)`, and drops ECDSA session grants (or requires grants signed by the post-quantum key). It must finish before a credible Q-day warning. Gnosis must also support the chosen verifier at an acceptable gas cost; that is not guaranteed by Ethereum's Hegotá. ERC-4337 accounts need no hard fork, but verification gas and bundler signature-size limits must be measured on a devnet first.

**Audit scope.**
- Rules 1–2 belong in the pre-deploy audit of `TotalReclawAccount`. They are a short "upgrade-path" item: confirm that a later implementation can disable every ECDSA route, and confirm the address(0) invariant.
- A post-quantum verifier does not belong in that audit. None exists in this repository, the parameters were only just frozen, and it needs its own audit when built.
- If the audit scope is already fixed, ask for the upgrade-path item as a small add-on.

### (f) BN254 in planned zero-knowledge features

**Flag.** No code in this repository uses BN254, BLS12-381 or a SNARK today.

Semaphore uses Groth16 proofs over BN254. Any planned feature that uses Semaphore, or any other BN254 proof system, should be reviewed before it is built:

- **What a break would cost.** A classical break of BN254 would break the soundness of those proofs: anyone could forge membership. Privacy would likely survive (Groth16 is zero-knowledge with an honest setup). So the risk is forged entitlements, not leaked data.
- **Options to evaluate:**
  - a proof system on a curve not covered by the reports;
  - a hash-based proof system (STARK-style; larger proofs, no pairing assumption);
  - no zero-knowledge proof, if the privacy goal allows it.
- **Gate.** Any new use of a pairing-friendly curve needs an explicit sign-off that cites current cryptanalysis.

## 6. Classical findings from this review

Both findings come from reading the code. Each needs a failing test before the fix. Neither is a post-quantum issue, but both block launch quality.

1. **MCP managed mode turns a bad-checksum phrase into random keys.**
   - `resolveMnemonic` (`mcp/src/index.ts:248-262`), `detectServerMode` (`:533-541`) and `isValidBip39Mnemonic` (`mcp/src/subgraph/credentials.ts:87-92`) accept 12 wordlist words with a wrong checksum.
   - `initSubgraphState` (`mcp/src/index.ts:547-558`) then calls `deriveKeys` (`mcp/src/subgraph/crypto.ts:93-127`). Its strict check fails, so it takes the Argon2id branch with `crypto.randomBytes(32)` as the salt.
   - The encryption key therefore changes on every start. Facts written in one process cannot be decrypted after a restart.
   - The Smart Account address still comes out stable: `viem` `mnemonicToAccount` calls `@scure/bip39` `mnemonicToSeedSync`, which does not check the checksum (verified in viem 2.47.6 and @scure/bip39 2.2.0 sources).
   - Fixed by [`pqai/926-bip39-checksum.md`](pqai/926-bip39-checksum.md).
2. **Self-hosted MCP can derive its keys from a fixed default password.**
   - `getClient` (`mcp/src/index.ts:772-795`) logs in with `MASTER_PASSWORD || 'default-password'`. `MASTER_PASSWORD` is `process.env.TOTALRECLAW_RECOVERY_PHRASE` (`:175`).
   - Self-hosted mode can start with the phrase only in `credentials.json` (`resolveMnemonic`, `:248-262`). In that case the keys come from Argon2id over `"default-password"` and the salt that was sent to the server at registration (`client/src/index.ts:158-182`).
   - A server operator who knows this can then derive every key.
   - Needs its own issue and fix. [`pqai/927-self-hosted-keywords-doc.md`](pqai/927-self-hosted-keywords-doc.md) §7 records it.

## 7. Order of work

### Before launch (January 2027)

| # | Item | Spec | Size | Depends on |
|---|---|---|---|---|
| 1 | Keyed search tags cutover (managed) | internal#573, [#847](https://github.com/graphprotocol/totalreclaw/pull/847), [#848](https://github.com/graphprotocol/totalreclaw/pull/848) | in flight | subgraph `indexScheme`, core release |
| 2 | Refuse bad-checksum phrases; fix the MCP random-salt branch (§6.1) | [`926`](pqai/926-bip39-checksum.md) | 2–3 days | core minor |
| 3 | Self-hosted keyword disclosure; file §6.2 | [`927`](pqai/927-self-hosted-keywords-doc.md) | 1 day | — |
| 4 | Python hybrid TLS: doctor check, docs | [`925`](pqai/925-python-hybrid-tls.md) | 1–2 days | — |
| 5 | Pairing seal into core (v2, no wire change), adapters, then the AI review of crypto glue | [`923`](pqai/923-pair-seal-in-core.md) | 1 week | — |
| 6 | Hybrid pairing seal v3 | [`922`](pqai/922-pair-seal-v3.md) | 1–2 weeks | 5; relay and sealer changes; passkey-first pairing |
| 7 | `TotalReclawAccount` upgrade-path invariants (§5e rules 1–2) | this document | 1 day | before its audit |

**Honest risk.** Item 6 needs relay and sealer work outside this repository. If passkey-first pairing does not land by early January, ship v3 in the first release after launch, and make no post-quantum claim about pairing at launch. Items 2–5 do not depend on it.

### After launch

| Item | Note |
|---|---|
| Agent-host key protection | [`pqai/924-agent-host-keys.md`](pqai/924-agent-host-keys.md), design note. Two parts are cheap enough to pull before launch (see the note). |
| Client-side search index (no tags on chain) | [`pqai/921-client-side-index.md`](pqai/921-client-side-index.md), design note. After the keyed cutover. |
| ZeroClaw hybrid TLS | Switch reqwest/rustls to the `aws-lc-rs` provider, or confirm `ring` support. Handshake-test first. |
| Keyed tags for self-hosted mode | [#927](https://github.com/graphprotocol/totalreclaw/issues/927) "port later". |
| Post-quantum owner signer | §5(e). Track leanSPHINCS parameters, Gnosis support, verification gas. Plan the migration well before any Q-day warning. |
| 24-word phrases accepted everywhere | §5(b). |
| Watch list | FIPS 206 (FN-DSA), the HQC standard, the X-Wing RFC (non-contributory X25519 behaviour, §5 of the v3 spec), the lattice-cryptanalysis follow-ups, BN254 status. |

## 8. Claims we must not make

- Not "quantum-proof" and not "AI-safe". Neither term can be certified, and the owner signatures and v2 pairing seal are not post-quantum.
- Accurate today: "Memories are encrypted with 256-bit symmetric cryptography, which is considered resistant to quantum computers."
- Do not include search tags in any privacy claim until the keyed cutover ships. Do not include pairing until v3 is the default.

## 9. References

- X-Wing: [draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/). `@noble/post-quantum` 0.8.0 tests against draft-10; the RustCrypto `x-wing` 0.1.1 README names draft-06. Both produce the same output for the published vector (checked 2026-12-18).
- Hybrid key exchange in TLS (concatenation combiner): [draft-ietf-tls-hybrid-design](https://datatracker.ietf.org/doc/draft-ietf-tls-hybrid-design/).
- Generic and concrete hybrid KEMs: [draft-irtf-cfrg-hybrid-kems](https://datatracker.ietf.org/doc/draft-irtf-cfrg-hybrid-kems/), [draft-irtf-cfrg-concrete-hybrid-kems](https://datatracker.ietf.org/doc/draft-irtf-cfrg-concrete-hybrid-kems/).
- HKDF: RFC 5869. X25519: RFC 7748. ML-KEM: FIPS 203. SLH-DSA: FIPS 205. ERC-4337, ERC-7201, ERC-7562.
- Ethereum Foundation: [PQAI #1](https://blog.ethereum.org/2026/11/24/pqai-1), [PQAI #2](https://blog.ethereum.org/2026/12/08/pqai-2).
