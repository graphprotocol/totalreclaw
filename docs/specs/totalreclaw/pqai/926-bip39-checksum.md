# #926 — Refuse recovery phrases that fail the BIP-39 checksum

Issue: [#926](https://github.com/graphprotocol/totalreclaw/issues/926). Status: implementation spec, draft 2026-12-18.
Decision (maintainer, 2026-12-15): refuse such phrases for new setups, with a migration path for existing vaults made from one.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P3, P4, §6.1).

## 1. Goal

1. No client creates a vault, registers an account or writes a fact from a phrase that fails the BIP-39 checksum.
2. A client that finds such a phrase on an existing install says so plainly and offers a way out.
3. Fix the MCP managed-mode branch that turns such a phrase into random keys (§3.2, [#942](https://github.com/graphprotocol/totalreclaw/issues/942)).
4. Store only canonical phrases from now on, and derive a stored phrase the same way in every client, without moving any existing vault (§4.0, [#944](https://github.com/graphprotocol/totalreclaw/issues/944)).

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
| Python / Hermes | `python/src/totalreclaw/crypto.py:34-39` → core strict | Strict on the checksum. Every Python input path canonicalizes whitespace; the EOA comes from `eth_account`, not core (§4.0). |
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
- **Non-canonical whitespace:** a different question, answered in §4.0 ("Who can have a stored non-canonical phrase today").

## 4. Design

### 4.0 Core: canonical phrase form ([#944](https://github.com/graphprotocol/totalreclaw/issues/944))

**The bug.** `mnemonic_to_seed` (`crypto.rs:59-69`) and `mnemonic_to_seed_lenient` (`:71-101`) only trim the phrase. `bip39::Mnemonic::parse` splits on any whitespace, so a double space or a tab parses. But `pbkdf2_seed` (`:103-109`) then hashes the trimmed string **as is**. The same 12 words with different whitespace give a different seed, so different vault keys and a different EOA.

**The rule: canonicalize what comes in; never change how a stored phrase derives.**

1. **Core adds one function** and uses it in `phrase_status`:
   ```
   canonical_phrase(input) = NFKD(input).split_whitespace().join(" ")
   ```
   NFKD is what BIP-39 specifies for the mnemonic. Core already depends on `unicode-normalization` 0.1. No case folding: clients keep lower-casing where they do today. Bindings: WASM `canonicalPhrase(s) -> string`, PyO3 `canonical_phrase(s) -> str`.
2. **Every input boundary canonicalizes before it checks or stores.** An input boundary is any place where a person types, pastes or generates a phrase: CLI setup and restore, onboarding, both pair pages (local mode), the relay pairing completion, the vault app's phrase entry. The order is always: `canonical_phrase` → `phrase_status == Valid` → store or use the canonical form. So every phrase stored from now on is canonical.
3. **Derivation from a stored phrase is unchanged.** `derive_keys_from_mnemonic`, `derive_lsh_seed`, `derive_eoa` and the lenient function keep today's exact behaviour: trim only, then PBKDF2 over the trimmed text. A phrase that is already canonical derives exactly as before (nothing changes). A stored phrase with odd whitespace also derives exactly as before, so no existing vault moves. No new derivation function, no network check and no rewrite of any credential store.
4. **Non-core derivation paths move onto core**, so that a stored phrase derives the same in every client:
   - Python `client.py:221-229` (`_get_eoa_account`) and `cli.py:209` call `eth_account` `Account.from_mnemonic`. Replace with core `derive_eoa` (already bound: `python/bind_wallet.rs:17-19`).
   - MCP `smart-account-address.ts:18-20` calls viem `mnemonicToAccount`. Replace with core `deriveEoa` (WASM, `wasm/bind_wallet.rs:17-18`), as the plugin already does (`skill/plugin/subgraph/subgraph-store.ts:148-149`).
   - The vault app keeps `@scure/bip39`, because it only takes a phrase at an input boundary: `isMnemonicValid` and `deriveEoaPrivateKey` (`app/src/lib/crypto.ts:67-69,87-91`) call `canonical_phrase` logic first (NFKD plus whitespace collapse, written in the app with the same rule, or through core WASM if the app's core pin carries it).
   For canonical input, core and these libraries agree byte for byte (the §5 parity vector proves it). They differ only for non-canonical text, and there core is the reference.
5. **Report, do not fix.** `phrase_status` returns `NonCanonicalWhitespace` for a phrase whose canonical form is valid but whose trimmed text is not canonical (§4.1). `totalreclaw doctor`, MCP `totalreclaw_status` and the plugin status print a warning: "Your recovery phrase is stored with extra spaces or tabs between the words. It still opens your vault on this machine. Other TotalReclaw apps that read the phrase with single spaces will open a different, empty vault. To use the standard form, export your memories, pair again with the phrase written with single spaces, and import them." ZeroClaw logs the same warning once at start. The user decides; nothing is rewritten automatically.

**Who can have a stored non-canonical phrase today** (checked on `f6fe3594`):
- **Hermes: nobody with a working vault.** Every Python input path canonicalizes (`remote_client.py:610-612`, `http_server.py:384`, `hermes/cli.py:133-141` restore). A phrase set by hand in `TOTALRECLAW_RECOVERY_PHRASE` or `credentials.json` reaches `eth_account` 0.14.0, whose `is_mnemonic_valid` splits on `" "` and rejects the empty word or the tab-joined word, so `TotalReclaw.__init__` fails at `client.py:612`. Step 4 changes this case from "fails to start" to "derives like the plugin and ZeroClaw"; no working vault is affected.
- **MCP managed: nobody with a readable vault.** Such a phrase takes the random-salt branch today (§3.2), so its facts are already unreadable after a restart. After §4.2 it derives through core like every other client.
- **OpenClaw plugin and ZeroClaw: possible**, from a hand-set `TOTALRECLAW_RECOVERY_PHRASE` (`skill/plugin/config.ts:79`) or ZeroClaw config. Both derive keys and the EOA through core (`vault-crypto.ts:95-101`, `subgraph-store.ts:148-149`, `rust/totalreclaw-memory/src/backend.rs:419-428`), trim only. These vaults keep working unchanged under this rule, and get the warning.
- **Vault app:** cannot open such a vault today either (`@scure/bip39` rejects a double space). Unchanged.

### 4.1 Core: phrase status

Add to `crypto.rs`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PhraseStatus {
    Valid,                  // canonical; 12, 15, 18, 21 or 24 English words; checksum correct
    NonCanonicalWhitespace, // trimmed text != canonical_phrase(text); the canonical form is Valid
    BadChecksum,            // canonical form: 12, 15, 18, 21 or 24 English words; checksum wrong
    Invalid,                // anything else
}

/// Classify a phrase. Checks run on canonical_phrase(phrase) (§4.0); then,
/// if that is Valid, NonCanonicalWhitespace is returned when the trimmed
/// input differs from it. No case folding.
pub fn phrase_status(phrase: &str) -> PhraseStatus;
pub fn canonical_phrase(phrase: &str) -> String;
```

How callers treat each value:
- **Input boundaries** call `canonical_phrase` first, so they only ever see `Valid`, `BadChecksum` or `Invalid`.
- **Stored phrases:** `Valid` → use. `NonCanonicalWhitespace` → use as stored (derivation unchanged, §4.0 step 3) and warn (§4.0 step 5). `BadChecksum` → §4.2 and §4.3. `Invalid` → today's behaviour for that path.

**One word-count policy.** `phrase_status` is the only phrase check. It accepts the five BIP-39 lengths, the same set the strict core derivation (`bip39::Mnemonic::parse`) already accepts. Callers do **not** add their own word-count check: the 12-or-24 checks in MCP's `isBip39Mnemonic`, `isValidBip39Mnemonic` and `detectServerMode`, the plugin's `isBip39Mnemonic` (`vault-crypto.ts:69-72`) and the default pairing validators all go. The deprecated lenient core function keeps its own 12-or-24 check, because it only serves existing installs (§4.3). Generators keep producing 12 words. The pair pages' 12-word input grids (`pair_page.py:637,672-677`, `pair-page.ts:435-450`) stay as a UI limit; a user with a longer valid phrase uses another setup path.

Bindings:
- WASM `phraseStatus(phrase) -> "valid" | "non_canonical_whitespace" | "bad_checksum" | "invalid"`; `canonicalPhrase(phrase) -> string`.
- PyO3 `phrase_status(phrase) -> str` (same strings); `canonical_phrase(phrase) -> str`.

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
| MCP, managed | Classify in **`resolveManagedCredential`** (`credentials.ts:113-152`), for both sources: the `TOTALRECLAW_RECOVERY_PHRASE` branch (today unchecked) and the `credentials.json` mnemonic branch (today `isValidBip39Mnemonic`). Call `phraseStatus` on the candidate. `valid`: return it. `non_canonical_whitespace`: return it **as stored** (trimmed, not canonicalized; §4.0 step 3) and record a warning for `totalreclaw_status`. `bad_checksum`: throw `UnsupportedCredentialsError('bad_checksum', <error text below>, source)`. `invalid`: same as today for that source. Add `'bad_checksum'` to `UnsupportedCredentialsError['reason']` (`credentials.ts:58`) and to `UnusableCredentials['reason']` (`dispatch.ts:174`). Delete `isValidBip39Mnemonic`. |
| MCP, managed: **credential source** | Add `source: 'env' \| 'file'` to `UnsupportedCredentialsError` and to `UnusableCredentials`. Today this error can only come from `credentials.json`, and `tryReload` (`credential-activation.ts:237-251`) clears the unusable reason whenever the file is absent. A bad env-var phrase with no file would therefore lose its `bad_checksum` reason on the first tool call (`dispatch.ts:257-268`) and turn into a plain `not_configured` that says "call totalreclaw_pair". Rules: (1) `tryReload` never clears an unusable reason whose `source` is `'env'`; (2) `handlePair` (`tools/pair.ts:772`) checks `getUnusableCredentials()` **first**, before the existing-file guard: if `reason === 'bad_checksum'` and `source === 'env'`, it refuses with "TOTALRECLAW_RECOVERY_PHRASE is set to a phrase TotalReclaw cannot use, and it takes precedence over any pairing. Remove that variable from the MCP server's configuration and restart it, then pair." and opens no session. Otherwise pairing would write a `credentials.json` that the env var keeps shadowing. |
| MCP, managed | `notConfiguredResponse` (`dispatch.ts:186-196`) tells the agent "Do not call totalreclaw_pair (it would refuse)". For `reason === 'bad_checksum'` it must instead say: the user can pair a valid phrase; call `totalreclaw_pair` with `replace=true` only if the user asks, and the pair page makes the user confirm. `handlePair` already allows this (`tools/pair.ts:784-808`). For `source === 'env'` the message says to remove `TOTALRECLAW_RECOVERY_PHRASE` and restart, and not to pair until then (see the credential-source row). |
| MCP, managed | `deriveKeys` and `deriveLshSeed` (`subgraph/crypto.ts:93-155`): **delete the Argon2id branch** and `isBip39Mnemonic`. The managed path is the only importer (`index.ts:53-54,548-551`); the self-hosted path uses `@totalreclaw/client`. `deriveKeys` throws on `bad_checksum` and `invalid`; it accepts `valid` and `non_canonical_whitespace` (derivation unchanged, §4.0). `detectServerMode` uses `phraseStatus` the same way. `initSubgraphState` therefore throws **before** `/v1/register` and before any write. |
| MCP, self-hosted | **No change** to `resolveMnemonic` (`index.ts:246-262`). Self-hosted mode accepts arbitrary passwords by design. Its own key problem is [#943](https://github.com/graphprotocol/totalreclaw/issues/943) (#927 §7). |
| Plugin | `deriveKeys` (`vault-crypto.ts:91-110`): strict only for new setups. `isBip39Mnemonic` (`:69-72`): check the checksum, not only the word count. The lenient call moves to the legacy path (§4.3). |
| All pairing modules | Replace **all five** default validators (§3.1 table) with `phrase_status(canonical_phrase(p)) == Valid` through the core bindings, and hand the canonical form to the completion handler: `remote_client.py:418-422`, `http_server.py:106-110`, `mcp/src/pair-remote-client.ts:190-194`, `skill/plugin/pairing/pair-remote-client.ts:132-136`, `skill/plugin/pairing/pair-http.ts:221`. The two Python ones are live in production today. A failed check nacks `invalid_mnemonic` (relay) or returns the local page's existing invalid-phrase error, with the error text below. |
| Hermes, MCP, app | The §4.0 step 4 moves: Python `eth_account` EOA → core `derive_eoa`; MCP viem `mnemonicToAccount` → core `deriveEoa`; the app canonicalizes before `@scure/bip39`. Add regression tests that pin the strict behaviour. |
| ZeroClaw | No change beyond the §4.0 step 5 warning. |
| v3 pairing ([#922](922-pair-seal-v3.md)) | The gateway's phrase check after open uses `phrase_status(canonical_phrase(p)) == Valid`. |

**Error text** (one string, used everywhere):

> This recovery phrase is not a valid BIP-39 phrase: its checksum is wrong. It may contain a typo, or it may have been made up rather than generated. TotalReclaw cannot use it. Check the words against your written copy, or create a new phrase with your app's setup or pairing step.

Never echo the phrase or any word of it. Each client may add one line naming its own step: `totalreclaw setup` (Hermes), `totalreclaw_pair` (MCP; `totalreclaw_setup` was removed, `dispatch.ts:163-171`), `openclaw totalreclaw onboard` or the pair flow (plugin).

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
| 15 words, valid | a BIP-39 15-word test vector | `valid` |
| extra whitespace | valid 12 with a tab and a double space | `non_canonical_whitespace`; `canonical_phrase` of it equals the single-space phrase |
| leading and trailing whitespace only | valid 12 with a leading space and a trailing newline | `valid` (trim only, so derivation is unaffected) |
| bad checksum, extra whitespace | `abandon` ×12 with a double space | `bad_checksum` (the checksum is checked on the canonical form) |
| 15 words, bad checksum | the 15-word test vector with its last word changed to another wordlist word that breaks the checksum | `bad_checksum` |
| upper case | valid 12 in upper case | pin what core returns today (expected `invalid`; clients lower-case before calling, e.g. `remote_client.py:609-611`) |

Only public BIP-39 test vectors. Never a real phrase.

**Derivation parity vector (#944).** A second fixture, `tests/parity/fixtures/phrase-canonical-v1.json`, with two parts:

1. **Canonical input derives the same everywhere.** The phrase `abandon` ×11 + `about` with single spaces. Expected seed, `auth_key`, `encryption_key`, `dedup_key`, LSH seed and EOA come from the independent `mnemonic` package and `eth_account`, not from core. Core (native, WASM, PyO3), the Python and MCP EOA paths after §4.0 step 4, the plugin, and the vault app's `@scure/bip39` path must all match. Also: `canonical_phrase` applied to the double-space-and-tab form, then derived, gives the same values.
2. **A stored phrase derives exactly as before.** The same words with a double space after word 3 and a tab after word 7. Expected values are core's output **before** this change (generated once from the core release before #926 and committed). Core and every adapter that derives a stored phrase must still produce them after the change. This proves no existing vault moves.

## 6. Tests

| Level | What |
|---|---|
| Core unit | Every fixture case. The lenient function still matches the strict one for valid phrases (`crypto.rs:434-442` keeps passing). Both parts of the §5 derivation parity vector. `canonical_phrase` cases: tabs, newlines, double spaces, a no-break space (U+00A0, which NFKD maps to a space), leading and trailing whitespace. |
| WASM / PyO3 parity | Every fixture case through `phraseStatus` / `phrase_status`. |
| MCP unit | **First, a failing test for §3.2 (#942):** with a `bad_checksum` phrase, start twice and show that `deriveKeys` returns different encryption keys. Then the fix: `resolveManagedCredential` throws `UnsupportedCredentialsError('bad_checksum')` for the env var and for `credentials.json`; the server starts unconfigured with that reason; for `source: 'file'`, `notConfiguredResponse` does not forbid `totalreclaw_pair`, and `totalreclaw_pair` with `replace=true` opens a session; for `source: 'env'` with no `credentials.json`, the `bad_checksum` reason survives `tryReload` across several tool calls, and `totalreclaw_pair` refuses with the unset-the-variable message and opens no session; a `non_canonical_whitespace` phrase starts the server, derives the §5 part 2 values and `totalreclaw_status` carries the warning; no call to `/v1/register` or `/v1/bundler` (mock `fetch`); `subgraph/crypto.ts` has no Argon2id code (a grep test). Self-hosted: `resolveMnemonic` still accepts a non-BIP-39 password (regression test). |
| Python unit | `remote_client` and `http_server` with no validator argument refuse a `bad_checksum` phrase with `invalid_mnemonic`. The restore and pairing paths store the canonical form. `client.py` and `cli.py` derive the EOA through core and match the §5 vector (both parts). `totalreclaw doctor` warns on a `non_canonical_whitespace` stored phrase and does not change the file. |
| Plugin unit | New setup with `bad_checksum` is refused (onboarding, both pair default validators, `deriveKeys`). Self-hosted state with `bad_checksum` → legacy-weak-phrase mode: recall and export work; remember and auto-extract return the migration message; the escape hatch lifts the block. |
| Hermes, ZeroClaw, app | Regression: `bad_checksum` is refused. |
| Staging E2E | MCP with a `bad_checksum` phrase against staging: starts unconfigured, makes no `/v1/register` call and no UserOp, and every tool returns the error text. MCP with a valid phrase: unchanged remember → recall. Plugin self-hosted legacy mode: run against a local `server/` instance (staging has no self-hosted server). |

## 7. Rollout

1. Core minor: `canonical_phrase`, `phrase_status` (with `non_canonical_whitespace`) and the deprecation. No change to any derivation function.
2. MCP release: refusal and the §3.2 fix. Changelog: "A recovery phrase with a wrong BIP-39 checksum is now refused. Such phrases used to produce keys that changed on every restart."
3. Plugin release, if the plugin is released before launch: refusal and legacy-weak-phrase mode. Otherwise record a known gap until it un-parks.
4. Every client's next release: canonicalize at its input boundaries (§4.0 step 2), move the Python and MCP EOA derivation onto core (step 4), and print the `non_canonical_whitespace` warning (step 5). The §5 parity vector gates each one.
5. Docs: `docs/guides/beta-tester-guide.md` and the setup guides say the phrase must be generated, never invented.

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
