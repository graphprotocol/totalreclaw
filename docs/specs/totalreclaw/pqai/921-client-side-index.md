# #921 — Keyword search index off the public chain (design note)

Issue: [#921](https://github.com/graphprotocol/totalreclaw/issues/921). Status: design note, draft 2026-12-18. Not a build spec.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P10–P12).

## 1. Problem

Keyed tags (index scheme 1, `rust/totalreclaw-core/src/blind.rs:146-230`) stop dictionary attacks. They cannot stop what any deterministic tag leaks:

- **Equality.** Equal words give equal tags inside one vault. So tags reveal which facts share words (linkage) and how often each tag occurs (frequency).
- **Planted text.** An attacker who can get a known text stored (for example through a shared document the agent reads) learns that text's tags. They can then find every other fact that shares those words.
- **Permanence.** Tags on chain stay forever. A leak today cannot be fixed later.

The full fix is to publish no keyword tags. Each client downloads the vault's ciphertext by owner, as the vault app already does, decrypts it and searches a local index.

## 2. Why after launch

1. **It depends on the keyed cutover.** The issue says so explicitly, and the cutover is not finished (PRs [#847](https://github.com/graphprotocol/totalreclaw/pull/847) and [#848](https://github.com/graphprotocol/totalreclaw/pull/848) are drafts). Keyed tags remove the large, easy leak (dictionary reversal). This note removes the smaller, harder one.
2. **It changes the read path of every client.** That means sync, caching, cold start and memory use on agent hosts. It needs a benchmark against the `<140 ms p95 at 1M memories` target before anyone commits to it. That is weeks of work.
3. **No post-quantum urgency.** The residual leak is classical metadata. Quantum computers do not make it worse.

## 3. Sketch

### 3.1 Sizes

Estimates; measure before deciding.
- One fact on chain is about 2–4 KB: the encrypted claim plus a 640-dimension f16 embedding (1,280 bytes before encryption and encoding).
- 10,000 facts are about 20–40 MB. 1 million facts are about 2–4 GB.

### 3.2 Read path

| Vault size | Approach |
|---|---|
| Small and typical (≤ 50k facts) | Full sync into a local encrypted cache. Exact search: BM25 over decrypted text plus brute-force cosine over embeddings. 10k × 640 multiply-adds is a few milliseconds. |
| Very large (≥ 1M facts) | 1M embeddings take about 1.3 GB of RAM, which is too much for many agent hosts, and brute-force cosine is near the latency budget. Needs an approximate index (HNSW) or a fallback: keep a small number of **coarse keyed tags** on chain (for example, keyed LSH buckets truncated to a few bits) to prefilter. That is a bounded, documented leak, and a **permanent** one: tags published on chain cannot be retracted, even if a later release stops writing them. |

### 3.3 Sync and cache

- **Sync:** an incremental subgraph query by owner with a cursor (`createdAt` or block number, plus tombstones). The chain is the source of truth. Each agent host syncs on its own, so there is no index sharing between agents and no new trust relationship.
- **Cache at rest:** XChaCha20-Poly1305 under `HKDF(encryptionKey, "", "totalreclaw-local-index-v1")`, a new label. Never the raw `encryptionKey`: two existing local files make that mistake and are being fixed ([#945](https://github.com/graphprotocol/totalreclaw/issues/945)). It is stored in the client's state directory with the same permissions as `credentials.json`.
- **AAD and integrity.** Every encrypted record uses AAD = `"totalreclaw-local-index" || u8(format_version) || owner (20-byte Smart Account address) || u8(record_role)`, where `record_role` separates the fact records from the sync metadata. The sync cursor (last block or `createdAt`, last tombstone seen) and the record count are themselves an encrypted, authenticated record with the same AAD rule. So a cache file cannot be moved to another account, a record cannot change role, and a cursor cannot be rolled back or edited without the key. A record whose AAD does not match is a decryption failure.
- **Rollback.** An attacker with write access to the state directory can still replace the whole cache with an older, valid copy. The effect is bounded: the next sync re-reads from the older cursor and the chain repairs it. Tombstones are applied before results are served, so an old copy cannot bring a forgotten fact back after one sync. Record this limit; do not try to solve it locally.
- Rebuild the cache from chain on any decryption failure or version change.

### 3.4 Migration

- A new index scheme value (protobuf field 14, the next unused value) means "no keyword tags". `crypto.rs:33-36` already reserves "a new index scheme" for any change to the keyed labels, so do not assume the value 2.
- Clients stop writing tags. Old facts keep their tags on chain, which cannot be removed. Readers of scheme 2 ignore tags.
- Mixed vaults (unkeyed, keyed and tag-free facts) must keep working. The full-sync reader handles all three, because it does not use tags.

### 3.5 Relay and subgraph

- Reads by owner already exist (the vault app uses them).
- Large initial syncs need pagination and rate limits that fit the read quota. Today production runs read quotas in observe mode (CLAUDE.md, "Stripe-driven tiers").

## 4. Open questions for the maintainer

1. Is a bounded coarse-tag leak acceptable for very large vaults, or should large vaults wait for an approximate index?
2. Should the local encrypted cache also serve as the offline mode for agents? If yes, the rollback limit in §3.3 matters more, because there is no sync to repair it.
3. Benchmark owner: who measures full-sync time and the memory footprint at 10k, 100k and 1M facts?
