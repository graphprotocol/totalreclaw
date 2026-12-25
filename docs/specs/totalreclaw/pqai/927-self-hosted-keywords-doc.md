# #927 — Self-hosted mode: say that the server can read keywords

Issue: [#927](https://github.com/graphprotocol/totalreclaw/issues/927). Status: implemented (documentation, §3–§6 and §8) in [#948](https://github.com/graphprotocol/totalreclaw/pull/948), 2026-12-22. §7 is a code fix, tracked in [#943](https://github.com/graphprotocol/totalreclaw/issues/943).
Decision (maintainer, 2026-12-15): document now that a self-hosted server can read keywords. Port keyed tags to self-hosted mode later.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P10, P16, §6.2).

## 1. Goal

Make every document that describes self-hosted mode say exactly what the server can learn. Remove the claims that it is "blind".

## 2. Non-goals

- No code change. Keyed tags for self-hosted mode (`@totalreclaw/client` and `server/`) are later work.
- The default-password problem in §7 needs a code fix, tracked in [#943](https://github.com/graphprotocol/totalreclaw/issues/943). This spec records it; it does not fix it.

## 3. What a self-hosted server can learn (verified at `f6fe3594`)

The self-hosted path is the MCP server in HTTP mode → `@totalreclaw/client` → `server/` (FastAPI + PostgreSQL).

| Data | Source | What the operator learns |
|---|---|---|
| `blind_indices`: unkeyed `SHA-256(word)` and `SHA-256("stem:" + stem)` | `client/src/crypto/blind.ts:47-64`; stored as `TEXT[]` (`server/src/db/schema.sql:48`) | **Most words and stems of every memory.** Hashing a word list reverses them in seconds. |
| `blind_indices`: SHA-256 of LSH bucket ids | `client/src/index.ts:238-244` | Which memories are semantically similar. Not the content: the hyperplanes come from the user's secret LSH seed. |
| Search trapdoors | same functions, at query time | **The words of every search query**, the same way. |
| `decay_score` | `schema.sql:49` | The importance score of each memory, in clear. |
| `source`, `agent_id` | `schema.sql:52,58` | Nothing today: the server has the columns, but `@totalreclaw/client` does not send them (`client/src/api/protobuf.ts`, `serializeStoreRequest`). |
| `is_active`, `version`, `created_at`, `updated_at`, `sequence_id` | `schema.sql:50-51,53-54,56` | When memories are written, changed and deleted. |
| `content_fp` | `schema.sql:57`; the server accepts it (`server/src/handlers/store.py:38`) | Nothing today. `@totalreclaw/client` never computes or sends it, so the column stays `NULL` (known gap #784 in CLAUDE.md). If a later client release sends it (HMAC-SHA256 under `dedupKey`), the server learns only which memories are exactly equal. |
| `encrypted_blob` | `schema.sql:47`; XChaCha20-Poly1305 | Nothing beyond length. |
| `users` row | `auth_key_hash`, `salt` | The KDF salt. Harmless with a strong secret, **not** harmless with the default password (§7). |

## 4. Documentation changes

### 4.1 `docs/guides/self-hosted-deployment.md`

**Line 6.** Replace "The client-side E2EE pipeline is identical in both modes — **your server only ever sees ciphertext and blind indices**, never plaintext." with:

> Memory text is encrypted on the client in both modes, and your server cannot decrypt it. **Your server can, however, learn most of the words in your memories and in your searches.** Self-hosted mode still uses unkeyed search tags (SHA-256 of each word), and a word list reverses them. See [What your server can see](#what-your-server-can-see). The managed service is moving to keyed tags; self-hosted mode will follow.

**Line 135.** Replace "The server is blind either way." with:

> The server cannot decrypt memories in either mode. In self-hosted mode it can read keywords from the search tags; see below.

**New section "What your server can see"**, before the configuration section:
- a plain-language version of the table in §3;
- one sentence on who this matters to: "If you run the server on hardware you control, this is your own data. If someone else operates it for you, they can read the keywords of your memories and searches."

### 4.2 Other files with the same claim

| File | Current text | Change |
|---|---|---|
| `docs/specs/totalreclaw/flows/07-storage-modes.md:11` | "The encryption, blind-indexing, and reranking stages are byte-identical on both paths" | Keep, and add: "Both paths currently use unkeyed tags; see [#927](https://github.com/graphprotocol/totalreclaw/issues/927)." When the managed keyed cutover ships, change it to say the stages differ. |
| `docs/specs/totalreclaw/flows/07-storage-modes.md:95` | "in self-hosted mode the client is server-blind against itself" | Replace "server-blind" with "protected against an operator who reads the database only to the extent that memory text is encrypted; keywords are not protected". |
| `docs/guides/feature-comparison.md:50` (self-hosted row) | — | Add a note: "The server can read keywords (unkeyed tags)." |
| `README.md:82` | "blind indices and LSH let the server find relevant memories without reading them" | Narrow it: "…without decrypting them. Search tags are being moved to keyed tags; until then a server operator can recover keywords from them." |
| `server/src/main.py:171-176` (OpenAPI description, "Server-Blind Design") | "Server only stores encrypted blobs and blind indices" | Rename the heading to "What the server sees". Keep the three "NEVER" lines (phrase, encryption key, plaintext memories: all true). Replace the last line with "Server stores encrypted blobs and search tags. The tags are unkeyed today, so the server can recover keywords from them." |
| `README.md:40` | "TotalReclaw can't read your data by design" | "TotalReclaw can't read your memories by design." Add a footnote on keywords in search tags until the keyed cutover. |

### 4.3 The same claim in managed-mode docs (recommended in the same PR)

The managed service has the same unkeyed tags until the keyed cutover (internal#573). These statements are false today. The first row is a pairing claim, not a tag claim; it is wrong today and belongs in the same PR:

| File | Current text | Replacement until the keyed cutover ships |
|---|---|---|
| `docs/SECURITY.md:70` | "encrypted with x25519 + XChaCha20-Poly1305 against the gateway's ephemeral public key" | "encrypted with X25519 + AES-256-GCM against the gateway's one-time public key". This is the v2 seal (#923 §3). Change it again when the v3 default ships (#922 §8). |
| `docs/SECURITY.md:74` | "the relay sees the trapdoor (a SHA-256 digest of query tokens), not the query text." | "the relay sees the trapdoors, which are unkeyed SHA-256 digests of the query's words. Anyone with a word list can reverse them. Keyed trapdoors replace them in an upcoming release." |
| `docs/architecture.md:103-109` | "What the relay never sees … Search query content" | Move "Search query content" to a new "What the relay can infer today" list, with the reason. |
| `docs/specs/totalreclaw/server.md:94-102` | "Trapdoor sets at query time / the query text"; "They do not recover any plaintext" | "They recover the keywords of facts and queries from unkeyed tags (until the keyed cutover), but no full memory text, embedding, key or phrase." |
| `README.md:35` | "The server never sees plaintext, even if fully compromised." | "The server never sees memory text, even if fully compromised." Then a footnote on tags until the cutover. |

When the keyed cutover ships, revert these to the stronger claims. Keep the historical note: tags written before the cutover stay reversible on chain forever.

### 4.4 CLAUDE.md

Correct the "Server-blind" line in Key Constraints (`CLAUDE.md:459`, "Server NEVER sees plaintext"): "Server never sees memory text, keys or the phrase. Search tags are unkeyed until the keyed cutover, so keywords are not hidden." Lines 8 and 20 ("Server never sees plaintext", "the client-side E2EE pipeline is identical for both") stay: they are about memory text and are true.

Add a Known Gaps row:

| Gap | Severity | Description |
|---|---|---|
| Self-hosted server can read keywords | MEDIUM | `@totalreclaw/client` writes unkeyed SHA-256 word and stem tags and cleartext importance to `server/`. The operator can recover keywords from tags and query trapdoors. Documented in `docs/guides/self-hosted-deployment.md`. Keyed tags for self-hosted mode are later work ([#927](https://github.com/graphprotocol/totalreclaw/issues/927)). |

## 5. Tests

- Docs only, so no new tests.
- A reviewer checks that no remaining public doc claims the self-hosted server is "blind" or "only sees ciphertext". Command: `grep -rniE "server[- ]blind|only ever sees ciphertext|never sees.*(query|search)" README.md docs/`. Every hit must be either corrected or about memory text only.

## 6. Feature-matrix rows

| Feature | Self-Hosted | Managed Service | Notes |
|---|:-:|:-:|---|
| Keyed search tags (operator cannot reverse keywords) | No | Pending (internal#573) | Self-hosted port is later work (#927). |

Add to the Storage Mode Support table.

## 7. Related finding: self-hosted MCP can derive keys from a fixed default password

**Closed 2026-12-25:** V1 has no self-hosted mode, and the MCP code described here is removed ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).

Filed as [#943](https://github.com/graphprotocol/totalreclaw/issues/943). Found by reading the code; not yet confirmed by a test. **A launch blocker** (plan §7): it is a classical break of memory confidentiality, and the fix is small.

- `getClient` (`mcp/src/index.ts:772-795`) calls `client.login(..., MASTER_PASSWORD || 'default-password', ...)` and `client.register(MASTER_PASSWORD || 'default-password')`.
- `MASTER_PASSWORD` is `process.env.TOTALRECLAW_RECOVERY_PHRASE` (`:175`).
- Self-hosted mode starts when `TOTALRECLAW_SELF_HOSTED=true` and `resolveMnemonic()` finds a phrase (`:2437-2443`). `resolveMnemonic` also reads the phrase from `credentials.json` (`:250-262`).
- So with the phrase in `credentials.json` and the environment variable unset, every key is `Argon2id("default-password", salt)`, and the salt is sent to the server at registration (`client/src/index.ts:158-182`).
- **Path mismatch that makes it worse.** `resolveMnemonic` reads `CREDENTIALS_PATH` (`~/.totalreclaw/credentials.json`). `getClient` reads its `userId` and `salt` from a **different** file: `process.env.TOTALRECLAW_CREDENTIALS_PATH || '/workspace/.totalreclaw/credentials.json'` (`:780`). So the phrase that enabled self-hosted mode and the account record that `getClient` logs in with can come from two different files. The fix must use one path.
- **Impact:** the server operator, or anyone who reads the server database, can derive the encryption key and read every memory.

Fix direction (for #943):
- `getClient` uses the resolved phrase, never a literal default.
- One credentials path for both reads.
- If no secret is available, refuse to start in self-hosted mode.
- Add a test that fails today.
- Users who are already affected need a re-key: export under the default password, re-register with a real secret, import.

## 8. Decisions (maintainer, 2026-12-22)

1. Correct the managed-mode claims (§4.3) now, before the keyed cutover.
