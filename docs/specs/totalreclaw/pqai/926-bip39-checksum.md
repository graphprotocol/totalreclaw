# #926 — Refuse recovery phrases that fail the BIP-39 checksum

Issue: [#926](https://github.com/graphprotocol/totalreclaw/issues/926). Status: implementation spec, draft 2026-12-18.
Decision (maintainer, 2026-12-15): refuse such phrases for new setups, with a migration path for existing vaults made from one.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P3, P4, §6.1).

## 1. Goal

1. No client creates a vault, registers an account or writes a fact from a phrase that fails the BIP-39 checksum.
2. A client that finds such a phrase on an existing install says so plainly and offers a way out.
3. Fix the MCP managed-mode branch that turns such a phrase into random keys (§3.2, [#942](https://github.com/graphprotocol/totalreclaw/issues/942)).
4. Make the same 12 words derive the same vault in every client, whatever whitespace separates them (§4.0, [#944](https://github.com/graphprotocol/totalreclaw/issues/944)).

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
| OpenClaw plugin | Onboarding and pairing validators passed by callers: `pairing/onboarding-cli.ts:385,588`; `index.ts:3301`; `pairing/pair-cli-relay.ts:313`; local page `pairing/pair-page.ts:435-450` | Strict (`@scure/bip39` `validateMnemonic`). |
| MCP, managed | `credentialActivator.activate('startup')` (`mcp/src/index.ts:2347-2353,2481`) → `resolveManagedCredential` (`mcp/src/subgraph/credentials.ts:113-152`) | `TOTALRECLAW_RECOVERY_PHRASE` is returned after a trim with **no** check (`:127-152`). A phrase from `credentials.json` passes `isValidBip39Mnemonic` (`:87-92`): 12 or 24 wordlist words, checksum not required. The activator then calls `isUsableMnemonic` = `detectServerMode(m) === 'subgraph'` (`index.ts:533-541`): 12 or 24 wordlist words, checksum not required. |
| MCP, managed | `deriveKeys` / `deriveLshSeed` (`mcp/src/subgraph/crypto.ts:93-155`); `isBip39Mnemonic` (`:59-63`) | `isBip39Mnemonic` is strict and accepts only 12 or 24 words, through `@scure/bip39` `validateMnemonic`, which also rejects a double space. Anything it rejects takes the Argon2id branch with a random salt (§3.2). |
| MCP, self-hosted | `resolveMnemonic` (`mcp/src/index.ts:246-262`), called only when `TOTALRECLAW_SELF_HOSTED=true` (`:2437-2441`) | Returns `TOTALRECLAW_RECOVERY_PHRASE` as is. From `credentials.json` it accepts a valid phrase, or exactly 12 wordlist words with a wrong checksum. Self-hosted mode also accepts arbitrary passwords by design (§2). |
| MCP | `mcp/src/cli/setup.ts:228`; `totalreclaw_pair` passes `validateMnemonic` (`mcp/src/tools/pair.ts:549`) | Strict. |
| Python / Hermes | `python/src/totalreclaw/crypto.py:34-39` → core strict | Strict on the checksum. Whitespace is not canonicalized before PBKDF2 (§4.0). |
| ZeroClaw | `rust/totalreclaw-memory/src/backend.rs:419` → core strict | Strict. |
| Vault app | `app/src/lib/crypto.ts:67-69,87-91` | Strict. |

**Default pairing validators.** Five pairing modules have a default validator that checks only "12 or 24 lower-case ASCII words": no wordlist, no checksum.

| Module | Default validator | Used in production? |
|---|---|---|
| `python/src/totalreclaw/pair/remote_client.py:418-422` (`_default_validate`) | yes | **Yes.** `completion_sidecar.py:667-674` calls `await_phrase_upload` without `phrase_validator`. A bad phrase then fails later inside `state.configure()` with a generic `completion_failed` nack, not `invalid_mnemonic`. |
| `python/src/totalreclaw/pair/http_server.py:106-110` (`_default_mnemonic_validator`) | yes | **Yes.** `hermes/pair_tool.py:177-183` builds `PairHttpConfig` without `validate_mnemonic`. |
| `mcp/src/pair-remote-client.ts:190-194` (`defaultBip39CountValidator`) | yes | No: `tools/pair.ts:549` passes `validateMnemonic`. |
| `skill/plugin/pairing/pair-remote-client.ts:132-136` | yes | No: `pair-cli-relay.ts:313` passes `validateMnemonic`. |
| `skill/plugin/pairing/pair-http.ts:221` | yes | No: `index.ts:3301` passes `validateMnemonic`. |

### 3.2 The MCP random-key branch (found by reading; confirm with a test first)

Filed as [#942](https://github.com/graphprotocol/totalreclaw/issues/942).

1. A 12-word phrase with a bad checksum passes `resolveManagedCredential` (no check for the environment variable; the lenient `isValidBip39Mnemonic` for `credentials.json`) and the activator's `isUsableMnemonic`, so the server starts in managed mode.
2. `initSubgraphState` (`mcp/src/index.ts:547-558`) calls `deriveKeys` (`mcp/src/subgraph/crypto.ts:93-127`).
3. `isBip39Mnemonic` there is strict and returns false, so `deriveKeys` takes the legacy Argon2id branch with `existingSalt` undefined. **The salt is `crypto.randomBytes(32)` on every start.**
4. `deriveLshSeed` takes the same Argon2id branch with that salt.
5. The Smart Account address is stable: `deriveSmartAccountAddress` uses viem `mnemonicToAccount`, which calls `@scure/bip39` `mnemonicToSeedSync` without a checksum check. Verified in viem 2.47.6 (`accounts/mnemonicToAccount.js`) and @scure/bip39 2.2.0 (`index.js:196-201`).

Result: facts are written to a stable on-chain owner under an encryption key that changes on every start. They cannot be decrypted after a restart, by anyone.

The same branch is reached by two inputs with a **valid** checksum, because `isBip39Mnemonic` is narrower than the gates before it:
- a valid phrase with a double space or a tab, from `TOTALRECLAW_RECOVERY_PHRASE` (no check on that path; `@scure/bip39` `validateMnemonic` rejects the empty word);
- a valid 15-, 18- or 21-word phrase, if one reaches this path (the env var is unchecked).
The fix in §4.2 removes the branch, so all three cases are covered.

### 3.3 Who could hold such a vault today

- **Managed, Hermes, ZeroClaw, vault app:** nobody. These paths are strict.
- **Managed, current plugin:** nobody. `deriveEoa` is strict, so setup fails. Releases before the core EOA derivation are not audited here.
- **Managed, MCP:** possible. Facts written this way are already unreadable after a restart (§3.2). There is nothing to migrate: the user needs a new phrase.
- **Self-hosted, plugin:** possible. The lenient keys are deterministic, so the vault works and holds data.
- **Self-hosted, MCP:** not through this path. It uses the Argon2id password system (`@totalreclaw/client`), which has its own problem: [#943](https://github.com/graphprotocol/totalreclaw/issues/943).
- **Non-canonical whitespace (§4.0):** possible on Hermes, ZeroClaw and any client that sends a hand-typed phrase straight to core. Python pairing already canonicalizes (`remote_client.py:610-612`), so paired installs are not affected.

## 4. Design

### 4.0 Core: canonical phrase form ([#944](https://github.com/graphprotocol/totalreclaw/issues/944))

Today `mnemonic_to_seed` (`crypto.rs:59-69`) and `mnemonic_to_seed_lenient` (`:71-101`) only trim the phrase. `bip39::Mnemonic::parse` splits on any whitespace, so a double space or a tab parses. But `pbkdf2_seed` (`:103-109`) then hashes the trimmed string **as is**. The same 12 words with different whitespace give a different seed, so different vault keys and a different EOA. Python pairing canonicalizes before core; `@scure/bip39` rejects a double space. So clients disagree.

Fix in core, before any other step in every seed path (`mnemonic_to_seed`, `mnemonic_to_seed_lenient`, `mnemonic_to_seed_bytes`, `phrase_status`):

```
canonical = NFKD(input).split_whitespace().join(" ")
```

- NFKD is what BIP-39 specifies for the mnemonic. Core already depends on `unicode-normalization` 0.1, so this does not depend on the `bip39` crate's features.
- No case folding in core. Clients keep lower-casing where they do today.
- PBKDF2 then runs over `canonical`. For a phrase that is already canonical, nothing changes.

**Existing installs with non-canonical whitespace.** After the fix, such a stored phrase derives a different EOA and Smart Account than before, so the vault would look empty. Handle it in the adapters, once per start, only when `stored != canonical`:
1. Derive the Smart Account both ways: the old way and the new way. The old way needs two new deprecated core functions, kept until core 3.0, that skip canonicalization: `derive_eoa_raw_whitespace` and `derive_keys_from_mnemonic_raw_whitespace`. They exist only for this step and for the legacy read path.
2. If they are the same (already canonical in effect), continue.
3. Otherwise, ask the subgraph whether the **old** Smart Account owns any fact (one query, through the relay as today).
   - **Yes:** keep using the old derivation for this install and print a warning once per start: "Your recovery phrase was saved with extra spaces, and your vault was created from that exact text. Other TotalReclaw clients will not find this vault. Keep the phrase exactly as saved, or move your memories to the standard form: export them, then set up again with the phrase written with single spaces, then import."
   - **No:** rewrite the stored phrase in canonical form (same file, same permissions) and continue with the new derivation.
4. Never apply this to a new setup. A new setup always stores and derives the canonical form.

### 4.1 Core: phrase status

Add to `crypto.rs`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PhraseStatus {
    Valid,          // 12, 15, 18, 21 or 24 English words; checksum correct
    BadChecksum,    // 12, 15, 18, 21 or 24 English words; checksum wrong
    Invalid,        // anything else
}

/// Classify a phrase after the §4.0 canonicalization. No case folding.
pub fn phrase_status(phrase: &str) -> PhraseStatus;
```

**One word-count policy.** `phrase_status` is the only phrase check. It accepts the five BIP-39 lengths, the same set the strict core derivation (`bip39::Mnemonic::parse`) already accepts. Callers do **not** add their own word-count check: the 12-or-24 checks in MCP's `isBip39Mnemonic`, `isValidBip39Mnemonic` and `detectServerMode`, the plugin's `isBip39Mnemonic` (`vault-crypto.ts:69-72`) and the default pairing validators all go. The deprecated lenient core function keeps its own 12-or-24 check, because it only serves existing installs (§4.3). Generators keep producing 12 words. The pair pages' 12-word input grids (`pair_page.py:637,672-677`, `pair-page.ts:435-450`) stay as a UI limit; a user with a longer valid phrase uses another setup path.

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
| MCP, managed | Classify in **`resolveManagedCredential`** (`credentials.ts:113-152`), for both sources: the `TOTALRECLAW_RECOVERY_PHRASE` branch (today unchecked) and the `credentials.json` mnemonic branch (today `isValidBip39Mnemonic`). Call `phraseStatus` on the candidate. `valid`: return it, in the canonical form. `bad_checksum`: throw `UnsupportedCredentialsError('bad_checksum', <error text below>)`. `invalid`: same as today for that source. Add `'bad_checksum'` to `UnsupportedCredentialsError['reason']` (`credentials.ts:58`) and to `UnusableCredentials['reason']` (`dispatch.ts:174`). Delete `isValidBip39Mnemonic`. |
| MCP, managed | `notConfiguredResponse` (`dispatch.ts:186-196`) tells the agent "Do not call totalreclaw_pair (it would refuse)". For `reason === 'bad_checksum'` it must instead say: the user can pair a valid phrase; call `totalreclaw_pair` with `replace=true` only if the user asks, and the pair page makes the user confirm. `handlePair` already allows this (`tools/pair.ts:784-808`). If the bad phrase came from `TOTALRECLAW_RECOVERY_PHRASE`, the message must also say to remove that variable, because it takes precedence over `credentials.json`. |
| MCP, managed | `deriveKeys` and `deriveLshSeed` (`subgraph/crypto.ts:93-155`): **delete the Argon2id branch** and `isBip39Mnemonic`. The managed path is the only importer (`index.ts:53-54,548-551`); the self-hosted path uses `@totalreclaw/client`. `deriveKeys` throws on anything but `phraseStatus == "valid"`. `detectServerMode` uses `phraseStatus`. `initSubgraphState` therefore throws **before** `/v1/register` and before any write. |
| MCP, self-hosted | **No change** to `resolveMnemonic` (`index.ts:246-262`). Self-hosted mode accepts arbitrary passwords by design. Its own key problem is [#943](https://github.com/graphprotocol/totalreclaw/issues/943) (#927 §7). |
| Plugin | `deriveKeys` (`vault-crypto.ts:91-110`): strict only for new setups. `isBip39Mnemonic` (`:69-72`): check the checksum, not only the word count. The lenient call moves to the legacy path (§4.3). |
| All pairing modules | Replace **all five** default validators (§3.1 table) with `phrase_status(p) == Valid` through the core bindings: `remote_client.py:418-422`, `http_server.py:106-110`, `mcp/src/pair-remote-client.ts:190-194`, `skill/plugin/pairing/pair-remote-client.ts:132-136`, `skill/plugin/pairing/pair-http.ts:221`. The two Python ones are live in production today. A failed check nacks `invalid_mnemonic` (relay) or returns the local page's existing invalid-phrase error, with the error text below. |
| Hermes, ZeroClaw, app | No change beyond §4.0. Add regression tests that pin the strict behaviour. |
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
| extra whitespace | valid 12 with a tab and a double space | `valid` |
| 15 words, bad checksum | the 15-word test vector with its last word changed to another wordlist word that breaks the checksum | `bad_checksum` |
| upper case | valid 12 in upper case | pin what core returns today (expected `invalid`; clients lower-case before calling, e.g. `remote_client.py:609-611`) |

Only public BIP-39 test vectors. Never a real phrase.

**Derivation parity vector (#944).** A second fixture, `tests/parity/fixtures/phrase-canonical-v1.json`: the phrase `abandon` ×11 + `about` written (a) with single spaces, (b) with a double space after word 3 and a tab after word 7, (c) with leading and trailing whitespace. All three must give byte-identical seed, `auth_key`, `encryption_key`, `dedup_key`, LSH seed and EOA, in core (native, WASM, PyO3) and in every adapter that derives. Write the failing test first. The expected values come from the single-space form through the independent `mnemonic` package and `eth-account`, not from core.

## 6. Tests

| Level | What |
|---|---|
| Core unit | Every fixture case. The lenient function still matches the strict one for valid phrases (`crypto.rs:434-442` keeps passing). The §5 derivation parity vector. `derive_eoa_raw_whitespace` reproduces today's output for a non-canonical phrase. |
| WASM / PyO3 parity | Every fixture case through `phraseStatus` / `phrase_status`. |
| MCP unit | **First, a failing test for §3.2 (#942):** with a `bad_checksum` phrase, start twice and show that `deriveKeys` returns different encryption keys. Then the fix: `resolveManagedCredential` throws `UnsupportedCredentialsError('bad_checksum')` for the env var and for `credentials.json`; the server starts unconfigured with that reason; `notConfiguredResponse` for `bad_checksum` does not forbid `totalreclaw_pair`, and `totalreclaw_pair` with `replace=true` opens a session; no call to `/v1/register` or `/v1/bundler` (mock `fetch`); `subgraph/crypto.ts` has no Argon2id code (a grep test). Self-hosted: `resolveMnemonic` still accepts a non-BIP-39 password (regression test). |
| Python unit | `remote_client` and `http_server` with no validator argument refuse a `bad_checksum` phrase with `invalid_mnemonic`. Non-canonical stored phrase: the §4.0 adapter step keeps the old derivation when the old Smart Account owns facts (mock subgraph), and rewrites the file otherwise. |
| Plugin unit | New setup with `bad_checksum` is refused (onboarding, both pair default validators, `deriveKeys`). Self-hosted state with `bad_checksum` → legacy-weak-phrase mode: recall and export work; remember and auto-extract return the migration message; the escape hatch lifts the block. |
| Hermes, ZeroClaw, app | Regression: `bad_checksum` is refused. |
| Staging E2E | MCP with a `bad_checksum` phrase against staging: starts unconfigured, makes no `/v1/register` call and no UserOp, and every tool returns the error text. MCP with a valid phrase: unchanged remember → recall. Plugin self-hosted legacy mode: run against a local `server/` instance (staging has no self-hosted server). |

## 7. Rollout

1. Core minor: §4.0 canonicalization, the two deprecated `*_raw_whitespace` functions, `phrase_status` and the deprecation.
2. MCP release: refusal and the §3.2 fix. Changelog: "A recovery phrase with a wrong BIP-39 checksum is now refused. Such phrases used to produce keys that changed on every restart."
3. Plugin release, if the plugin is released before launch: refusal and legacy-weak-phrase mode. Otherwise record a known gap until it un-parks.
4. Docs: `docs/guides/beta-tester-guide.md` and the setup guides say the phrase must be generated, never invented.

## 8. Feature-matrix rows (CLAUDE.md)

Related issues: [#942](https://github.com/graphprotocol/totalreclaw/issues/942) (MCP random-salt branch, fixed by §4.2), [#944](https://github.com/graphprotocol/totalreclaw/issues/944) (whitespace, fixed by §4.0).


| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| BIP-39 checksum enforced for new setups | Yes (after this) | Yes (after this) | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Core `phrase_status`. Self-hosted plugin vaults made from a bad-checksum phrase get read and export only, plus a migration message (#926). |

Known Gaps: remove the gap once both releases ship. Until then add "MCP accepts bad-checksum phrases (keys change on every restart)" as HIGH.

## 9. Open questions for the maintainer

1. Block writes in legacy-weak-phrase mode (recommended), or warn only?
2. Keep the escape hatch for one release, or ship without one?
3. Should the relay-served pair page and the vault app's phrase entry use core `phraseStatus`, so every surface gives the same answer? Their current validators are already strict.
4. §4.0: keep the old derivation for a non-canonical install that owns facts (recommended, no data loss), or always move to the canonical form and ask the user to migrate?
