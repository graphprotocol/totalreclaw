//! BM25 + Cosine + RRF fusion reranker.
//!
//! Matches the TypeScript reranker in the MCP server.
//!
//! Parameters:
//! - BM25: k1=1.2, b=0.75
//! - RRF: k=60
//! - Intent-weighted fusion:
//!   - `intent_score = cosine(query_embedding, fact_embedding)`
//!   - `bm25_weight = 0.3 + 0.3 * (1 - intent_score)`
//!   - `cosine_weight = 0.3 + 0.3 * intent_score`
//!   - `final_score = bm25_weight * rrf_bm25 + cosine_weight * rrf_cosine`
//!
//! # Retrieval v2 Tier 1: source-weighted final score
//!
//! When [`RerankerConfig::apply_source_weights`] is true the final fused score
//! is multiplied by a provenance weight derived from [`MemorySource`] (or by
//! [`LEGACY_CLAIM_FALLBACK_WEIGHT`] when the candidate has no source field).
//!
//! See `docs/specs/totalreclaw/retrieval-v2.md` §Tier 1.
//!
//! # PRD-04 F1: pin boost
//!
//! When [`RerankerConfig::pin_boost`] is `Some(b)` with a finite `b > 1.0`
//! and the query has an embedding, the BM25 and cosine scores of every
//! candidate whose [`Candidate::pinned`] flag is set are multiplied by `b`
//! before the RRF ranks are computed. A pin therefore moves up only past
//! candidates whose relevance is within `b` of its own; an irrelevant pin
//! stays where it is. [`DEFAULT_PIN_BOOST`] is the value clients enable.
//! `None` — the default — leaves every score bit-for-bit unchanged. See
//! `docs/specs/totalreclaw/retrieval-v2.md` §Pin boost.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::claims::MemorySource;
use crate::Result;

/// BM25 parameters.
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;

/// RRF fusion parameter.
const RRF_K: f64 = 60.0;

/// Source-weight multipliers applied to the final fused score when
/// [`RerankerConfig::apply_source_weights`] is enabled.
///
/// **v2-lenient (core 2.4.0+, default):** bench-validated across 3+ corpora
/// per `docs/plans/2026-04-28-v2-lenient-promotion-proposal.md`. Net effect:
/// strictly improves on v1 when B1 entity-trapdoors are on (+3pp acc, +50pp
/// on assistant-source recall) and matches v1 when B1 is off — no loss on
/// any corpus measured (LongMemEval-500, Gemini, ChatGPT-export big-vault).
///
/// Values sourced from `docs/specs/totalreclaw/retrieval-v2.md` §Tier 1. The
/// array is sorted highest-to-lowest trust; values MUST NOT be edited without
/// updating the spec + recalibrating via the E13 retrieval benchmark.
pub const SOURCE_WEIGHTS: &[(MemorySource, f64)] = &[
    (MemorySource::User, 1.00),
    (MemorySource::UserInferred, 0.95),
    (MemorySource::Derived, 0.85),
    (MemorySource::External, 0.85),
    (MemorySource::Assistant, 0.85),
];

/// Legacy v1 source-weight multipliers retained for back-compat / spike work.
///
/// Pre-2.4.0 default. Kept exported so callers that want to compare v1 vs
/// v2-lenient ranking (e.g. the retrieval-benchmark harness) can opt in
/// without re-implementing the table. Production callers MUST use
/// [`SOURCE_WEIGHTS`] (v2-lenient).
pub const SOURCE_WEIGHTS_V1_LEGACY: &[(MemorySource, f64)] = &[
    (MemorySource::User, 1.00),
    (MemorySource::UserInferred, 0.90),
    (MemorySource::Derived, 0.70),
    (MemorySource::External, 0.70),
    (MemorySource::Assistant, 0.55),
];

/// Fallback weight applied to candidates that have no `source` field.
///
/// Used for legacy v0 claims written before Memory Taxonomy v1 introduced
/// the `source` axis. Value (0.85) sits below `user` (1.00) /
/// `user-inferred` (0.95) and equals the v2-lenient floor for
/// derived / external / assistant — mild penalty for unknown provenance
/// without erasing legacy data. (Under the prior v1 weight matrix, 0.85
/// sat between `user-inferred` 0.90 and `derived`/`external` 0.70; same
/// numeric value, slightly different relative position post-v2-lenient.)
pub const LEGACY_CLAIM_FALLBACK_WEIGHT: f64 = 0.85;

/// Return the source-weight multiplier for a known [`MemorySource`].
///
/// Unknown sources (should not happen once `from_str_lossy` has run) fall back
/// to [`LEGACY_CLAIM_FALLBACK_WEIGHT`].
pub fn source_weight(source: MemorySource) -> f64 {
    SOURCE_WEIGHTS
        .iter()
        .find(|(s, _)| *s == source)
        .map(|(_, w)| *w)
        .unwrap_or(LEGACY_CLAIM_FALLBACK_WEIGHT)
}

/// Recall boost clients enable for pinned candidates (PRD-04 F1 / DEP-5).
///
/// Equals [`crate::claims::PinConfig::default`]`().hard_boost`: the 1.5×
/// value signed off on 2026-04-28 (internal
/// `docs/plans/2026-04-28-f1-pin-ux-defaults.md`) as strong enough to lift
/// pinned facts about 50% above unpinned ones without making every pinned
/// fact rank first. On-wire pins are binary (`pin_status == "pinned"` /
/// `st == "p"`) and carry no pin timestamp, so the non-decaying hard-pin
/// value applies.
pub const DEFAULT_PIN_BOOST: f64 = 1.5;

/// Reranker runtime configuration.
///
/// v0 callers can stay with the legacy [`rerank`] API (no source awareness).
/// v1+ callers use [`rerank_with_config`] with `apply_source_weights = true`
/// so the final RRF score respects provenance per Retrieval v2 Tier 1.
///
/// The optional `bm25_weight_override` / `vector_weight_override` fields let
/// callers pin fixed fusion weights instead of the default intent-weighted
/// formula (`0.3 + 0.3*(1-intent)` / `0.3 + 0.3*intent`). Pass `None` for
/// both to get the original adaptive behaviour (am-4 tunable-weight surface).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RerankerConfig {
    /// When true, multiply the final fused score by the source-weight for each
    /// candidate. When false, behaviour is identical to the v0 [`rerank`] fn.
    pub apply_source_weights: bool,
    /// Optional fixed BM25 fusion weight (0.0..=1.0). Overrides the
    /// intent-weighted formula when `Some`. Default: `None` (adaptive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bm25_weight_override: Option<f64>,
    /// Optional fixed vector (cosine) fusion weight (0.0..=1.0). Overrides the
    /// intent-weighted formula when `Some`. Default: `None` (adaptive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_weight_override: Option<f64>,
    /// PRD-04 F1 / DEP-5: multiplier on the BM25 and cosine scores of
    /// candidates whose [`Candidate::pinned`] is true, applied before the
    /// RRF ranks are computed (never to the fused score). `None` (default),
    /// a non-finite value or a value `<= 1.0` is a no-op, and so is any call
    /// with an empty query embedding (Hermes auto-recall enables it with
    /// DEP-8). Reported `bm25_score` / `cosine_score` stay the raw values.
    /// Clients enable it with [`DEFAULT_PIN_BOOST`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_boost: Option<f64>,
}

impl Default for RerankerConfig {
    /// Defaults to v0-compatible behaviour (`apply_source_weights = false`,
    /// no pin boost) so pre-v1 callers can bump the core version without
    /// ranking drift.
    fn default() -> Self {
        RerankerConfig {
            apply_source_weights: false,
            bm25_weight_override: None,
            vector_weight_override: None,
            pin_boost: None,
        }
    }
}

/// A candidate fact for reranking.
#[derive(Clone, Serialize, Deserialize)]
pub struct Candidate {
    /// Unique identifier for the fact.
    pub id: String,
    /// Decrypted plaintext of the fact.
    pub text: String,
    /// Embedding vector of the fact.
    #[serde(deserialize_with = "vector_or_empty")]
    pub embedding: Vec<f32>,
    /// Timestamp (passed through to results).
    pub timestamp: String,
    /// Optional Memory Taxonomy v1 provenance source.
    ///
    /// If present AND [`RerankerConfig::apply_source_weights`] is true, the
    /// candidate's final score is multiplied by [`source_weight`]. Absent
    /// source yields [`LEGACY_CLAIM_FALLBACK_WEIGHT`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<MemorySource>,
    /// PRD-04 F1 / DEP-5: true when the fact is pinned (clients set it from
    /// `claims::is_pinned_json` on the decrypted blob). Only affects ranking
    /// when [`RerankerConfig::pin_boost`] is set. JSON key `pinned`; absent
    /// means false, and false is omitted on serialisation.
    #[serde(default, skip_serializing_if = "is_false")]
    pub pinned: bool,
}

/// Ids and lengths only, never memory text (#1008).
impl std::fmt::Debug for Candidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Candidate")
            .field("id", &self.id)
            .field("text_len", &self.text.len())
            .field("embedding_len", &self.embedding.len())
            .finish_non_exhaustive()
    }
}

/// A reranked result with scores.
#[derive(Clone, Serialize, Deserialize)]
pub struct RankedResult {
    /// Unique identifier.
    pub id: String,
    /// Decrypted plaintext.
    pub text: String,
    /// Final fused score (post source-weight multiplication if enabled; a pin
    /// boost acts through the ranks that feed it).
    pub score: f64,
    /// BM25 component score.
    pub bm25_score: f64,
    /// Cosine similarity score.
    pub cosine_score: f64,
    /// Timestamp (passed through from candidate).
    pub timestamp: String,
    /// Source-weight multiplier applied to `score` (1.0 when disabled or
    /// no source field). Useful for diagnostics / parity tests.
    #[serde(default, skip_serializing_if = "is_one_f64")]
    pub source_weight: f64,
}

/// Ids and lengths only, never memory text (#1008).
impl std::fmt::Debug for RankedResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RankedResult")
            .field("id", &self.id)
            .field("text_len", &self.text.len())
            .field("score", &self.score)
            .finish_non_exhaustive()
    }
}

fn is_one_f64(v: &f64) -> bool {
    (*v - 1.0).abs() < f64::EPSILON
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Rerank candidates using BM25 + Cosine + RRF fusion (v0-compatible).
///
/// This function does NOT apply source weights — call [`rerank_with_config`]
/// with `apply_source_weights = true` to enable Retrieval v2 Tier 1.
///
/// # Arguments
/// - `query` — The search query text
/// - `query_embedding` — The query's embedding vector
/// - `candidates` — Candidate facts to rerank
/// - `top_k` — Number of top results to return
///
/// # Returns
/// Top-K results sorted by descending fused score.
pub fn rerank(
    query: &str,
    query_embedding: &[f32],
    candidates: &[Candidate],
    top_k: usize,
) -> Result<Vec<RankedResult>> {
    rerank_with_config(
        query,
        query_embedding,
        candidates,
        top_k,
        RerankerConfig::default(),
    )
}

/// Rerank candidates using BM25 + Cosine + RRF fusion, honouring the supplied
/// [`RerankerConfig`].
///
/// When `config.apply_source_weights` is true the final RRF score is
/// multiplied by the per-candidate [`source_weight`] AFTER fusion and BEFORE
/// top-k truncation. Candidates with no `source` field receive
/// [`LEGACY_CLAIM_FALLBACK_WEIGHT`] so v0 vaults still rank sensibly during
/// the v0→v1 migration window.
///
/// All weights are deterministic — per `retrieval-v2.md` §cross-client, the
/// same inputs MUST produce the same top-k across TS/Python/Rust bindings.
pub fn rerank_with_config(
    query: &str,
    query_embedding: &[f32],
    candidates: &[Candidate],
    top_k: usize,
    config: RerankerConfig,
) -> Result<Vec<RankedResult>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Tokenize query
    let query_tokens = tokenize(query);

    // Build document frequency map: the number of candidates that contain each
    // token. Each token counts once per candidate (#1069), so `df <= N` and the
    // IDF is never negative.
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut doc_tokens: Vec<Vec<String>> = Vec::with_capacity(candidates.len());
    let mut total_doc_len: usize = 0;

    for candidate in candidates {
        let tokens = tokenize(&candidate.text);
        total_doc_len += tokens.len();
        let distinct: HashSet<&String> = tokens.iter().collect();
        for token in distinct {
            *df.entry(token.clone()).or_insert(0) += 1;
        }
        doc_tokens.push(tokens);
    }

    let avg_doc_len = total_doc_len as f64 / candidates.len() as f64;
    let n_docs = candidates.len() as f64;

    // Compute BM25 scores
    let mut bm25_scores: Vec<f64> = Vec::with_capacity(candidates.len());
    for tokens in &doc_tokens {
        let score = bm25_score(&query_tokens, tokens, &df, n_docs, avg_doc_len);
        bm25_scores.push(score);
    }

    // Compute cosine similarities
    let mut cosine_scores: Vec<f64> = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let sim = cosine_similarity_f32(query_embedding, &candidate.embedding);
        // NaN has no order: the sort below could panic and one broken vector
        // would fail the whole recall.
        cosine_scores.push(if sim.is_finite() { sim } else { 0.0 });
    }

    // PRD-04 F1 / DEP-5 pin boost. A pinned candidate's BM25 and cosine
    // scores are multiplied by the boost before ranking, so it moves up only
    // past candidates whose relevance is within the boost of its own. The
    // boost is NOT applied to the fused RRF score: RRF scores sit on a
    // `1 / (60 + rank)` floor, so 1.5x on the fused score lifts any candidate
    // ranked <= 31 on both signals above rank 1 -- in a small pool every pin
    // would rank first however irrelevant. Needs a query embedding (see
    // `RerankerConfig::pin_boost`). Without an active boost the ranking inputs
    // are the raw scores, so the no-boost path stays bit-identical.
    let pin_mult = match config.pin_boost {
        Some(b) if !query_embedding.is_empty() && b.is_finite() && b > 1.0 => Some(b),
        _ => None,
    };
    let boost_for_rank = |scores: &[f64]| -> Vec<f64> {
        scores
            .iter()
            .zip(candidates)
            .map(|(&s, c)| match pin_mult {
                Some(b) if c.pinned && s > 0.0 => s * b,
                _ => s,
            })
            .collect()
    };

    // Compute RRF ranks
    let bm25_ranks = compute_ranks(&boost_for_rank(&bm25_scores));
    let cosine_ranks = compute_ranks(&boost_for_rank(&cosine_scores));

    // Intent-weighted fusion
    let mut results: Vec<RankedResult> = Vec::with_capacity(candidates.len());
    for (i, candidate) in candidates.iter().enumerate() {
        let intent_score = cosine_scores[i].clamp(0.0, 1.0);
        let bm25_weight = config
            .bm25_weight_override
            .unwrap_or(0.3 + 0.3 * (1.0 - intent_score));
        let cosine_weight = config
            .vector_weight_override
            .unwrap_or(0.3 + 0.3 * intent_score);

        let rrf_bm25 = 1.0 / (RRF_K + bm25_ranks[i] as f64);
        let rrf_cosine = 1.0 / (RRF_K + cosine_ranks[i] as f64);

        let fused = bm25_weight * rrf_bm25 + cosine_weight * rrf_cosine;

        // Tier 1 source weighting (post-fusion, pre-truncation).
        let src_weight = if config.apply_source_weights {
            match candidate.source {
                Some(src) => source_weight(src),
                None => LEGACY_CLAIM_FALLBACK_WEIGHT,
            }
        } else {
            1.0
        };

        let final_score = fused * src_weight;

        results.push(RankedResult {
            id: candidate.id.clone(),
            text: candidate.text.clone(),
            score: final_score,
            bm25_score: bm25_scores[i],
            cosine_score: cosine_scores[i],
            timestamp: candidate.timestamp.clone(),
            source_weight: src_weight,
        });
    }

    // Sort by descending score, breaking ties deterministically on id so the
    // cross-client parity guarantee holds even when two candidates collide.
    results.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });

    // Take top K
    results.truncate(top_k);

    Ok(results)
}

/// Compute BM25 score for a single document.
fn bm25_score(
    query_tokens: &[String],
    doc_tokens: &[String],
    df: &HashMap<String, usize>,
    n_docs: f64,
    avg_doc_len: f64,
) -> f64 {
    let doc_len = doc_tokens.len() as f64;

    // Count term frequencies in document
    let mut tf: HashMap<&str, usize> = HashMap::new();
    for token in doc_tokens {
        *tf.entry(token.as_str()).or_insert(0) += 1;
    }

    let mut score = 0.0;
    for qt in query_tokens {
        let term_freq = *tf.get(qt.as_str()).unwrap_or(&0) as f64;
        if term_freq == 0.0 {
            continue;
        }

        let doc_freq = *df.get(qt.as_str()).unwrap_or(&0) as f64;
        // IDF: log((N - df + 0.5) / (df + 0.5) + 1)
        let idf = ((n_docs - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();

        // BM25 TF component
        let tf_component = (term_freq * (BM25_K1 + 1.0))
            / (term_freq + BM25_K1 * (1.0 - BM25_B + BM25_B * doc_len / avg_doc_len));

        score += idf * tf_component;
    }

    score
}

/// Simple tokenization for BM25 (lowercase, split on non-alphanumeric).
fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.len() >= 2)
        .map(|s| s.to_string())
        .collect()
}

/// Cosine similarity between two f32 vectors.
pub fn cosine_similarity_f32(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }

    let mut dot: f64 = 0.0;
    let mut norm_a: f64 = 0.0;
    let mut norm_b: f64 = 0.0;

    for (x, y) in a.iter().zip(b.iter()) {
        let x = *x as f64;
        let y = *y as f64;
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }

    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom == 0.0 {
        0.0
    } else {
        dot / denom
    }
}

/// `deserialize_with` for the vector of one row in a list. A stored vector with
/// a number that is not finite arrives as JSON with `null` elements
/// (`JSON.stringify`): that vector is read as empty, so that one bad row does not
/// stop the whole call.
pub(crate) fn vector_or_empty<'de, D, T>(deserializer: D) -> std::result::Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let elements = Vec::<Option<T>>::deserialize(deserializer)?;
    Ok(elements.into_iter().collect::<Option<Vec<T>>>().unwrap_or_default())
}

/// The same for an optional vector: with a `null` element it is absent.
pub(crate) fn vector_or_none<'de, D, T>(deserializer: D) -> std::result::Result<Option<Vec<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let elements = Option::<Vec<Option<T>>>::deserialize(deserializer)?;
    Ok(elements.and_then(|e| e.into_iter().collect()))
}

/// Compute 1-based ranks from scores (highest score = rank 1).
///
/// Ties use **competition ranking** (aka "1224" ranking): candidates with
/// equal scores share the lowest rank in their tied group. This is critical
/// for the source-weighted reranker — without it, two identical candidates
/// receive different RRF positions purely because of input-order, which
/// breaks cross-client parity and the "uniform multiplier preserves order"
/// invariant.
fn compute_ranks(scores: &[f64]) -> Vec<usize> {
    let mut indexed: Vec<(usize, f64)> = scores.iter().copied().enumerate().collect();
    indexed.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let mut ranks = vec![0usize; scores.len()];
    let mut current_rank = 1usize;
    for (i, (idx, score)) in indexed.iter().enumerate() {
        if i > 0 {
            let prev_score = indexed[i - 1].1;
            // Only advance the rank if the score strictly dropped from the
            // previous position. Equal scores share a rank.
            if (score - prev_score).abs() > 0.0 {
                current_rank = i + 1;
            }
        }
        ranks[*idx] = current_rank;
    }
    ranks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bm25_basic() {
        let query_tokens = tokenize("dark mode preference");
        let doc_tokens = tokenize("The user prefers dark mode in all applications");

        let mut df: HashMap<String, usize> = HashMap::new();
        for t in doc_tokens.iter().collect::<HashSet<_>>() {
            *df.entry(t.clone()).or_insert(0) += 1;
        }

        let score = bm25_score(
            &query_tokens,
            &doc_tokens,
            &df,
            1.0,
            doc_tokens.len() as f64,
        );
        assert!(
            score > 0.0,
            "BM25 score should be positive for matching terms"
        );
    }

    #[test]
    fn test_cosine_similarity() {
        let a = vec![1.0f32, 0.0, 0.0];
        let b = vec![1.0f32, 0.0, 0.0];
        assert!((cosine_similarity_f32(&a, &b) - 1.0).abs() < 1e-10);

        let c = vec![0.0f32, 1.0, 0.0];
        assert!(cosine_similarity_f32(&a, &c).abs() < 1e-10);
    }

    #[test]
    fn test_rerank_returns_top_k() {
        let candidates: Vec<Candidate> = (0..10)
            .map(|i| Candidate {
                id: format!("fact_{}", i),
                text: format!("fact number {} about dark mode preferences", i),
                embedding: vec![i as f32 / 10.0; 4],
                timestamp: String::new(),
                source: None,
                pinned: false,
            })
            .collect();

        let query_embedding = vec![0.5f32; 4];
        let results = rerank("dark mode", &query_embedding, &candidates, 3).unwrap();

        assert_eq!(results.len(), 3);
        // Scores should be in descending order
        for i in 0..results.len() - 1 {
            assert!(results[i].score >= results[i + 1].score);
        }
    }

    #[test]
    fn test_rerank_empty() {
        let results = rerank("query", &[0.5f32; 4], &[], 3).unwrap();
        assert!(results.is_empty());
    }

    #[test]
    fn test_intent_weighting() {
        // High cosine similarity -> higher cosine weight
        let intent_score = 0.9;
        let bm25_weight = 0.3 + 0.3 * (1.0 - intent_score);
        let cosine_weight = 0.3 + 0.3 * intent_score;
        assert!(cosine_weight > bm25_weight);
        // bm25_weight + cosine_weight = 0.3 + 0.3*(1-s) + 0.3 + 0.3*s = 0.9
        assert!(((bm25_weight + cosine_weight) - 0.9_f64).abs() < 1e-10);

        // Low cosine similarity -> higher bm25 weight
        let intent_score = 0.1;
        let bm25_weight = 0.3 + 0.3 * (1.0 - intent_score);
        let cosine_weight = 0.3 + 0.3 * intent_score;
        assert!(bm25_weight > cosine_weight);
    }

    // === Retrieval v2 Tier 1: source-weighted reranking ===

    fn cand(id: &str, text: &str, embedding: Vec<f32>, source: Option<MemorySource>) -> Candidate {
        Candidate {
            id: id.to_string(),
            text: text.to_string(),
            embedding,
            timestamp: String::new(),
            source,
            pinned: false,
        }
    }

    #[test]
    fn test_source_weight_table_matches_spec() {
        // v2-lenient (core 2.4.0+) — per docs/specs/totalreclaw/retrieval-v2.md §Tier 1.
        assert_eq!(source_weight(MemorySource::User), 1.00);
        assert_eq!(source_weight(MemorySource::UserInferred), 0.95);
        assert_eq!(source_weight(MemorySource::Derived), 0.85);
        assert_eq!(source_weight(MemorySource::External), 0.85);
        assert_eq!(source_weight(MemorySource::Assistant), 0.85);
    }

    #[test]
    fn test_source_weights_v1_legacy_preserved() {
        // Legacy v1 const kept exported for back-compat / benchmark spike work.
        // Production callers must not consume this — use [`SOURCE_WEIGHTS`].
        let v1: std::collections::HashMap<_, _> =
            SOURCE_WEIGHTS_V1_LEGACY.iter().copied().collect();
        assert_eq!(v1[&MemorySource::User], 1.00);
        assert_eq!(v1[&MemorySource::UserInferred], 0.90);
        assert_eq!(v1[&MemorySource::Derived], 0.70);
        assert_eq!(v1[&MemorySource::External], 0.70);
        assert_eq!(v1[&MemorySource::Assistant], 0.55);
    }

    #[test]
    fn test_reranker_config_default_is_v0_compat() {
        assert!(!RerankerConfig::default().apply_source_weights);
    }

    #[test]
    fn test_rerank_source_weight_flag_off_matches_default() {
        // Two candidates with different sources; flag OFF must ignore the source.
        let candidates = vec![
            cand(
                "u",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
            cand(
                "a",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let off = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: false,
                ..Default::default()
            },
        )
        .unwrap();
        let default = rerank("dark mode", &query_embedding, &candidates, 10).unwrap();

        // Scores must match one-for-one when flag is OFF.
        assert_eq!(off.len(), default.len());
        for (a, b) in off.iter().zip(default.iter()) {
            assert!(
                (a.score - b.score).abs() < 1e-12,
                "flag off should equal v0 behaviour"
            );
            assert!((a.source_weight - 1.0).abs() < 1e-12, "no weight applied");
        }
    }

    #[test]
    fn test_rerank_source_weight_promotes_user_over_assistant_on_tie() {
        // Two candidates with IDENTICAL base scores (same text, same embedding).
        // With flag ON the user-authored fact must outrank the assistant-authored one.
        let candidates = vec![
            cand(
                "a",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
            cand(
                "u",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let ranked = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(ranked.len(), 2);
        assert_eq!(
            ranked[0].id, "u",
            "user source must outrank assistant on base-score tie"
        );
        assert_eq!(ranked[1].id, "a");
        // Sanity-check the per-result source_weight field (v2-lenient).
        assert!((ranked[0].source_weight - 1.00).abs() < 1e-12);
        assert!((ranked[1].source_weight - 0.85).abs() < 1e-12);
        // Assistant score must be ~85% of user score on tie (v2-lenient ratio).
        let ratio = ranked[1].score / ranked[0].score;
        assert!(
            (ratio - 0.85).abs() < 1e-6,
            "assistant/user ratio should equal 0.85 (v2-lenient), got {}",
            ratio
        );
    }

    #[test]
    fn test_rerank_source_weight_assistant_score_never_zero() {
        // Spec §Tier 1: "Never drop to zero — all facts remain eligible for
        // top-k." Assistant source must still retain a positive score.
        let candidates = vec![cand(
            "a",
            "dark mode preference",
            vec![0.9f32, 0.1, 0.0, 0.0],
            Some(MemorySource::Assistant),
        )];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];
        let ranked = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ranked.len(), 1);
        assert!(
            ranked[0].score > 0.0,
            "assistant score must not drop to zero"
        );
        assert!((ranked[0].source_weight - 0.85).abs() < 1e-12);
    }

    #[test]
    fn test_rerank_source_weight_preserves_base_score_multiplier() {
        // Invariant: with flag ON, score = fused_score * source_weight.
        // Easy way to verify: run with flag OFF to get fused_score, then
        // compare against ON * source_weight.
        let candidates = vec![
            cand(
                "asst",
                "dark mode preference is set",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
            cand(
                "user",
                "dark mode preference is set",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
            cand(
                "derived",
                "dark mode preference is set",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Derived),
            ),
            cand(
                "ext",
                "dark mode preference is set",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::External),
            ),
            cand(
                "inferred",
                "dark mode preference is set",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::UserInferred),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let off = rerank_with_config(
            "dark mode preference",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: false,
                ..Default::default()
            },
        )
        .unwrap();
        let on = rerank_with_config(
            "dark mode preference",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();

        // Each candidate's ON score == OFF score * source_weight.
        let off_map: std::collections::HashMap<_, _> =
            off.iter().map(|r| (r.id.clone(), r.score)).collect();
        for r in &on {
            let expected = off_map[&r.id] * r.source_weight;
            assert!(
                (r.score - expected).abs() < 1e-12,
                "id={}: expected score {} * {} = {}, got {}",
                r.id,
                off_map[&r.id],
                r.source_weight,
                expected,
                r.score
            );
        }

        // v2-lenient canonical ordering: user (1.00) > inferred (0.95) >
        // derived / ext / assistant (all 0.85). All base scores are equal, so
        // source weight is the only discriminator. Three-way 0.85 tie resolves
        // via stable input-order tie-break — assistant entered as "asst"
        // candidate first in the vec above, before derived + ext.
        let ids: Vec<_> = on.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids[0], "user");
        assert_eq!(ids[1], "inferred");
        // Three-way 0.85 tie (asst / derived / ext) — order is
        // implementation-defined but stable. Assert membership of the tail
        // rather than a specific permutation.
        let tail: std::collections::HashSet<&str> = ids[2..5].iter().copied().collect();
        let expected_tail: std::collections::HashSet<&str> =
            ["asst", "derived", "ext"].iter().copied().collect();
        assert_eq!(
            tail, expected_tail,
            "v2-lenient: asst/derived/ext tie at 0.85 — all three must occupy the tail"
        );
    }

    #[test]
    fn test_rerank_legacy_claim_without_source_uses_fallback_weight() {
        let candidates = vec![
            cand(
                "legacy",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                None,
            ),
            cand(
                "asst",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
            cand(
                "user",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let ranked = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();

        // v2-lenient: legacy fallback (0.85) ties with assistant (0.85), both
        // ranked under user (1.00). User must come first; legacy + assistant
        // tie at second/third on stable tie-break.
        assert_eq!(ranked[0].id, "user");
        let tail: std::collections::HashSet<&str> =
            [ranked[1].id.as_str(), ranked[2].id.as_str()].into_iter().collect();
        let expected_tail: std::collections::HashSet<&str> =
            ["legacy", "asst"].into_iter().collect();
        assert_eq!(
            tail, expected_tail,
            "v2-lenient: legacy + assistant tie at 0.85 — both must occupy the tail"
        );
        // Whichever of legacy/asst placed second must carry the correct weight.
        for r in &ranked[1..=2] {
            if r.id == "legacy" {
                assert!((r.source_weight - LEGACY_CLAIM_FALLBACK_WEIGHT).abs() < 1e-12);
            } else {
                assert!((r.source_weight - 0.85).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn test_rerank_source_weight_stable_on_all_assistant_candidates() {
        // If every candidate is assistant-source the ordering must still reflect
        // the base-score differences (uniform multiplier, no instability).
        let candidates = vec![
            cand(
                "low",
                "weak signal",
                vec![0.0f32, 0.0, 1.0, 0.0],
                Some(MemorySource::Assistant),
            ),
            cand(
                "mid",
                "medium signal dark mode",
                vec![0.5f32, 0.5, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
            cand(
                "hi",
                "very strong dark mode signal",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::Assistant),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let off = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: false,
                ..Default::default()
            },
        )
        .unwrap();
        let on = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();

        // The ORDERING must be identical between flag on & off — uniform multiplier.
        let ids_off: Vec<_> = off.iter().map(|r| r.id.clone()).collect();
        let ids_on: Vec<_> = on.iter().map(|r| r.id.clone()).collect();
        assert_eq!(
            ids_off, ids_on,
            "uniform source must not change relative ordering"
        );

        // And every score in the weighted run must equal the unweighted score times 0.85
        // (v2-lenient assistant weight).
        for (w, u) in on.iter().zip(off.iter()) {
            assert!((w.score - u.score * 0.85).abs() < 1e-12);
            assert!((w.source_weight - 0.85).abs() < 1e-12);
        }
    }

    #[test]
    fn test_rerank_deterministic_id_tiebreak() {
        // When two candidates produce identical final scores the tiebreak MUST be
        // deterministic (ascending id) so cross-client parity holds.
        let candidates = vec![
            cand(
                "zzz",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
            cand(
                "aaa",
                "dark mode preference",
                vec![0.9f32, 0.1, 0.0, 0.0],
                Some(MemorySource::User),
            ),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let ranked = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();

        // Tied scores — ascending id wins.
        assert_eq!(ranked[0].id, "aaa");
        assert_eq!(ranked[1].id, "zzz");
    }

    #[test]
    fn test_candidate_source_field_serde_roundtrip() {
        let candidates = vec![
            Candidate {
                id: "1".into(),
                text: "hi".into(),
                embedding: vec![0.1f32, 0.2],
                timestamp: "2026-04-17T00:00:00Z".into(),
                source: Some(MemorySource::User),
                pinned: false,
            },
            Candidate {
                id: "2".into(),
                text: "legacy".into(),
                embedding: vec![0.1f32, 0.2],
                timestamp: String::new(),
                source: None,
                pinned: false,
            },
        ];
        let json = serde_json::to_string(&candidates).unwrap();
        assert!(json.contains("\"source\":\"user\""));
        // Legacy candidate should not serialize a null source field (skip_serializing_if).
        assert!(!json.contains("\"source\":null"));
        let back: Vec<Candidate> = serde_json::from_str(&json).unwrap();
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].source, Some(MemorySource::User));
        assert_eq!(back[1].source, None);
    }

    #[test]
    fn test_rerank_empty_with_flag_on_returns_empty() {
        let results = rerank_with_config(
            "query",
            &[0.5f32; 4],
            &[],
            3,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(results.is_empty());
    }

    #[test]
    fn test_ranked_result_preserves_source_weight_field() {
        let candidates = vec![cand(
            "u",
            "hello world",
            vec![0.5f32, 0.5],
            Some(MemorySource::User),
        )];
        let ranked = rerank_with_config(
            "hello",
            &[0.5f32, 0.5],
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ranked.len(), 1);
        assert!((ranked[0].source_weight - 1.0).abs() < 1e-12);
    }

    #[test]
    fn test_weight_override_bm25_only() {
        // With bm25_weight_override=1.0 and vector_weight_override=0.0,
        // the BM25 rank should dominate the fused score.
        let candidates = vec![
            cand("bm25_match", "dark mode preference setting", vec![0.0f32; 4], None),
            cand("cosine_match", "unrelated text", vec![0.9f32, 0.1, 0.0, 0.0], None),
        ];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];
        let ranked = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: false,
                bm25_weight_override: Some(1.0),
                vector_weight_override: Some(0.0),
                pin_boost: None,
            },
        )
        .unwrap();
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].id, "bm25_match", "BM25-only weighting must surface textual match");
    }

    #[test]
    fn test_weight_override_defaults_to_adaptive_when_none() {
        let candidates = vec![cand(
            "c",
            "dark mode preference",
            vec![0.9f32, 0.1, 0.0, 0.0],
            None,
        )];
        let query_embedding = vec![0.9f32, 0.1, 0.0, 0.0];

        let adaptive = rerank("dark mode", &query_embedding, &candidates, 10).unwrap();
        let explicit_none = rerank_with_config(
            "dark mode",
            &query_embedding,
            &candidates,
            10,
            RerankerConfig {
                apply_source_weights: false,
                bm25_weight_override: None,
                vector_weight_override: None,
                pin_boost: None,
            },
        )
        .unwrap();

        assert_eq!(adaptive.len(), 1);
        assert_eq!(explicit_none.len(), 1);
        assert!(
            (adaptive[0].score - explicit_none[0].score).abs() < 1e-12,
            "None overrides must produce identical scores to the v0 adaptive path"
        );
    }

    #[test]
    fn test_reranker_config_serde_skips_none_overrides() {
        let cfg = RerankerConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(!json.contains("bm25_weight_override"), "None fields must be omitted from JSON");
        assert!(!json.contains("vector_weight_override"), "None fields must be omitted from JSON");

        let cfg_with = RerankerConfig {
            apply_source_weights: false,
            bm25_weight_override: Some(0.7),
            vector_weight_override: Some(0.3),
            pin_boost: None,
        };
        let json2 = serde_json::to_string(&cfg_with).unwrap();
        assert!(json2.contains("0.7"));
        assert!(json2.contains("0.3"));

        let back: RerankerConfig = serde_json::from_str(&json2).unwrap();
        assert_eq!(back.bm25_weight_override, Some(0.7));
        assert_eq!(back.vector_weight_override, Some(0.3));
    }

    // === PRD-04 F1 / DEP-5: pin boost ===

    fn cand_pinned(id: &str, text: &str, embedding: Vec<f32>, pinned: bool) -> Candidate {
        Candidate {
            id: id.to_string(),
            text: text.to_string(),
            embedding,
            timestamp: String::new(),
            source: None,
            pinned,
        }
    }

    /// No candidate shares a token with the query "zulu", so BM25 ties every
    /// candidate and cosine alone orders them a > b > c > p > e > f.
    /// Mirrored in python/tests/test_reranker_pin_boost.py and
    /// mcp/tests/reranker-pin-boost.test.ts — change all three together.
    fn pin_fixture(p_pinned: bool) -> Vec<Candidate> {
        vec![
            cand_pinned("a", "alpha note", vec![1.0, 0.0, 0.0, 0.0], false),
            cand_pinned("b", "bravo note", vec![0.9, 0.1, 0.0, 0.0], false),
            cand_pinned("c", "charlie note", vec![0.8, 0.2, 0.0, 0.0], false),
            cand_pinned("p", "papa note", vec![0.7, 0.3, 0.0, 0.0], p_pinned),
            cand_pinned("e", "echo note", vec![0.6, 0.4, 0.0, 0.0], false),
            cand_pinned("f", "foxtrot note", vec![0.5, 0.5, 0.0, 0.0], false),
        ]
    }

    const PIN_QUERY: &str = "zulu";
    const PIN_QUERY_EMBEDDING: [f32; 4] = [1.0, 0.0, 0.0, 0.0];

    fn boosted() -> RerankerConfig {
        RerankerConfig {
            pin_boost: Some(DEFAULT_PIN_BOOST),
            ..Default::default()
        }
    }

    fn ids(results: &[RankedResult]) -> Vec<String> {
        results.iter().map(|r| r.id.clone()).collect()
    }

    fn assert_bit_identical(x: &[RankedResult], y: &[RankedResult]) {
        assert_eq!(ids(x), ids(y));
        for (a, b) in x.iter().zip(y.iter()) {
            assert_eq!(a.score.to_bits(), b.score.to_bits(), "score drift on {}", a.id);
        }
    }

    #[test]
    fn test_default_pin_boost_is_the_signed_off_hard_pin_value() {
        assert_eq!(DEFAULT_PIN_BOOST, 1.5);
        assert_eq!(DEFAULT_PIN_BOOST, crate::claims::PinConfig::default().hard_boost);
    }

    #[test]
    fn test_reranker_config_default_has_no_pin_boost() {
        assert_eq!(RerankerConfig::default().pin_boost, None);
    }

    #[test]
    fn test_pin_boost_lifts_pinned_candidate_just_outside_top_k_into_top_k() {
        let without = rerank_with_config(
            PIN_QUERY,
            &PIN_QUERY_EMBEDDING,
            &pin_fixture(true),
            3,
            RerankerConfig::default(),
        )
        .unwrap();
        assert_eq!(ids(&without), vec!["a", "b", "c"], "p must sit just outside the top 3 without a boost");

        let with = rerank_with_config(PIN_QUERY, &PIN_QUERY_EMBEDDING, &pin_fixture(true), 3, boosted()).unwrap();
        assert_eq!(ids(&with), vec!["p", "a", "b"]);
    }

    #[test]
    fn test_pin_boost_leaves_unpinned_candidates_bit_identical() {
        let base = rerank_with_config(
            PIN_QUERY,
            &PIN_QUERY_EMBEDDING,
            &pin_fixture(false),
            6,
            RerankerConfig::default(),
        )
        .unwrap();
        let with = rerank_with_config(PIN_QUERY, &PIN_QUERY_EMBEDDING, &pin_fixture(false), 6, boosted()).unwrap();
        assert_bit_identical(&base, &with);
    }

    #[test]
    fn test_pin_boost_none_leaves_pinned_candidates_bit_identical() {
        let unpinned = rerank_with_config(
            PIN_QUERY,
            &PIN_QUERY_EMBEDDING,
            &pin_fixture(false),
            6,
            RerankerConfig::default(),
        )
        .unwrap();
        let pinned = rerank_with_config(
            PIN_QUERY,
            &PIN_QUERY_EMBEDDING,
            &pin_fixture(true),
            6,
            RerankerConfig::default(),
        )
        .unwrap();
        assert_bit_identical(&unpinned, &pinned);
    }

    #[test]
    fn test_pin_boost_non_finite_or_not_above_one_is_a_no_op() {
        let base = rerank_with_config(
            PIN_QUERY,
            &PIN_QUERY_EMBEDDING,
            &pin_fixture(true),
            6,
            RerankerConfig::default(),
        )
        .unwrap();
        for b in [1.0, 0.5, 0.0, -2.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let got = rerank_with_config(
                PIN_QUERY,
                &PIN_QUERY_EMBEDDING,
                &pin_fixture(true),
                6,
                RerankerConfig {
                    pin_boost: Some(b),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_bit_identical(&base, &got);
        }
    }

    #[test]
    fn test_pin_boost_is_ignored_without_query_embedding() {
        // Lexical-only recall (Hermes auto-recall today) gets no boost; DEP-8
        // decides whether it should.
        let base = rerank_with_config("alpha", &[], &pin_fixture(true), 6, RerankerConfig::default()).unwrap();
        let with = rerank_with_config("alpha", &[], &pin_fixture(true), 6, boosted()).unwrap();
        assert_bit_identical(&base, &with);
        assert_eq!(with[0].id, "a", "the lexical match stays first");
    }

    #[test]
    fn test_pin_boost_does_not_surface_an_irrelevant_pinned_fact() {
        // 60 facts that match the query lexically and semantically plus one
        // pinned fact that matches neither: 1.5x must not put it in the top 8.
        // A pin raises rank; it does not add a fact to every recall.
        let mut candidates: Vec<Candidate> = (0..60)
            .map(|i| {
                cand_pinned(
                    &format!("m{:02}", i),
                    &format!("dark mode setting {}", i + 10),
                    vec![1.0, i as f32 * 0.01, 0.0, 0.0],
                    false,
                )
            })
            .collect();
        candidates.push(cand_pinned(
            "pin",
            "grocery list for saturday",
            vec![0.0, 1.0, 0.0, 0.0],
            true,
        ));
        let got = rerank_with_config("dark mode", &[1.0, 0.0, 0.0, 0.0], &candidates, 8, boosted()).unwrap();
        assert_eq!(got.len(), 8);
        assert!(
            got.iter().all(|r| r.id != "pin"),
            "irrelevant pinned fact entered the top 8: {:?}",
            ids(&got)
        );
    }

    #[test]
    fn test_pin_boost_does_not_surface_an_irrelevant_pinned_fact_in_a_small_pool() {
        // Same shape as above with 14 matching facts instead of 60. RRF scores
        // sit on a 1/(60 + rank) floor, so a 1.5x multiplier on the fused score
        // lifts any candidate ranked <= 31 on both signals above rank 1: in a
        // pool this small, every pinned candidate would rank first however
        // irrelevant it is. The boost must scale relevance, not the RRF score.
        let mut candidates: Vec<Candidate> = (0..14)
            .map(|i| {
                cand_pinned(
                    &format!("m{:02}", i),
                    &format!("dark mode setting {}", i + 10),
                    vec![1.0, i as f32 * 0.01, 0.0, 0.0],
                    false,
                )
            })
            .collect();
        candidates.push(cand_pinned(
            "pin",
            "grocery list for saturday",
            vec![0.0, 1.0, 0.0, 0.0],
            true,
        ));
        let got = rerank_with_config("dark mode", &[1.0, 0.0, 0.0, 0.0], &candidates, 8, boosted()).unwrap();
        assert!(
            got.iter().all(|r| r.id != "pin"),
            "irrelevant pinned fact entered the top 8: {:?}",
            ids(&got)
        );
    }

    #[test]
    fn test_pin_boost_lifts_a_pin_only_past_candidates_it_is_within_1_5x_of() {
        // The pin's cosine is 0.6; the others are 0.95 and 0.8. With the boost
        // its ranking cosine is 0.9: above 0.8, still below 0.95. BM25 ties
        // (no query token matches), so cosine alone orders the result.
        let candidates = vec![
            cand_pinned("hi", "alpha note", vec![0.95, (1.0f32 - 0.95 * 0.95).sqrt(), 0.0, 0.0], false),
            cand_pinned("mid", "bravo note", vec![0.8, 0.6, 0.0, 0.0], false),
            cand_pinned("pin", "papa note", vec![0.6, 0.8, 0.0, 0.0], true),
        ];
        let base = rerank_with_config("zulu", &[1.0, 0.0, 0.0, 0.0], &candidates, 3, RerankerConfig::default()).unwrap();
        assert_eq!(ids(&base), vec!["hi", "mid", "pin"]);
        let with = rerank_with_config("zulu", &[1.0, 0.0, 0.0, 0.0], &candidates, 3, boosted()).unwrap();
        assert_eq!(ids(&with), vec!["hi", "pin", "mid"]);
        let pin = with.iter().find(|r| r.id == "pin").unwrap();
        assert!((pin.cosine_score - 0.6).abs() < 1e-6, "cosine_score reports the raw similarity");
    }

    #[test]
    fn test_pin_boost_composes_with_source_weights() {
        // Two identical user-sourced facts: the pinned one wins the tie, and
        // source weighting still applies to both.
        let other = cand("o", "dark mode preference", vec![0.9, 0.1, 0.0, 0.0], Some(MemorySource::User));
        let mut pinned = cand("z", "dark mode preference", vec![0.9, 0.1, 0.0, 0.0], Some(MemorySource::User));
        pinned.pinned = true;
        let cfg = |pin_boost| RerankerConfig {
            apply_source_weights: true,
            pin_boost,
            ..Default::default()
        };
        let off = rerank_with_config("dark mode", &[0.9, 0.1, 0.0, 0.0], &[other.clone(), pinned.clone()], 2, cfg(None)).unwrap();
        assert_eq!(ids(&off), vec!["o", "z"], "tie broken on id without a boost");
        let on = rerank_with_config(
            "dark mode",
            &[0.9, 0.1, 0.0, 0.0],
            &[other, pinned],
            2,
            cfg(Some(DEFAULT_PIN_BOOST)),
        )
        .unwrap();
        assert_eq!(ids(&on), vec!["z", "o"]);
        assert!(on.iter().all(|r| (r.source_weight - 1.0).abs() < 1e-12));
    }

    #[test]
    fn test_candidate_pinned_field_serde() {
        let json = r#"[{"id":"x","text":"t","embedding":[0.1],"timestamp":""},{"id":"y","text":"t","embedding":[0.1],"timestamp":"","pinned":true}]"#;
        let parsed: Vec<Candidate> = serde_json::from_str(json).unwrap();
        assert!(!parsed[0].pinned, "absent pinned must default to false");
        assert!(parsed[1].pinned);
        let back = serde_json::to_string(&parsed).unwrap();
        assert_eq!(back.matches("\"pinned\"").count(), 1, "pinned=false must be omitted: {}", back);
    }

    #[test]
    fn test_reranker_config_pin_boost_json_key() {
        let json = serde_json::to_string(&RerankerConfig::default()).unwrap();
        assert!(!json.contains("pin_boost"), "None pin_boost must be omitted: {}", json);
        let cfg: RerankerConfig =
            serde_json::from_str(r#"{"apply_source_weights":false,"pin_boost":1.5}"#).unwrap();
        assert_eq!(cfg.pin_boost, Some(1.5));
        let legacy: RerankerConfig = serde_json::from_str(r#"{"apply_source_weights":true}"#).unwrap();
        assert_eq!(legacy.pin_boost, None);
    }

    // === #1069: document frequency counts each memory once ===

    /// The example of #1069: one memory says the query word four times.
    fn hobby_fixture() -> Vec<Candidate> {
        vec![
            cand(
                "bees",
                "Beekeeping is my hobby: beekeeping courses, beekeeping books, beekeeping club",
                vec![1.0, 0.0],
                None,
            ),
            cand("chess", "My hobby is chess", vec![0.8, 0.6], None),
            cand("pottery", "My hobby is pottery", vec![0.6, 0.8], None),
        ]
    }

    /// Keyword score of every candidate, by id. Asserts that none is negative.
    fn keyword_scores(query: &str, candidates: &[Candidate]) -> HashMap<String, f64> {
        let results = rerank(query, &[1.0, 0.0], candidates, candidates.len()).unwrap();
        for r in &results {
            assert!(
                r.bm25_score >= 0.0,
                "negative keyword score {} for {}",
                r.bm25_score,
                r.id
            );
        }
        results.into_iter().map(|r| (r.id, r.bm25_score)).collect()
    }

    #[test]
    fn test_bm25_repeated_word_keeps_best_match_first() {
        let candidates = hobby_fixture();
        let scores = keyword_scores("beekeeping hobby", &candidates);
        assert!(scores["bees"] > scores["chess"]);
        assert!(scores["bees"] > scores["pottery"]);

        let results = rerank("beekeeping hobby", &[1.0, 0.0], &candidates, 3).unwrap();
        assert_eq!(results[0].id, "bees");
    }

    #[test]
    fn test_bm25_word_in_every_candidate_scores_positive() {
        let candidates = vec![
            cand("a", "tea tea tea tea", vec![1.0, 0.0], None),
            cand("b", "green tea", vec![1.0, 0.0], None),
            cand("c", "black tea", vec![1.0, 0.0], None),
        ];
        let scores = keyword_scores("tea", &candidates);
        assert!(scores.values().all(|&s| s > 0.0), "{:?}", scores);
    }

    #[test]
    fn test_bm25_absent_query_word_adds_nothing() {
        let candidates = hobby_fixture();
        let scores = keyword_scores("astronomy", &candidates);
        assert!(scores.values().all(|&s| s == 0.0), "{:?}", scores);
        assert_eq!(
            keyword_scores("beekeeping astronomy", &candidates),
            keyword_scores("beekeeping", &candidates)
        );
    }

    #[test]
    fn test_bm25_single_candidate_with_repeated_word() {
        let candidates = vec![cand("a", "bees bees bees", vec![1.0, 0.0], None)];
        let scores = keyword_scores("bees", &candidates);
        // N = 1, df = 1, tf = 3, length = average length.
        let expected = (0.5f64 / 1.5 + 1.0).ln() * (3.0 * 2.2) / (3.0 + 1.2);
        assert!((scores["a"] - expected).abs() < 1e-12, "{}", scores["a"]);
    }

    #[test]
    fn test_bm25_candidate_with_empty_text() {
        let candidates = vec![
            cand("a", "bees bees bees", vec![1.0, 0.0], None),
            cand("empty", "", vec![1.0, 0.0], None),
        ];
        let scores = keyword_scores("bees", &candidates);
        assert!(scores["a"] > 0.0);
        assert_eq!(scores["empty"], 0.0);
    }

    #[test]
    fn test_pin_boost_lifts_candidate_with_repeated_word() {
        let mut candidates = hobby_fixture();
        // The other hobby memory is the closer one by meaning.
        candidates[0].embedding = vec![0.9, 0.436];
        candidates[1].embedding = vec![1.0, 0.0];
        candidates[0].pinned = true;
        let config = RerankerConfig {
            pin_boost: Some(DEFAULT_PIN_BOOST),
            ..RerankerConfig::default()
        };
        let results =
            rerank_with_config("beekeeping hobby", &[1.0, 0.0], &candidates, 3, config).unwrap();
        assert!(results.iter().all(|r| r.bm25_score >= 0.0));
        assert_eq!(results[0].id, "bees");
    }

    #[test]
    fn test_bm25_repeated_word_with_source_weights() {
        let config = RerankerConfig {
            apply_source_weights: true,
            ..RerankerConfig::default()
        };
        let results = rerank_with_config(
            "beekeeping hobby",
            &[1.0, 0.0],
            &hobby_fixture(),
            3,
            config,
        )
        .unwrap();
        assert_eq!(results[0].id, "bees");
        assert!(results.iter().all(|r| r.bm25_score >= 0.0));
    }

    #[test]
    fn test_bm25_pool_of_empty_texts() {
        let candidates = vec![
            cand("a", "", vec![1.0, 0.0], None),
            cand("b", "", vec![0.0, 1.0], None),
        ];
        let results = rerank("bees", &[1.0, 0.0], &candidates, 2).unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|r| r.bm25_score == 0.0 && r.score.is_finite()));
    }

    // === A broken stored vector must not stop a recall ===

    #[test]
    fn test_rerank_survives_not_finite_embeddings() {
        let mut candidates: Vec<Candidate> = (0..60)
            .map(|j| {
                let id = format!("m{j:02}");
                cand(&id, "tea time", vec![(j % 7) as f32 - 3.0, 1.0], None)
            })
            .collect();
        for j in [7, 23, 41] {
            candidates[j].embedding = vec![f32::NAN, 1.0];
        }
        let results = rerank("tea", &[1.0, 0.0], &candidates, 60).unwrap();
        assert_eq!(results.len(), 60);
        assert!(results
            .iter()
            .all(|r| r.score.is_finite() && r.cosine_score.is_finite()));
    }
}
