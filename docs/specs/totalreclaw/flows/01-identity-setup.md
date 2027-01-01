# 01 — Identity & Setup

> ⚠️ **Historical design doc** (predates the 2026-06 single-chain migration). All tiers now run on Gnosis mainnet (chain 100) and free-tier storage is permanent; `TOTALRECLAW_CHAIN_ID` no longer exists. See [docs/architecture.md](../../../architecture.md) for current architecture.

**Previous:** [README](./README.md) · **Next:** [02 — Write Path](./02-write-path.md)

---

## What this covers

The "who am I" layer of TotalReclaw. A single BIP-39 mnemonic is the root of trust. Everything downstream — encryption keys, dedup keys, LSH hyperplanes, blockchain identity, auth token — is deterministically derived from that one phrase. Losing the phrase means losing the vault; stealing the phrase means taking everything.

Scope: what happens the very first time a user configures TotalReclaw, what gets computed locally vs. sent to the relay, and why the relay cannot compromise the vault even in full breach.

Source of truth:

- `rust/totalreclaw-core/src/crypto.rs` — HKDF key derivation
- `rust/totalreclaw-core/src/wallet.rs` — BIP-44 EOA derivation
- `rust/totalreclaw-core/src/lsh.rs` — LSH seed derivation
- `docs/specs/totalreclaw/architecture.md` — architectural justification

---

## One mnemonic, one root of trust

TotalReclaw does not operate a login server. There is no "forgot password" flow. Authentication, encryption, content fingerprinting, LSH bucket allocation, and on-chain signing are all forks off the same BIP-39 seed. This is deliberate — it means:

1. The relay holds no key that decrypts memories. It stores `SHA256(authKey)` and receives `authKey` as a bearer token, which grants access but cannot decrypt. It can recover keywords from unkeyed search tags.
2. A user can rematerialize their entire vault on a fresh device from just 12 words. No server coordination needed.
3. Any client (Rust, TypeScript, Python) produces byte-identical keys for the same phrase. Cross-language parity is enforced by test fixtures in `crypto_vectors.json`.

The trade-off is that LLMs cannot safely generate the mnemonic. BIP-39 phrases include a checksum over the entropy, and LLMs sampling tokens will produce valid-looking but checksum-invalid strings. Phrase generation must always go through `@scure/bip39` (TS), the `bip39` crate (Rust), or `mnemonic` (Python) — which is why the plugin ships a `totalreclaw_setup` tool that runs a CLI rather than letting the model hallucinate one.

---

## Diagram 1: first-time setup sequence

```mermaid
sequenceDiagram
    autonumber
    participant User
    participant Agent as AI Agent
    participant Client as TR Client<br/>(plugin / MCP / Rust)
    participant Core as @totalreclaw/core<br/>(WASM / PyO3 / native)
    participant Relay
    participant Chain as Smart Account<br/>Factory

    User->>Agent: "set up TotalReclaw"
    Agent->>Client: totalreclaw_setup (no phrase)
    Client->>Client: run generator CLI<br/>(scure/bip39)
    Client-->>Agent: 12-word phrase
    Note over Agent,User: SUPERSEDED in rc.20 — agent must NEVER display phrase<br/>(see phrase-safety rule); use QR-pair flow instead.
    User->>Agent: "ok, proceed"
    Agent->>Client: totalreclaw_setup(phrase)

    Client->>Core: deriveKeysFromMnemonic(phrase)
    Core->>Core: PBKDF2-HMAC-SHA512<br/>(2048 iters)
    Core->>Core: HKDF-SHA256 x 4<br/>(auth, enc, dedup, lsh)
    Core-->>Client: DerivedKeys

    Client->>Core: deriveEoa(phrase)
    Core->>Core: BIP-32 master<br/>-> m/44'/60'/0'/0/0<br/>-> keccak256(pubkey)
    Core-->>Client: EOA address + privkey

    Client->>Core: computeAuthKeyHash(authKey)
    Core-->>Client: sha256(authKey) hex

    Client->>Relay: POST /v1/auth/register<br/>{authKeyHash, eoaAddress}
    Relay->>Chain: resolve Smart Account<br/>(CREATE2 via SimpleAccountFactory)
    Chain-->>Relay: smartAccountAddress
    Relay-->>Client: {smartAccountAddress, chainId}

    Client->>Client: persist credentials.json<br/>(auth hash, SA address, chain, tier)
    Client-->>Agent: setup complete
    Agent-->>User: "ready. remembering starts now."
```

**What the relay actually stores.** After registration, the relay database has roughly: `{ auth_key_hash: hex, eoa_address: 0x..., smart_account_address: 0x..., tier: free, created_at: ... }`. It has no copy of the mnemonic, no encryption key, no dedup key, no LSH seed, and no plaintext. A full database dump gives an attacker nothing except the list of which users exist.

**What the client stores locally.** `~/.totalreclaw/credentials.json` holds the auth-key hash (for bearer-token auth), the Smart Account address (cached so we do not re-resolve it), the chain ID, and the tier. The mnemonic itself IS persisted to the same file (mode `0600`) because re-requesting it from the user on every session would be poor UX; the containing directory's permissions are the only defense. Re-deriving from the phrase on every startup would be slow (PBKDF2 is deliberately heavy), so the plugin caches the derived keys in memory for the session and stores only the mnemonic + hash on disk.

### `credentials.json` schema (v2026-04-20 — canonical)

> Spec addendum shipped alongside `totalreclaw==2.2.2` + `@totalreclaw/totalreclaw@3.2.1` as part of Wave 2a of the Hermes QA fix-up. Prior to this addendum, Python and the OpenClaw plugin disagreed on the field name for the mnemonic — a ship-stopper for the "same recovery phrase works across all clients" portability story. See `docs/notes/QA-hermes-RC-2.2.1-20260420.md` Finding #7.

**Path:** `~/.totalreclaw/credentials.json` (POSIX) — written with mode `0600`. Windows clients SHOULD emit to the equivalent user profile dir (`%USERPROFILE%\.totalreclaw\credentials.json`) at the same ACL tightness.

**Canonical shape (write path):**

```json
{
  "mnemonic": "letter sugar brave morning absurd pattern advice flight few pledge chef leisure"
}
```

**Read path MUST accept BOTH:**

- **`mnemonic`** — canonical key. Matches BIP-39 / industry convention. Emitted by plugin ≥ 3.2.0, MCP ≥ 3.2.0, Python ≥ 2.2.2 on fresh writes.
- **`recovery_phrase`** — legacy alias. Written by Python 2.0.0–2.2.1. Accepted for back-compat so pre-2.2.2 vaults keep working without manual migration. Hand-edited files and older CLIs may also carry this key.

**Priority when both keys are present:** `mnemonic` wins. Plugin-native files are authoritative because they reflect the canonical decision.

**Migration policy:** implementations MUST NOT silently rewrite a legacy `recovery_phrase` file to the canonical `mnemonic` key on mere "touch" (e.g. re-opening an existing session). The file is 0600 and the user may have external tooling that reads a specific key name. Migration happens when the user explicitly re-onboards (e.g. imports a mnemonic via a fresh `totalreclaw_setup` call), at which point the write path emits canonical `mnemonic`.

**Additional fields** (client-specific; both clients tolerate unknown keys):

| Field | Written by | Purpose |
|---|---|---|
| `firstRunAnnouncementShown: bool` | Plugin 3.1.x (pre-3.2.0) | Flag for the one-time "phrase backup" banner. 3.2.0 moved phrase display to the CLI wizard, so this field is no longer set on fresh writes but preserved when reading legacy files. |
| `userId: string` | Plugin | Server-side user id (uuid). Cached to avoid re-querying on every startup. |
| `salt: string` | Plugin | Not used — vestige of an older derivation scheme. Tolerated on read. |

**Reference implementations:**

- Python: `python/src/totalreclaw/agent/state.py::_extract_mnemonic_from_creds` (2.2.2+)
- OpenClaw plugin: `skill/plugin/fs-helpers.ts::extractBootstrapMnemonic` (3.2.0+)
- MCP: `mcp/src/onboarding/cli.ts` (3.2.0+) — emits canonical `mnemonic` on write

Cross-client parity test: writing via one implementation and reading via another MUST derive the same EOA + Smart Account address for the same mnemonic. See `python/tests/test_wave2a_hermes_fixes.py::TestBug7CrossClientParity` for the reference assertion.

---

## Diagram 2: key derivation tree

```mermaid
graph TD
    M["BIP-39 Mnemonic<br/>(12 or 24 words)"]
    S["64-byte Seed<br/>(PBKDF2-HMAC-SHA512, 2048 iters)"]
    SALT["salt = seed[0..32]"]

    M -->|PBKDF2| S
    S --> SALT

    subgraph HKDF["HKDF-SHA256 (salt = seed[0..32])"]
        AUTH["authKey (32B)<br/>info: totalreclaw-auth-key-v1"]
        ENC["encryptionKey (32B)<br/>info: totalreclaw-encryption-key-v1"]
        DEDUP["dedupKey (32B)<br/>info: openmemory-dedup-v1"]
        LSH["lshSeed (32B)<br/>info: openmemory-lsh-seed-v1"]
    end

    SALT --> AUTH
    SALT --> ENC
    SALT --> DEDUP
    SALT --> LSH

    subgraph BIP32["BIP-32/BIP-44"]
        MASTER["Master xprv"]
        PATH["m/44'/60'/0'/0/0"]
        EOA["EOA privkey + address"]
    end

    S -->|BIP-32 seed| MASTER
    MASTER --> PATH
    PATH --> EOA

    AUTH -->|"SHA-256"| HASH["authKeyHash<br/>(sent to relay)"]
    EOA -->|"CREATE2 via<br/>SimpleAccountFactory"| SA["Smart Account address<br/>(sender of UserOps)"]

    ENC -.->|"XChaCha20-Poly1305"| E2EE["all blobs encrypted<br/>before leaving client"]
    DEDUP -.->|"HMAC-SHA256"| FP["content fingerprint<br/>(exact-dup detection)"]
    LSH -.->|"seeds 20 hyperplane tables"| BUCKET["LSH bucket trapdoors"]

    style E2EE fill:#f9f,stroke:#333
    style FP fill:#ff9,stroke:#333
    style BUCKET fill:#9ff,stroke:#333
    style HASH fill:#fcf,stroke:#333
    style SA fill:#cfc,stroke:#333
```

### What each derived key does

| Key | Purpose | Used by |
|---|---|---|
| `authKey` (32B) | Bearer token over HTTPS. Only the SHA-256 hash is ever transmitted — the raw key never leaves the client. | Every relay request (`Authorization: Bearer <hash>`). Next release (not released yet): only a relay without sign-in |
| `encryptionKey` (32B) | XChaCha20-Poly1305 symmetric key for the encrypted blob AND for the encrypted embedding vector. | `prepare_fact_v1_keyed` (write), `decrypt_and_rerank` (read) |
| `dedupKey` (32B) | HMAC-SHA256 key for the content fingerprint. Collisions over this key reveal identical plaintexts, so it is kept client-side only. | `fingerprint::generate_content_fingerprint_v2` |
| `lshSeed` (32B) | PRNG seed expanded via HKDF into 20 tables × 32 hyperplanes × 640 floats. Different seeds = different buckets = no cross-user linkability. | `LshHasher::new` |

The four info strings (`totalreclaw-auth-key-v1`, `totalreclaw-encryption-key-v1`, `openmemory-dedup-v1`, `openmemory-lsh-seed-v1`) are domain-separation labels. Changing an info string for a given seed yields an unrelated key with overwhelming probability — which is why the same mnemonic can safely feed all four derivations.

### Why the EOA matters even though ERC-4337 uses Smart Accounts

The EOA is the signing key — the private key that holds the ECDSA signature authority over the Smart Account. UserOps submitted to the bundler carry an ECDSA signature over `userOpHash`, produced by this EOA. The Smart Account is a `SimpleAccount` contract instance whose owner is the EOA. CREATE2 makes the Smart Account address deterministic (the same EOA produces the same Smart Account address on every EVM chain), which is why Pro tier can migrate facts from Base Sepolia (chain 84532) to Gnosis (chain 100) without any address coordination.

Path `m/44'/60'/0'/0/0` is the standard Ethereum BIP-44 path and matches what viem, eth_account, and MetaMask all produce for the same phrase. This is intentional: a user can import their TotalReclaw phrase into MetaMask and see the same EOA (DO NOT recommend this — the wallet exposure is the whole point TotalReclaw keeps its phrase separate).

---

## Wallet separation — why you should never reuse a funded phrase

TotalReclaw asks users to generate a fresh phrase and keep it distinct from any wallet holding funds. This is not paranoia — it is a direct consequence of the derivation tree above. The `encryptionKey`, `dedupKey`, and `lshSeed` are deterministic functions of the same seed that feeds the EOA. If an attacker obtains the EOA private key through a crypto-wallet compromise (phishing, clipboard hijacking, seed-phrase sniffer), they simultaneously obtain the keys to decrypt every memory ever stored.

The relay's E2EE guarantee only holds under the assumption that the user protects the mnemonic. Bundling a memory vault with a funded wallet collapses that assumption. The setup guide and the welcome prompt in `before_agent_start` both explicitly warn against reusing a wallet phrase.

---

## Lenient vs. strict mnemonic validation

`rust/totalreclaw-core/src/crypto.rs` exposes two derivation entry points:

- `derive_keys_from_mnemonic` — strict BIP-39 mode. Rejects any phrase with an invalid checksum.
- `derive_keys_from_mnemonic_lenient` — validates that every word is in the BIP-39 English wordlist but skips the checksum check.

The lenient mode exists as a defensive hatch for the edge case where a user has an LLM-generated phrase from before `totalreclaw_setup` enforced the CLI generator. New phrases always flow through the strict path. The lenient path still derives deterministically (same seed → same keys), so an imported checksum-invalid phrase is usable — it just cannot be round-tripped through a wallet that enforces BIP-39.

---

## Smart Account resolution is the last step

Once the relay has `authKeyHash` and the client has the EOA, the client knows the Smart Account address: the CREATE2 address of `SimpleAccountFactory` for (owner, salt 0), computed on the computer (core `smartAccountAddress` / `smart_account_address`), with no request. No transaction is submitted during setup. The first actual on-chain write happens when the user stores their first memory, at which point the relay constructs a UserOp with `initCode` populated (so the bundler deploys the Smart Account as part of the same transaction that records the first fact). See [02 — Write Path](./02-write-path.md) for that flow.

**Pair-time reporting (totalreclaw-relay#79).** After a relay-brokered pairing completes, the gateway's ack to the relay carries the paired Smart Account: `{"type": "ack", "wallet_address": "0x…"}` (lowercased). The relay uses it to look up the account's plan and shows it on the pair page's "You're all set" screen. The address is public (on-chain) and is the only identity sent; nothing derived from the phrase beyond it is sent. Rules, identical in MCP (`mcp/src/pair-remote-client.ts`) and Python (`python/src/totalreclaw/pair/remote_client.py`):

- Phrase path: the address is resolved through the same derivation each client uses at startup, started in parallel with the completion handler, and awaited for at most 3 s before the ack.
- Bundle path (`derived-bundle-v1`): the address is computed from the bundle's signing key (see `client-consistency.md`, the bundle contract). No RPC.
- The address is sent only when completion returned `state: "active"`. If the completion fails, the gateway nacks instead (`{"type": "nack", "error": "<code>"}`) and the page shows the error; only short snake_case codes are forwarded, anything else becomes `completion_failed`.
- If the address cannot be computed, or the answer misses the 3 s cap, the ack is the plain `{"type": "ack"}`, which the relay treats exactly as before (page unchanged). The resolver never falls back to the EOA.

---

## Related reading

- [02 — Write Path](./02-write-path.md) — how the derived keys actually get used to produce the encrypted payload and trapdoors
- [07 — Storage Modes](./07-storage-modes.md) — identity in self-hosted mode (same derivation, different endpoint)
- `docs/specs/totalreclaw/architecture.md` §"End-to-End Encryption" — the architectural rationale
- `rust/totalreclaw-core/tests/fixtures/crypto_vectors.json` — the ground-truth test vectors that every client implementation must match
