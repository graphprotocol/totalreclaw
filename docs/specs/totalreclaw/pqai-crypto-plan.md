# PQAI crypto plan: post-quantum and post-AI readiness

Status: approved for implementation, 2026-12-22 (written 2026-12-18). Code references are to `main` at `f6fe3594`.
Scope: the client-side cryptography in this repository (Rust core, the TypeScript clients, the Python client, the vault app, the contracts). The relay is described only by the interface that the clients in this repository use.

Implementation specs for the pre-launch items are in [`pqai/`](pqai/README.md).

## 1. Summary

- **Stored memories are already quantum-safe.** They are encrypted with XChaCha20-Poly1305 under 256-bit keys that come from the recovery phrase through PBKDF2 and HKDF. No public-key cryptography protects them at rest. A recording of the chain does not become readable when a quantum computer arrives.
- **One asymmetric key protects secrets in transit: the X25519 pairing seal.** It carries the recovery phrase today and the derived bundle after passkey-first pairing. A recording of a pairing session is the only harvest-now-decrypt-later path to a whole vault. [#922](https://github.com/graphprotocol/totalreclaw/issues/922) replaces it with a hybrid seal (X25519 + ML-KEM-768, plus an out-of-band symmetric key).
- **secp256k1 keys authenticate; they do not encrypt.** A quantum attacker who breaks them can forge writes and deletes and take over the Smart Account. The attacker cannot read memories. The fix is an account-level post-quantum signer; §5(e) says what to design into `TotalReclawAccount` now.
- **The largest confidentiality problem today is classical.** The live search tags are unkeyed SHA-256 of words, stems and entity names. A word list reverses them. The keyed scheme exists in core (`blind.rs:146-230`), but no client writes it yet (PRs [#847](https://github.com/graphprotocol/totalreclaw/pull/847) and [#848](https://github.com/graphprotocol/totalreclaw/pull/848) are drafts). This stays the first priority.
- **Four classical bugs surfaced while writing and reviewing these specs**, all filed: [#942](https://github.com/graphprotocol/totalreclaw/issues/942) (MCP managed random salt), [#943](https://github.com/graphprotocol/totalreclaw/issues/943) (MCP self-hosted default password), [#944](https://github.com/graphprotocol/totalreclaw/issues/944) (core phrase whitespace) and [#945](https://github.com/graphprotocol/totalreclaw/issues/945) (Hermes plaintext queue and raw-key reuse in local files). See §6.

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
| **T3 AI-accelerated attacks** | (a) Faster cryptanalysis. (b) Faster discovery of implementation bugs. (c) Agents that run tools next to keys. | (a) Use cryptographic diversity: do not rest on one assumption (§5c). (b) Our glue code is the realistic target, not the primitives: wire formats, parsers, encodings, the five copies of the pairing seal ([#923](https://github.com/graphprotocol/totalreclaw/issues/923)). (c) Keys on agent hosts and memory-borne prompt injection ([#924](https://github.com/graphprotocol/totalreclaw/issues/924)). |
| **T4 Classical breaks of curves** | New classical cryptanalysis of pairing-friendly curves (secondary reports: BN254 treated as insecure, BLS12-381 "no longer comfortably safe"). | Nothing in this repository uses a pairing-friendly curve today. Do not use them for new features (§5f). X25519, secp256k1 and P-256 are not affected by these reports. |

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
| P1 | BIP-39 phrase, 12 words, 128-bit entropy | Generation: `app/src/lib/crypto.ts:76-78`; `python/src/totalreclaw/hermes/cli.py:171`; `mcp/src/cli/setup.ts:240`; `skill/plugin/pairing/onboarding-cli.ts:384,587`; `python/src/totalreclaw/pair/pair_page.py:463-481`; `skill/plugin/pairing/pair-page.ts:413-432` (hand-written BIP-39 in inline JS over WebCrypto); `client/src/crypto/seed.ts:75-80`; `rust/totalreclaw-memory/src/setup.rs:164-172` | Secret (root) | safe | 128 bits is NIST Category 1. A Grover search runs PBKDF2, BIP-32, secp256k1 and Keccak inside every oracle call. See §5(b). |
| P2 | BIP-39 checksum, strict | `rust/totalreclaw-core/src/crypto.rs:59-69`; `app/src/lib/crypto.ts:67-69`; `client/src/crypto/seed.ts:155-160` | Input check | safe | Rejects typos and made-up phrases. |
| P3 | BIP-39 checksum **skipped** ("lenient") | `crypto.rs:71-101,119-126` (+ `wasm/bind_crypto.rs:23-28`, `python/bind_crypto.rs:22-28`); `skill/plugin/crypto/vault-crypto.ts:69-72,91-110`; MCP managed: `mcp/src/subgraph/credentials.ts:87-92,127-152` (`resolveManagedCredential`; the env-var phrase is not checked at all) and `mcp/src/index.ts:533-541` (`detectServerMode`); MCP self-hosted: `mcp/src/index.ts:246-262` (`resolveMnemonic`, which also accepts passwords by design) | Input check | **replace** | A made-up phrase can have far less than 128 bits of entropy, and the public Smart Account address lets anyone test guesses offline. [#926](https://github.com/graphprotocol/totalreclaw/issues/926). |
| P4 | Argon2id (t=3, m=64 MiB, p=4) + HKDF-SHA256, password path | `mcp/src/subgraph/crypto.ts:44-47,93-127`; `client/src/crypto/kdf.ts:50-90` | Secret | **replace** in managed mode; safe in self-hosted mode | Managed MCP falls into it with a random salt for a bad-checksum phrase (§6). Self-hosted mode depends on it by design. |
| P5 | PBKDF2-HMAC-SHA512, 2048 iterations | `crypto.rs:103-109` | Secret | safe; **fix input** | BIP-39 standard. HMAC-based. Its strength comes from the phrase's entropy, not from the iteration count. Core hashes the trimmed phrase without canonicalizing whitespace, so a double space derives another vault ([#944](https://github.com/graphprotocol/totalreclaw/issues/944), fixed in [`926`](pqai/926-bip39-checksum.md) §4.0). |
| P6 | HKDF-SHA256 (salt = seed[0..32]): auth, encryption, dedup and LSH-seed keys | `crypto.rs:28-31,129-145,153-157,212-219`; `app/src/lib/crypto.ts:21-44,162-181` | Secret | safe | HMAC-based extract and expand. 256-bit outputs. Not affected by length extension (§5a). |
| P7 | HKDF-SHA256 (empty salt): keyed-tag subkeys | `crypto.rs:33-39,191-210` | Secret | safe | As P6. |
| P8 | Chunked HKDF-SHA256 (LSH hyperplanes) | `crypto.rs:302-329` | Secret | safe | As P6. |

### 4.2 Data on chain or on the self-hosted server

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P9 | XChaCha20-Poly1305, 256-bit key, random 192-bit nonce | `crypto.rs:221-298`; vault app decrypt `app/src/lib/crypto.ts:207-235` and encrypt `encryptBlob` (`:238-256`) | Secret (memory blobs and embeddings, on chain forever) | safe | Symmetric. Grover leaves about 128-bit security. |
| P10 | **Unkeyed** SHA-256 search tags: word, `stem:`, `entity:`, `type:digest` | `rust/totalreclaw-core/src/blind.rs:27-57,141-144`; `python/src/totalreclaw/claims_helper.py:420,769`; `mcp/src/claims-helper.ts:287-305`; `skill/plugin/extraction/claims-helper.ts:844-862`; self-hosted `client/src/crypto/blind.ts:47-64` | Was meant to keep words secret | **replace** | Reversible today with a word list. Classical, permanent. Managed: keyed tags (internal#573). Self-hosted: [#927](https://github.com/graphprotocol/totalreclaw/issues/927). |
| P11 | Unkeyed SHA-256 of LSH bucket ids | `rust/totalreclaw-core/src/lsh.rs:91-103` | Secret (similarity) | **replace** | Not reversible without the LSH seed, but it links similar facts. The keyed variant fixes it. |
| P12 | HMAC-SHA256 keyed tags (index scheme 1) | `blind.rs:146-230`; `lsh.rs:105-115`; `crypto.rs:166-185` | Secret | safe | Keyed, so a word list does not help. No client writes these yet. |
| P13 | HMAC-SHA256 content fingerprint v1 and v2 | `rust/totalreclaw-core/src/fingerprint.rs:69-86` | Secret | safe | Keyed. |
| P14 | SHA-256(authKey) | `crypto.rs:159-164` | Credential hash | safe | Needs only preimage resistance. The raw authKey crosses TLS on each call, so classical TLS (P22, P23) exposes it to T1. Impact: relay access, not decryption. |
| P15 | SHA-256 truncated to 64 bits (entity id) | `rust/totalreclaw-core/src/claims.rs:485-491` | Matching inside the encrypted blob | monitor | A crafted collision costs about 2^32 work. Low impact (knowledge-graph confusion). Trigger: entity ids used for any security decision. |
| P16 | Plaintext metadata: `decay_score` on chain; `decay_score`, `source`, `agent_id` on the self-hosted server | `rust/totalreclaw-core/src/protobuf.rs:99-100`; `server/src/db/schema.sql:49-58` | Not protected | monitor | Metadata leak, not a primitive. Since #789, core, MCP and Python write the constant `1.0` for every live fact (`rust/totalreclaw-core/src/store.rs:58-78`, `mcp/src/subgraph/decay.ts`, `python/src/totalreclaw/operations.py:431`), so new managed facts no longer leak importance. Older facts on chain keep the importance they were written with. The self-hosted server stores whatever the client sends. Documented in [`pqai/927-self-hosted-keywords-doc.md`](pqai/927-self-hosted-keywords-doc.md). |

### 4.3 Authority (signing)

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P17 | BIP-32/44 secp256k1 owner key, address = Keccak-256 | `rust/totalreclaw-core/src/wallet.rs:53-96`; `app/src/lib/crypto.ts:87-125`; `mcp/src/smart-account-address.ts:18-20` (viem) | Authentication | **replace** (long term) | Shor recovers the key from any revealed public key. The vault keys come from HKDF over the seed, not from this key, so breaking it does not decrypt anything. §5(e). |
| P18 | ECDSA secp256k1 + EIP-191 UserOp signature | `rust/totalreclaw-core/src/userop.rs:301-329`; `skill/plugin/crypto/vault-crypto.ts:224`; `python/src/totalreclaw/userop.py:812-822`; `app/src/lib/userop.ts:137-139`; `mcp/src/subgraph/store.ts` (viem accounts); `rust/totalreclaw-memory/src/userop.rs` (core `sign_userop`) | Authentication | **replace** (long term) | As P17. |
| P19 | Session keys: ECDSA over the raw UserOp hash; the owner adds each key on the chain (the sections below on EIP-712 grants describe the contract before that change) | `rust/totalreclaw-core/src/session_keys.rs`; `contracts/account/contracts/TotalReclawAccount.sol` (not deployed) | Authentication | **replace** (long term) | As P17. Scoped and revocable, which limits the damage. |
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
| P26 | WebAuthn PRF (hmac-secret), PRF salt `"tr-vault-wrap-v1"` | `app/src/lib/auth/passkey.ts:14,74-102` | Secret (local unlock) | safe | Symmetric inside the authenticator. The roaming-authenticator transport uses P-256 ECDH, which is outside our control and needs the local wrapped blob too. |
| P27 | XChaCha20-Poly1305 key wrap in IndexedDB | `app/src/lib/auth/wrap.ts:30-58`; `app/src/contexts/CryptoContext.tsx:179-191` | Secret (IndexedDB) | safe (quantum); **fix** (key separation) | Symmetric. But `wrapped_vault_key` and `wrapped_auth_key` use the **raw** PRF output as the XChaCha20-Poly1305 key, the same output is also the HKDF input for `wrapped_master_key` (`tr-master-wrap-v1`), and no wrap has AAD. So someone who can write IndexedDB can swap the two wrapped values without detection. Fix: one HKDF subkey per wrapped field, and AAD = field name + Smart Account + format version. In the #923 Part B scope. |
| P28 | Passkey credential algorithms ES256 / RS256 | `app/src/lib/auth/passkey.ts:56-58` | — | monitor | The app reads only the PRF output. No code in this repository verifies a passkey signature. Trigger: any server-side passkey verification. |
| P29 | OS keychain or chmod 600 `credentials.json` | `python/src/totalreclaw/credentials_wrap.py` | Secret at rest on hosts | monitor | Classical host security, [#924](https://github.com/graphprotocol/totalreclaw/issues/924). |

### 4.6 Host-local secrets, tokens and other hashes (added after the independent review)

| ID | Primitive | Where | Protects | Status | Reason |
|---|---|---|---|---|---|
| P30 | XChaCha20-Poly1305 local files under the **raw** vault `encryptionKey`, no HKDF subkey, no AAD | `python/src/totalreclaw/forget_guard.py:461-524` (`forgotten-<eoa>.enc`); `python/src/totalreclaw/agent/pending_store.py:117-167` (`pending-store-<eoa>.enc`) | Secret at rest on hosts | **fix** (key separation) | One key for vault blobs and two local file types, with nothing binding a file to its role. [#945](https://github.com/graphprotocol/totalreclaw/issues/945), [`924`](pqai/924-agent-host-keys.md) option G. Built for Hermes in [#945](https://github.com/graphprotocol/totalreclaw/issues/945) (core `local_file.rs`); unreleased. |
| P31 | **Plaintext** queue of unprocessed conversation turns | `python/src/totalreclaw/agent/pending_drain.py:24,87,197` (`~/.totalreclaw/.pending_extract.jsonl`) | Not protected | **fix** | Raw conversation text on disk outside the vault's encryption. [#945](https://github.com/graphprotocol/totalreclaw/issues/945). Built for Hermes in [#945](https://github.com/graphprotocol/totalreclaw/issues/945) (core `local_file.rs`); unreleased. |
| P32 | Confirmation tokens: per-process 32-byte random salt, HMAC-SHA256 of the value, constant-time compare, 64-bit random token | `python/src/totalreclaw/pii.py:165-254`; `python/src/totalreclaw/pin_confirm.py`; `mcp/src/pii.ts:135-171` | Integrity of the "store it anyway" and pinned-memory confirmations | safe | Symmetric and process-local. The weakness is the missing turn binding on MCP (CLAUDE.md Known Gaps), not the primitive. |
| P33 | Pairing PIN (6 digits), session token (128-bit random), constant-time PIN compare | `python/src/totalreclaw/pair/session_store.py:122-127`; `python/src/totalreclaw/pair/crypto.py:359-371`; `mcp/src/pair-crypto.ts:292-303`; `skill/plugin/crypto/vault-crypto.ts:695-716` | Who may pair | safe | Online guessing only; one attempt per session. Not exposed to T1. |
| P34 | Self-hosted auth: HMAC-SHA256 auth proofs; server-side SHA-256 of the bearer key and HKDF | `client/src/crypto/kdf.ts:250-268`; `server/src/auth.py:30-72`; `server/src/dependencies.py:59-68` | Credential check | safe | Symmetric. Exposed to classical TLS like P14. |
| P35 | Old `credentials.json` kept as `credentials.json.bak` (mode 0600) for one release cycle after the phrase→bundle migration | `python/src/totalreclaw/hermes/auto_migrate.py` (module docstring, step 6) | Secret at rest (the phrase, for plaintext-sourced installs) | monitor | A plaintext phrase may sit next to the migrated bundle until a later release removes the `.bak`. An auditor will flag it. Track the removal release. |
| P36 | Non-security hashes: UUIDv5 (SHA-1) session ids; SHA-256 integrity check of downloaded model files | `python/src/totalreclaw/agent/state.py:124-134`; `skill/plugin/embedding/embedder-cache.ts:148-156` | Ids; supply-chain integrity | safe | UUIDv5 is an id, not a security check. The model-file check needs second-preimage resistance against a manifest, which SHA-256 has. |

## 5. Answers

### (a) Does any SHA-256 use rely on random-oracle behaviour that length extension breaks?

**No.** Length extension lets an attacker who knows `SHA-256(m)` and the length of `m` compute `SHA-256(m || padding || x)`. It breaks constructions that use raw `SHA-256(secret || message)` as a MAC, or that need the hash to behave like a random oracle. We have neither:

- **HMAC and HKDF are not affected.** The outer hash call hides the inner state. This covers P5–P8, P12, P13, the pairing KDF (P20), BIP-32 (HMAC-SHA512) and PBKDF2. PQAI #1 makes the same point indirectly: SLH-DSA-SHA2 "uses HMAC and MGF1" to avoid the problem.
- **Unkeyed SHA-256 tags (P10, P11)** rely on preimage resistance. Length extension gives tags for strings no client ever writes. The real break is the word list, and it is classical.
- **`SHA-256(authKey)` (P14)** relies on preimage resistance. A 256-bit random preimage is not at risk.
- **Other uses** need only collision resistance or no security at all: the BIP-39 checksum (error detection), the 64-bit entity id (P15), CSP hashes (`pair_page.py:75-77`, `pair-page.ts:824`), dedup and cache keys (`hermes/hooks.py:1368`, `hermes/memory_reconcile.py:128`, `hermes/consent_tokens.py:37`), and the model-file integrity check (`skill/plugin/embedding/embedder-cache.ts:148-156`, P36), which needs second-preimage resistance against its manifest, not random-oracle behaviour.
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
  - It needs only HMAC-SHA256 as a PRF keyed by the PSK, so no public-key assumption.
  - It defeats the realistic HNDL attacker: one who records relay or network traffic but not the chat where the link was shown.
  - It costs 43 characters in the link.
  - Limit: the key travels through the chat surface and the agent's context. It adds nothing against an attacker who records that channel as well. X-Wing still protects that case.
- **Construction.** The TLS 1.3 key-schedule shape (RFC 8446 §7.1): `prk = HKDF-Extract(salt = psk, ikm = ss)`, then `k = HKDF-Expand(prk, info = label || transcript hash)`. The transcript hash is also the AEAD's associated data. Each of the three inputs then rests on a standard assumption; the transcript is never an HMAC key. Details and the reasoning: [`pqai/922-pair-seal-v3.md`](pqai/922-pair-seal-v3.md) §3.5.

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

**What a quantum attacker can do with the owner key.** All four routes must be closed by a migration:
1. Sign UserOps through the owner path.
2. Call `execute` or `upgradeToAndCall` **directly from the owner EOA**, outside the EntryPoint. The attacker only needs to fund the EOA with gas.
3. Sign new EIP-712 session-key grants.
4. Use a session key that is **already installed**. Grants live in a non-iterable mapping (`grants[signer]`, `:203-213`). Setting `owner = address(0)` stops new grants, but every grant installed before stays valid under `_validateSessionKeySignature` (`:368`) unless the upgraded implementation retires that path. A quantum attacker can also recover a session key from any UserOp it signed.

**Design rules to adopt now.** They cost almost nothing and keep the post-quantum path open:

1. **"Recovered address(0) never matches" is an invariant.**
   - Setting `owner = address(0)` is the cleanest way for a future implementation to disable the ECDSA **owner** routes (1–3 above) at once.
   - The current code already holds this. The owner path checks `RecoverError.NoError` (`:336-338`). The grant path rejects `master == address(0)` before comparing with `owner` (`:444-445`). Write the invariant into the contract NatSpec.
2. **The post-quantum upgrade must also retire the ECDSA session-key path (route 4).** Write this into the NatSpec now, so the later implementation cannot forget it. Recommended: the new implementation stops reading the `totalreclaw.account.sessionkeys` namespace entirely and keeps post-quantum session keys in a new ERC-7201 namespace. The alternative, gating `_validateSessionKeySignature` on `owner != address(0)`, must gate the view functions too: `isSessionKeyActive` (`:493`) and `getSessionKeyGrant` (`:497`) would otherwise still report retired ECDSA grants as active to the clients that read them.
   - **Fork test, now:** with `owner` forced to `address(0)`, check (a) no owner signature validates, (b) no direct call from the old owner EOA passes `onlyOwner`, (c) no new grant installs. (d) For a pre-installed session key the test records today's behaviour (it still validates, and `isSessionKeyActive` returns true), and the NatSpec says the post-quantum upgrade must flip it. Repeat (a)–(d) against the post-quantum implementation when it exists, with (d) expected to fail and the view functions to report the key inactive.
3. **No new authority routes outside the ERC-7201 namespaces or the documented entry points.** A later implementation must be able to list every authority route. Write that list into the NatSpec now: the owner signature, the owner EOA direct call, self-calls, session keys, and the EntryPoint.
4. **Select a future post-quantum signature by a versioned signature envelope, not by the nonce key.**
   - Envelope: `magic (4 bytes) || version (1 byte) || signature`, with a non-zero magic.
   - The routing check is `sig.length > 65 && bytes4(sig[:4]) == PQ_MAGIC`, **length first**. Hash-based signatures are kilobytes, so they always pass the length test. The length test comes first for two reasons: slicing four bytes of a shorter signature would revert `validateUserOp` instead of returning `SIG_VALIDATION_FAILED`, and the first four bytes of a 65-byte ECDSA signature are the top of `r`, which can equal any magic (by chance with probability 2^-32, or on purpose). A non-zero magic also cannot match the ABI-encoded `PermissionGrant`, whose first 32 bytes are an offset that starts with zero bytes.
   - Do **not** use the ERC-4337 nonce key (the upper 192 bits of `userOp.nonce`) as an algorithm selector. Nonce keys exist for parallel UserOp lanes, and non-zero keys already occur: core has a test for the large nonces that viem produces with non-zero nonce keys (`rust/totalreclaw-core/src/userop.rs:607-610`). Giving key ranges a meaning would take lanes away from post-quantum operations and from bundlers and SDKs. An earlier draft of this plan proposed the nonce key; the independent review rejected it, and we agree.
   - Phase 3 needs no code change for this. Do not give the magic any meaning in Phase 3.
5. **Owner key for the post-quantum era: a stateless hash-based signature, derived from the phrase.**
   - Use leanSPHINCS, instantiated with Keccak-256, once its parameters are final. That is the direction of PQAI #1 (Keccak-256 and SHAKE256 for Ethereum's hash-based cryptography), and the EVM has a native `KECCAK256` opcode. Measure verification gas on Gnosis before committing. Do not use a stateful scheme (XMSS, leanXMSS) for a key that several agent hosts might hold: reusing a state index allows forgery.
   - Derive the key from the existing seed with a domain label **first**: `SHAKE256("totalreclaw-pq-owner-v1" || seed)`, where `seed` is the fixed 64-byte BIP-39 seed. Users then need no new backup.
   - Keep day-to-day writes on session keys. The owner key signs rarely: grants, upgrades, recovery.
6. **The migration itself is a later upgrade.** It sets the post-quantum signer in a new namespace, sets `owner = address(0)`, and retires the ECDSA session-key path (rule 2). It must finish before a credible Q-day warning.
   - Gnosis must support the chosen verifier at an acceptable gas cost; that is not guaranteed by Ethereum's Hegotá.
   - ERC-4337 accounts need no hard fork, but verification gas and bundler signature-size limits must be measured on a devnet first.
   - **Track EIP-8141** (native account abstraction; PQAI #2 discusses it together with EIP-8288). If it reaches Ethereum and Gnosis, it may be a better home for large hash-based signatures than ERC-4337 bundlers.
7. **The derived EOA stays exposed.** Every UserOp the owner signed has revealed the EOA's secp256k1 public key on chain. Setting `owner = address(0)` protects the Smart Account, not the EOA. The docs must tell users never to hold funds or EIP-7702 delegations on the derived EOA.

**Audit scope.**
- Rules 1–3 and the fork test belong in the pre-deploy audit of `TotalReclawAccount`. They are a short "upgrade-path" item: confirm that a later implementation can disable every ECDSA route, including installed session keys, and confirm the address(0) invariant.
- A post-quantum verifier does not belong in that audit. None exists in this repository, the parameters were only just frozen, and it needs its own audit when built.
- If the audit scope is already fixed, ask for the upgrade-path item as a small add-on.

### (f) BN254 in planned zero-knowledge features

**Rule: do not use BN254 for new features. Default to hash-based proofs.** No code in this repository uses BN254, BLS12-381 or a SNARK today.

- **Why.** The Ethereum Foundation now treats BN254 as insecure (secondary reports, §2). A classical break of BN254 would break the soundness of proofs over it (for example Groth16, which Semaphore uses): anyone could forge membership. Privacy would likely survive (Groth16 is zero-knowledge with an honest setup). So the risk is forged entitlements, not leaked data.
- **Default** for any planned zero-knowledge feature: a hash-based proof system (STARK-style, over Keccak or another standard hash; larger proofs, no pairing assumption), or no zero-knowledge proof at all if the privacy goal allows it.
- **Exception.** A design that still wants a pairing-friendly curve needs an explicit maintainer sign-off that cites current cryptanalysis and says why a hash-based proof does not fit.

## 6. Classical findings from this review

All four are filed. Each needs a failing test before the fix. None is a post-quantum issue, but all of them affect launch quality.

1. **MCP managed mode turns a bad-checksum phrase into random keys** ([#942](https://github.com/graphprotocol/totalreclaw/issues/942)).
   - Managed mode reads its credential through `resolveManagedCredential` (`mcp/src/subgraph/credentials.ts:113-152`). The `TOTALRECLAW_RECOVERY_PHRASE` branch returns the phrase with no check. The `credentials.json` branch accepts 12 or 24 wordlist words with a wrong checksum (`isValidBip39Mnemonic`, `:87-92`). The activator's `detectServerMode` (`mcp/src/index.ts:533-541`) accepts the same.
   - `initSubgraphState` (`mcp/src/index.ts:547-558`) then calls `deriveKeys` (`mcp/src/subgraph/crypto.ts:93-127`). Its strict check fails, so it takes the Argon2id branch with `crypto.randomBytes(32)` as the salt.
   - The encryption key therefore changes on every start. Facts written in one process cannot be decrypted after a restart.
   - The same happens for a valid phrase with a double space from the environment variable, because the strict check uses `@scure/bip39`, which rejects it.
   - The Smart Account address still comes out stable: `viem` `mnemonicToAccount` calls `@scure/bip39` `mnemonicToSeedSync`, which does not check the checksum (verified in viem 2.47.6 and @scure/bip39 2.2.0 sources).
   - Fixed by [`pqai/926-bip39-checksum.md`](pqai/926-bip39-checksum.md) §4.2.
2. **Self-hosted MCP can derive its keys from a fixed default password** ([#943](https://github.com/graphprotocol/totalreclaw/issues/943)).
   - `getClient` (`mcp/src/index.ts:772-795`) logs in with `MASTER_PASSWORD || 'default-password'`. `MASTER_PASSWORD` is `process.env.TOTALRECLAW_RECOVERY_PHRASE` (`:175`).
   - Self-hosted mode can start with the phrase only in `credentials.json` (`resolveMnemonic`, `:246-262`). In that case the keys come from Argon2id over `"default-password"` and the salt that was sent to the server at registration (`client/src/index.ts:158-182`).
   - `getClient` also reads its account record from a different path (`TOTALRECLAW_CREDENTIALS_PATH` or `/workspace/.totalreclaw/credentials.json`, `:780`) than `resolveMnemonic` (`~/.totalreclaw/credentials.json`).
   - A server operator who knows this can then derive every key. **Launch blocker** (§7).
   - Recorded in [`pqai/927-self-hosted-keywords-doc.md`](pqai/927-self-hosted-keywords-doc.md) §7.
   - **Closed 2026-12-25:** V1 has no self-hosted mode, and the MCP code described here is removed ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).
3. **Core does not canonicalize phrase whitespace before PBKDF2** ([#944](https://github.com/graphprotocol/totalreclaw/issues/944)). The same 12 words with a double space or a tab derive a different vault in core, while Python pairing canonicalizes and `@scure/bip39` rejects. Fixed by [`926`](pqai/926-bip39-checksum.md) §4.0.
4. **Hermes keeps unprocessed conversation turns in plaintext, and two local files reuse the raw vault key** ([#945](https://github.com/graphprotocol/totalreclaw/issues/945); P30, P31). Covered by [`924`](pqai/924-agent-host-keys.md) option G.

## 7. Order of work

### Before launch (January 2027)

| # | Item | Spec | Size | Depends on |
|---|---|---|---|---|
| 1 | Keyed search tags cutover (managed) | internal#573, [#847](https://github.com/graphprotocol/totalreclaw/pull/847), [#848](https://github.com/graphprotocol/totalreclaw/pull/848) | in flight | subgraph `indexScheme`, core release |
| 2 | Refuse bad-checksum phrases; fix the MCP random-salt branch (#942); canonical phrase whitespace (#944) | [`926`](pqai/926-bip39-checksum.md) | 3–4 days | core minor |
| 3 | Self-hosted keyword disclosure, and correct the stale claims | [`927`](pqai/927-self-hosted-keywords-doc.md) | 1 day | — |
| 3b | **Fix the self-hosted default password (#943).** Blocking: a classical break of memory confidentiality, and a small fix. Closed 2026-12-25 by removing the mode from the MCP server (#951). | [`927`](pqai/927-self-hosted-keywords-doc.md) §7 | < 1 day plus a migration note | — |
| 4 | Python hybrid TLS: doctor check, docs | [`925`](pqai/925-python-hybrid-tls.md) | 1–2 days | — |
| 5 | Pairing seal into core (v2, no wire change), adapters, then the AI review of crypto glue | [`923`](pqai/923-pair-seal-in-core.md) | 1 week | — |
| 6 | Hybrid pairing seal v3. Core and gateway before launch; `v3` becomes the default once the relay supports it ([`922`](pqai/922-pair-seal-v3.md) §10) | [`922`](pqai/922-pair-seal-v3.md) | 1–2 weeks | 5; relay and sealer changes; passkey-first pairing |
| 7 | `TotalReclawAccount` upgrade-path invariants and fork test (§5e rules 1–3) | this document | 1 day | before its audit |
| 8 | Agent-host items A (recalled memories marked as data), B (doctor warning for plaintext credentials) and G (#945: encrypt the pending queue, separate keys for local files) | [`924`](pqai/924-agent-host-keys.md) | 3–5 days | — |

**Honest risk.** Item 6 needs relay and sealer work outside this repository. Launch day is the largest wave of new pairings, and every pairing on v2 stays exposed to recording. If the relay work cannot make launch, ship the core and gateway parts before launch, the relay change right after, and make no post-quantum claim about pairing until `v3` is the default. Items 2–5 do not depend on it.

### After launch

| Item | Note |
|---|---|
| Agent-host key protection | [`pqai/924-agent-host-keys.md`](pqai/924-agent-host-keys.md), design note. Options C–E. A, B and G are item 8 above. |
| Client-side search index (no tags on chain) | [`pqai/921-client-side-index.md`](pqai/921-client-side-index.md), design note. After the keyed cutover. |
| ZeroClaw hybrid TLS | Switch reqwest/rustls to the `aws-lc-rs` provider, or confirm `ring` support. Handshake-test first. If ZeroClaw is promoted at launch, move this before launch. |
| Keyed tags for self-hosted mode | [#927](https://github.com/graphprotocol/totalreclaw/issues/927) "port later". |
| Post-quantum owner signer | §5(e). Track Keccak-256 leanSPHINCS parameters, EIP-8141, Gnosis support and verification gas. Plan the migration well before any Q-day warning. |
| 24-word phrases accepted everywhere | §5(b). |
| Remove `credentials.json.bak` after migration (P35) | The release after the one-cycle window in `auto_migrate.py`. |
| Watch list | FIPS 206 (FN-DSA), the HQC standard, the X-Wing RFC (non-contributory X25519 behaviour, §10 of the v3 spec), EIP-8141, the lattice-cryptanalysis follow-ups, BN254 status. |

## 8. Claims we must not make

- Not "quantum-proof" and not "AI-safe". Neither term can be certified, and the owner signatures and v2 pairing seal are not post-quantum.
- Accurate today: "Memories are encrypted with 256-bit symmetric cryptography, which is considered resistant to quantum computers."
- Do not include search tags in any privacy claim until the keyed cutover ships. Do not include pairing until v3 is the default.

## 9. References

- X-Wing: [draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/). `@noble/post-quantum` 0.8.0 tests against draft-10; the RustCrypto `x-wing` 0.1.1 README names draft-06. Both produce the same output for the published vector (checked 2026-12-18).
- Hybrid key exchange in TLS (concatenation combiner): [draft-ietf-tls-hybrid-design](https://datatracker.ietf.org/doc/draft-ietf-tls-hybrid-design/).
- Generic and concrete hybrid KEMs: [draft-irtf-cfrg-hybrid-kems](https://datatracker.ietf.org/doc/draft-irtf-cfrg-hybrid-kems/), [draft-irtf-cfrg-concrete-hybrid-kems](https://datatracker.ietf.org/doc/draft-irtf-cfrg-concrete-hybrid-kems/).
- HKDF: RFC 5869. TLS 1.3 key schedule: RFC 8446 §7.1. X25519: RFC 7748. ML-KEM: FIPS 203. SLH-DSA: FIPS 205. ERC-4337, ERC-7201, ERC-7562, EIP-8141.
- Ethereum Foundation: [PQAI #1](https://blog.ethereum.org/2026/11/24/pqai-1), [PQAI #2](https://blog.ethereum.org/2026/12/08/pqai-2).

## 10. Review response (independent review, 2026-12-18)

An independent model reviewed this plan and the seven specs. Every finding was checked against the code at `f6fe3594`. Almost all were right and are fixed in place. This section records only where we disagree, or agree only in part, with the evidence.

1. **`schema.sql` line numbers (finding 15, part 2): not off by one.** The review says `blind_indices` is line 47 and `content_fp` line 56. In `server/src/db/schema.sql` at `f6fe3594`, `CREATE TABLE facts (` is line 44, `encrypted_blob` 47, `blind_indices` 48, `decay_score` 49, `is_active` 50, `version` 51, `source` 52, `created_at` 53, `updated_at` 54, `sequence_id` 56, `content_fp` 57 and `agent_id` 58. So the references to 48, 49, 52, 57 and 58 were right. Two were wrong and are fixed: `encrypted_blob` (46 → 47) and the time and version columns (now `50-51,53-54,56`). The `content_fp` row itself was wrong and is fixed: `@totalreclaw/client` never sends it.
2. **`SeedRng` "depends on undocumented call order" (finding 3): right in principle, but the fix is simpler than a pinned custom RNG.** In `x-wing` 0.1.1, `encapsulate_with_rng` draws exactly 64 bytes and calls `encapsulate_deterministic` (`src/lib.rs:101-150`), and `encapsulate_deterministic` is `pub` without the `hazmat` feature (only its documentation is hidden). So the earlier statement that it is "behind the `hazmat` feature" was wrong. The spec now calls `encapsulate_deterministic` directly with 64 fresh CSPRNG bytes, pins `x-wing = "=0.1.1"`, and makes the X-Wing KAT a mandatory CI test. The review's note on `getrandom` 0.4 is right: core's lockfile already has it through `uuid` 1.23.0. That rationale is removed.
3. **"Every remaining default validator is live in production" (finding 13): only two of five.** All five default validators are weak, and all five are replaced. But the MCP and plugin callers pass a strict `validateMnemonic` today (`mcp/src/tools/pair.ts:549`, `skill/plugin/index.ts:3301`, `skill/plugin/pairing/pair-cli-relay.ts:313`). The two Python defaults are live: `completion_sidecar.py:667-674` (as the review says) and also `hermes/pair_tool.py:177-183`, which the review did not list.
4. **Local-mode v2 (finding 17): agreed, recorded as an open decision.** The spec no longer says local traffic "stays on the host or the local network" as if both were safe. It says v2 is acceptable only over loopback or an SSH tunnel.
5. **The KDF (finding 1): agreed, with a narrower reason.** The old shape did not make the "X-Wing secret" case worse: that case was standard HKDF with a public salt either way. It made the "X-Wing broken, PSK secret" case rest on a non-standard assumption, because the HMAC key depended on the attacker's `kem_ct`. The new shape follows RFC 8446 §7.1, so each case rests on a standard assumption. We chose it over a SHA3-256 combiner because the HKDF form has a published analysis in TLS 1.3 and reuses code core already has.
6. **Priorities (review question 5).** Agreed on #943 as a launch blocker (§7 item 3b). The v3 launch default and the #924 A/B/G launch scope were left to the maintainer (now decided, §7 items 6 and 8).

**Round 2.** The reviewer accepted the push-backs above on the KDF, the schema lines and the default validators, and found no flaw in the new KDF. On `x-wing` it could not see the crate source; the claim rests on `x-wing` 0.1.1 `src/lib.rs:101-131` (`#[doc(hidden)]` and `#[cfg_attr(not(feature = "hazmat"), doc(hidden))]` on a `pub fn`). Its eleven new findings are fixed in place. One design changed rather than being patched: the #926 whitespace rule no longer migrates anything (`926` §4.0). Stored phrases keep deriving exactly as today; only new input is canonicalized, and clients warn. The evidence that this moves no working vault is in that section: Hermes cannot run on such a phrase today (`eth_account` rejects it), MCP's vaults from it are already unreadable (#942), and the plugin and ZeroClaw derive through core, which is unchanged.

**Round 3.** The reviewer found two derivation sites that the round-2 text of #926 would have split (the vault app's `deriveSessionKeys`, and MCP's signer in `subgraph/store.ts`), with a no-break-space case: U+00A0 between words parses in core and in the NFKD libraries, and works in every client today, but core hashes it raw while `eth_account`, viem and `@scure/bip39` hash its NFKD form. So the round-2 step "move the Hermes and MCP EOA onto core" would have moved working vaults. It is withdrawn: no derivation call changes, each site keeps its transform, and §4.5 of #926 lists every phrase call site in the repository from one search, so later reviews can check it mechanically instead of finding sites one round at a time.

**Round 4.** The reviewer accepted the two-transform argument and sample-checked 28 rows of the #926 §4.5 table. Its nine findings are fixed in place. Two corrections it made to this text: core's `Error::Crypto` adds a `crypto error: ` prefix, so pairing errors get a verbatim `Error::Pair`; and `@scure/bip39` `mnemonicToSeedSync` checks only the word count, not the word list, so the stored-phrase refusal test sits at the client's credential check, not at the raw viem call. One of its line references was itself off (`client/src/crypto/seed.ts` calls `mnemonicToSeedSync` at `:166`, not `:169`); the table keeps `:166`.

**Decisions.** The maintainer settled the open points on 2026-12-22. Each spec records its own (`922` §10, `923` §7, `924` §4, `926` §9, `927` §8). The `TotalReclawAccount` upgrade-path invariants (§5e) go into the scope of its separate audit, before any deploy.
