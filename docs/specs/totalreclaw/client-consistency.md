# Client Implementation Consistency Spec

> **For agents implementing new TotalReclaw clients:** This document defines the canonical parameter values and behaviors that ALL client implementations must follow. Deviating from these values creates inconsistent user experience across platforms.

## Canonical Parameters

### Extraction

| Parameter | Value | Source | Notes |
|-----------|-------|--------|-------|
| Extraction interval | 3 turns (default) | Server-driven via `billing.features.extraction_interval` | Env override: `TOTALRECLAW_EXTRACT_INTERVAL` |
| Max facts per extraction | 15 (default) | Server-driven via `billing.features.max_facts_per_extraction` | |
| Importance threshold | >= 6 (1-10 scale) | Prompt-level + parser-level | DELETE actions bypass threshold |
| Importance storage | Inside the encrypted blob (1-10) | All clients | Never on-chain. The plaintext on-chain `decayScore` (protobuf field 6) is a liveness flag: `0` = tombstone, `1.0` = live; it carries no importance. Every live write (new fact, pin, unpin, retype, set_scope) uses the single core function `live_decay_score()` (WASM `liveDecayScore()`, PyO3 `live_decay_score()`). Tombstones write exactly `0`. Readers take importance from the decrypted blob, never from `decayScore`. The subgraph marks `decayScore < 0.3` inactive, so the live value must stay >= 0.3. Parity fixture: `tests/parity/fixtures/decay-score-v1.json` (#789). |
| Message window (turn mode) | All unprocessed since last extraction | Bounded by extraction interval | Do NOT hardcode a number of messages |
| Message window (full mode) | All messages, truncated to ~12,000 chars | ~3,000 tokens budget | |
| Extraction prompt | See `skill/plugin/extractor.ts:40-74` | Canonical source of truth | Must be identical across all clients |
| Memory types | fact, preference, decision, episodic, goal, context, summary | 7 types | |
| Dedup actions | ADD, UPDATE, DELETE, NOOP | LLM-guided | Always enabled (all tiers) |

### Auto-Recall

| Parameter | Value | Notes |
|-----------|-------|-------|
| Trigger | First turn of each session | Hook: `before_prompt_build` (OpenClaw) / `before-agent-start` (NanoClaw) / `pre_llm_call` (Hermes) |
| top_k | 16 (default) | After reranking. Server-driven via `billing.features.recall_top_k`; env override `TOTALRECLAW_RECALL_TOP_K`; an explicit caller `k` always wins (public #365) |
| Query | Raw user message | No preprocessing |

### Billing

| Parameter | Value | Notes |
|-----------|-------|-------|
| Cache TTL | 7200 seconds (2 hours) | |
| Quota warning threshold | 80% | Inject into agent context, not just log |
| Feature flags source | `GET /v1/billing/status?wallet_address=<addr>` | `features` dict in response |

### Dedup

| Parameter | Value | Notes |
|-----------|-------|-------|
| Content fingerprint | Core `generate_content_fingerprint_v2` (index scheme 1); released versions: HMAC-SHA256(dedupKey, normalizeText(plaintext)) | Server-side exact dedup |
| Store-time near-duplicate | Cosine similarity >= 0.85 | Client-side, before storing |
| LLM-guided dedup | Always enabled (all tiers) | Uses user's own LLM API key |
| Existing memories for dedup context | Fetch up to 50 via recall | Pass to extraction prompt |

### Env Vars

After the v1 env cleanup the surface is minimal. See
[`docs/guides/env-vars-reference.md`](../../guides/env-vars-reference.md)
for the canonical list.

| Env Var | Purpose | Used By |
|---------|---------|---------|
| `TOTALRECLAW_RECOVERY_PHRASE` | BIP-39 mnemonic | All clients |
| `TOTALRECLAW_SERVER_URL` | Relay URL (default: `https://api.totalreclaw.xyz`) | All clients |
| `TOTALRECLAW_SELF_HOSTED` | Self-hosted mode, not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). Today only the MCP server refuses: every tool says so, and it does not fall back to the managed service. Hermes and NanoClaw's own hooks ignore the variable and use the managed service. The OpenClaw plugin has its own self-hosted path, which does not work | MCP server (refuses), OpenClaw plugin |
| `TOTALRECLAW_CREDENTIALS_PATH` | Override credentials file location | Hermes, OpenClaw plugin, NanoClaw onboarding (not the MCP server) |
| `TOTALRECLAW_CACHE_PATH` | Override encrypted cache file location | OpenClaw plugin (not the MCP server) |
| `TOTALRECLAW_TEST` | Set "true" to mark as test client | Test suites only |
| `TOTALRECLAW_CREDENTIALS_PROVIDER` | `file` (default) or `external` — selects the credential source | All clients |

Tuning knobs (`TOTALRECLAW_EXTRACT_INTERVAL`, `TOTALRECLAW_MIN_IMPORTANCE`,
`TOTALRECLAW_COSINE_THRESHOLD`, etc.) are still read by clients but only as
env-var fallbacks for self-hosted deployments. On managed service, the
relay billing response carries these values — see the tables below.

### Credential Material

A client is configured from **either** a BIP-39 recovery phrase (the root) **or** a
`derived-bundle-v1` credential bundle. Both must produce byte-identical cryptographic
behaviour on the same vault. A client that supports only one of the two is not
spec-compliant.

**Bundle schema** (`credentials.json` `version: 2`, or the external-provider payload):

```jsonc
{
  "version": 2,
  "schema": "derived-bundle-v1",
  "vault": {
    "encryption_key": "<64 hex>",   // 32B — HKDF info "totalreclaw-encryption-key-v1"
    "dedup_key":      "<64 hex>",   // 32B — HKDF info "openmemory-dedup-v1"
    "auth_key":       "<64 hex>",   // 32B — HKDF info "totalreclaw-auth-key-v1"
    "lsh_seed":       "<64 hex>"    // 32B — HKDF info "openmemory-lsh-seed-v1"
  },
  "signing": {
    "kind": "owner-eoa",            // closed enum: "owner-eoa" | "session-key"
    "private_key": "<64 hex>",      // 32B secp256k1
    "address": "0x<40 hex>"         // EIP-55 checksummed address of private_key
  },
  "account": {
    "smart_account": "0x<40 hex>",  // CREATE2 Smart Account address — facts are indexed by this
    "chain_id": 100
  },
  "provisioned_at": "<RFC 3339 UTC>",
  "provisioned_by": "spa" | "local-migration" | "external"
}
```

All key material is lowercase hex, no `0x` prefix, exactly 64 characters. Hex casing
and prefix are load-bearing — a client that emits `0x`-prefixed or uppercase values
produces a bundle other clients will reject.

**Derivation (canonical).** The four `vault` values are the outputs clients already
compute from a phrase today. Given `seed = PBKDF2-HMAC-SHA512(mnemonic, "mnemonic",
2048)` and `salt = seed[0..32]`, each key is
`HKDF-SHA256(ikm = seed, salt = salt, info = <the info string above>, length = 32)`.
This is a repackaging of the existing per-key derivation — no new key derivation is
introduced.

The salt is an *intermediate* of that derivation and is **not** carried in the bundle:
once the four outputs exist there is nothing left to derive from it, and a
bundle-configured client never needs it.

**The bundle never contains the mnemonic or the 64-byte seed.** Including the seed
would reproduce every derived key *and* full wallet control, defeating the purpose of
the bundle. Implementations MUST NOT add a seed field, and MUST assert its absence in
tests.

**Derivation and validation live in `@totalreclaw/core` / `totalreclaw-core`**
(`deriveBundleFromMnemonic` / `derive_bundle_from_mnemonic`, `parseBundleV1` /
`parse_bundle_v1`). Clients MUST NOT implement HKDF, PBKDF2 or bundle parsing
themselves.

**`signing.kind`:**

| Value | `private_key` is | Scoped? | Revocable? |
|---|---|---|---|
| `owner-eoa` | the BIP-44 `m/44'/60'/0'/0/0` key — the Smart Account **owner** | No | No |
| `session-key` | the host's own 32 CSPRNG bytes, added to the account by the owner on the chain | Yes (one target contract, `execute`/`executeBatch`, no value, end date) | Yes (on-chain) |

`owner-eoa` carries full account authority and MUST be handled with the same care as
the recovery phrase. Unknown `kind` values MUST be rejected loudly — never treated as
`owner-eoa`.

**Validation (all mandatory, all loud failures — never a silent downgrade):**

- `version == 2`, `schema == "derived-bundle-v1"`.
- All four `vault.*` present, each exactly 64 lowercase hex chars.
- `signing.kind` in the closed enum; `signing.private_key` 64 hex chars;
  `address(signing.private_key) == signing.address`.
- No other member in `signing`. The permission of a session key is on the chain, not
  in the bundle: a host reads it there before it relies on the key.

A client that loads plugins may start unconfigured on such a failure instead of not
starting, if it uses nothing from the bundle and says so: Hermes logs a warning, every
tool gives a fixed message, and only a confirmed replace pairing changes the file (#926).

**Behavioural requirements for a bundle-configured client:**

1. No code path may require, request, or attempt to reconstruct a mnemonic.
2. With `signing.kind == "owner-eoa"` the account address is computed from the signing
   key (core `smartAccountAddress`, CREATE2), with no request to any server.
   `account.smart_account` is advisory: a value that differs is not used, and the client
   says so where the user asks for status. Some Hermes versions wrote the key's own
   address there; the text for that case is its own, and says that memories saved under
   that address may not be shown (DataEdge V1 takes a record's owner from the record).
   Under `session-key` (not shipped) the owner key is absent, so
   the address is `account.smart_account`, and before it relies on its key the host
   checks on the chain that the key is valid now: listed for its data contract, end
   date later than now, not revoked (core `session_key_is_valid` on the answer of
   `getSessionKey`).
3. `POST /v1/register` is called once at set-up (pairing, phrase-to-bundle migration),
   best effort, with the auth key hash and no salt, also with sign-in; 404 or 410 is
   fine. A bundle cannot register later, and a relay without sign-in needs the account.
   It MUST NOT be called at any other time.
4. Relay authentication uses `SHA-256(vault.auth_key)` exactly as in the phrase path.
5. No value under `vault` or `signing.private_key` may be logged, printed, or included
   in an exception message.

**A host with its own session key** (not shipped) receives no signing key. It gets
`vault-keys-v1`: `{"version": 1, "schema": "vault-keys-v1"}` with the `vault`,
`account`, `provisioned_at` and `provisioned_by` members of the bundle, checked the
same way; any other member, `signing` included, is an error. Here `provisioned_at`
is a UTC time written `YYYY-MM-DDTHH:MM:SSZ`, and nothing else. The host makes its
`session-key` bundle with core `session_key_bundle`.

**A session key's writes** (core `session_keys`): the nonce comes from
`EntryPoint.getNonce(account, uint192(uint160(key)))`, never from counter 0; the
operation names a paymaster; the signature is over the UserOp hash without an
EIP-191 prefix. The signature function accepts only saves to the data contract the
host gives it: `execute` / `executeBatch`, every target that contract, value 0, at
least one call, every field `0x` hex. A host checks that a write landed against the same counter.

**Storage.** Keychain-capable hosts store the `{vault, signing}` subtree as one
keychain item under service `totalreclaw`, account `__keychain__:v2:<smart_account>`,
leaving only non-secret discovery metadata (`version`, `schema`, `keychain_wrapped`,
`account`, `signing.kind`, `signing.address`, `provisioned_*`) in `credentials.json`.
This namespace is distinct from the v1 marker `__keychain__:v1:<eoa>`, which keys on
the EOA and wraps a mnemonic; the two coexist during migration. Headless hosts hold
the full object at mode `0600`, or receive it through the external credential provider
(`TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH` / `_JSON`).

**Credential states a client MUST read.** All four, in this precedence order:

1. `TOTALRECLAW_RECOVERY_PHRASE` env var (phrase).
2. External credential provider payload — phrase or bundle.
3. `credentials.json` `version: 2` — bundle (keychain-unwrapped if marked).
4. `credentials.json` legacy — `{"mnemonic": "…"}` plaintext, or the
   `__keychain__:v1:<eoa>` marker.

**Parity fixture.** `tests/parity/fixtures/derived-bundle-v1.json`, generated from the
canonical `abandon … about` test mnemonic. Every implementation MUST assert its
`derive_bundle_from_mnemonic` output is byte-equal to the fixture before shipping, in
addition to the existing crypto-parity checks below.

**Shipped clients (as of this writing):** Hermes (Python) — the only implementation.
See the public CLAUDE.md Feature Compatibility Matrix for the current per-client
status; MCP and the parked clients inherit this frozen contract when they implement it.

### Client Identification

| Header | Format | Example |
|--------|--------|---------|
| `X-TotalReclaw-Client` | `{client-type}:{host-agent}` | `python-client:hermes-agent`, `mcp-server:claude-desktop`, `rust-client:zeroclaw` |
| `X-TotalReclaw-Test` | `true` or absent | Only in test suites |

### Relay Endpoints

| Endpoint | Method | Auth | Purpose |
|----------|--------|------|---------|
| `POST /v1/auth/challenge`, `/login`, `/logout` | POST | None / signature / Bearer | Sign-in (see below) |
| `POST /v1/register` | POST | None | Register user (only where the relay has no sign-in) |
| `POST /v1/bundler` | POST | Bearer + X-Wallet-Address | Submit UserOp (JSON-RPC proxy to Pimlico) |
| `POST /v1/subgraph` | POST | Bearer | GraphQL query (proxy to The Graph) |
| `GET /v1/billing/status?wallet_address=<addr>` | GET | Bearer | Billing status + feature flags |
| `POST /v1/billing/checkout` | POST | Bearer | Create Stripe checkout |

### Keyed search tags (index scheme 1)

From core 3.0.0 (not released yet). The MCP server, the OpenClaw plugin, Hermes and the vault
app use it. ZeroClaw, NanoClaw's own hooks and `@totalreclaw/client` do not.

- **Tags** are HMAC-SHA256 under keys derived from the vault keys, never plain SHA-256: word
  stems (English stop words get none), similarity buckets (`hash_keyed`), entity names and the
  digest marker. A search builds them with the same core functions.
- **Fingerprint:** core `generate_content_fingerprint_v2`.
- **Record:** every fact and tombstone carries protobuf field 14 `index_scheme = 1`.
- **Header:** every subgraph and bundler request carries `X-TotalReclaw-Index-Scheme: 1`.
- **Too old:** on HTTP 426 the client says to update, saves nothing new, and never reports an
  empty vault.
- **Rewrites:** pin, unpin, retype and set_scope change a memory only when its scheme is
  confirmed as 1. Otherwise they change nothing and say so.

Shared cases: `tests/parity/fixtures/keyed-blind-indices-v1.json`,
`protobuf-index-scheme-vectors.json` and `payload-grammar-v1.json`.

### Relay Sign-in

The owner key (a bundle's signing key) signs the relay's challenge (core `signLogin`), and
every relay call carries the access token that comes back. The token stays in memory. A
relay that answers 404 on the challenge route gets the sign-in with the auth key, as before,
and so does an install whose core has no `signLogin` (a release must not ship such a core).
A 404 is asked again after an hour, or at once when the relay answers `legacy_auth_disabled`
to a later request: one new sign-in, and the request is repeated once. Without a sign-in the
user is told to update.
A write that the sign-in stops (refused, limited, or the relay not reached) is reported as
not sent, with the reason; automatic capture keeps the facts and does not count a refusal.
A process that had signed in and falls back registers its phrase account once first: a
relay without sign-in knows only registered accounts.
The shared table `tests/parity/fixtures/login-session-v1.json` is the contract: every client
with sign-in runs it. In the code so far: the MCP server (`mcp/src/relay-login.ts`, no MCP
imports) and the OpenClaw plugin, which holds a generated copy of that file
(`skill/plugin/billing/relay-login.ts`, `skill/scripts/sync-forget.mjs`); not released. The
plugin keeps one sign-in per account and process, adds it in `billing/relay.ts` (every relay
request goes through it), and signs out at the gateway's stop and at the end of a command.
While its sign-in is refused, or before a write is sent the relay gives no answer or a 5xx,
automatic capture asks no model and counts no failed try (after a send the outcome is not
known: it is a failed try); it asks the relay again with pauses from 30 s to 30 min. The turns
that wait are held as when no model can be used: in the gateway's memory, so a restart before
the service is back loses what only the hooks had seen.

### Relay Read-Error Contract (#662)

Every client reading `POST /v1/subgraph` must classify a non-2xx response the same way, so a read denial (monthly quota or rate limit) is surfaced to the user instead of silently read as "vault empty". Full design: `docs/specs/totalreclaw/read-error-surfacing.md`. Python/Hermes is the reference implementation (`python/src/totalreclaw/relay.py`); MCP, the OpenClaw plugin, and ZeroClaw inherit this contract when they un-park (see CLAUDE.md Known Gaps).

| Case | Status | Body (relevant keys) | Headers |
|---|---|---|---|
| Legacy read quota | 403 | `{"error":"quota_exceeded","message":"...","upgrade_url":"..."}` | none |
| New read quota (`READ_QUOTA_MODE=enforce`) | 429 | `{"error":"read_quota_exceeded","error_code":"read_quota_exceeded","message","tier","limit","used","resets_at","retry_after","upgrade_url"\|null}` | `Retry-After: <s>` |
| Rate limit | 429 | `{"success":false,"error":"...","retry_after":N}`, plus `error_code:"rate_limited"` | `Retry-After` |

**Matching rule:** compare `error_code` first, then `error`, by **string equality only** — never substring (`read_quota_exceeded` contains the substring `quota_exceeded`). First match wins: (1) `code == "read_quota_exceeded"` at any status; (2) `status == 403 and code == "quota_exceeded"`; (3) `status == 429`; (4) otherwise a plain (non-blocking) read error. A 403 with a non-JSON or unrecognized body is NOT quota.

**Pause semantics:** once a client sees a blocking denial, it must short-circuit every further read (zero HTTP) for a bounded window instead of re-raising once per call site — a single recall can fan out into a dozen-plus subgraph queries (trapdoor chunks, pagination, broadened search, dedup, contradiction detection), and re-hitting an already-denied relay on every one just adds load without new information. Re-probe periodically (default 15 min) rather than pausing until the stated reset time — a legacy 403 can be a transient DB blip, and a raised cap or upgrade should self-heal without a restart. Writes are never gated by this pause; pre-write dedup and contradiction detection fail open while paused.

The write-path 403 `quota_exceeded` on `/v1/bundler` is a **different, unrelated** contract: it never triggers the read pause and is never classified as a read error. See "Write-quota refusal" below.

### Write-quota refusal (`/v1/bundler`)

A UserOp submission (`eth_sendUserOperation`) that would take the account over its monthly write cap gets `403 {"error":"quota_exceeded","message":"...","upgrade_url":"..."}`. The relay refuses a batch whole when it does not fit (`used + count > cap`), so in a multi-group write an earlier group can land and a later one be refused. A fail-closed relay DB error answers the same way.

Every client must:

1. **Classify it.** Match `error_code` then `error` by string equality, on status 403 only. Anything else (another 403 code such as `call_target_not_allowed`, a non-JSON body, a 5xx) stays a plain HTTP error.
2. **Report per-fact outcomes on a batch.** Which facts landed before the refusal, so the caller neither drops stored facts nor re-stores them. The same applies to a batch that partly fails for any other reason, and to a batch where a group was skipped (#751, #753).
3. **Tell the user.** An explicit write tool returns a structured result (`error_code: "quota_exceeded"`, plus tier / usage / reset date from `/v1/billing/status` and `upgrade_url`), never the raw HTTP text. A background write (auto-extraction, mirrors) injects a notice into the next turn, at most once per session.
4. **Not lose automatic writes.** Keep refused auto-extracted facts and the session summary (Crystal) on the device (sealed with core `seal_local_file`, never in plaintext; #945) and store them once a write succeeds again (reset or upgrade). Facts are deduplicated against the vault first. Each keeps the time it was refused as `created_at`, so it groups with its conversation. A queued Crystal is stored as it would have been at session end, minus any part the user has forgotten since.

Python/Hermes is the reference implementation (#747, #749, #753): `relay.RelayWriteQuotaExceeded` / `raise_for_bundler_status`, `TotalReclaw.remember_batch` (`batch_results` on `BatchIds`, `RelayWriteQuotaExceeded` and `BatchStoreError`; `client.per_fact_results`), `agent/pending_store.py`, `agent/write_quota.py`, `agent/lifecycle.py::drain_pending_stores`. MCP returns a structured tool error and has no auto-extraction to queue. The OpenClaw plugin misreports it (#550). ZeroClaw maps it to `QuotaExceeded`.

### Rewriting an existing memory (pin, unpin, retype, set-scope)

A rewrite makes a new claim that supersedes the old one. Only the requested field changes.

- Keep the blob's `created_at` (pre-v1 blobs: `ea`, or `metadata.created_at`) as it is stored. A rewrite does not parse or judge it. If the blob has none, use the new row's outer date.
- Keep `metadata`, `expires_at` and `agent_name`. A memory without `agent_name` stays without one.
- The new row's outer protobuf timestamp is the old row's `createdAt` from the subgraph, or now if it has none. Never the date from the encrypted blob: the outer field is plaintext on chain, and the blob date can be an older one (a queued or imported fact).
- The tombstone keeps the time of the write. The block `timestamp` says when the change happened; use it for "what is new" questions such as digest staleness.
- No client enforces `expires_at` yet. A reader that does must ignore it while a memory is pinned.
- A rewrite reads any v1 blob: `text` plus `schema_version` "1.x", or no `schema_version` and a v1 `type` (the Rust core leaves "1.0" out). Pre-v1 short type codes map as in `mcp/src/tools/retype.ts`. `embedding_model_id` is kept too.

### Local decision log (`decisions.jsonl`, #1020)

One JSON object per line, in `~/.totalreclaw/` (or `TOTALRECLAW_STATE_DIR`), mode 0600. The MCP server and the OpenClaw plugin write it; all clients share it.

| Field | Content |
|-------|---------|
| `ts`, `action`, `reason`, `mode`, `similarity`, `scores`, `components` | When and why. Readable. |
| `entity_id`, `new_claim_id` (winner), `existing_claim_id` (loser) | Ids. Readable. |
| `loser_claim_enc` | The replaced memory: its claim JSON, encrypted with the vault encrypt (base64). |
| `loser_claim_json` | Old rows only: the same, readable. Never write it. |

Rules:

- A client with the key encrypts old rows when it starts and on the next write. Without a key it leaves the text out. A line that is not a JSON object is dropped.
- A rewrite writes a new 0600 file, syncs it, reads it back and renames it over the log. A failure keeps the old file. Only "file not found" means an empty log.
- A client that cannot open `loser_claim_enc` skips the row and keeps it.
- A forget the user asked for removes each row whose `existing_claim_id` is forgotten, or whose replaced memory is an exact copy of the forgotten text (core `normalize_fact_text`). The winner's id does not count: its row holds another memory. A row that cannot be opened stays and is counted.
- A removal by automatic extraction (an LLM `DELETE`) is not such a forget: its rows stay (open).

Test vector: `tests/parity/fixtures/decision-log-v1.json`. Known limits: rows carry no account, and there is no lock, so a row added during another process's rewrite can be lost.

### Automatic capture: lock, state file, reader rule (#1035)

Only one program at a time reads the OpenClaw session files. The code is `mcp/src/capture/capture-state.ts`; the plugin's copy is generated by `skill/scripts/sync-forget.mjs`. The module holds the lock, the state file and the marks; a program follows those once it uses that code. When a start is, what happens at a takeover and what is done with waiting facts is in the MCP reader (`mcp/src/trajectory-poller.ts`); another reader has to do the same.

**Lock**, `~/.totalreclaw/extract-state.lock`, mode 0600, `{"pid": <number>, "token": "<32 hex>", "since": <epoch ms>}`. `token` names the holder; the file's modification time is its last renewal.

- Take: create it exclusively. The holder renews it on each poll, and on the poll timer during a long poll, by setting the modification time only. During a long poll it marks the files that have no mark yet before each renewal.
- It is free when it was not renewed for 3 minutes and `pid` is gone, or for 10 minutes whatever `pid` says (a pid that is used again). To take it over: create `extract-state.lock.take` exclusively, look at the lock again, remove it, create it, remove `.take`. A `.take` file older than 3 minutes is removed.
- The holder checks that `token` is still its own before it stores and before it writes the state file. If not, it drops what it holds and writes nothing.
- A holder whose poll runs longer than 15 minutes stops renewing.
- It releases the lock when it stops, and when it cannot capture (not paired, no model) and holds no unstored facts. While it holds facts it keeps the lock, reads no chat and makes no new mark; without a model it still tries their write, which needs none, and in every case it gives them up after 24 hours. It also keeps the lock while its marks are not saved.

**State file**, `~/.totalreclaw/extract-state.json`: mode 0600, replaced by an atomic write. The holder of the lock takes the marks from it after taking the lock; then the marks live in its memory. A program without the lock (the released plugin, an older MCP server) writes the same file, so before it reads and before it writes, the holder takes each mark that the file has further than its own (`takeNewerMarks`): one that stands at a line end of the session file and that the holder did not write itself. Not for a chat whose window is being read or whose facts wait. Per session file: `offset` (the first byte not consumed, a safe integer), `seq` (the number of the last event before it) and, while facts wait, `waiting: {since, end, endSeq, count}`. An entry of another shape is left out. A file that cannot be read is tried again at the next poll; then it counts as damaged and gives no marks. A failing chmod is only a warning. The holder saves after each window it consumed. After a save that failed it makes no model call and stores nothing until a save works.

**Reader rule.** A start is the first poll after the program starts, after it takes the lock over, and after a time in which it could not capture. A session file without a mark gets one at position 0 only when the `ts` of its first line is after the start. The start is: when the program started; after a time without capture, that poll (in the plugin and the MCP server, after a time without a model: the last poll that found none, so a chat begun since is read from its start; both set the time once and keep it until a read gets through; extraction switched off by the user is not such a time); when the program replaces a holder that renewed its lock at most 12 minutes before (stale after 10, plus two polls), that renewal minus 60 s, so a chat born just before a crash is read from its start. When the last two meet, the later time counts, so what was said before the pairing stays out. While automatic extraction is switched off (`extraction.enabled=false`), the time is noted in `extract-off` next to the state file (`<from>` in ms while off, `<from> <to>` once on again); nothing said in that time is ever read, in any chat, also over a restart. The first poll that can save marks closes the time in them and deletes the file; the plugin keeps the closed times in `extract-off-closed.json` for its hooks. An unreadable file, or an end before its start, closes everything up to the end. Any other file starts at its end, so what was said before stays out; so does a file whose first line gives no time. While the first line is not complete, the file has no mark and is not read. A file with a mark goes on at the mark, also after a long pause. New marks are saved at once. On a normal stop the holder looks for new files once more and saves their marks, without a model call. The MCP server reads a chat that is more than two extraction intervals behind in pieces of one interval, one a poll and at most 20 an hour; behind an old hold of the hook (`left`) it reads as usual.

**A file cut at the front.** OpenClaw up to 2026.7 keeps a session file at 10 MB and writes it again without its oldest lines. So before a file is read, the mark is checked against `seq`: when the line that ends at `offset` has another number, the place is the first line with a higher one (`sourceSeq`, else `ts`); `waiting.end` likewise. Position 0 stays 0. A file that did not get smaller is checked only just before it is read. A mark without a number that is behind the end of its file goes to the end. There is no rule that starts a file again at 0.

**The `agent_end` hook.** Where the OpenClaw plugin's hook captures, no reader reads the same turns, also not a reader in another program that holds the lock. While the hook has fired and the plugin has a model, the plugin keeps `~/.totalreclaw/extract-hook.active` (0600) fresh: in the hook and at each poll of its reader, with or without the lock. The file is empty while the hook captures; readers then move their marks to the end without a model call, and facts that already wait are still written (after a restart of that reader, their window is read again and no further). While the hook cannot store, and until a write works, by any path (after a used-up allowance only a write ends it; else also a read to the end), the file holds a word and the plugin's own reader reads nothing. `hold` (allowance used up): no reader reads or moves those marks, because none could store. `read` (the memory service cannot be reached, no model, a failed extraction or one that hit the 15-minute run limit: only the plugin is stuck): a reader in another program reads as without the marker, so some turns can be stored twice. A reader looks again after its model call and stores nothing from the window when the marker is there. When the marker is older than 3 minutes, a reader reads from its marks. When a run of the plugin finds `hold` or `read` left by an earlier run, its hook's memory is incomplete: that run does not write "captures" until a poll of its own reader finds nothing more to extract, or for an hour at most, so the turns are read from the old marks, and some can be stored twice. Meanwhile the file holds `left`, and both readers also read chats below the turn threshold. While the MCP server holds the lock, only the hour ends it; turns that it has not read by then are skipped. Turns that no reader had consumed before the first `agent_end` of a run are skipped once the marker is there (known limit). A chat that ends or is reset during a hold can lose the turns of that time: the marks move past them when the hold ends. `totalreclaw_status` on the MCP server says when a `hold` is on, and how many captured memories wait to be written and until when (they are dropped after 24 hours). The turns that wait in the hook when a hold begins (up to 3 per chat) are lost if the gateway restarts before the hook stores again. A reader does not move its mark past a chat of an agent that it has no model for; where the hook has no model for an agent and the MCP server holds the lock and has one, the server's marks move past that chat (known limit). The hold is one for all chats: a failed chat that never comes back keeps it for an hour (then until the next write or read to the end), and after a restart the other chats are read again. Where only the plugin reads, the same is true of a hold for no model or a failed extraction. Until a run hits that limit the file still says that the hook captures: a restart in that time can lose the turns of the hung run. A history that the hook left out is not read again (known limit).

**Hosts.** OpenClaw 2026.9.2 and later keep their events in SQLite and write no session files. There this reader has nothing to do.

Known limits: after a crash, another program takes over after 3 minutes, or after 10 minutes when the process id is in use again or the holder ran in another container. When none takes over within 12 minutes of the last renewal, the chats born in between stay out. A chat reached under two paths (two containers, a linked home) has two marks. A save that failed, followed by a restart, stores the last window twice. Beside a program without the lock, a window that both read at the same time is stored twice, and that program can put older marks back. While a program keeps the lock only for facts that wait, no other program reads the chats that begin then: they stay out, for up to 24 hours. When the holder is killed between a write and the save of its mark, the next holder reads that window again and can store it twice. When a window was stored only in part and the holder is then killed, the facts that were left are lost: they were only in its memory, and the window is not read again. The log says how many.

**Group chats.** Memory works in direct chats. Groups need to be allowed by the owner. The reader asks the plugin's own decision for each message (`skill/plugin/chat-groups/decide.ts`, copied to `mcp/src/chat-groups/`), with the `sessionKey` of its line and the trigger and channel of its run, the session entry from `sessions.json` beside the chat, and `groups.json` in the TotalReclaw folder. A line without a session key is not read. An answer is judged as its own question; without that question in the text being read, it is not read. So a question at the end of a file, without its answer, is left for the next poll, until the next message comes or the file has not changed for 30 minutes. A `chat_id` is at most 128 characters of letters, digits and `@.:_+=!#/;~-`; anything else, and anything with `//`, is not one. A message that was judged without memory stays so: its time is kept with the mark of its file (`off`), whatever the owner allows later. A sub-agent counts from when the groups of its parent sessions were allowed. Only the host's own line names the chat: the "Conversation info" block at the start of the prompt (after at most a time stamp and the host's delivery hint). The same words anywhere else can only turn memory off, and name nothing. A turn whose recorded prompt names a group chat (`is_group_chat`, or a group's `chat_id` in that block) needs that group to be allowed, whatever the session says later; where the block names neither, a shared session must be a direct chat for sure. A session whose entry ever said group counts as a group. A question from another session and its answer are not read. Text is read only when memory was on at the time of its line: after the group was allowed (`groups.json` `since`), for a job after jobs were allowed (`jobsSince`), outside the closed times that the plugin records, and after the first start of the rule (`groups-marks.json` `before`; the plugin records its start in `gateSince`, a reader of session files in `readerSince`, and never in the plugin's field): text that already waits at an update is not read. The rule is asked again after the model has answered, before the facts are stored. What is not read is passed over: the mark moves. While `sessions.json` cannot be read, the chat waits. A damaged `groups-marks.json` is moved aside, and nothing said before then is read. When a job, a heartbeat or a turn without a source was left out, `totalreclaw_status` says so under `automatic_capture`, as it does when `groups-marks.json` cannot be read or written (then nothing is captured). A skipped group is noted in `groups-seen.json`; the log gives its id once, and `totalreclaw_status` lists id and name. The owner's command on a host without the plugin is `npx @totalreclaw/mcp-server groups` (not a tool): the same words and list as the plugin's (`skill/plugin/chat-groups/owner-list.ts`, copied to `mcp/src/chat-groups/`); every change needs the user's own terminal, the same check as `setup` and `show-phrase`.

Known limit of this reader: turns without a known source are not captured. Web chats with the Codex runtime are such turns, so they are not captured automatically.

### Session Debrief

| Parameter | Value | Notes |
|-----------|-------|-------|
| Debrief prompt | See `mcp/src/tools/debrief.ts:DEBRIEF_SYSTEM_PROMPT` | Canonical source of truth — identical across all clients |
| Max items | 5 | Per debrief |
| Types | summary, context | Only these two types |
| Importance | 7-8 typical (filter < 6) | High-value by definition |
| Minimum conversation | 4 turns (8 messages) | Skip trivial sessions |
| Source tag | `{client}_debrief` | e.g. `mcp_debrief`, `openclaw_debrief`, `hermes_debrief`, `nanoclaw_debrief`, `zeroclaw_debrief` |
| LLM required | Yes — no heuristic fallback | Debrief is inherently an LLM task |
| Dedup context | Already-stored fact texts passed to prompt | Prevents duplicate extraction |

**Trigger per platform:**

| Agent | Trigger |
|-------|---------|
| MCP / Claude Desktop / IronClaw | Host agent calls `totalreclaw_debrief` tool (prompt-guided) |
| OpenClaw | Automatic in `before_compaction` and `before_reset` hooks |
| NanoClaw | Automatic in `pre_compact` hook |
| Hermes | Automatic in `on_session_end` hook |
| ZeroClaw | Framework calls `debrief()` method on `TotalReclawMemory` |

**Known debrief gaps (low severity):**

| Gap | Clients Affected | Severity | Notes |
|-----|-----------------|----------|-------|
| Debrief items bypass store-time near-duplicate detection | MCP, NanoClaw, Hermes | LOW | Only OpenClaw routes debrief through `storeExtractedFacts()` with batch+cosine dedup. Others call `client.remember()` directly. LLM-level dedup via `{already_stored_facts}` prompt + server-side content fingerprint mitigate. |
| Hermes debrief stores without embedding | Hermes | LOW | `hooks.py` calls `client.remember()` without `embedding=` param, so debrief items lack LSH bucket hashes. Search relies on word-level blind indices only. |
| NanoClaw debrief has no code-level 8-message guard | NanoClaw | LOW | Triggers based on `validation.facts.length > 0`, not conversation length. LLM prompt returns `[]` for trivial conversations, but no code guard like other clients. |

### Sensitive-data (PII / credential) filter

PRD-04 DEP-4. Every client screens candidate memory text with core `pii_filter` (WASM `piiFilter`, PyO3 `pii_filter`) before storing it. Never re-implement the patterns client-side.

**Which fields.** Every free text that is stored with the memory: the text, `reasoning`, entity names and roles, and the metadata of a session summary (not ids and fixed codes). MCP maps `type` and `scope` to their closed lists before it stores, so free text in them is never stored. Each field is checked alone, and text and `reasoning` also joined with a line break, also when one of them is already blocked: a category that no field gave alone is added. Core names one category per string, so a value split over text and `reasoning` can stay unnamed when the joined string holds a category that comes first in core's order. The strictest decision counts (`block`, then `flag`). **Session summaries:** a list entry that is not `allow` is removed on its own; the entries that stay are then checked together, and if that is not `allow` the list is emptied; the summary is dropped only when its text, title or summary text is not `allow`, or when the text, the single strings (title, summary text) and the entries that stay, read together, are a `block`. A `session_id` is left out only on a `block` (a real id can look flagged). MCP `totalreclaw_debrief`: list entries in the same way (`removed_sensitive` and `removed_categories` in the result). A `block` of the text read together with the entries asks, like the narrative. **A filter that cannot run.** On the text read together with the entries, neither client stores the summary. On a single list entry the two clients differ, and both rules are safe: the automatic writes (Hermes) drop that entry and store the rest, and MCP `totalreclaw_debrief` answers `success: false` and stores nothing. In MCP the narrative and each item of `facts` follow the explicit column below. `next_step` names the blocked fields when the text is not the only one. One helper per client does this: `check_memory` (and `screen_summary` for summaries) in `python/src/totalreclaw/pii.py`, `memoryDecision` (and `screenDebrief`) in `mcp/src/pii.ts`.

| Decision | Automatic writes (turn extraction, session Crystal, background mirrors, MCP trajectory poller) | Explicit `totalreclaw_remember` |
|----------|------|------|
| `allow` | store | store |
| `flag` | drop | store |
| `block` | drop | do not store; return block-and-tell. Store only when the call carries `allow_sensitive: true` |

- **Binding output** (byte-identical in WASM and PyO3): `{"decision":"allow"}` or `{"decision":"block"|"flag","category":"<tag>","message":"<text>"}`. Tags: `private_key`, `seed_phrase`, `api_key`, `auth_token`, `password`, `payment_card`, `bank_account`, `government_id`. `message` is the user-facing text; relay it verbatim.
- **Block-and-tell result** (single-fact remember, Hermes and MCP): `{"stored": false, "blocked": "sensitive", "category": "<tag>", "message": "<text>", "override": "allow_sensitive"}`, keys in this order. Fields blocked for different categories give one result: the tags joined with ", ", the messages with a space. MCP `facts[]` batches keep their envelope, store the other facts, and add `sensitive_blocked: [<notice + "index">]`; blocked facts count as `skipped`.
- **`allow_sensitive`** is strict: only boolean `true` or the string `"true"` overrides.
- **`confirm_token` binding:** a token authorizes exactly the normalized value of the blocked field or fields it was issued for (a field that was not blocked can change; NFKC, case-folded, whitespace-collapsed; MCP uses `toLowerCase()`, slightly weaker than Python `casefold()` on exotic input) and, where the client has conversation ids, the issuing conversation (MCP: value only). Any other value or conversation re-blocks with a fresh token.
- **Logs** carry the decision and category only, never the screened text.
- **Filter failure** (binding missing or throwing): treat the text as `flag` with category `filter_error`. Automatic paths drop it; an explicit remember stores it.
- **Parity:** `tests/parity/pii/corpus.json` — the Rust, WASM and PyO3 runners assert identical decisions. The extraction and compaction prompts carry the matching Rule 7.

### On-Chain Write Pipeline

Every client must implement this pipeline identically:

1. **Encrypt** plaintext with XChaCha20-Poly1305 → base64 → hex for protobuf
2. **Generate blind indices** — SHA-256 of lowercase tokens + Porter stems
3. **Generate LSH bucket hashes** — if embedding available (32-bit × 20 tables)
4. **Generate content fingerprint** — HMAC-SHA256(dedupKey, normalizeText(text))
5. **Encode protobuf** — 13-field wire format matching `server/proto/totalreclaw.proto`
6. **Build UserOp** — `SmartAccount.execute(dataEdgeAddress, 0, protobufPayload)`
7. **Get gas estimates** — `pimlico_getUserOperationGasPrice` via relay bundler
8. **Get paymaster sponsorship** — `pm_sponsorUserOperation` via relay bundler
9. **Sign UserOp** — ERC-4337 v0.7 hash with ETH signed message prefix, EOA private key
10. **Submit** — `eth_sendUserOperation` via relay bundler

### Cross-Client E2E Validation

**Every new client implementation MUST run cross-client E2E tests before release.** The test proves interoperability:

1. Generate a fresh BIP-39 mnemonic (clean slate)
2. New client stores a fact via relay
3. Wait ~35s for subgraph indexing
4. TypeScript MCP server recalls and decrypts the fact — must match
5. TypeScript MCP server stores a different fact
6. Wait ~35s for subgraph indexing
7. New client recalls and decrypts the TypeScript-stored fact — must match

**Bundle interop (required once a client supports `derived-bundle-v1`):** repeat the
7-step sequence with one side configured from a bundle and the other from the phrase,
in both directions. This proves the bundle path and the phrase path address the same
vault and produce mutually decryptable ciphertext.

**All E2E tests MUST hit the staging relay (`api-staging.totalreclaw.xyz`), never production.**

### Crypto Parity Validation

Before cross-client E2E, validate crypto parity offline:

1. Generate test vectors from TypeScript: `node --experimental-strip-types tests/parity/generate-fixtures.ts > fixtures.json`
2. New client derives keys from the test mnemonic → must match fixture values byte-for-byte
3. New client decrypts TypeScript-encrypted ciphertext → must produce original plaintext
4. New client generates blind indices → must match fixture values exactly
5. New client generates content fingerprint → must match fixture value
6. New client generates LSH bucket hashes → must match all 20 fixture values
7. New client derives a `derived-bundle-v1` from the test mnemonic → must match
   `tests/parity/fixtures/derived-bundle-v1.json` byte-for-byte, and configuring the
   client from that bundle must reproduce steps 2-6 identically to configuring it from
   the mnemonic.

See `python/tests/fixtures/crypto_vectors.json` for the fixture format and `tests/parity/cross-impl-test.ts` for the validation script.

## The forgotten list

The Hermes client and the OpenClaw plugin keep the list in the same file, so both use one limit: `FORGET_LIST_MAX_ENTRIES` = 500 entries. A client that drops old entries tells the user how many. An entry that cannot be read is skipped alone: the check still runs for the others.

## Reference Implementations

| Language | Location | Tests |
|----------|----------|-------|
| TypeScript (MCP) | `mcp/src/subgraph/` | `mcp/tests/` |
| TypeScript (OpenClaw) | `skill/plugin/` | `skill/plugin/tests/` |
| Python | `python/src/totalreclaw/` | `python/tests/` |
| Rust | `rust/` | `rust/tests/` |

The **TypeScript MCP server** (`mcp/src/subgraph/crypto.ts`) is the canonical crypto reference. All other implementations must produce identical output for identical inputs.
