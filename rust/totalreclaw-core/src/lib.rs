//! TotalReclaw Core — Canonical crypto primitives and shared logic.
//!
//! This crate is the single source of truth for all TotalReclaw cryptographic
//! operations. It provides WASM and PyO3 bindings (feature-gated) so that
//! TypeScript, Python, and Rust consumers share byte-for-byte identical output.
//!
//! # Modules
//!
//! - [`bundle`] — `derived-bundle-v1` credential bundle: derivation, parsing, validation (Option E Phase 2)
//! - [`crypto`] — Key derivation (BIP-39 + HKDF-SHA256), XChaCha20-Poly1305 encrypt/decrypt
//! - [`lsh`] — Locality-sensitive hashing (random hyperplane LSH)
//! - [`blind`] — Blind index generation (SHA-256 token hashing + Porter stemming)
//! - [`stemmer`] — Porter 1 stemmer (hand-rolled, NOT Snowball/Porter 2)
//! - [`fact_id`] — Fact ids on DataEdge V1 (bare) and V2 (`<sender>:<id>`)
//! - [`fingerprint`] — Content fingerprint (HMAC-SHA256 with NFC normalization)
//! - [`forget_guard`] — Write-time check that keeps auto-extraction from re-creating a fact the user forgot (internal#605)
//! - [`forget_sweep`] — What else in the vault still holds a forgotten fact, and what a forget removes or rewrites (#934)
//! - [`protobuf`] — Minimal protobuf encoder for fact payloads
//! - [`reranker`] — BM25 + Cosine + RRF fusion reranker
//! - [`debrief`] — Session debrief response parser
//! - [`store`] — Store pipeline (pure computation: encrypt, index, encode)
//! - [`search`] — Search pipeline (pure computation: trapdoors, parse, decrypt+rerank; feature: `managed`)
//! - [`wallet`] — Ethereum wallet derivation (BIP-44 + Keccak256)
//! - [`account_address`] — The Smart Account address of an owner (CREATE2)
//! - [`userop`] — ERC-4337 v0.7 UserOp building + signing (feature: `managed`)
//! - [`session_keys`] — Session keys of the account: calls, reads, signature (feature: `managed`)
//! - [`login`] — Owner-signed sign-in to the managed relay (feature: `managed`)
//! - [`enclave_seal`] — Sealing keys of the remote MCP service: one root, one key per purpose (no WASM binding)
//! - [`hotcache`] — Generic in-memory hot cache for semantic query dedup (no WASM binding)
//! - [`consolidation`] — Store-time near-duplicate detection + supersede logic
//! - [`export_file`] — Reader for TotalReclaw's own export files
//! - [`import_gate`] — Import plan gate: import is Pro-only on the managed service (#911)
//! - [`smart_import`] — Smart import profiling (prompt construction + response parsing)
//! - [`local_file`] — Sealed local state files: one subkey per file role, bound to owner and version (#945)
//! - [`memory_types`] — Memory Taxonomy v1 string-level constants + runtime guard
//! - [`pii`] — PII / credential filter: allow | block | flag for candidate memories (PRD-04 DEP-4)
//! - [`pin_intent`] — Natural-language pin/unpin intent classifier (kg-2 / F1 Pin UX 2.2.8)
//! - [`prompts`] — Canonical extraction + compaction system prompts (2.2.0)
//! - [`confirm`] — Read-after-write primitive for on-chain mutation tools (2.2.x)
//! - [`secrets`] — API-key vault: detect + redact 14 secret pattern classes (am-6)
//! - [`session_segmentation`] — Centroid-walk session segmentation for imports (#368)
//! - [`dedup_context`] — "Existing memories" block for extraction prompts: pinned + topical + recent, dedupe by fact id (PRD-04 DEP-3)
//! - [`same_fact_judge`] — Same-fact judge contract: prompt, answer parser, plan/resolve for the write gate and the forget guard
//! - [`write_gate`] — Store-time write gate: normalized exact match + cosine near-duplicate decision shared by every write path
//! - [`kg_ffi`] — Shared JSON-in/JSON-out knowledge-graph marshalling helpers behind the WASM/PyO3 bindings

pub mod account_address;
pub mod blind;
pub mod bundle;
pub mod claims;
pub mod confirm;
pub mod consolidation;
pub mod contradiction;
pub mod decision_log;
pub mod dedup_context;
pub mod embedding_codec;
pub mod enclave_seal;
pub mod fact_id;
pub mod feedback_log;
pub mod digest;
pub mod crypto;
pub mod debrief;
pub mod fingerprint;
pub mod forget_guard;
pub mod forget_sweep;
pub mod hotcache;
pub mod kg_ffi;
pub mod local_file;
pub mod lsh;
pub mod memory_types;
pub mod pii;
pub mod pin_intent;
pub mod prompts;
pub mod protobuf;
pub mod recall_context;
pub mod session_segmentation;
pub mod import_parsers;
pub mod export_file;
pub mod import_gate;
pub mod reranker;
pub mod secrets;
pub mod smart_import;
pub mod stemmer;
pub mod store;
pub mod wallet;

#[cfg(feature = "managed")]
pub mod search;
#[cfg(feature = "managed")]
pub mod login;
#[cfg(feature = "managed")]
pub mod userop;
#[cfg(feature = "managed")]
pub mod session_keys;
pub mod same_fact_judge;
pub mod write_gate;

#[cfg(feature = "wasm")]
pub mod wasm;

#[cfg(feature = "python")]
pub mod python;

/// Crate-level error type.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("crypto error: {0}")]
    Crypto(String),

    #[error("invalid mnemonic: {0}")]
    InvalidMnemonic(String),

    #[error("LSH error: {0}")]
    Lsh(String),

    #[error("reranker error: {0}")]
    Reranker(String),

    /// A caller passed a malformed or out-of-range argument (bad address,
    /// oversized batch, mismatched slice lengths, invalid hex, ...). Distinct
    /// from [`Error::Crypto`], which is reserved for actual cryptographic
    /// primitive failures.
    #[error("invalid input: {0}")]
    InvalidInput(String),

    /// A serialized blob (LLM JSON response, weights file, subgraph payload)
    /// could not be parsed. The message is already self-describing, so it is
    /// surfaced verbatim (no prefix) to keep binding-visible strings stable.
    #[error("{0}")]
    Parse(String),
}

pub type Result<T> = std::result::Result<T, Error>;
