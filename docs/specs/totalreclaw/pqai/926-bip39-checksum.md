# #926 — Refuse recovery phrases that fail the BIP-39 checksum

Issue: [#926](https://github.com/graphprotocol/totalreclaw/issues/926). Status: implementation spec, draft 2026-12-18.
Decision (maintainer, 2026-12-15): refuse such phrases for new setups, with a migration path for existing vaults made from one.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P3, P4, §6.1).

## 1. Goal

1. No client creates a vault, registers an account or writes a fact from a phrase that fails the BIP-39 checksum.
2. A client that finds such a phrase on an existing install says so plainly and offers a way out.
3. Fix the MCP managed-mode branch that turns such a phrase into random keys (§3.2, [#942](https://github.com/graphprotocol/totalreclaw/issues/942)).
4. Store only canonical phrases from now on. Canonical input derives the same in every client; a phrase that is already stored keeps deriving exactly as it does today in each client, so no existing vault moves (§4.0, [#944](https://github.com/graphprotocol/totalreclaw/issues/944)).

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

Result: facts are written to a stable on-chain owner under an encryption key that changes on every start. They cannot be read after a restart.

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

**The bug.** `mnemonic_to_seed` (`crypto.rs:61-69`) and `mnemonic_to_seed_lenient` (`:76-101`) only trim the phrase. `bip39::Mnemonic::parse` (bip39 2.2.2) normalizes to NFKD and splits on any Unicode whitespace, so a double space, a tab or a no-break space (U+00A0) parses. But `pbkdf2_seed` (`:104-109`) then hashes the trimmed string **as is**, without NFKD. The libraries some clients use instead do something else again. Both apply NFKD and split on `" "` only, but they check different things:
- `eth_account` 0.14.0 `Account.from_mnemonic` checks every piece against the word list and the checksum, so it refuses any double space, tab or newline between words.
- `@scure/bip39` `mnemonicToSeedSync` (behind viem `mnemonicToAccount`) checks only that there are 12, 15, 18, 21 or 24 pieces; no word list, no checksum. A double space alone (13 pieces) or a tab alone (11) fails, but a double space plus a tab (12 pieces) is hashed. `@scure/bip39` `validateMnemonic` checks the word list and checksum too.

So today there are **two derivation transforms** for a stored phrase:

- **T-core:** trim, then PBKDF2 over the raw text. Used by core everywhere: vault keys and LSH seed in every client, and the EOA in the plugin, ZeroClaw, NanoClaw's auth key and the derived bundle.
- **T-nfkd:** NFKD, then PBKDF2. Used by the EOA in Hermes (`eth_account`) and MCP (viem), by `@totalreclaw/client` (`@scure/bip39`), and by every key the vault app derives (`@scure/bip39`).

For a canonical phrase (lower-case ASCII words, single spaces) the two are equal. They differ for a phrase that parses but is not canonical. One such class works today: words separated by U+00A0 or another whitespace that NFKD maps to a space. T-core and T-nfkd then give different seeds, so in Hermes and MCP the vault keys and the EOA come from different seeds, and the plugin computes a different Smart Account from the same phrase.

**The rule: canonicalize what comes in; never change how a stored phrase derives.**

1. **Core adds one function** and uses it in `phrase_status`:
   ```
   canonical_phrase(input) = NFKD(input).split(char::is_whitespace).filter(non-empty).join(" ")
   ```
   - NFKD is what BIP-39 specifies. Core already depends on `unicode-normalization` 0.1.
   - "Whitespace" is exactly Rust's `char::is_whitespace` (the Unicode `White_Space` property). After NFKD most of these are already U+0020; the split handles the rest (tab, newline, U+0085, U+2028, U+2029).
   - No case folding and no removal of zero-width characters. Adapters do both before calling it, in the entry order of step 2: zero-width characters where they strip them today (`hermes/cli.py:143-147`, `onboarding-cli.ts:336-337`), and lower case, which every input boundary applies after its NFKD.
   - Bindings: WASM `canonicalPhrase(s) -> string`, PyO3 `canonical_phrase(s) -> str`.
2. **Every input boundary canonicalizes before it checks or stores.** An input boundary is a place where a person types, pastes, receives or generates a phrase: CLI setup and restore, onboarding, both pair pages, the relay and local pairing completions, and the vault app's phrase entry. They all use one **entry order**: (strip zero-width, where the adapter does today) → replace U+FEFF with a space → NFKD → lower-case → collapse the whitespace → `phrase_status == Valid` → store or use the result. `canonical_phrase` does the collapse, so in code it is `canonical_phrase(NFKD(text.replace("\uFEFF", " ")).lower())`. NFKD comes before lower-casing: the other order refuses styled capital letters such as U+1D400. U+FEFF is whitespace at entry because JavaScript `trim()` and `\s` treat it so today, and a phrase read from a file can start with it. Where an adapter strips zero-width characters first, U+FEFF is already gone by then, as today. The entry order is only for a phrase that is being entered, never for a stored phrase. Core's `canonical_phrase` stays as §4.0 step 1 defines it. Every phrase stored from now on is therefore canonical. The env var `TOTALRECLAW_RECOVERY_PHRASE` and an existing `credentials.json` are **stored phrases**, not input boundaries: the operator wrote them, and a client reads them on every start.
3. **Every stored-phrase derivation site keeps its transform. No call site changes.** Core's derivation functions are unchanged (T-core). The T-nfkd sites stay on their libraries (`eth_account`, viem, `@scure/bip39`), so no EOA, Smart Account, keychain entry or bundle moves. In particular, do **not** move the Hermes or MCP EOA onto core `derive_eoa`: for a stored U+00A0 phrase that would change the EOA, and so the Smart Account, of a vault that works today. MCP's two viem sites (`smart-account-address.ts:20` and `subgraph/store.ts:88`) must stay on the same transform, or the client registers one Smart Account and signs for another. §4.5 lists every site and its transform.
4. **Why this is enough for parity.** Canonical input reaches every site in canonical form, and on canonical text T-core equals T-nfkd. The §5 vector proves both halves: canonical input derives the same everywhere, and each stored-phrase site derives exactly what it derives today.
5. **Report, do not fix.** `phrase_status` returns `NonCanonicalWhitespace` for a phrase whose canonical form is valid but whose trimmed text is not canonical (§4.1). The code name says whitespace, but NFKD also folds compatibility characters such as full-width letters, so those give it too. Where it is shown:
   - `totalreclaw doctor` (Hermes, `cli.py` Check 2; see §4.5), the plugin status, and MCP `totalreclaw_status` print a warning;
   - ZeroClaw logs it once at start.
   The warning text is fixed and contains nothing from the phrase. It must be true for unusual spacing and for look-alike characters: "Your recovery phrase is not stored in its standard form: it has extra or unusual spacing, or look-alike characters. It still opens your vault. Keep an exact copy of this text, and do not replace it with a retyped version." It gives no migration advice, because many users cannot import: the managed MCP server refuses export and import, managed import is Pro-only, and a user who replaces the stored text without an import lands in an empty vault. The user decides; nothing is rewritten automatically.
   - MCP: `resolveManagedCredential` returns `{ kind: 'mnemonic', mnemonic, phraseWarning?: 'non_canonical_whitespace' }`. Pass it through: `initFromMnemonic(mnemonic, phraseWarning?)` (declared `credential-activation.ts:44`, called `:168`, wired `index.ts:2352`) → `initSubgraphState` (`index.ts:547`, its only caller) stores `phraseWarnings: string[]` on `SubgraphState` (`index.ts:613-630`) → `statusHandler` passes `phraseWarnings: subgraphState?.phraseWarnings` in the `ToolContext` it builds for `handleStatus` (`index.ts:2233`, today `{ serverUrl, authKeyHex }`). Add `phraseWarnings?: string[]` to `ToolContext` (`mcp/src/tools/types.ts:17-34`). `handleStatus` (`mcp/src/tools/status.ts`) adds `warnings: string[]` to its JSON **only when it is non-empty** (no field otherwise, so today's output is unchanged), and appends the warning text to the formatted output. The field carries only the fixed code, never anything derived from the words. It is one bit about formatting. It is still derived from the phrase, which `credentialStatus` must never be (`types.ts:27-30`, #670), so it lives in its own field, and the phrase-safety review signs it off (§9).
6. **Hermes auto-migration guard.** `hermes/auto_migrate.py` derives the bundle with core (T-core: signing key and EOA) but takes the Smart Account from `creds["scope_address"]`, which came from `eth_account` (T-nfkd) (`auto_migrate.py:247-263,576-578`). For a stored U+00A0 phrase the bundle's signing key would not own its Smart Account. The existing guard at `:594-600` (Smart Account equals EOA) does not catch this. Add one check before step 4: migrate only when `phrase_status(mnemonic) == "valid"`; otherwise log a fixed message and stay on the phrase path. This changes nothing for a canonical phrase.

**Who can have a stored non-canonical phrase today** (checked on `f6fe3594`; `eth_account` 0.14.0 and `@scure/bip39` behaviour checked by running them):
- **Double space, tab, newline between words.** Hermes: `eth_account` refuses it, so `TotalReclaw.__init__` fails at `client.py:612`; no working vault. MCP managed: `@scure/bip39` `validateMnemonic` in `isBip39Mnemonic` refuses it, so it takes the random-salt branch (§3.2); no readable vault. Plugin and ZeroClaw: works (core, T-core). Vault app: refused.
- **A leading U+0085.** Plugin and ZeroClaw show the warning. Hermes: works, because every path to `eth_account` calls `strip()` first and `strip()` removes U+0085 (`client.py` `_get_eoa_account`, `credentials_wrap.py` `account_for_mnemonic`, `cli.py` doctor). MCP managed: JavaScript `trim()` keeps it, so the first word is not in the word list and the server stays unconfigured. Plugin and ZeroClaw: work (core).
- **U+00A0 or other NFKD-to-space whitespace between words.** Works in every client today, with T-core keys everywhere and a T-nfkd EOA in Hermes and MCP. Under step 3 all of these keep working exactly as they do.
- **Where it can come from.** A hand-set `TOTALRECLAW_RECOVERY_PHRASE`, a hand-edited `credentials.json`, or MCP `npx … setup` (`cli/setup.ts:222-228`), which checks the typed phrase with `@scure/bip39` (NFKD, so a U+00A0 passes) and saves the typed text as is (`:298`). Python also saves the env value verbatim on first configure (`agent/state.py:351-361` → `configure()`, `:472-560`). Every other interactive input path already collapses whitespace (the pairing completions, Hermes restore, plugin onboarding).

### 4.1 Core: phrase status

Add to `crypto.rs`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PhraseStatus {
    Valid,                  // 12, 15, 18, 21 or 24 English words; checksum correct; canonical apart from ordinary whitespace at the ends
    NonCanonicalWhitespace, // trimmed text != canonical_phrase(text) (spacing, U+0085 at an end, or NFKD compatibility characters); the canonical form is Valid
    BadChecksum,            // canonical form: 12, 15, 18, 21 or 24 English words; checksum wrong
    Invalid,                // anything else
}

/// Classify a phrase. Checks run on canonical_phrase(phrase) (§4.0); then,
/// if that is Valid, NonCanonicalWhitespace is returned when the trimmed
/// input differs from it. "Trimmed" here is Unicode White_Space except U+0085:
/// JavaScript trim() keeps U+0085, so it is not safe at an end. No case folding.
pub fn phrase_status(phrase: &str) -> PhraseStatus;
pub fn canonical_phrase(phrase: &str) -> String;
```

How callers treat each value:
- **Input boundaries** call `canonical_phrase` first, so they only ever see `Valid`, `BadChecksum` or `Invalid`.
- **`Valid` allows ordinary whitespace at the ends.** A client trims before it hands a stored phrase to a library that does not trim: untrimmed text can derive another vault. On `c577df7b` every library call gets trimmed text (MCP `resolveManagedCredential`, `@totalreclaw/client` `seed.ts`, Hermes `strip()`, the vault app). A call site that passes untrimmed text is that adapter's job to fix.
- **Classify the string you derive from.** A client calls `phrase_status` on exactly the string it passes to core and to its library, after its own trim, never on the raw stored value. The trims differ from core's: JavaScript `trim()` removes U+FEFF, which core does not treat as whitespace. So an MCP phrase with a leading U+FEFF works today, and `phraseStatus` on the untrimmed text would say `invalid` and break it. The MCP server must call `phraseStatus` on the result of its own `trim()`, the string it gives to `deriveKeys` and to viem. Hermes classifies `mnemonic.strip()`, so a phrase with a leading U+0085 is `valid` there.
- **Stored phrases:** `Valid` → use. `NonCanonicalWhitespace` → use as stored (derivation unchanged, §4.0 step 3) and warn (§4.0 step 5). `BadChecksum` → §4.2 and §4.3. `Invalid` → today's behaviour for that path.
- **The T-nfkd clients need one extra check.** Hermes and MCP derive the vault keys with T-core but the EOA with T-nfkd. The library can read the words only when the text it is given, after NFKD, is already canonical. (The two can still derive different seeds then, as for a U+00A0 between words: that is today's behaviour and it stays.) So both clients check, for **every** stored phrase whose `phrase_status` is `Valid` or `NonCanonicalWhitespace`, that `NFKD(s) == canonical_phrase(s)`, where `s` is exactly the string they pass to the library (after their own trim: JavaScript `trim()` keeps U+0085, Python `strip()` removes it, Rust `trim()` removes it). If the check fails, the client refuses the phrase:
  - MCP: `resolveManagedCredential` throws `UnsupportedCredentialsError('non_canonical_whitespace', NON_CANONICAL_MESSAGE, source)`, handled like `bad_checksum` in §4.2, including the credential-source rule.
  - Hermes: where `eth_account` refuses the stripped string, `TotalReclaw.__init__` already fails and `doctor` fails Check 2; both give the same fixed message, not `eth_account`'s error.
  - Hermes with a refused stored phrase (`bad_checksum`, or this check) loads unconfigured: every tool gives the fixed message, `totalreclaw_pair` offers a pairing only with `replace=true` (the old file is kept as in the replace flow), and such a start never pairs by itself, makes a new phrase or writes over the file.
  - While `TOTALRECLAW_RECOVERY_PHRASE` holds the refused phrase, `totalreclaw_pair` and setup refuse, with the MCP server's text.
  - `totalreclaw_status` shows the same warning as `doctor` for a working phrase that is not in standard form.
  - Any stored phrase that the client cannot use (also an unknown word, upper case or a wrong word count), and a damaged key bundle, loads unconfigured in the same way. An unknown credentials `version` still stops the start.
  - Entering a stored phrase again (pairing, `hermes setup`) keeps the stored text when its standard form equals the entered phrase.
  - Pairing decides by the credentials file: with any stored phrase, key bundle or keychain marker it needs `replace=true`, loaded or not, and pairing and `hermes setup` keep a copy before they write over the file.
  - `NON_CANONICAL_MESSAGE` (one string, both clients): "Your recovery phrase is stored with extra spaces, tabs or line breaks between the words, and this app cannot read it in that form. Keep an exact copy of the old text first. Write it with single spaces between the words, or pair again."
  This fails only where the client cannot work today either: Hermes (`eth_account` refuses), MCP (`isBip39Mnemonic` uses `validateMnemonic`, which refuses, so these phrases take the random-salt branch, §3.2; with a leading U+0085 the server stays unconfigured). The check depends on each client's own trim. Example: a phrase with a leading U+0085. MCP's JavaScript `trim()` keeps it, so viem would hash a different text than core: `phraseStatus` returns `non_canonical_whitespace` for MCP's string and the check refuses it. Hermes' `strip()` removes it, so the check passes and **Hermes must not refuse it**: it works today. The plugin and ZeroClaw derive everything with T-core and only warn.

**One word-count policy.** `phrase_status` is the only check of words, word count and checksum. It accepts the five BIP-39 lengths, the same set the strict core derivation (`bip39::Mnemonic::parse`) already accepts. Callers do **not** add their own word-count check. §4.5 lists every word-count check in the repository and says which go (on stored or entered phrases) and which stay (on generator output, and in UI input grids). The deprecated lenient core function keeps its own 12-or-24 check, because it only serves existing installs (§4.3). Generators keep producing 12 words. The pair pages' 12-word input grids (`pair_page.py:637,672-677`, `pair-page.ts:435-450`) stay as a UI limit; a user with a longer valid phrase uses another setup path.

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
| MCP, managed | Classify in **`resolveManagedCredential`** (`credentials.ts:113-152`), for both sources: the `TOTALRECLAW_RECOVERY_PHRASE` branch (today unchecked) and the `credentials.json` mnemonic branch (today `isValidBip39Mnemonic`). Call `phraseStatus` on the candidate. `valid`: return it. `non_canonical_whitespace`: return it **as stored** (trimmed, not canonicalized; §4.0 step 3) with `phraseWarning: 'non_canonical_whitespace'` (§4.0 step 5), unless viem cannot derive it (§4.1, last bullet), in which case throw `UnsupportedCredentialsError('non_canonical_whitespace', NON_CANONICAL_MESSAGE, source)` (§4.1). `bad_checksum`: throw `UnsupportedCredentialsError('bad_checksum', <error text below>, source)`. `invalid`: same as today for that source. Then the §4.1 T-nfkd check, for `valid` too. Add `'bad_checksum'` and `'non_canonical_whitespace'` to `UnsupportedCredentialsError['reason']` (`credentials.ts:58`) and to `UnusableCredentials['reason']` (`dispatch.ts:174`). Delete `isValidBip39Mnemonic`. |
| MCP, managed: **credential source** | Add `source: 'env' \| 'file'` to `UnsupportedCredentialsError` and to `UnusableCredentials`. Today this error can only come from `credentials.json`, and `tryReload` (`credential-activation.ts:237-251`) clears the unusable reason whenever the file is absent. A bad env-var phrase with no file would therefore lose its `bad_checksum` reason on the first tool call (`dispatch.ts:257-268`) and turn into a plain `not_configured` that says "call totalreclaw_pair". Rules: (1) `tryReload` never clears an unusable reason whose `source` is `'env'`; (2) `handlePair` (`tools/pair.ts:772`) checks `getUnusableCredentials()` **first**, before the existing-file guard: if `reason` is `'bad_checksum'` or `'non_canonical_whitespace'` and `source === 'env'`, it refuses with "TOTALRECLAW_RECOVERY_PHRASE is set to a phrase TotalReclaw cannot use, and it takes precedence over any pairing. Remove that variable from the MCP server's configuration and restart it, then pair." and opens no session. Otherwise pairing would write a `credentials.json` that the env var keeps shadowing. |
| MCP, managed | `notConfiguredResponse` (`dispatch.ts:186-196`) tells the agent "Do not call totalreclaw_pair (it would refuse)". For `reason` `'bad_checksum'` or `'non_canonical_whitespace'` it must instead say: the user can pair a valid phrase; call `totalreclaw_pair` with `replace=true` only if the user asks, and the pair page makes the user confirm. `handlePair` already allows this (`tools/pair.ts:784-808`). For `source === 'env'` the message says to remove `TOTALRECLAW_RECOVERY_PHRASE` and restart, and not to pair until then (see the credential-source row). |
| MCP, managed | `deriveKeys` and `deriveLshSeed` (`subgraph/crypto.ts:93-155`): **delete the Argon2id branch** and `isBip39Mnemonic`. The managed path is the only importer (`index.ts:53-54,548-551`); the self-hosted path uses `@totalreclaw/client`. `deriveKeys` throws on `bad_checksum` and `invalid`; it accepts `valid` and `non_canonical_whitespace` (derivation unchanged, §4.0). `detectServerMode` uses `phraseStatus` the same way. `initSubgraphState` therefore throws **before** `/v1/register` and before any write. |
| MCP, self-hosted | **No change** to `resolveMnemonic` (`index.ts:246-262`). Self-hosted mode accepts arbitrary passwords by design. Its own key problem is [#943](https://github.com/graphprotocol/totalreclaw/issues/943) (#927 §7). |
| Plugin | `deriveKeys` (`vault-crypto.ts:91-110`): strict only for new setups. `isBip39Mnemonic` (`:69-72`): check the checksum, not only the word count. The lenient call moves to the legacy path (§4.3). |
| All pairing modules | Replace **all five** default validators (§3.1 table) with `phrase_status(entry(p)) == Valid` through the core bindings, where `entry` is the entry order (§4.0 step 2), and hand the canonical form to the completion handler: `remote_client.py:418-422`, `http_server.py:106-110`, `mcp/src/pair-remote-client.ts:190-194`, `skill/plugin/pairing/pair-remote-client.ts:132-136`, `skill/plugin/pairing/pair-http.ts:221`. The two Python ones are live in production today. A failed check nacks `invalid_mnemonic` (relay) or returns the local page's existing invalid-phrase error, with the error text below. |
| Hermes, MCP, app, NanoClaw, `@totalreclaw/client` | Input boundaries and checks only, as listed in §4.5. No derivation call changes (§4.0 step 3). Add regression tests that pin the strict behaviour. |
| ZeroClaw | No change beyond the §4.0 step 5 warning. |
| v3 pairing ([#922](922-pair-seal-v3.md)) | The gateway's phrase check after open uses the entry order (§4.0 step 2), then `phrase_status == Valid`. |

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

   Steps 1 and 2 ship only when the importer of step 3.4 exists, because both show that message. Until then such an install behaves as it does today.
2. `openclaw totalreclaw status` and the plugin's doctor output show:
   > Your vault was created from a recovery phrase that fails the BIP-39 checksum. Anyone who learns your account address could try to guess such a phrase. Move your memories to a new phrase: export them (`openclaw totalreclaw export`), run setup with a new generated phrase, then import the export (`openclaw totalreclaw import`).

   `openclaw totalreclaw import` cannot read the export today (step 3.4).
3. **Migration recipe** (documented, no new tool):
   1. Export with the old phrase. **`tr export` does not work self-hosted today**, with any phrase: `cmdExport` (`skill/plugin/cli/tr-cli.ts:540-557`) calls `buildContext`, which always derives the Smart Account (`:265`, strict `deriveEoa`) and the LSH seed (`:279`, strict), and `exportAllFacts` (`cli/tr-cli-export-helper.ts:44-54`) reads the relay's `/v1/subgraph`. Required change, so the recipe works:
      - `buildContext` takes the mode from `CONFIG.selfHosted` (`isSubgraphMode`, `subgraph/subgraph-store.ts:1061-1063`). Self-hosted: no Smart Account and no LSH seed (export needs neither), and keys from `deriveKeys`, which takes the lenient path in legacy-weak-phrase mode (§4.3 step 1).
      - Self-hosted export pages the server's `/v1/export` through the existing `apiClient.exportFacts(authKeyHex, limit, cursor)` (`billing/api-client.ts:297-312`) until `has_more` is false, decrypts each fact with the encryption key, and writes the same JSON or Markdown as managed export. Put the loop in `tr-cli-export-helper.ts`, not in `tr-cli.ts`, for the reason given at `tr-cli.ts:551-554` (the OpenClaw scanner's outbound-HTTP rule).
      - Test: a self-hosted `server/` instance, a vault created with a `bad_checksum` phrase by the pre-#926 plugin, `tr export` → file with every fact; then the import in step 4 restores them under the new phrase.
   2. Move the old `credentials.json` aside.
   3. Run setup, which generates a valid phrase.
   4. Import the export. **This step needs an importer first.** `openclaw totalreclaw import` cannot read this file: its sources are mem0, mcp-memory, chatgpt, claude and gemini. The MCP server's self-hosted `totalreclaw_import` parses a JSON list of objects with a `text` field, which is this file's shape, but nobody has tested it for this recipe. Until an importer is built or that path is proven, keep the old phrase and the old `credentials.json`. Self-hosted imports are not Pro-gated (CLAUDE.md, #911).
   A dedicated tool is not worth it for the expected population. Revisit if users report it.
4. **MCP managed** (§3.2): no legacy mode. The facts cannot be read after a restart. The error says so plainly and asks the user to keep the old phrase:
   > Memories written with this phrase in this MCP server cannot be read after a restart. Create a new phrase. Keep a copy of the old one. If another TotalReclaw app uses the same credentials file, keep that file.

**Escape hatch:** `TOTALRECLAW_ALLOW_LEGACY_WEAK_PHRASE=1` lifts the write block in legacy-weak-phrase mode for one release. It never allows a new setup. Log a warning on every start while it is set. Remove it in the release after.

### 4.5 Every phrase call site

This table is the implementation checklist. It comes from one search of the whole repository at `f6fe3594`, outside `node_modules`, `dist`, `pkg`, `target` and `docs`:

```
git grep -nE 'mnemonicToAccount|mnemonicToSeed|validateMnemonic|from_mnemonic|Mnemonic::parse|Mnemonic::from|derive_eoa|deriveEoa|deriveKeysFromMnemonic|derive_keys_from_mnemonic|mnemonic_to_seed|NFKC|NFKD|_MNEMONIC_WORD_COUNT|=== 12|== 12|12 \|\| |!== 12|!= 12|\(12, 24\)|\{12, ?24\}|is_mnemonic_valid|isBip39Mnemonic|isValidBip39Mnemonic|_validate_mnemonic|create_with_mnemonic|generateMnemonic|deriveLshSeed|derive_lsh_seed|isMnemonicValid|validate_mnemonic|phrase_validator|phraseValidator|to_seed|HDKey.fromMasterSeed|mnemonicToEntropy|entropyToMnemonic|account_for_mnemonic|seed_from_mnemonic|deriveSessionKeys|_get_eoa_account'
```

It matched 81 non-test files. 117 test files also match; they are not listed here, and §6 says which tests change. Matches that are not about a recovery phrase are left out: text normalization for PII and pin matching (`mcp/src/pii.ts:142`, `python/src/totalreclaw/pii.py:141`, `skill/plugin/memory/pin-confirm.ts:32`, `python/src/totalreclaw/agent/lifecycle.py:1824-1827`), the forget guard's tokenizer (`python/src/totalreclaw/forget_guard.py`, `rust/totalreclaw-core/src/forget_guard.rs`), number comparisons (`subgraph/src/mapping.ts:68`, `subgraph/src/protobuf.ts:109`, `python/src/totalreclaw/agent/write_quota.py:37`, `rust/totalreclaw-core/src/embedding_codec.rs:274,299`, the nonce length at `skill/plugin/pairing/pair-http.ts:671`), the pairing `deriveSessionKeys` HKDF helpers (`mcp/src/pair-crypto.ts:171-196`, `skill/plugin/crypto/vault-crypto.ts:531-560`, `skill/plugin/pairing/pair-crypto.ts:35`; removed by #923), and comments.

Roles:
- **IB**: input boundary (§4.0 step 2). Canonicalize, then check, then use.
- **SD (T-core / T-nfkd)**: derivation from a stored phrase, with its transform (§4.0). No change to the call.
- **V**: a check only; it derives nothing.
- **G**: generates a new phrase. The output is canonical already.

| # | Site | Role | Today | Change |
|---|---|---|---|---|
| **Core** | | | | |
| 1 | `rust/totalreclaw-core/src/crypto.rs:61-69` `mnemonic_to_seed` | SD (T-core) | strict parse, PBKDF2 over trimmed text | none |
| 2 | `crypto.rs:76-101` `mnemonic_to_seed_lenient` (12-or-24 check `:81`) | SD (T-core) | word list only, no checksum | none; `#[deprecated]` on the public wrapper (§4.1) |
| 3 | `crypto.rs:114,123,147,154` `derive_keys_from_mnemonic`, `_lenient`, `mnemonic_to_seed_bytes`, `derive_lsh_seed` | SD (T-core) | | none |
| 4 | `rust/totalreclaw-core/src/wallet.rs:57-100` `derive_eoa`, `derive_eoa_address` | SD (T-core) | lower-case address | none |
| 5 | `rust/totalreclaw-core/src/bundle.rs:310-323` `derive_bundle_from_mnemonic` | SD (T-core) | | none |
| 6 | `rust/totalreclaw-core/src/pii.rs:345` `Mnemonic::parse` | V (PII filter detects a phrase in text) | | none |
| 7 | WASM bindings `wasm/bind_crypto.rs:18,27,37`, `wasm/bind_wallet.rs:18,27`, `wasm/bind_bundle.rs:38`; PyO3 `python/bind_crypto.rs:17,27,47`, `python/bind_wallet.rs:18,28`, `python/bind_bundle.rs:30`, registered at `python.rs:94-101,176-177` | SD (pass-through) | | none; add `canonicalPhrase` / `canonical_phrase` and `phraseStatus` / `phrase_status` (§4.0, §4.1) |
| **Python / Hermes** | | | | |
| 8 | `python/src/totalreclaw/crypto.py:34-55` | SD (T-core) | | none |
| 9 | `client.py:597-598` keys and LSH seed | SD (T-core) | | none |
| 10 | `client.py:221-229` `_get_eoa_account` (`eth_account`), used at `:234`, `:318` (`is_eoa_address`), `:435`, `:612` | SD (T-nfkd) | EIP-55 address | derivation unchanged (§4.0 step 3); `TotalReclaw.__init__` gives `NON_CANONICAL_MESSAGE`, not `eth_account`'s error, where `eth_account` refuses a `non_canonical_whitespace` phrase (§4.1) |
| 11 | `credentials_wrap.py:261-273` `account_for_mnemonic` (`eth_account`), used at `:477` | SD (T-nfkd), keychain account name | EIP-55 address; the keychain lookup is case-sensitive | none: moving it to core would change the account name's case (core returns lower case, `wallet.rs:88`) and lose existing keychain entries. For a phrase `eth_account` refuses, wrapping already falls back to plaintext (`:475-479`); unchanged |
| 12 | `cli.py:198-217` doctor Check 2 (`eth_account` at `:209`; text "12-word" at `:210`) | V | pass or fail | call `phrase_status` first: `valid` → ok, "Recovery phrase is a valid BIP-39 phrase" (no word count); `non_canonical_whitespace` → warning (§4.0 step 5), or fail with the §4.1 message when `eth_account` cannot derive it; `bad_checksum` → fail with the §4.2 error text; `invalid` → today's fail. Keep the `eth_account` call after it, so doctor still proves the client's own EOA path works |
| 13 | `hermes/cli.py:133-147` `_normalize_phrase` (NFKC, zero-width strip, lower, `split()`) | IB | | entry order (§4.0 step 2): keep the zero-width strip first; NFKD, lower-case and `canonical_phrase` replace NFKC, `lower()` and `split()` |
| 14 | `hermes/cli.py:150-169` `_validate_mnemonic` (`_MNEMONIC_WORD_COUNT` at `:60`, check `:159`, `eth_account` `:166`); its caller `_run_restore` `:336-339` | V (IB) | 12 words only; one error text for every failure | `phrase_status(p)`: `valid` → continue; `bad_checksum` → print the §4.2 error text; otherwise today's error without "12-word" (`:338`) |
| 15 | `hermes/cli.py:326` stop reading after 12 words; prompt `:312` "(12 words, …)" | IB (UI) | | read until a blank line or end of input, so a 24-word phrase is not cut (the prompt already says "press Enter twice when done"); prompt text → "(your recovery phrase, …)" |
| 16 | `hermes/cli.py:182` `_generate_mnemonic`; check `:384` | G | `create_with_mnemonic`; then a 12-word check | keep the generator; replace the check with `phrase_status == "valid"`; remove `_MNEMONIC_WORD_COUNT` |
| 17 | `hermes/tools.py:1432-1482` `setup()`: phrase from `args["recovery_phrase"]` `:1447`, generated `:1455`, `state.configure` `:1462` | IB, G | not registered as an agent tool since 2.3.1rc4 (docstring `:1436-1440`); kept for tests | entry order (§4.0 step 2) → `phrase_status == "valid"` before `configure`, so it cannot store a non-canonical phrase if it is ever called |
| 18 | `agent/state.py:351-361` `TOTALRECLAW_RECOVERY_PHRASE` → `configure()` | SD source | saved verbatim on first configure | none (a stored phrase, §4.0 step 2); `bad_checksum` refused per §4.2 |
| 19 | `hermes/auto_migrate.py:577` `derive_bundle_from_mnemonic`; Smart Account from `:247-263` | SD (T-core signing key, T-nfkd Smart Account) | | migrate only when `phrase_status == "valid"` (§4.0 step 6) |
| 20 | `bundle.py:117-131` | SD (T-core) | | none |
| 21 | `pair/remote_client.py:419-425` default validator (`(12, 24)` at `:421`) | V | 12 or 24 words | `phrase_status(p) == "valid"` (§4.2) |
| 22 | `pair/remote_client.py:610-613` completion normalization (NFKC, lower, `split()`) | IB | | entry order (§4.0 step 2) |
| 23 | `pair/http_server.py:106-110` default validator (`(12, 24)` at `:108`), used at `:191` | V | 12 or 24 words | `phrase_status(p) == "valid"` |
| 24 | `pair/http_server.py:383-384` completion normalization | IB | | entry order (§4.0 step 2) |
| 25 | `pair/pair_page.py:463-480` browser generator; `:709`, `:792` 12-word checks | G, IB (UI) | | none: browser code, a UI limit; the gateway re-checks after decrypt (rows 22, 24) |
| **MCP** | | | | |
| 26 | `mcp/src/subgraph/credentials.ts:87-92` `isValidBip39Mnemonic` (12-or-24 `:89`), used at `:211`; env branch `:125-149` | V, SD source | | `phraseStatus` per §4.2; delete the function |
| 27 | `mcp/src/subgraph/crypto.ts:29,35-36` re-export of `@scure/bip39` `validateMnemonic` | V | no importer in `mcp/src` | delete the import and the re-export |
| 28 | `subgraph/crypto.ts:59-63` `isBip39Mnemonic` (12-or-24 `:61`); `:93-155` `deriveKeys` / `deriveLshSeed` with the Argon2id branch | V, SD (T-core) | | per §4.2: delete the Argon2id branch and `isBip39Mnemonic`; `deriveKeysFromMnemonic` (`:75-85`) unchanged |
| 29 | `mcp/src/smart-account-address.ts:20` viem `mnemonicToAccount`, called from `index.ts:558` | SD (T-nfkd) | | none (§4.0 step 3) |
| 30 | `mcp/src/subgraph/store.ts:81-89` `resolveOwnerAccount` (call `:88`) viem `mnemonicToAccount`, used at `:182`, `:299`, `:380` | SD (T-nfkd) | the signer | none. Must stay on the same transform as row 29: add a test that both give the same address for every §5 part 2 case viem accepts |
| 31 | `mcp/src/subgraph/bundle.ts:268-275` `deriveBundleFromMnemonic` | SD (T-core) | no caller in `mcp/src` | none |
| 32 | `mcp/src/index.ts:246-262` `resolveMnemonic` (12 words `:257`, `validateMnemonic` `:258`) | V (self-hosted) | | none (self-hosted accepts passwords, §4.2) |
| 33 | `mcp/src/index.ts:533-545` `detectServerMode` (12-or-24 `:537`, `:539`); `:547-551` `initSubgraphState` | V, SD (T-core) | | `phraseStatus` per §4.2 |
| 34 | `mcp/src/cli/setup.ts:222-228` typed phrase (`validateMnemonic` `:228`); saved at `:298`; keys `:62` | IB | not lower-cased, not collapsed, saved as typed | entry order (§4.0 step 2) → `phraseStatus == "valid"`; save the canonical form. On `bad_checksum` print the §4.2 error text (today "Invalid mnemonic", `:229`). Prompt text "12-word" (`:225`) → "recovery phrase" |
| 35 | `mcp/src/cli/setup.ts:240` `generateMnemonic` | G | | none |
| 36 | `mcp/src/tools/pair.ts:549` `phraseValidator` = `@scure/bip39` `validateMnemonic` | V | | `phraseStatus(p) === "valid"` |
| 37 | `mcp/src/pair-remote-client.ts:191-195` default validator (12-or-24 `:193`), used at `:378` | V | | `phraseStatus(p) === "valid"` |
| 38 | `mcp/src/pair-remote-client.ts:515-521` completion normalization (NFKC) | IB | | entry order (§4.0 step 2): `canonicalPhrase(text.replace(/\uFEFF/g, " ").normalize("NFKD").toLowerCase())` |
| **OpenClaw plugin** | | | | |
| 39 | `skill/plugin/config.ts:79` `TOTALRECLAW_RECOVERY_PHRASE` | SD source | | none |
| 40 | `skill/plugin/crypto/vault-crypto.ts:69-75` `isBip39Mnemonic` (12-or-24 `:71`) and its alias `validateMnemonic`; re-exported at `crypto/crypto.ts:19-20`; no other production importer | V | word count only | `phraseStatus(p) === "valid"` (§4.2) |
| 41 | `vault-crypto.ts:91-110` `deriveKeys` (strict, then lenient) | SD (T-core) | | per §4.2 / §4.3 |
| 42 | `vault-crypto.ts:122-126` `deriveLshSeed`; callers `index.ts:1026`, `cli/tr-cli.ts:279` | SD (T-core) | | none |
| 43 | `skill/plugin/subgraph/subgraph-store.ts:149`, `:550`, `:794` `deriveEoa` | SD (T-core) | | none |
| 44 | `skill/plugin/index.ts:3301` pair-http `validateMnemonic` = `@scure/bip39` | V | | `phraseStatus(p) === "valid"` |
| 45 | `skill/plugin/pairing/onboarding-cli.ts:331-341` `normaliseMnemonic` (NFKC, zero-width strip, lower, collapse) | IB | | entry order (§4.0 step 2): keep the zero-width strip first; NFKD, lower-case and `canonicalPhrase` replace NFKC and the collapse |
| 46 | `onboarding-cli.ts:470-473` interactive import (12 words only `:473`); `:623-625` restore (12-or-24 `:625`); validators `:385`, `:588` (`@scure/bip39`); texts `:620` "<12-or-24-words>" and `:630` "12 or 24 BIP-39 words" | IB, V | | `phraseStatus(normalised) === "valid"`; drop both word-count checks; on `bad_checksum` return the §4.2 error text; texts say "recovery phrase" without a word count |
| 47 | `onboarding-cli.ts:384`, `:587` generators; checks on the generated phrase `:432`, `:605` | G | 12-word checks | keep the generators; replace the checks with `phraseStatus === "valid"` |
| 48 | `skill/plugin/pairing/pair-cli-relay.ts:313` `phraseValidator` = `@scure/bip39` | V | | `phraseStatus(p) === "valid"` |
| 49 | `skill/plugin/pairing/pair-http.ts:700-704` default validator (12-or-24 `:702`), used at `:221`, `:549` | V | | `phraseStatus(p) === "valid"` |
| 50 | `skill/plugin/pairing/pair-http.ts:400` completion normalization (NFKC) | IB | | entry order (§4.0 step 2): `canonicalPhrase(text.replace(/\uFEFF/g, " ").normalize("NFKD").toLowerCase())` |
| 51 | `skill/plugin/pairing/pair-remote-client.ts:136-139` default validator (12-or-24 `:138`), used at `:347` | V | | `phraseStatus(p) === "valid"` |
| 52 | `skill/plugin/pairing/pair-remote-client.ts:409-417` completion normalization (NFKC) | IB | | entry order (§4.0 step 2): `canonicalPhrase(text.replace(/\uFEFF/g, " ").normalize("NFKD").toLowerCase())` |
| 53 | `skill/plugin/pairing/pair-page.ts:410-437` browser generator and 12-word check; `:695` NFKC | G, IB (UI) | | none: browser code, a UI limit; the gateway re-checks (rows 50, 52) |
| 54 | `skill/plugin/pairing/generate-mnemonic.ts:10`; `skill/plugin/fs-helpers.ts:825` | G | | none |
| **NanoClaw** | | | | |
| 55 | `skill-nanoclaw/src/billing.ts:67`, `:365` core `deriveKeysFromMnemonic`; `:127` `@totalreclaw/client` `mnemonicToSmartAccountAddress`; env at `:346` | SD (T-core keys, T-nfkd address) | | none |
| 56 | `skill-nanoclaw/src/onboarding/first-run.ts:108-109`; `skill-nanoclaw/mcp/nanoclaw-agent-runner.ts:270-271` | V (only decides whether to show the welcome text) | 12-or-24 word count | count words with `split(/\s+/)` as today but accept 12, 15, 18, 21 and 24. NanoClaw loads no core here; the real check is the MCP server it spawns |
| **`@totalreclaw/client` (self-hosted)** | | | | |
| 57 | `client/src/crypto/seed.ts:91-97` `isMnemonicValid` (`@scure/bip39`); `:105-130` core keys and LSH seed; `:155-169`, `:220-229` EOA through `mnemonicToSeedSync` (`:166`, `:227`); `client/src/index.ts:131` | V, SD (T-core keys, T-nfkd EOA) | | none |
| 58 | `client/src/crypto/seed.ts:80-81` `generateMnemonic` | G | | none |
| **ZeroClaw** | | | | |
| 59 | `rust/totalreclaw-memory/src/backend.rs:419-428` keys, LSH seed, EOA | SD (T-core) | | none; log the §4.0 step 5 warning once at start |
| 60 | `rust/totalreclaw-memory/src/setup.rs:171` `Mnemonic::from_entropy` | G | | none |
| **Vault app** | | | | |
| 61 | `app/src/lib/crypto.ts:69-70` `isMnemonicValid` (`@scure/bip39`, trim + lower) | IB | | use `canonicalAppPhrase` (below), which is the entry order |
| 62 | `app/src/lib/crypto.ts:87-92` `deriveEoaPrivateKey` | IB (T-nfkd) | trim + lower, then `mnemonicToSeed` | derive from `canonicalAppPhrase(mnemonic)` |
| 63 | `app/src/lib/crypto.ts:167-182` `deriveSessionKeys` (keys and EOA from one `@scure/bip39` seed) | IB (T-nfkd) | trim + lower, then `mnemonicToSeed` | derive from `canonicalAppPhrase(mnemonic)`. It must use the same helper as row 62: `CryptoContext.tsx:164-166` and `:236-242` derive keys with this function and wrap the private key from row 62, so a mismatch would wrap a key that does not own the Smart Account |
| 64 | `app/src/lib/crypto.ts:78` `generateRecoveryPhrase`; callers of row 61 at `pages/BootstrapPage.tsx:383`, `pages/UnlockPage.tsx:161` | G, IB (UI) | | none beyond row 61 |
| **Plugin `tr` CLI (self-hosted export, §4.3)** | | | | |
| 67 | `skill/plugin/cli/tr-cli.ts:265` `deriveSmartAccountAddress` (strict core `deriveEoa`) in `buildContext` | SD (T-core) | always, also self-hosted | self-hosted: skip (§4.3 step 3.1) |
| 68 | `skill/plugin/cli/tr-cli.ts:279` `deriveLshSeed` in `buildContext` | SD (T-core) | always | self-hosted: skip |
| 69 | `skill/plugin/cli/tr-cli.ts:540-557` `cmdExport` → `tr-cli-export-helper.ts:44-54` `exportAllFacts` (`/v1/subgraph`) | SD (keys via `deriveKeys`, row 41) | managed only | self-hosted branch through `apiClient.exportFacts` (§4.3 step 3.1) |
| **Build and CI** | | | | |
| 65 | `scripts/check-phrase-safety-dist.sh:114` allowed-context pattern | V (release check) | | add `canonicalPhrase|phraseStatus` if the check flags them in `dist` |
| 66 | `.github/workflows/publish-pypi.yml:323` smoke test | SD (T-core) | | none |

**`canonicalAppPhrase`** (vault app). The app pins an older core than the one that adds `canonicalPhrase` (CLAUDE.md, fact-ids row), so it carries its own copy of the rule, checked against the §5 vector:

```ts
const WS = /[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/;
export function canonicalAppPhrase(raw: string): string {
  return raw.replace(/\uFEFF/g, " ").normalize("NFKD").toLowerCase().split(WS).filter(Boolean).join(" ");
}
```

This is the entry order (§4.0 step 2). U+FEFF is replaced first; apart from that, `WS` is exactly Rust's `char::is_whitespace`. Every non-ASCII code point is written as a `\u` escape: a raw U+2028 or U+2029 is a line terminator and ends a regular-expression literal. JavaScript's `\s` is not: it also matches U+FEFF and does not match U+0085. When the app moves to a core with `canonicalPhrase`, replace only the split and join with the core call: `canonicalPhrase` does not replace U+FEFF and does not lower-case, so the app keeps both and its NFKD before it, as `canonicalPhrase(raw.replace(/\uFEFF/g, " ").normalize("NFKD").toLowerCase())`.

**Summary.** 69 rows. 38 change. 31 keep their code; five of those only gain something around it (row 2 an attribute, row 7 new bindings, row 10 a fixed message, row 30 a test, row 59 a log line). No derivation call changes: rows 19, 28 and 41 change only the checks around an unchanged call, and rows 67-69 add a self-hosted branch that skips two derivations export does not need. Rows 67-69 were added after the first search: the search finds call names, and `tr export`'s self-hosted gap is in its control flow. A later review can check the table line by line against the search above.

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
| no-break space | valid 12 with U+00A0 between words 4 and 5 | `non_canonical_whitespace`; `canonical_phrase` of it equals the single-space phrase |
| next-line character | valid 12 with U+0085 between words 4 and 5 | `non_canonical_whitespace` (U+0085 is whitespace in Rust and in `canonicalAppPhrase`, not in JavaScript `\s`) |
| leading and trailing whitespace only | valid 12 with a leading space and a trailing newline | `valid` (trim only, so derivation is unaffected) |
| next-line character at an end | valid 12 with a leading, and separately a trailing, U+0085 | `non_canonical_whitespace` (JavaScript `trim()` keeps it) |
| bad checksum, extra whitespace | `abandon` ×12 with a double space | `bad_checksum` (the checksum is checked on the canonical form) |
| 15 words, bad checksum | the 15-word test vector with its last word changed to another wordlist word that breaks the checksum | `bad_checksum` |
| upper case | valid 12 in upper case | pin what core returns today (expected `invalid`; clients lower-case before calling, e.g. `remote_client.py:609-611`) |

Only public BIP-39 test vectors. Never a real phrase.

**Derivation parity vector (#944).** A second fixture, `tests/parity/fixtures/phrase-canonical-v1.json`, with two parts:

1. **Canonical input derives the same everywhere.** The phrase `abandon` ×11 + `about` with single spaces. Expected seed, `auth_key`, `encryption_key`, `dedup_key`, LSH seed and EOA come from the independent `mnemonic` package and `eth_account`, not from core. Every derivation site in §4.5 (both transforms) and the vault app must match. Also: each input-boundary helper (`canonical_phrase`, `canonicalPhrase`, `canonicalAppPhrase`) applied to the forms in part 2 gives the single-space phrase, so they derive the same values.
2. **A stored phrase derives exactly as before.** Four stored forms of the same words: (a) a double space after word 3 and a tab after word 7; (b) U+00A0 between every pair of words; (c) U+00A0 between words 4 and 5 only; (d) a leading U+0085. For each form the fixture holds two expected sets:
   - `t_core`: core's output before this change (generated once from the last core release before #926, and committed);
   - `t_nfkd`: the EOA from `eth_account` 0.14.0 for the stored string as is, for forms b and c; `null` for forms a and d.
   Every SD row in §4.5 must produce its transform's set after the change, for each form where that set is not `null`. Forms a and d are tested one level up. MCP `resolveManagedCredential` must refuse both with `NON_CANONICAL_MESSAGE` (§4.1). Hermes `TotalReclaw.__init__` / `doctor` must refuse form a with the same message. Hermes must **accept** form d: it calls `strip()` before `eth_account`, so it derives the `t_core` keys and the EOA of the canonical phrase, as it does today. Do not test the raw viem call on form a: `mnemonicToSeedSync` counts 12 pieces and hashes it (§4.0). MCP rows 29 and 30 must give the same address as each other for forms b and c. This proves no existing vault, Smart Account or keychain entry moves.

## 6. Tests

| Level | What |
|---|---|
| Core unit | Every fixture case. The lenient function still matches the strict one for valid phrases (`crypto.rs:434-442` keeps passing). Both parts of the §5 derivation parity vector. `canonical_phrase` cases: tabs, newlines, double spaces, a no-break space (U+00A0, which NFKD maps to a space), leading and trailing whitespace. |
| WASM / PyO3 parity | Every fixture case through `phraseStatus` / `phrase_status`. |
| MCP unit | **First, a failing test for §3.2 (#942):** with a `bad_checksum` phrase, start twice and show that `deriveKeys` returns different encryption keys. Then the fix: `resolveManagedCredential` throws `UnsupportedCredentialsError('bad_checksum')` for the env var and for `credentials.json`; the server starts unconfigured with that reason; for `source: 'file'`, `notConfiguredResponse` does not forbid `totalreclaw_pair`, and `totalreclaw_pair` with `replace=true` opens a session; for `source: 'env'` with no `credentials.json`, the `bad_checksum` reason survives `tryReload` across several tool calls, and `totalreclaw_pair` refuses with the unset-the-variable message and opens no session; a form-b or form-c phrase (§5 part 2) starts the server, derives `t_core` keys and the `t_nfkd` address in both rows 29 and 30, and `totalreclaw_status` carries the warning; a form-a or form-d phrase (env and file) leaves the server unconfigured with `non_canonical_whitespace` and `NON_CANONICAL_MESSAGE`; a valid phrase with a leading U+FEFF (env and file) still starts the server with the same keys and address; `cli/setup.ts` saves the canonical, lower-cased form; no call to `/v1/register` or `/v1/bundler` (mock `fetch`); `subgraph/crypto.ts` has no Argon2id code (a grep test). Self-hosted: `resolveMnemonic` still accepts a non-BIP-39 password (regression test). |
| Python unit | `remote_client` and `http_server` with no validator argument refuse a `bad_checksum` phrase with `invalid_mnemonic`. The restore and pairing paths store the canonical form. `_get_eoa_account` and `account_for_mnemonic` are unchanged and match `t_nfkd` (§5 part 2). A form-d phrase still opens: `TotalReclaw.__init__` and `doctor` accept it. `totalreclaw doctor` Check 2: each `phrase_status` value gives the §4.5 row 12 output, a `non_canonical_whitespace` phrase is not changed on disk, and no output names a word count. `hermes/cli.py` accepts a 24-word phrase on restore. `auto_migrate` leaves a form-b phrase on the phrase path. |
| Plugin unit | New setup with `bad_checksum` is refused (onboarding, both pair default validators, `deriveKeys`). Self-hosted state with `bad_checksum` → legacy-weak-phrase mode: recall and export work; remember and auto-extract return the migration message; the escape hatch lifts the block. |
| Hermes, ZeroClaw, app | Regression: `bad_checksum` is refused. App: `deriveSessionKeys` and `deriveEoaPrivateKey` give the same EOA for a phrase pasted with a double space and a tab, equal to the single-space result; `canonicalAppPhrase` matches the entry order (§4.0 step 2) on every §5 case; a phrase with U+FEFF at either end or between words is accepted at entry, and so is one typed in styled capital letters. |
| Staging E2E | MCP with a `bad_checksum` phrase against staging: starts unconfigured, makes no `/v1/register` call and no UserOp, and every tool returns the error text. MCP with a valid phrase: unchanged remember → recall. Plugin self-hosted legacy mode: run against a local `server/` instance (staging has no self-hosted server). |

## 7. Rollout

1. Core minor: `canonical_phrase`, `phrase_status` (with `non_canonical_whitespace`) and the deprecation. No change to any derivation function.
2. MCP release: refusal and the §3.2 fix. Changelog: "A recovery phrase with a wrong BIP-39 checksum is now refused. Such phrases used to produce keys that changed on every restart."
3. Plugin release, if the plugin is released before launch: refusal and legacy-weak-phrase mode. Otherwise record a known gap until it un-parks.
4. Every client's next release: work through its rows in §4.5 (input boundaries, checks, the warning). No derivation call changes. The §5 parity vector gates each one.
5. Docs: `docs/guides/beta-tester-guide.md` and the setup guides say the phrase must be generated, never invented.

## 8. Feature-matrix rows (CLAUDE.md)

Related issues: [#942](https://github.com/graphprotocol/totalreclaw/issues/942) (MCP random-salt branch, fixed by §4.2), [#944](https://github.com/graphprotocol/totalreclaw/issues/944) (whitespace, fixed by §4.0).


| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| BIP-39 checksum enforced for new setups | Yes (after this) | Yes (after this) | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Core `phrase_status`. Self-hosted plugin vaults made from a bad-checksum phrase get read and export only, plus a migration message (#926). |

Known Gaps: remove the gap once both releases ship. Until then add "MCP accepts bad-checksum phrases (keys change on every restart)" as HIGH.

## 9. Decisions (maintainer, 2026-12-22)

1. Block writes in legacy-weak-phrase mode.
2. Keep the escape hatch for one release.
3. The relay-served pair page and the vault app's phrase entry move to core `phraseStatus` when each next changes. Their current validators are already strict, so this does not block launch.
4. MCP `totalreclaw_status` may report the one fixed `non_canonical_whitespace` code. It reveals nothing else about the phrase.
