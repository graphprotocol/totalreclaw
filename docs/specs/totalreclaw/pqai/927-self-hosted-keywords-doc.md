# #927 — Self-hosted mode: say that the server can read keywords

Issue: [#927](https://github.com/graphprotocol/totalreclaw/issues/927). Status: implementation spec (documentation only), draft 2026-12-18.
Decision (maintainer, 2026-12-15): document now that a self-hosted server can read keywords. Port keyed tags to self-hosted mode later.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P10, P16, §6.2).

## 1. Goal

Make every document that describes self-hosted mode say exactly what the server can learn. Remove the claims that it is "blind".

## 2. Non-goals

- No code change. Keyed tags for self-hosted mode (`@totalreclaw/client` and `server/`) are later work.
- The default-password problem in §7 needs a code fix. This spec records it; it does not fix it.

## 3. What a self-hosted server can learn (verified at `f6fe3594`)

The self-hosted path is the MCP server in HTTP mode → `@totalreclaw/client` → `server/` (FastAPI + PostgreSQL).

| Data | Source | What the operator learns |
|---|---|---|
| `blind_indices`: unkeyed `SHA-256(word)` and `SHA-256("stem:" + stem)` | `client/src/crypto/blind.ts:47-64`; stored as `TEXT[]` (`server/src/db/schema.sql:48`) | **Most words and stems of every memory.** Hashing a word list reverses them in seconds. |
| `blind_indices`: SHA-256 of LSH bucket ids | `client/src/index.ts:238-244` | Which memories are semantically similar. Not the content: the hyperplanes come from the user's secret LSH seed. |
| Search trapdoors | same functions, at query time | **The words of every search query**, the same way. |
| `decay_score` | `schema.sql:49` | The importance score of each memory, in clear. |
| `source`, `agent_id` | `schema.sql:52,58` | Which capture path wrote each memory, and which agent. |
| `created_at`, `updated_at`, `sequence_id`, `is_active`, `version` | `schema.sql:53-56` | When memories are written, changed and deleted. |
| `content_fp` | `schema.sql:57`; HMAC-SHA256 under `dedupKey` | Only whether two memories are exactly equal. Keyed, so not reversible. |
| `encrypted_blob` | `schema.sql:46`; XChaCha20-Poly1305 | Nothing beyond length. |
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

### 4.3 The same claim in managed-mode docs (recommended in the same PR)

The managed service has the same unkeyed tags until the keyed cutover (internal#573). These statements are false today:

| File | Current text | Replacement until the keyed cutover ships |
|---|---|---|
| `docs/SECURITY.md:74` | "the relay sees the trapdoor (a SHA-256 digest of query tokens), not the query text." | "the relay sees the trapdoors, which are unkeyed SHA-256 digests of the query's words. Anyone with a word list can reverse them. Keyed trapdoors replace them in an upcoming release." |
| `docs/architecture.md:103-109` | "What the relay never sees … Search query content" | Move "Search query content" to a new "What the relay can infer today" list, with the reason. |
| `docs/specs/totalreclaw/server.md:94-102` | "Trapdoor sets at query time / the query text"; "They do not recover any plaintext" | "They recover the keywords of facts and queries from unkeyed tags (until the keyed cutover), but no full memory text, embedding, key or phrase." |
| `README.md:35` | "The server never sees plaintext, even if fully compromised." | "The server never sees memory text, even if fully compromised." Then a footnote on tags until the cutover. |

When the keyed cutover ships, revert these to the stronger claims. Keep the historical note: tags written before the cutover stay reversible on chain forever.

### 4.4 CLAUDE.md

Add a Known Gaps row:

| Gap | Severity | Description |
|---|---|---|
| Self-hosted server can read keywords | MEDIUM | `@totalreclaw/client` writes unkeyed SHA-256 word and stem tags and cleartext importance, source and agent id to `server/`. The operator can recover keywords from tags and query trapdoors. Documented in `docs/guides/self-hosted-deployment.md`. Keyed tags for self-hosted mode are later work ([#927](https://github.com/graphprotocol/totalreclaw/issues/927)). |

## 5. Tests

- Docs only, so no new tests.
- A reviewer checks that no remaining public doc claims the self-hosted server is "blind" or "only sees ciphertext". Command: `grep -rniE "server[- ]blind|only ever sees ciphertext|never sees.*(query|search)" README.md docs/`. Every hit must be either corrected or about memory text only.

## 6. Feature-matrix rows

| Feature | Self-Hosted | Managed Service | Notes |
|---|:-:|:-:|---|
| Keyed search tags (operator cannot reverse keywords) | No | Pending (internal#573) | Self-hosted port is later work (#927). |

Add to the Storage Mode Support table.

## 7. Related finding: self-hosted MCP can derive keys from a fixed default password

Found by reading the code while writing this spec. Not confirmed by a test. Needs its own issue and a code fix.

- `getClient` (`mcp/src/index.ts:772-795`) calls `client.login(..., MASTER_PASSWORD || 'default-password', ...)` and `client.register(MASTER_PASSWORD || 'default-password')`.
- `MASTER_PASSWORD` is `process.env.TOTALRECLAW_RECOVERY_PHRASE` (`:175`).
- Self-hosted mode starts when `TOTALRECLAW_SELF_HOSTED=true` and `resolveMnemonic()` finds a phrase (`:2440-2443`). `resolveMnemonic` also reads the phrase from `credentials.json` (`:250-262`).
- So with the phrase in `credentials.json` and the environment variable unset, every key is `Argon2id("default-password", salt)`, and the salt is sent to the server at registration (`client/src/index.ts:158-182`).
- **Impact:** the server operator, or anyone who reads the server database, can derive the encryption key and read every memory.

Fix direction, for the new issue:
- `getClient` uses the resolved phrase, never a literal default.
- If no secret is available, refuse to start in self-hosted mode.
- Add a test that fails today.
- Users who are already affected need a re-key: export under the default password, re-register with a real secret, import.

## 8. Open questions for the maintainer

1. Correct the managed-mode claims (§4.3) now, before the keyed cutover? Recommended: yes. They are inaccurate today.
2. File §7 as its own issue now?
