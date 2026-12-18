# #926 — Refuse recovery phrases that fail the BIP-39 checksum

Issue: [#926](https://github.com/graphprotocol/totalreclaw/issues/926). Status: implementation spec, draft 2026-12-18.
Decision (maintainer, 2026-12-15): refuse such phrases for new setups, with a migration path for existing vaults made from one.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P3, P4, §6.1).

## 1. Goal

1. No client creates a vault, registers an account or writes a fact from a phrase that fails the BIP-39 checksum.
2. A client that finds such a phrase on an existing install says so plainly and offers a way out.
3. Fix the MCP managed-mode branch that turns such a phrase into random keys (§3.2).

**Why it matters.** A phrase that passes the wordlist check but fails the checksum was usually made up, often by an LLM asked to "generate a recovery phrase". It may have far less than 128 bits of entropy. The Smart Account address derived from it is public, so anyone can test guesses offline. Keyed search tags do not help.

## 2. Non-goals

- No change for valid phrases. Valid 12- and 24-word phrases derive exactly the same keys and addresses as today.
- No change to the self-hosted Argon2id password path (`client/src/crypto/kdf.ts`). It is a separate credential system with a stored salt. See [`927-self-hosted-keywords-doc.md`](927-self-hosted-keywords-doc.md) §7 for its own problem.
- No 24-word default (plan §5b).

## 3. Current state (verified at `f6fe3594`)

### 3.1 Where a bad-checksum phrase is accepted

| Client | Path | Behaviour |
|---|---|---|
| Core | `crypto.rs:71-101,119-126`; WASM `deriveKeysFromMnemonicLenient` (`wasm/bind_crypto.rs:23-28`); PyO3 `derive_keys_from_mnemonic_lenient` (`python/bind_crypto.rs:22-28`) | Checks the word count (12 or 24) and the wordlist; skips the checksum. |
| Core | `wallet.rs:57-58` → `crypto::mnemonic_to_seed_bytes` → strict `mnemonic_to_seed` (`crypto.rs:59-69`, `147-150`) | **Strict.** `derive_eoa` fails on a bad checksum. |
| OpenClaw plugin | `skill/plugin/crypto/vault-crypto.ts:91-110` | Tries strict, falls back to lenient for the vault keys. `isBip39Mnemonic` checks only the word count (`:69-72`). |
| OpenClaw plugin | `skill/plugin/subgraph/subgraph-store.ts:148-149` (`deriveEoa`, strict) | Managed mode fails at Smart Account derivation (`index.ts:765`). Self-hosted mode (`CONFIG.selfHosted`, `subgraph-store.ts:1061-1063`) works with the lenient keys. |
| OpenClaw plugin | Onboarding and pairing validators: `pairing/onboarding-cli.ts:385,588`; `index.ts:3301`; `pairing/pair-cli-relay.ts:313`; local page `pairing/pair-page.ts:435-450` | Strict (`@scure/bip39` `validateMnemonic`). |
| MCP | `mcp/src/index.ts:248-262` (`resolveMnemonic`), `:533-541` (`detectServerMode`), `mcp/src/subgraph/credentials.ts:87-92` (`isValidBip39Mnemonic`) | Accept 12 (or 24) wordlist words with a wrong checksum. |
| MCP | `mcp/src/cli/setup.ts:228` | Strict. |
| Python / Hermes | `python/src/totalreclaw/crypto.py:34-39` → core strict | Strict. |
| ZeroClaw | `rust/totalreclaw-memory/src/backend.rs:419` → core strict | Strict. |
| Vault app | `app/src/lib/crypto.ts:67-69,87-91` | Strict. |

### 3.2 The MCP random-key branch (found by reading; confirm with a test first)

1. A 12-word phrase with a bad checksum passes `resolveMnemonic` and `detectServerMode`, so the mode is `subgraph`.
2. `initSubgraphState` (`mcp/src/index.ts:547-558`) calls `deriveKeys` (`mcp/src/subgraph/crypto.ts:93-127`).
3. `isBip39Mnemonic` there is strict and returns false, so `deriveKeys` takes the legacy Argon2id branch with `existingSalt` undefined. **The salt is `crypto.randomBytes(32)` on every start.**
4. `deriveLshSeed` takes the same Argon2id branch with that salt.
5. The Smart Account address is stable: `deriveSmartAccountAddress` uses viem `mnemonicToAccount`, which calls `@scure/bip39` `mnemonicToSeedSync` without a checksum check. Verified in viem 2.47.6 (`accounts/mnemonicToAccount.js`) and @scure/bip39 2.2.0 (`index.js:196-201`).

Result: facts are written to a stable on-chain owner under an encryption key that changes on every start. They cannot be decrypted after a restart, by anyone.

### 3.3 Who could hold such a vault today

- **Managed, Hermes, ZeroClaw, vault app:** nobody. These paths are strict.
- **Managed, current plugin:** nobody. `deriveEoa` is strict, so setup fails. Releases before the core EOA derivation are not audited here.
- **Managed, MCP:** possible. Facts written this way are already unreadable after a restart (§3.2). There is nothing to migrate: the user needs a new phrase.
- **Self-hosted, plugin:** possible. The lenient keys are deterministic, so the vault works and holds data.
- **Self-hosted, MCP:** not through this path. It uses the Argon2id password system.

## 4. Design

### 4.1 Core

Add to `crypto.rs`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PhraseStatus {
    Valid,          // strict BIP-39 parse succeeds (any length bip39::Mnemonic accepts)
    BadChecksum,    // 12 or 24 words, all in the English wordlist, checksum fails
    Invalid,        // anything else
}

/// Classify a phrase. Input is normalised the same way as the derivation
/// paths: trim, then split on Unicode whitespace. No case folding.
pub fn phrase_status(phrase: &str) -> PhraseStatus;
```

Bindings:
- WASM `phraseStatus(phrase) -> "valid" | "bad_checksum" | "invalid"`.
- PyO3 `phrase_status(phrase) -> str`.

Deprecate the lenient derivation:
- `#[deprecated(note = "bad-checksum phrases are refused for new setups (#926); use only for legacy read and export")]` on `derive_keys_from_mnemonic_lenient`.
- The same note in the WASM and PyO3 doc comments.
- Keep the function until core 3.0. The legacy read path (§4.3) needs it.

### 4.2 New setups: refuse

"New setup" means any path that creates or first stores a credential:
- CLI setup and onboarding;
- pair completion;
- the first start with a phrase from `TOTALRECLAW_RECOVERY_PHRASE` or `credentials.json` and no prior state.

Required changes:

| Client | Change |
|---|---|
| MCP | `resolveMnemonic` (`index.ts:248-262`), `detectServerMode` (`:533-541`) and `isValidBip39Mnemonic` (`credentials.ts:87-92`): accept only `phraseStatus == "valid"`. On `bad_checksum`, start unconfigured and return the error text below from `totalreclaw_status` and every tool call. |
| MCP | `deriveKeys` and `deriveLshSeed` (`subgraph/crypto.ts:93-155`): in managed mode, never take the Argon2id branch. Split the module: `deriveKeysFromMnemonic` (strict, managed) and a separate self-hosted function that the HTTP path alone imports. `initSubgraphState` must throw on a non-valid phrase **before** `/v1/register` and before any write. |
| Plugin | `deriveKeys` (`vault-crypto.ts:91-110`): strict only for new setups. `isBip39Mnemonic` (`:69-72`): check the checksum, not only the word count. The lenient call moves to the legacy path (§4.3). |
| Plugin | `pair-http.ts:221` default validator (`defaultBip39CountValidator`): replace with a strict validator. Callers already pass `validateMnemonic`; the default must not be weaker. |
| Hermes, ZeroClaw, app | No change. Add regression tests that pin the strict behaviour. |
| v3 pairing ([#922](922-pair-seal-v3.md)) | The gateway's phrase check after open uses `phrase_status == Valid`. |

**Error text** (one string, used everywhere):

> This recovery phrase is not a valid BIP-39 phrase: its checksum is wrong. It may contain a typo, or it may have been made up rather than generated. TotalReclaw cannot use it. Check the words against your written copy, or create a new phrase with `totalreclaw setup`.

Never echo the phrase or any word of it.

### 4.3 Existing installs: warn, keep read and export, offer migration

This applies only where §3.3 says a working vault can exist: **self-hosted plugin vaults**.

1. On start, if `phrase_status == BadChecksum` **and** the install already has state (a self-hosted `credentials.json` with a `userId`), enter **legacy-weak-phrase** mode:
   - derive keys with the deprecated lenient function;
   - allow recall, export and forget;
   - **block new writes**: remember, auto-extraction and import;
   - each blocked call returns the migration message below.
2. `openclaw totalreclaw status` and the plugin's doctor output show:
   > Your vault was created from a recovery phrase that fails the BIP-39 checksum. Anyone who learns your account address could try to guess such a phrase. Move your memories to a new phrase: export them (`tr export`), run setup with a new generated phrase, then import the export (`openclaw totalreclaw import`).
3. **Migration recipe** (documented, no new tool):
   1. Export with the old phrase. Export works in legacy-weak-phrase mode.
   2. Move the old `credentials.json` aside.
   3. Run setup, which generates a valid phrase.
   4. Import the export. Self-hosted imports are not Pro-gated (CLAUDE.md, #911).
   A dedicated tool is not worth it for the expected population. Revisit if users report it.
4. **MCP managed** (§3.2): no legacy mode. The facts are already undecryptable. The error says so plainly:
   > Memories written with this phrase on this machine cannot be decrypted after a restart. Create a new phrase; earlier memories from this setup cannot be recovered.

**Escape hatch:** `TOTALRECLAW_ALLOW_LEGACY_WEAK_PHRASE=1` lifts the write block in legacy-weak-phrase mode for one release. It never allows a new setup. Log a warning on every start while it is set. Remove it in the release after.

## 5. Test vectors

`tests/parity/fixtures/phrase-status-v1.json`, written by `tests/parity/fixtures/generate-phrase-status-v1.py`. The generator uses the `mnemonic` package's independent BIP-39 implementation, not core.

| Case | Phrase | Expected |
|---|---|---|
| valid 12 | `abandon` ×11 + `about` | `valid` |
| valid 24 | `abandon` ×23 + `art` | `valid` |
| bad checksum 12 | `abandon` ×12 | `bad_checksum` |
| bad checksum 24 | `abandon` ×24 | `bad_checksum` |
| unknown word | `abandon` ×11 + `notaword` | `invalid` |
| wrong count | `abandon` ×11 | `invalid` |
| 15 words, valid | a BIP-39 15-word test vector | `valid` (core accepts it; callers may still require 12 or 24) |
| extra whitespace | valid 12 with tabs and double spaces | `valid` |
| upper case | valid 12 in upper case | pin what core returns today (expected `invalid`; clients lower-case before calling, e.g. `remote_client.py:609-611`) |

Only public BIP-39 test vectors. Never a real phrase.

## 6. Tests

| Level | What |
|---|---|
| Core unit | Every fixture case. The lenient function still matches the strict one for valid phrases (`crypto.rs:434-442` keeps passing). |
| WASM / PyO3 parity | Every fixture case through `phraseStatus` / `phrase_status`. |
| MCP unit | **First, a failing test for §3.2:** with a `bad_checksum` phrase, start twice and show that `deriveKeys` returns different encryption keys. Then the fix: `resolveMnemonic`, `detectServerMode` and `resolveManagedCredential` return unconfigured; `initSubgraphState` throws before any network call (mock `fetch`, assert zero calls to `/v1/register` and `/v1/bundler`); the managed `deriveKeys` has no Argon2id branch (a grep test on the managed module). |
| Plugin unit | New setup with `bad_checksum` is refused (onboarding, pair default validator, `deriveKeys`). Self-hosted state with `bad_checksum` → legacy-weak-phrase mode: recall and export work; remember and auto-extract return the migration message; the escape hatch lifts the block. |
| Hermes, ZeroClaw, app | Regression: `bad_checksum` is refused. |
| Staging E2E | MCP with a `bad_checksum` phrase against staging: starts unconfigured, makes no `/v1/register` call and no UserOp, and every tool returns the error text. MCP with a valid phrase: unchanged remember → recall. Plugin self-hosted legacy mode: run against a local `server/` instance (staging has no self-hosted server). |

## 7. Rollout

1. Core minor: `phrase_status` and the deprecation.
2. MCP release: refusal and the §3.2 fix. Changelog: "A recovery phrase with a wrong BIP-39 checksum is now refused. Such phrases used to produce keys that changed on every restart."
3. Plugin release, if the plugin is released before launch: refusal and legacy-weak-phrase mode. Otherwise record a known gap until it un-parks.
4. Docs: `docs/guides/beta-tester-guide.md` and the setup guides say the phrase must be generated, never invented.

## 8. Feature-matrix rows (CLAUDE.md)

| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| BIP-39 checksum enforced for new setups | Yes (after this) | Yes (after this) | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Core `phrase_status`. Self-hosted plugin vaults made from a bad-checksum phrase get read and export only, plus a migration message (#926). |

Known Gaps: remove the gap once both releases ship. Until then add "MCP accepts bad-checksum phrases (keys change on every restart)" as HIGH.

## 9. Open questions for the maintainer

1. Block writes in legacy-weak-phrase mode (recommended), or warn only?
2. Keep the escape hatch for one release, or ship without one?
3. Should the relay-served pair page and the vault app's phrase entry use core `phraseStatus`, so every surface gives the same answer? Their current validators are already strict.
