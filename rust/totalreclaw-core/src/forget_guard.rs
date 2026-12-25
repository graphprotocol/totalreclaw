//! Forget guard: stop auto-extraction from re-creating a fact the user forgot.
//!
//! internal#605 / #640. Forget writes an on-chain tombstone. Auto-extraction
//! keeps running on later turns, on Hermes compaction and at session end, and
//! it reads text that still restates the forgotten fact: the turn that said
//! it, the forget turn itself ("forget that Inês proposed PgBouncer"), or an
//! assistant answer built from the host's own transcript search. The dedup
//! context only holds ACTIVE facts, so nothing tells the write path that the
//! user deleted this. The fact comes back.
//!
//! The client keeps its own list of facts the user explicitly forgot
//! (encrypted, client-side; see the Python `ForgetLedger`). Before it stores
//! an extracted fact, it asks this module whether the candidate restates one
//! of them. Conflicts are settled at write time, client-side; recall never
//! sees this list.
//!
//! Two pure checks live here so every client gets the same answer:
//!
//! - [`match_forgotten`]: does a candidate restate a forgotten fact?
//! - [`is_forget_request`]: is a candidate a note about a deletion
//!   ("user asked to forget X")? Such notes restate the forgotten content and
//!   are never useful memories.
//!
//! ## Matching rule
//!
//! Cosine alone can't tell "the same fact" from "the same slot, new value":
//! with Harrier, "favorite color is blue" vs "... green" scores 0.94, and
//! "lives in Lisbon" vs "lives in Porto" 0.90. So a match needs both a
//! semantic signal and a lexical one. For each forgotten entry:
//!
//! 1. `exact`: the normalized texts are equal ([`crate::fingerprint::normalize_text`]).
//!    Works without embeddings.
//! 2. Otherwise both embeddings are required. Let `A` = content tokens of the
//!    forgotten text and `B` = content tokens of the candidate, both non-empty
//!    and sharing at least one token.
//!    - `subset`: `B ⊆ A` (the candidate adds no new content word) and
//!      cosine >= [`SUBSET_MIN_COSINE`]. Catches "Inês proposed PgBouncer but
//!      this is now considered outdated" and "User is not vegetarian".
//!    - `superset`: `A ⊆ B` (the candidate keeps every content word and adds
//!      detail) and cosine >= [`SUPERSET_MIN_COSINE`]. Catches "User has been
//!      vegetarian since 2019".
//!    - `anchor`: the forgotten text has 2+ anchor tokens (a word written
//!      with a capital letter, or containing a digit: names, products,
//!      places, years), the candidate contains at least 2 of them and at
//!      least half of them, and cosine >= [`ANCHOR_MIN_COSINE`]. Catches a
//!      reworded restatement such as "Inês proposed putting PgBouncer in front
//!      of Postgres", which both drops and adds ordinary words.
//!
//!    - `clause`: some clause of the candidate states the forgotten fact, with
//!      extra words around it, and the cosine is >= [`CLAUSE_MIN_COSINE`].
//!      Catches a padded restatement whose whole-sentence cosine is diluted
//!      below the `superset` floor, such as "User is vegetarian (does not eat
//!      meat) and always orders the lentil curry near Bolhão" against "User is
//!      vegetarian." (internal Hermes QA of 2.6.0rc1, H13). A clause is the
//!      stretch of the candidate between `( ) [ ] { } , ; : . ! ? — –`, the
//!      line breaks, the literal ` - ` (space, hyphen, space) and the whole words `and`, `but`,
//!      `so`, `because`, `while`, `which`, `who` (case-insensitive). A clause
//!      matches when its content-token set EQUALS the forgotten text's
//!      non-empty token set AND the clause has more words than that set. Words
//!      are counted the way the tokenizer sees them (NFKD, combining marks
//!      dropped, split on any non-alphanumeric character), before stopwords and
//!      the 3-character floor are applied, so "User is vegetarian" (3 words,
//!      1 token) counts and a bare "vegetarian" fragment does not. Equality
//!      keeps value swaps and subject swaps out: their clause has a different
//!      token set.
//!
//!    - `paraphrase`: the candidate shares no content token with the forgotten
//!      text, the cosine is >= [`PARAPHRASE_MIN_COSINE`], and none of these
//!      exclusions hold: the forgotten text or the candidate has an anchor (a
//!      name, place, number or date, so the candidate names something else or
//!      changed the value); both token sets
//!      have the same size (a one-for-one swap, "vegetarian" -> "vegan"); the
//!      candidate adds a relation word (a new subject). Catches "User doesn't
//!      eat meat" after "User is vegetarian" was forgotten (internal #715).
//!
//!    Relation words ([`RELATION_WORDS`]: family, friends, colleagues and common
//!    roles such as "doctor" or "landlord") veto `superset`, `anchor` and
//!    `paraphrase`: a candidate that adds one the forgotten text lacks is
//!    about someone else ("User's sister is vegetarian" after "User is
//!    vegetarian" was forgotten). The list is finite: a subject noun outside it
//!    (a pet, an employer, a person's name written lowercase) is not vetoed
//!    unless the anchor rules catch it. `subset` cannot add words, and
//!    `clause` needs an equal token set, so neither needs the veto.
//!
//!    Otherwise a candidate that both drops and adds content words never
//!    matches. That keeps value swaps out: "favorite color is green" after
//!    "... blue" was forgotten, or "brother Rui lives in Berlin" after "sister
//!    Ana lives in Berlin" (one shared anchor is not enough).
//!
//! The first matching entry, in list order, wins.
//!
//! ## Complete forget (#934)
//!
//! [`mentions_forgotten`], [`is_forgotten_note`], [`split_units`] and
//! [`check_forgotten_write`] compare words only and need no embedding. The
//! vault sweep that uses them is in [`crate::forget_sweep`].
//!
//! ## Release
//!
//! An explicit remember of a forgotten fact brings it back, so the client
//! drops the matching ledger entry. [`forget_release_ids`] is more permissive
//! than [`match_forgotten`]: it releases an entry when `match_forgotten`
//! matches it, or when the remember text "mentions" it (every content token of
//! the entry is in the text and cosine >= [`RELEASE_MIN_COSINE`]). The agent
//! writes long, padded remember texts, and a missed release silently blocks
//! every later auto-extracted restatement of a fact the user just re-asserted.
//!
//! ## Content tokens
//!
//! NFKD, drop combining marks (so "Inês" == "Ines"), split on any
//! non-alphanumeric character, lowercase, keep tokens of 3+ characters that
//! are not in [`STOPWORDS`]. The stopword list removes function words plus
//! the verbs and nouns that deletion notes and restatements add ("forget",
//! "outdated", "memory", "named", "called"). A kept token is an anchor when
//! its original first character is uppercase or any character is numeric.

use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::fingerprint::normalize_text;
use crate::write_gate::normalize_fact_text;

/// Minimum cosine for a `subset` match (candidate adds no content word).
pub const SUBSET_MIN_COSINE: f64 = 0.70;

/// Minimum cosine for a `superset` match (candidate keeps every content word).
pub const SUPERSET_MIN_COSINE: f64 = 0.80;

/// Minimum cosine for an `anchor` match (shared names / products / places).
pub const ANCHOR_MIN_COSINE: f64 = 0.80;

/// Minimum cosine for a `clause` match (one clause states the forgotten fact).
pub const CLAUSE_MIN_COSINE: f64 = 0.60;

/// Minimum cosine for a `paraphrase` match (no shared content token).
pub const PARAPHRASE_MIN_COSINE: f64 = 0.80;

/// Minimum cosine for releasing an entry the remember text mentions.
pub const RELEASE_MIN_COSINE: f64 = 0.60;

/// Words that end a clause (matched as whole words, case-insensitive).
const CLAUSE_CONJUNCTIONS: &[&str] = &["and", "but", "so", "because", "while", "which", "who"];

/// Characters that end a clause.
const CLAUSE_PUNCTUATION: &[char] = &[
    '(', ')', '[', ']', '{', '}', ',', ';', ':', '.', '!', '?', '—', '–', '\n', '\r',
];

/// Words ignored when comparing content tokens. Sorted; lookups use binary
/// search. Mirrored byte-for-byte by the Python fallback.
pub const STOPWORDS: &[&str] = &[
    "about",
    "again",
    "all",
    "also",
    "and",
    "any",
    "anymore",
    "are",
    "asked",
    "assistant",
    "been",
    "being",
    "but",
    "called",
    "can",
    "considered",
    "could",
    "currently",
    "delete",
    "deleted",
    "did",
    "does",
    "doing",
    "done",
    "erase",
    "erased",
    "for",
    "forget",
    "forgot",
    "forgotten",
    "from",
    "had",
    "has",
    "have",
    "her",
    "him",
    "his",
    "into",
    "its",
    "just",
    "know",
    "knows",
    "like",
    "liked",
    "likes",
    "longer",
    "memories",
    "memory",
    "mentioned",
    "more",
    "most",
    "named",
    "not",
    "noted",
    "now",
    "only",
    "onto",
    "our",
    "outdated",
    "over",
    "prefer",
    "preferred",
    "prefers",
    "previously",
    "really",
    "record",
    "records",
    "remember",
    "remembered",
    "removal",
    "remove",
    "removed",
    "said",
    "same",
    "say",
    "says",
    "she",
    "should",
    "some",
    "still",
    "store",
    "stored",
    "such",
    "than",
    "that",
    "the",
    "their",
    "them",
    "then",
    "there",
    "these",
    "they",
    "think",
    "thinks",
    "this",
    "those",
    "today",
    "told",
    "too",
    "use",
    "used",
    "user",
    "users",
    "uses",
    "using",
    "very",
    "want",
    "wanted",
    "wants",
    "was",
    "were",
    "what",
    "when",
    "where",
    "which",
    "who",
    "will",
    "with",
    "would",
    "you",
    "your",
];

/// Words that name a person other than the user. A candidate that adds one the
/// forgotten text lacks is about someone else. Sorted; lookups use binary
/// search. Mirrored byte-for-byte by the Python fallback.
pub const RELATION_WORDS: &[&str] = &[
    "aunt",
    "aunts",
    "baby",
    "boss",
    "boyfriend",
    "brother",
    "brothers",
    "child",
    "children",
    "coach",
    "colleague",
    "colleagues",
    "cousin",
    "cousins",
    "coworker",
    "coworkers",
    "dad",
    "daughter",
    "daughters",
    "dentist",
    "doctor",
    "family",
    "father",
    "flatmate",
    "friend",
    "friends",
    "girlfriend",
    "grandfather",
    "grandma",
    "grandmother",
    "grandpa",
    "grandparent",
    "grandparents",
    "husband",
    "inlaw",
    "inlaws",
    "kid",
    "kids",
    "landlord",
    "laws",
    "manager",
    "mom",
    "mother",
    "mum",
    "neighbor",
    "neighbour",
    "nephew",
    "niece",
    "parent",
    "parents",
    "partner",
    "roommate",
    "sister",
    "sisters",
    "son",
    "sons",
    "spouse",
    "teacher",
    "teammate",
    "teammates",
    "tenant",
    "therapist",
    "uncle",
    "wife",
];

/// Capitalised like a name, but shared by many unrelated texts.
const CALENDAR_WORDS: [&str; 19] = [
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january",
    "february", "march", "april", "may", "june", "july", "august", "september", "october",
    "november", "december",
];

/// A fact the user explicitly forgot, as the client's ledger holds it.
#[derive(Clone, Deserialize)]
pub struct ForgottenEntry {
    /// On-chain id of the tombstoned fact.
    pub id: String,
    /// Decrypted text of the forgotten fact.
    #[serde(default)]
    pub text: String,
    /// Decrypted embedding of the forgotten fact, if known.
    #[serde(default, deserialize_with = "crate::reranker::vector_or_none")]
    pub embedding: Option<Vec<f64>>,
    /// Set by the client for a fact that was forgotten or asked about in this
    /// conversation: every mention of it then counts, in any form of its words
    /// ("allergic", "allergy"). Read by [`check_forgotten_write`], the summary
    /// cleaning and the row check of [`crate::forget_sweep`].
    #[serde(default)]
    pub strict: bool,
}

/// Ids only: the text and the embedding are memory content.
impl std::fmt::Debug for ForgottenEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForgottenEntry")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

/// Why a candidate was matched to a forgotten entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ForgottenMatch {
    /// Id of the forgotten fact the candidate restates.
    pub id: String,
    /// `"exact"`, `"subset"`, `"superset"`, `"anchor"`, `"clause"` or `"paraphrase"`.
    pub reason: String,
    /// Cosine similarity, when both embeddings were usable.
    pub cosine: Option<f64>,
}

/// Content tokens and anchor tokens of `text` (see the module docs).
pub fn guard_tokens_with_anchors(text: &str) -> (BTreeSet<String>, BTreeSet<String>) {
    let stripped: String = text.nfkd().filter(|c| !is_combining_mark(*c)).collect();
    let mut tokens = BTreeSet::new();
    let mut anchors = BTreeSet::new();
    for word in stripped.split(|c: char| !c.is_alphanumeric()) {
        let lower = word.to_lowercase();
        if lower.chars().count() < 3 || STOPWORDS.binary_search(&lower.as_str()).is_ok() {
            continue;
        }
        let first_upper = word.chars().next().is_some_and(char::is_uppercase);
        if first_upper || word.chars().any(char::is_numeric) {
            anchors.insert(lower.clone());
        }
        tokens.insert(lower);
    }
    (tokens, anchors)
}

/// Content tokens of `text` (see the module docs). Sorted, unique.
pub fn guard_tokens(text: &str) -> BTreeSet<String> {
    guard_tokens_with_anchors(text).0
}

/// True when `cand` has a relation word that `base` lacks.
pub fn adds_relation_word(base: &BTreeSet<String>, cand: &BTreeSet<String>) -> bool {
    cand.iter()
        .any(|t| !base.contains(t) && RELATION_WORDS.binary_search(&t.as_str()).is_ok())
}

pub(crate) fn cosine(a: &[f64], b: &[f64]) -> Option<f64> {
    if a.is_empty() || a.len() != b.len() {
        return None;
    }
    let mut dot = 0.0;
    let mut na = 0.0;
    let mut nb = 0.0;
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom == 0.0 {
        None
    } else {
        Some(dot / denom)
    }
}

/// One clause of a candidate: its content tokens and its word count (words as
/// the tokenizer splits them, before stopword / length filtering).
fn candidate_clauses(text: &str) -> Vec<(BTreeSet<String>, usize)> {
    let mut out = Vec::new();
    for part in text.split(" - ") {
        for seg in part.split(CLAUSE_PUNCTUATION) {
            let stripped: String = seg.nfkd().filter(|c| !is_combining_mark(*c)).collect();
            let mut words: Vec<&str> = Vec::new();
            let mut flush = |words: &mut Vec<&str>| {
                if !words.is_empty() {
                    let tokens = guard_tokens(&words.join(" "));
                    if !tokens.is_empty() {
                        out.push((tokens, words.len()));
                    }
                    words.clear();
                }
            };
            for w in stripped.split(|c: char| !c.is_alphanumeric()) {
                if w.is_empty() {
                    continue;
                }
                let lower = w.to_lowercase();
                if CLAUSE_CONJUNCTIONS.contains(&lower.as_str()) {
                    flush(&mut words);
                } else {
                    words.push(w);
                }
            }
            flush(&mut words);
        }
    }
    out
}

/// The `paraphrase` rule (see the module docs). Each side is its content
/// tokens and anchor tokens.
pub(crate) fn is_paraphrase(
    entry: (&BTreeSet<String>, &BTreeSet<String>),
    cand: (&BTreeSet<String>, &BTreeSet<String>),
    cos: f64,
) -> bool {
    let ((entry_tokens, entry_anchors), (cand_tokens, cand_anchors)) = (entry, cand);
    !entry_tokens.is_empty()
        && !cand_tokens.is_empty()
        && entry_tokens.is_disjoint(cand_tokens)
        && entry_anchors.is_empty()
        && cand_anchors.is_empty()
        && !adds_relation_word(entry_tokens, cand_tokens)
        && entry_tokens.len() != cand_tokens.len()
        && cos >= PARAPHRASE_MIN_COSINE
}

/// A ledger entry with the parts [`match_forgotten`] computes from its text,
/// so that several texts can be compared without computing them again.
struct Prepared<'a> {
    entry: &'a ForgottenEntry,
    /// [`normalize_text`] of the forgotten text; `None` when it is blank.
    norm: OnceCell<Option<String>>,
    words: OnceCell<(BTreeSet<String>, BTreeSet<String>)>,
}

fn prepare(entries: &[ForgottenEntry]) -> Vec<Prepared<'_>> {
    entries
        .iter()
        .map(|entry| Prepared {
            entry,
            norm: OnceCell::new(),
            words: OnceCell::new(),
        })
        .collect()
}

/// Return the first forgotten entry that `text` restates, or `None`.
///
/// `embedding` is the candidate's embedding; pass `None` when it could not be
/// computed (only `exact` matches are possible then).
pub fn match_forgotten(
    text: &str,
    embedding: Option<&[f64]>,
    entries: &[ForgottenEntry],
) -> Option<ForgottenMatch> {
    match_prepared(text, embedding, &prepare(entries))
}

fn match_prepared(
    text: &str,
    embedding: Option<&[f64]>,
    entries: &[Prepared<'_>],
) -> Option<ForgottenMatch> {
    if text.trim().is_empty() || entries.is_empty() {
        return None;
    }
    let norm = normalize_text(text);
    let (cand_tokens, cand_anchors) = guard_tokens_with_anchors(text);
    let clauses = candidate_clauses(text);

    for prepared in entries {
        let entry = prepared.entry;
        let cos = match (embedding, entry.embedding.as_deref()) {
            (Some(a), Some(b)) => cosine(a, b),
            _ => None,
        };
        let entry_norm = prepared.norm.get_or_init(|| {
            (!entry.text.trim().is_empty()).then(|| normalize_text(&entry.text))
        });
        if entry_norm.as_deref() == Some(norm.as_str()) {
            return Some(ForgottenMatch {
                id: entry.id.clone(),
                reason: "exact".to_string(),
                cosine: cos,
            });
        }
        let Some(cos) = cos else { continue };
        let (entry_tokens, entry_anchors) = prepared
            .words
            .get_or_init(|| guard_tokens_with_anchors(&entry.text));
        if entry_tokens.is_empty() || cand_tokens.is_empty() {
            continue;
        }
        let adds_relation = adds_relation_word(entry_tokens, &cand_tokens);
        if entry_tokens.intersection(&cand_tokens).next().is_none() {
            // No shared content word: only a pure-semantic paraphrase can match.
            // Anchors (names, places, numbers) on either side mean the candidate
            // names something else or changed the value; equal token counts are a one-for-one swap
            // ("vegetarian" -> "vegan"); a new relation word is a new subject.
            if is_paraphrase(
                (entry_tokens, entry_anchors),
                (&cand_tokens, &cand_anchors),
                cos,
            ) {
                return Some(ForgottenMatch {
                    id: entry.id.clone(),
                    reason: "paraphrase".to_string(),
                    cosine: Some(cos),
                });
            }
            continue;
        }
        if cand_tokens.is_subset(entry_tokens) && cos >= SUBSET_MIN_COSINE {
            return Some(ForgottenMatch {
                id: entry.id.clone(),
                reason: "subset".to_string(),
                cosine: Some(cos),
            });
        }
        if !adds_relation && entry_tokens.is_subset(&cand_tokens) && cos >= SUPERSET_MIN_COSINE {
            return Some(ForgottenMatch {
                id: entry.id.clone(),
                reason: "superset".to_string(),
                cosine: Some(cos),
            });
        }
        let shared_anchors = entry_anchors.intersection(&cand_tokens).count();
        if !adds_relation
            && entry_anchors.len() >= 2
            && shared_anchors >= 2
            && shared_anchors * 2 >= entry_anchors.len()
            && cos >= ANCHOR_MIN_COSINE
        {
            return Some(ForgottenMatch {
                id: entry.id.clone(),
                reason: "anchor".to_string(),
                cosine: Some(cos),
            });
        }
        if cos >= CLAUSE_MIN_COSINE
            && clauses
                .iter()
                .any(|(tokens, words)| tokens == entry_tokens && *words > entry_tokens.len())
        {
            return Some(ForgottenMatch {
                id: entry.id.clone(),
                reason: "clause".to_string(),
                cosine: Some(cos),
            });
        }
    }
    None
}

/// Ids of the forgotten entries an explicit remember of `text` releases.
///
/// An entry is released when [`match_forgotten`] matches it (any reason except `paraphrase`), or
/// when `text` mentions it: the entry's content-token set is non-empty, is a
/// subset of the text's, and cosine >= [`RELEASE_MIN_COSINE`]. Without an
/// embedding (the text's or the entry's) only an `exact` match releases.
pub fn forget_release_ids(
    text: &str,
    embedding: Option<&[f64]>,
    entries: &[ForgottenEntry],
) -> Vec<String> {
    if text.trim().is_empty() || entries.is_empty() {
        return Vec::new();
    }
    let cand_tokens = guard_tokens(text);
    let mut ids = Vec::new();
    for entry in entries {
        // A `paraphrase` match does not release: an unprompted agent remember
        // must not silently un-forget a fact on meaning alone.
        if let Some(m) = match_forgotten(text, embedding, std::slice::from_ref(entry)) {
            if m.reason != "paraphrase" {
                ids.push(entry.id.clone());
                continue;
            }
        }
        let cos = match (embedding, entry.embedding.as_deref()) {
            (Some(a), Some(b)) => cosine(a, b),
            _ => None,
        };
        let entry_tokens = guard_tokens(&entry.text);
        if let Some(cos) = cos {
            if !entry_tokens.is_empty()
                && entry_tokens.is_subset(&cand_tokens)
                && cos >= RELEASE_MIN_COSINE
            {
                ids.push(entry.id.clone());
            }
        }
    }
    ids
}

/// JSON wrapper behind the PyO3 / WASM bindings.
///
/// `embedding_json` is a JSON array of numbers or `null`. `entries_json` is a
/// JSON array of `{ id, text, embedding? }`. Returns `"null"` or the match as
/// JSON `{ id, reason, cosine }`.
pub fn match_forgotten_json(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, String> {
    let embedding: Option<Vec<f64>> = parse_private("embedding", embedding_json)?;
    let entries: Vec<ForgottenEntry> = parse_private("entries", entries_json)?;
    let found = match_forgotten(text, embedding.as_deref(), &entries);
    serde_json::to_string(&found).map_err(|e| e.to_string())
}

/// JSON wrapper behind the PyO3 / WASM bindings for [`forget_release_ids`].
///
/// Same inputs as [`match_forgotten_json`]. Returns a JSON array of entry ids.
pub fn forget_release_ids_json(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, String> {
    let embedding: Option<Vec<f64>> = parse_private("embedding", embedding_json)?;
    let entries: Vec<ForgottenEntry> = parse_private("entries", entries_json)?;
    let ids = forget_release_ids(text, embedding.as_deref(), &entries);
    serde_json::to_string(&ids).map_err(|e| e.to_string())
}

const FORGET_REQUEST_PATTERNS: &[&str] = &[
    // "asked (the assistant) to forget X" / "wants you to forget X"
    r"\b(?:asked|asks|ask|wants|wanted|want|requested|requests|request|told|tells|instructed|chose|decided)\b[^.;]{0,40}?\bto\s+(?:forget|unlearn)\b",
    // "removed X from (the) memory / vault"
    r"\b(?:forget|forgot|forgotten|delete|deleted|remove|removed|erase|erased|purge|purged|purging|wipe|wiped|wiping|drop|dropped|clear|cleared)\b[^.;]{0,60}?\bfrom\s+(?:the\s+|your\s+|my\s+|its\s+|their\s+)?(?:memory|memories|vault|records)\b",
    // "asked for that record to be removed" / "the memory was deleted"
    r"\b(?:that|this|the)\s+(?:memory|memories|record|entry|fact)\b[^.;]{0,40}?\b(?:forgotten|deleted|removed|erased|purged|wiped)\b",
    // "no longer wants it stored / remembered"
    r"\b(?:no\s+longer)\s+wants?\b[^.;]{0,40}?\b(?:remembered|stored|saved|kept\s+in\s+memory|(?:the|that|this|their|his|her|my|your)\s+(?:[\w'’-]+\s+){0,3}?memory\s+kept)\b",
    // "doesn't want that memory kept". Other objects: `refused_wish`.
    r"\b(?:doesn['’]?t|does\s+not|don['’]?t|do\s+not)\s+wants?\s+(?:(?:this|that|it|them|those|these)\b[^.;]{0,30}?\b(?:remembered|stored|saved|kept\s+in\s+memory)\b|(?:the|that|this|their|his|her|my|your)\s+(?:[\w'’-]+\s+){0,3}?memory\s+kept\b)",
];

/// "requested deletion of X". Only a forget request when the same sentence
/// also names a memory: "User wants removal of the asbestos roof" is a fact.
const REMOVAL_PATTERN: &str =
    r"\b(?:asked|requested|wants|wanted)\b[^.;]{0,30}?\b(?:removal|deletion|erasure)\s+of\b";
const REMOVAL_MEMORY_WORD: &str =
    r"\b(?:memory|memories|record|records|entry|entries|fact|facts|vault|remembered|stored\s+(?:information|in\s+memory))\b";

fn removal_regexes() -> &'static [Regex; 2] {
    static RES: OnceLock<[Regex; 2]> = OnceLock::new();
    RES.get_or_init(|| {
        [REMOVAL_PATTERN, REMOVAL_MEMORY_WORD]
            .map(|p| Regex::new(&format!("(?i){p}")).expect("removal pattern compiles"))
    })
}

fn forget_request_regexes() -> &'static Vec<Regex> {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        FORGET_REQUEST_PATTERNS
            .iter()
            .map(|p| Regex::new(&format!("(?i){p}")).expect("forget-request pattern compiles"))
            .collect()
    })
}

/// The form the request patterns are matched on.
fn fold_for_patterns(text: &str) -> String {
    text.nfkd()
        .filter(|c| !is_combining_mark(*c))
        .collect::<String>()
        .to_lowercase()
}

/// Id of the first entry mentioned by a sentence that asks for a "removal of"
/// it. No memory word is needed: the ledger says what was forgotten.
fn removal_of_entry(units: &[&str], entries: &[ForgottenEntry]) -> Option<String> {
    let [removal, _] = removal_regexes();
    let units: Vec<Haystack<'_>> = units
        .iter()
        .filter(|u| removal.is_match(&fold_for_patterns(u)))
        .map(|u| Haystack::new(u))
        .collect();
    if units.is_empty() {
        return None;
    }
    entries
        .iter()
        .map(needle)
        .find(|n| units.iter().any(|u| u.mentions(n)))
        .map(|n| n.id.to_string())
}

/// "does not want <1 to 8 words> stored", with what follows the verb.
const WISH_PATTERN: &str = r"\b(?:doesn['’]?t|does\s+not|don['’]?t|do\s+not)\s+wants?\s+((?:[\w'’-]+\s+){1,8}?)(?:remembered|stored|saved|kept\s+in\s+memory)\b(\s+(?:in|on|at|inside|outside)\b(?:\s+(?:the\s+|a\s+|an\s+|your\s+|its\s+|their\s+|his\s+|her\s+|my\s+)?[\w-]+)?)?";

/// A kind of information. A wish about one is a standing rule, not a request
/// to forget.
const KINDS: &[&str] = &["data", "information", "info", "details", "passwords", "credentials", "keys", "topics"];

/// A wish that something is not stored, when it is not about a kind of
/// information ("health data") and not about where a thing is put ("in the
/// fridge"). `folded` comes from [`fold_for_patterns`].
fn refused_wish(folded: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(WISH_PATTERN).expect("wish pattern compiles"))
        .captures_iter(folded)
        .any(|c| {
            let object: Vec<&str> = c[1].split_whitespace().collect();
            let elsewhere = c.get(2).is_some_and(|p| {
                let last = p.as_str().split_whitespace().last().unwrap_or_default();
                !["memory", "vault", "records", "file"].contains(&last)
            });
            // "does not want to be remembered as ..." is about the user.
            object[0] != "to" && !elsewhere && !object.iter().any(|w| KINDS.contains(w))
        })
}

/// True when `text` is a note about deleting a memory ("User asked to forget
/// that Inês proposed PgBouncer"), not a fact about the user.
///
/// High precision by design: a plain "forget" or "delete" is not enough
/// ("User tends to forget appointments" and "User wants to delete their
/// Facebook account" are real facts). The match needs a request verb before
/// "to forget", or a memory/record target next to the deletion verb.
pub fn is_forget_request(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let folded = fold_for_patterns(text);
    let [removal, memory] = removal_regexes();
    forget_request_regexes()
        .iter()
        .any(|re| re.is_match(&folded))
        || refused_wish(&folded)
        || folded
            .split(['.', ';', '!', '?', '\n'])
            .any(|s| removal.is_match(s) && memory.is_match(s))
}

// ---------------------------------------------------------------------------
// Complete forget (#934): mentions, notes, sentence units, the write check
// ---------------------------------------------------------------------------
//
// Spec: `docs/specs/totalreclaw/complete-forget.md` section 6.

/// Words (lowercase, with the dot) after which a sentence split is not a split.
const ABBREVIATIONS: &[&str] = &[
    "dr.", "mr.", "mrs.", "ms.", "st.", "prof.", "sr.", "jr.", "vs.", "p.m.", "a.m.", "e.g.",
    "i.e.",
];

/// Quotes, brackets and Markdown marks that can stand between a full stop and
/// the space.
const CLOSERS: &[char] = &[
    '"', '\'', ')', ']', '}', '\u{2019}', '\u{201D}', '\u{00BB}', '\u{203A}', '*', '_', '`',
];
const OPENERS: &[char] = &['"', '\'', '(', '[', '{', '\u{2018}', '\u{201C}', '\u{00AB}', '\u{2039}'];
/// Full stop, exclamation and question mark of Chinese and Japanese text.
const WIDE_STOPS: [char; 3] = ['\u{3002}', '\u{FF01}', '\u{FF1F}'];
const WIDE_CLOSERS: [char; 3] = ['\u{300D}', '\u{300F}', '\u{FF09}'];
const LINE_BREAKS: [char; 2] = ['\n', '\r'];

/// True when `part` ends in a common abbreviation or an initial ("J.").
fn ends_in_abbreviation(part: &str) -> bool {
    let Some(last) = part.split_whitespace().next_back() else {
        return false;
    };
    let last = last.trim_start_matches(OPENERS).trim_end_matches(CLOSERS);
    let initial = last.len() == 2 && last.ends_with('.') && last.as_bytes()[0].is_ascii_uppercase();
    initial || ABBREVIATIONS.contains(&last.to_lowercase().as_str())
}

/// True when `part` is only a list number ("2.", "- 10."), whose full stop
/// ends no sentence.
fn is_list_number(part: &str) -> bool {
    part.trim_start_matches(['-', '*', '\u{2022}', ' ', '\t'])
        .strip_suffix('.')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Byte ranges of the sentence units of `text`, in order. A unit ends at a
/// line break, at `. ! ? ;` (with any closing quotes or brackets) followed by
/// whitespace, at `。 ！ ？` (with no space needed), or at a spaced em dash. A list marker at the start of a line
/// stays with its unit. The bytes between two units are the separator. One
/// pass, linear in the length of `text`.
pub(crate) fn unit_spans(text: &str) -> Vec<(usize, usize)> {
    let start = text.len() - text.trim_start().len();
    let end = text.trim_end().len();
    if start >= end {
        return Vec::new();
    }
    // `end` of the run of whitespace that starts at `from`.
    let skip_ws = |from: usize| end - text[from..end].trim_start().len();

    let mut parts: Vec<(usize, usize)> = Vec::new();
    let mut part_start = start;
    let mut line_start = true;
    let mut previous = ' ';
    let mut i = start;
    while i < end {
        let c = text[i..].chars().next().expect("index is on a char boundary");
        if WIDE_STOPS.contains(&c) {
            let after = &text[i + c.len_utf8()..end];
            let rest = after.trim_start_matches(|c| CLOSERS.contains(&c) || WIDE_CLOSERS.contains(&c));
            let stop = end - rest.len();
            if stop < end {
                parts.push((part_start, stop));
                let n = skip_ws(stop);
                line_start = text[stop..n].contains(LINE_BREAKS);
                part_start = n;
                previous = ' ';
                i = n;
            } else {
                i = end;
            }
            continue;
        }
        if !c.is_whitespace() {
            if !(CLOSERS.contains(&c) && matches!(previous, '.' | '!' | '?' | ';')) {
                previous = c;
            }
            i += c.len_utf8();
            continue;
        }
        let run_end = skip_ws(i);
        let mut next = None;
        if text[i..run_end].contains(LINE_BREAKS) {
            next = Some(run_end);
        } else if matches!(previous, '.' | '!' | '?' | ';')
            && !(line_start && is_list_number(&text[part_start..i]))
        {
            next = Some(run_end);
        } else if text[run_end..end].starts_with('\u{2014}') {
            let after = run_end + '\u{2014}'.len_utf8();
            let after_end = skip_ws(after);
            if after_end > after {
                next = Some(after_end);
            }
        }
        match next {
            Some(n) => {
                parts.push((part_start, i));
                line_start = text[i..n].contains(LINE_BREAKS);
                part_start = n;
                previous = ' ';
                i = n;
            }
            None => i = run_end,
        }
    }
    parts.push((part_start, end));

    // Join a part that ends mid-abbreviation to the next one.
    let mut units: Vec<(usize, usize)> = Vec::new();
    let mut joining = false;
    for (from, to) in parts {
        match units.last_mut() {
            Some(last) if joining && !text[last.1..from].contains(LINE_BREAKS) => last.1 = to,
            _ => units.push((from, to)),
        }
        joining = ends_in_abbreviation(&text[from..to]);
    }
    units
}

/// The sentence units of `text`: the splitter of the Python `check_units`,
/// without its limit of 4. Units without a content token are kept.
pub fn split_units(text: &str) -> Vec<&str> {
    unit_spans(text)
        .into_iter()
        .map(|(from, to)| &text[from..to])
        .collect()
}

/// True when `word` can be compared with its endings removed: at least 3
/// letters, one of them a vowel.
fn keeps(word: &str) -> bool {
    word.chars().count() >= 3 && word.contains(|c| "aeiouy".contains(c))
}

/// A word without its ending, so that the forms of a word meet: "take" and
/// "takes", "meeting" and "meetings", "allergy" and "allergies". `-ies`,
/// `-ied`, `-ie` and a final `y` become `i`. Else a plural `s` goes first, then
/// `ing` or `ed` (`-eed` stays), then a final `e`, then half of a double end
/// consonant. A step applies only when at least 3 letters with a vowel stay. A
/// token with a digit is not folded. For [`found_in`] only: unrelated words can
/// meet ("new", "news").
fn fold_word(token: &str) -> String {
    if token.chars().any(char::is_numeric) {
        return token.to_string();
    }
    let with_i = ["ies", "ied", "ie"]
        .iter()
        .filter_map(|ending| token.strip_suffix(ending))
        .map(|stem| format!("{stem}i"))
        .find(|w| keeps(w));
    if let Some(word) = with_i {
        return word;
    }
    let strip = |word, ending: &str| str::strip_suffix(word, ending).filter(|s| keeps(s));
    // "-eds" is not a plural of an "-ed" form: "speeds" is "speed".
    let mut word = match strip(token, "s") {
        Some(one) => strip(one, "ing").unwrap_or(one),
        None => strip(token, "ing")
            .or_else(|| strip(token, "ed").filter(|_| !token.ends_with("eed")))
            .unwrap_or(token),
    };
    word = strip(word, "e").unwrap_or(word);
    let vowel = |c: char| "aeiouy".contains(c);
    let mut end = word.chars().rev();
    if let (Some(a), Some(b)) = (end.next(), end.next()) {
        if a == b && a.is_ascii_alphabetic() && !vowel(a) {
            word = strip(word, &word[word.len() - 1..]).unwrap_or(word);
        }
    }
    word.strip_suffix('y')
        .map(|stem| format!("{stem}i"))
        .filter(|w| keeps(w))
        .unwrap_or_else(|| word.to_string())
}

/// The words `word` can be the plural of, or `word` itself. "cares" is "care",
/// while "boxes" is "box" or "boxe", and both forms are kept.
fn singulars(word: &str) -> Vec<&str> {
    let Some(one) = word.strip_suffix('s').filter(|w| keeps(w)) else {
        return vec![word];
    };
    let mut out = vec![one];
    if let Some(stem) = one.strip_suffix('e') {
        if keeps(stem) && (["s", "x", "z", "ch", "sh", "th", "o", "i"].iter()).any(|e| stem.ends_with(e)) {
            out.push(stem);
        }
    }
    out
}

/// Words grouped by their folded form.
type Forms = BTreeMap<String, Vec<String>>;

fn forms(tokens: &BTreeSet<String>) -> Forms {
    let mut out = Forms::new();
    for t in tokens {
        out.entry(fold_word(t)).or_default().push(t.clone());
    }
    out
}

/// The one comparison of words, used by the mention test and the tag rule:
/// `word` meets a word of `others` with the same folded form, unless one of the
/// two is exactly the other plus "e", plural or not ("cars" / "care"), one is
/// on `ie` or `i` where the other is on `y` ("julie" / "july"), or one is on
/// `-ings` and the other not on `-ing` or `-ings` ("evenings" / "even").
fn found_in(word: &str, others: &Forms) -> bool {
    others
        .get(&fold_word(word))
        .is_some_and(|same| meets(word, same))
}

fn meets(word: &str, same: &[String]) -> bool {
    let ones = singulars(word);
    let ie_y = |a: &str, b: &str| {
        a.strip_suffix('y').is_some_and(|stem| {
            b.strip_prefix(stem)
                .is_some_and(|end| end == "ie" || end == "i")
        })
    };
    let ings = |a: &str, b: &str| {
        a.strip_suffix("ings").is_some_and(keeps) && !(b.ends_with("ing") || b.ends_with("ings"))
    };
    same.iter().any(|o| {
        if ie_y(word, o) || ie_y(o, word) || ings(word, o) || ings(o, word) {
            return false;
        }
        singulars(o).iter().any(|b| {
            ones.iter()
                .any(|a| b.strip_suffix('e') != Some(*a) && a.strip_suffix('e') != Some(*b))
        })
    })
}

/// The tokens of one forgotten entry, computed once.
pub(crate) struct Needle<'a> {
    pub id: &'a str,
    pub tokens: BTreeSet<String>,
    pub anchors: BTreeSet<String>,
    forms: Forms,
    /// [`normalize_fact_text`] of the forgotten text.
    norm: String,
}

fn needle(e: &ForgottenEntry) -> Needle<'_> {
    let (tokens, anchors) = guard_tokens_with_anchors(&e.text);
    Needle {
        id: &e.id,
        forms: forms(&tokens),
        tokens,
        anchors,
        norm: normalize_fact_text(&e.text),
    }
}

/// One needle for each sentence unit, with a content word, of a text of more
/// than one unit. A row that states one of them holds a part of the fact.
pub(crate) fn unit_needles<'a>(id: &'a str, text: &str) -> Vec<Needle<'a>> {
    let units = split_units(text);
    if units.len() < 2 {
        return Vec::new();
    }
    units
        .into_iter()
        .map(|unit| {
            let (tokens, anchors) = guard_tokens_with_anchors(unit);
            Needle {
                id,
                forms: forms(&tokens),
                tokens,
                anchors,
                norm: normalize_fact_text(unit),
            }
        })
        .filter(|n| !n.tokens.is_empty())
        .collect()
}

/// True when `text` has letters of a script written without spaces between
/// words, where the word rules cannot find a fact inside a sentence.
pub(crate) fn has_unspaced_script(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}]")
            .expect("script pattern compiles")
    })
    .is_match(text)
}

/// Every forgotten entry, prepared once for any number of texts.
pub(crate) struct Needles<'a> {
    pub list: Vec<Needle<'a>>,
    /// [`normalize_fact_text`] of each sentence unit, with a content word, of
    /// each forgotten text.
    sentences: BTreeSet<String>,
    /// The content words of the entries marked [`ForgottenEntry::strict`].
    strict: Vec<Needle<'a>>,
}

pub(crate) fn needles(entries: &[ForgottenEntry]) -> Needles<'_> {
    Needles {
        list: entries.iter().map(needle).collect(),
        strict: strict_needles(entries),
        sentences: entries
            .iter()
            .flat_map(|e| split_units(&e.text))
            .filter(|u| !guard_tokens(u).is_empty())
            .map(normalize_fact_text)
            .collect(),
    }
}

impl Needles<'_> {
    pub(crate) fn hit(&self, hay: &Haystack<'_>) -> bool {
        self.list.iter().any(|n| hay.hits(n)) || self.strict.iter().any(|n| mentions_strictly(n, hay))
    }

    /// Words that would hit, kept from it only by a relation word: "User and
    /// their wife moved to Lisbon". Shown to the agent, never removed.
    pub(crate) fn vetoed(&self, hay: &Haystack<'_>) -> bool {
        self.list
            .iter()
            .any(|n| overlaps(&n.forms, &hay.forms) && !hay.mentions(n))
    }

    /// True when `text` is one sentence of a forgotten text.
    pub(crate) fn is_sentence(&self, text: &str) -> bool {
        !self.sentences.is_empty() && self.sentences.contains(&normalize_fact_text(text))
    }
}

impl Needle<'_> {
    /// True when `words` is not empty and each of them is in the forgotten fact.
    pub(crate) fn holds_all(&self, words: &BTreeSet<String>) -> bool {
        !words.is_empty() && words.iter().all(|w| found_in(w, &self.forms))
    }

    /// Words that alone suggest that a text speaks of the forgotten fact: its
    /// names, or every word when it has at most two. Never a relation word, a
    /// number, a weekday or a month.
    pub(crate) fn telling_words(&self) -> Vec<&String> {
        let few = self.forms.values().map(|w| distinct(w).len()).sum::<usize>() <= 2;
        self.tokens
            .iter()
            .filter(|w| few || self.anchors.contains(*w))
            .filter(|w| {
                !w.chars().all(char::is_numeric)
                    && RELATION_WORDS.binary_search(&w.as_str()).is_err()
                    && !CALENDAR_WORDS.contains(&w.strip_suffix('s').unwrap_or(w))
            })
            .collect()
    }
}

/// `a` is the forgotten text's words, `b` the other text's. Forms of one word
/// count once: "plan" and "planning" are one word, "cap" and "cape" are two.
/// A word of `b` counts once too: "caring" is not both "car" and "care".
fn overlaps(a: &Forms, b: &Forms) -> bool {
    let (mut total, mut shared) = (0, 0);
    for (form, words) in a {
        let words = distinct(words);
        total += words.len();
        if let Some(same) = b.get(form) {
            let matched = words.iter().filter(|w| meets(w, same)).count();
            shared += matched.min(distinct(same).len());
        }
    }
    total > 0 && (shared == total || (shared >= 2 && shared * 2 >= total))
}

/// One word of each set of forms that meet each other.
fn distinct(words: &[String]) -> Vec<&String> {
    let mut out: Vec<&String> = Vec::new();
    for word in words {
        if !out.iter().any(|d| meets(word, std::slice::from_ref(*d))) {
            out.push(word);
        }
    }
    out
}

/// One text, prepared to be compared with several needles.
pub(crate) struct Haystack<'a> {
    text: &'a str,
    tokens: BTreeSet<String>,
    forms: Forms,
    clauses: OnceCell<Vec<(BTreeSet<String>, Forms)>>,
    norm: OnceCell<String>,
}

impl<'a> Haystack<'a> {
    pub(crate) fn new(text: &'a str) -> Self {
        let tokens = guard_tokens(text);
        Self {
            text,
            forms: forms(&tokens),
            tokens,
            clauses: OnceCell::new(),
            norm: OnceCell::new(),
        }
    }

    /// True when the text has `word`, in any form of it.
    pub(crate) fn has(&self, word: &str) -> bool {
        found_in(word, &self.forms)
    }

    fn mentions(&self, needle: &Needle<'_>) -> bool {
        if !overlaps(&needle.forms, &self.forms) {
            return false;
        }
        if !adds_relation_word(&needle.tokens, &self.tokens) {
            return true;
        }
        // The text also names someone else. It is still a mention when one
        // clause speaks of the forgotten content and names nobody new.
        self.clauses
            .get_or_init(|| {
                candidate_clauses(self.text)
                    .into_iter()
                    .map(|(tokens, _)| {
                        let forms = forms(&tokens);
                        (tokens, forms)
                    })
                    .collect()
            })
            .iter()
            .any(|(tokens, forms)| {
                overlaps(&needle.forms, forms) && !adds_relation_word(&needle.tokens, tokens)
            })
    }

    /// [`Self::hits`], or a relation word alone keeps the text from it: the
    /// test for rows that are only shown, never removed.
    pub(crate) fn states(&self, needle: &Needle<'_>) -> bool {
        self.hits(needle) || overlaps(&needle.forms, &self.forms)
    }

    /// A hit: a mention, or the same [`normalize_fact_text`].
    pub(crate) fn hits(&self, needle: &Needle<'_>) -> bool {
        self.mentions(needle)
            || (!needle.norm.is_empty()
                && *self.norm.get_or_init(|| normalize_fact_text(self.text)) == needle.norm)
    }
}

/// Id of the first forgotten entry that `text` mentions.
///
/// Let `A` be the entry's content tokens and `B` the text's, both with word
/// endings folded for this test only. They overlap when
/// `A` is not empty and either `A ⊆ B`, or they share at least 2 tokens that
/// are at least half of `A`. A text that overlaps and adds a relation word
/// counts only when one of its clauses overlaps without adding one.
pub fn mentions_forgotten(text: &str, entries: &[ForgottenEntry]) -> Option<String> {
    let hay = Haystack::new(text);
    entries
        .iter()
        .map(needle)
        .find(|n| hay.mentions(n))
        .map(|n| n.id.to_string())
}

/// The first two must both match. Each of the others is enough: "drop",
/// "clear" and "note" have other uses, so the memory must be their object.
const NOTE_PATTERNS: [&str; 5] = [
    r"(?i)\b(?:forget(?:s|ting)?|forgot|forgotten|delete[ds]?|deleting|deletion|remove[ds]?|removing|removal|erase[ds]?|erasing|erasure|purge[ds]?|purging|wipe[ds]?|wiping)\b",
    r"(?i)\b(?:memory|memories|facts?|remembered|vault|stored information)\b",
    // "cleared the vasectomy memory", not "cleared the memory card"
    r"(?i)\b(?:drop(?:s|ped|ping)?|clear(?:s|ed|ing)?)\s+(?:the|that|this|these|those|all|any|every|their|his|her|my|your)\s+(?:[\w'’-]+\s+){0,2}?(?:memory|memories|facts?)(?:\s+(?:of|about|on|that|at|for|from|after|as|because|when)\b|\s*(?:$|[^\w\s]))",
    // "drop the note about X", not "write notes about X"
    r"(?i)\b(?:delete[ds]?|deleting|remove[ds]?|removing|erase[ds]?|erasing|purge[ds]?|purging|wipe[ds]?|wiping|drop(?:s|ped|ping)?|clear(?:s|ed|ing)?)\s+(?:the|that|this|these|those|all|any|every|their|his|her|my|your)\s+(?:\w+\s+)?notes?\s+(?:about|on|that)\b",
    // "the memory of X was cleared"
    r"(?i)\b(?:memory|memories|facts?|notes?)\s+(?:(?:of|about|on)\s+[^.;,]{1,40}?\s+)?(?:is|are|was|were|be|been|being|got)\s+(?:deleted|removed|erased|purged|wiped|dropped|cleared)\b",
];

fn note_regexes() -> &'static [Regex; 5] {
    static RES: OnceLock<[Regex; 5]> = OnceLock::new();
    RES.get_or_init(|| NOTE_PATTERNS.map(|p| Regex::new(p).expect("note pattern compiles")))
}

/// Id of the first entry that a note about a deletion quotes.
fn noted_entry(text: &str, entries: &[ForgottenEntry]) -> Option<String> {
    let [deletion, memory, others @ ..] = note_regexes();
    let units: Vec<Haystack<'_>> = split_units(text)
        .into_iter()
        .filter(|u| {
            (deletion.is_match(u) && memory.is_match(u)) || others.iter().any(|r| r.is_match(u))
        })
        .map(Haystack::new)
        .collect();
    if units.is_empty() {
        return None;
    }
    entries
        .iter()
        .map(needle)
        .find(|n| units.iter().any(|u| u.mentions(n)))
        .map(|n| n.id.to_string())
}

/// True when one sentence unit of `text` mentions a forgotten entry and also
/// says that a memory or a note was removed: a note that quotes the content.
pub fn is_forgotten_note(text: &str, entries: &[ForgottenEntry]) -> bool {
    noted_entry(text, entries).is_some()
}

/// The words of the note rule, English, German, Portuguese, Spanish and French,
/// matched on [`fold_for_patterns`] text.
///
/// A verb of storing or remembering in a form that speaks of it: infinitive,
/// participle, gerund or subjunctive. Never "saves", "keeps" or "guarda", which
/// are about other things.
/// The storing verbs that speak of memory on their own.
const FIRM_FORM: &str = r"(?:stor(?:e|ed|ing)|(?:re-?)?sav(?:e|ed|ing)|remember(?:ed|ing)|to remember|memori[sz](?:e|ed|ing)|retain(?:ed|ing)?|(?:ab)?speichern|(?:ab)?gespeichert|merken|gemerkt|vermerk(?:en|t)|erfass(?:en|t)|aufgeschrieben|aufschreiben|notiert|notieren|festhalten|festgehalten|abgelegt|ablegen|guardar|guardad[oa]|guarde|salvar|salv[oa]|armazenar|armazenad[oa]|memorizar|memorizad[oa]|registar|registad[oa]|registrar|registrad[oa]|gravar|gravad[oa]|anotar|anotad[oa]|almacenar|almacenad[oa]|recordar|recordad[oa]|recuerde|apuntar|apuntad[oa]|enregistrer|enregistree?|memoriser|memorisee?|retenir|retenue?|retienne|sauvegarder|sauvegardee?|conserver|conservee?|noter|notee?|garder|gardee?|escrever|escrito|escribir|escrito|ecrire|ecrite?)";
/// Verbs that a thing can take too ("the cat kept outdoors").
const WEAK_FORM: &str = r"(?:record(?:ed|ing)|to record|kept|logged|logging|filed|filing)";
/// What may stand between a negation and its storing verb.
const FILLER: &str = r"(?:to|be|been|being|get|getting|longer|again|it|them|that|this|those|these|zu|erneut|wieder|noch|mehr|se|me|de|a|o|y|le|la|les|en|ser|seja|sea|sera|etre|soit|volver|voltar|vuelva)";
const NEGATION: &str = r"(?:n['’]t|\b(?:not|never|no|nicht|nie|niemals|kein\w*|nao|nunca|jamais|jamas|non|ne|pas)\b)";
const REFUSAL: &str = r"\b(?:declin\w*|refus\w*|reject\w*|said no|says no|opt(?:s|ed)? out|turn(?:s|ed)? down|abgelehnt|ablehn\w*|lehnte?|verneint|verweiger\w*|recus\w*|rejeit\w*|rechaz\w*|nego|nega|negou|a repondu non|dit non)\b";
const AGAIN: &str = r"\b(?:again|wieder|erneut|nochmals?|noch (?:ein)?mal|novamente|de novo|outra vez|de nuevo|otra vez|nuevamente|nouveau|volt(?:e|ar) a|volver a|vuelva a)\b";
const MEMORY_NOUN: &str = r"\b(?:memory|memories|memoire|memoria|gedachtnis\w*|erinnerung\w*)\b";
const PREFERENCE: &str = r"\b(?:preferenc\w*|preferenz\w*|praferenz\w*|vorliebe\w*)\b";
const WHAT_WAS_SAID: &str = r"\b(?:facts?|information|that (?:they|the user|he|she))\b";
const PRONOUN: &str = r"\b(?:that|this|it|dass|das|es|que)\b";

/// A wish or a request that something is not done. The storing it speaks of can
/// stand later in the clause.
const NEGATED_WISH: &str = r"(?:(?:\bno longer|\bnot|\bnever|n['’]t)\W+(?:want\w*|wish\w*)|\b(?:asked|asks|told|tells)\b(?:\W+\w+){0,3}?\W+not\b|\b(?:ne|n['’])\W*(?:veut|souhaite|desire) pas|\ba demande de ne pas|\bnao (?:quer|deseja|pretende)|\bpediu (?:para |que )?nao|\bno (?:quiere|desea)|\bpidio (?:que )?no|\b(?:will|mochte|wunscht) (?:\w+ )?nicht)\b";

/// True when `folded` says that something is not to be stored or remembered.
/// The refusal belongs to the storing: a bare "not" elsewhere in the sentence
/// is no refusal. All on one sentence.
fn says_not_to_store(folded: &str) -> bool {
    static RES: OnceLock<[Regex; 8]> = OnceLock::new();
    let [did_not, wished_not, refused_form, refusal_form, refused_keeping, about, again_or_memory, off_record] =
        RES.get_or_init(|| {
            let store_form = format!("(?:{FIRM_FORM}|{WEAK_FORM})");
            [
                // "did not save the receipt" tells what happened.
                r"\bdid(?: not|n['’]t)\s+(?:save|store)\b".to_string(),
                // "does not want it to be saved", "asked not to save"
                format!(
                    r"{NEGATED_WISH}[^.;]{{0,80}}?(?:\b{FIRM_FORM}\b|\b(?:it|this|that|them)\W+{WEAK_FORM}\b|\bkept\b[^.;]{{0,20}}?{MEMORY_NOUN})"
                ),
                // "not to store", "no to storing", "never be saved"
                format!(r"{NEGATION}(?:\W+{FILLER}){{0,4}}?\W+{store_form}\b"),
                // "declined to store", "das Speichern abgelehnt"
                format!(
                    r"{REFUSAL}[^.;]{{0,80}}?\b{store_form}\b|\b{store_form}\b[^.;]{{0,80}}?{REFUSAL}"
                ),
                // "declined to keep the habit"
                r"\b(?:declin\w*|refus\w*)\W+(?:to\W+keep|keeping)\b".to_string(),
                // "not to store it", "asked not to save that"
                format!(
                    r"(?:{PRONOUN}|{WHAT_WAS_SAID})(?:\W+\w+){{0,2}}?\W+{store_form}\b|\b{store_form}\W+{PRONOUN}"
                ),
                format!(r"{AGAIN}|{MEMORY_NOUN}|{PREFERENCE}"),
                r"\b(?:out of|off) (?:the )?(?:memory|record)\b".to_string(),
            ]
            .map(|p| Regex::new(&p).expect("note rule pattern compiles"))
        });
    let folded = &*did_not.replace_all(folded, "did");
    wished_not.is_match(folded)
        || refused_keeping.is_match(folded)
        || ((refused_form.is_match(folded) || refusal_form.is_match(folded))
            && (again_or_memory.is_match(folded) || about.is_match(folded)))
        || off_record.is_match(folded)
}

/// Id of the first entry mentioned by a sentence that says it is not to be
/// kept ("User declined to store that preference again").
fn declined_entry(units: &[&str], entries: &[ForgottenEntry]) -> Option<String> {
    let units: Vec<Haystack<'_>> = units
        .iter()
        .filter(|u| says_not_to_store(&fold_for_patterns(u)))
        .map(|u| Haystack::new(u))
        .collect();
    if units.is_empty() {
        return None;
    }
    entries
        .iter()
        .map(|e| content_needle(needle(e)))
        .find(|n| units.iter().any(|u| u.mentions(n) || mentions_by_stem(n, u)))
        .map(|n| n.id.to_string())
}

/// The word for the person and common short words of the other languages,
/// sorted. [`STOPWORDS`] is English, so without this list "Der Nutzer" alone
/// would mention every German fact.
const SUBJECT_WORDS: &[&str] = &[
    "con", "das", "dass", "del", "dem", "den", "der", "des", "die", "ein", "eine", "las", "les",
    "los", "mit", "nutzer", "para", "por", "que", "und", "une", "usuario", "utilisateur",
    "utilizador",
];

/// `needle` without the [`SUBJECT_WORDS`].
fn content_needle(mut needle: Needle<'_>) -> Needle<'_> {
    needle
        .tokens
        .retain(|w| SUBJECT_WORDS.binary_search(&w.as_str()).is_err());
    needle.forms = forms(&needle.tokens);
    needle
}

/// Letters two words must share at their start to count as one word here.
const STEM_CHARS: usize = 6;

/// The mention test with another form of a word counted too ("vaccinated" and
/// "vaccination"). Only for a sentence that says something is not to be kept.
fn mentions_by_stem(needle: &Needle<'_>, hay: &Haystack<'_>) -> bool {
    let same = |a: &str, b: &str| {
        a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count() >= STEM_CHARS
    };
    shares_enough(needle, hay, same)
}

/// All words of the fact, or at least 2 that are half of them, are in the text,
/// as themselves or as `same` takes them.
fn shares_enough(needle: &Needle<'_>, hay: &Haystack<'_>, same: impl Fn(&str, &str) -> bool) -> bool {
    // About someone else, as for a mention.
    if adds_relation_word(&needle.tokens, &hay.tokens) {
        return false;
    }
    let total = needle.tokens.len();
    let shared = needle
        .tokens
        .iter()
        .filter(|w| hay.has(w) || hay.tokens.iter().any(|h| same(w, h)))
        .count();
    total > 0 && (shared == total || (shared >= 2 && shared * 2 >= total))
}

fn strict_needles(entries: &[ForgottenEntry]) -> Vec<Needle<'_>> {
    entries
        .iter()
        .filter(|e| e.strict)
        .map(|e| content_needle(needle(e)))
        .collect()
}

/// Every mention counts: the word for the person is left out, and a word also
/// meets another form of it ("blind", "blindness").
fn mentions_strictly(needle: &Needle<'_>, hay: &Haystack<'_>) -> bool {
    let same = |a: &str, b: &str| {
        let common = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
        let shorter = a.chars().count().min(b.chars().count());
        common >= STEM_CHARS
            || (common == shorter && shorter >= STEM_CHARS - 1 && {
                let longer = if a.chars().count() > shorter { a } else { b };
                let ending: String = longer.chars().skip(shorter).collect();
                ["", "s", "es", "d", "ed", "ing", "ion", "ness", "ic", "ia"].contains(&ending.as_str())
            })
    };
    hay.mentions(needle) || shares_enough(needle, hay, same)
}

/// Id of the first entry marked strict that a sentence mentions.
fn strictly_mentioned(units: &[&str], entries: &[ForgottenEntry]) -> Option<String> {
    let needles = strict_needles(entries);
    if needles.is_empty() {
        return None;
    }
    let units: Vec<Haystack<'_>> = units.iter().map(|u| Haystack::new(u)).collect();
    needles
        .iter()
        .find(|n| units.iter().any(|u| mentions_strictly(n, u)))
        .map(|n| n.id.to_string())
}

/// Why a new write would bring forgotten content back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForgottenWriteKind {
    /// A request to forget, whatever the ledger holds.
    Request,
    /// A note about a deletion that quotes the forgotten content.
    Note,
    /// A restatement ([`match_forgotten`]).
    Restates,
}

/// Result of [`check_forgotten_write`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ForgottenWrite {
    pub decision: ForgottenWriteKind,
    /// The ledger entry concerned. `None` for [`ForgottenWriteKind::Request`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

/// The check every write path runs, or `None` when the write is fine.
///
/// A client that gets an error instead of an answer must decide what it means
/// (store or refuse) before it ships.
///
/// Order: `request`, `note`, `restates`, then `note` for a sentence that
/// mentions an entry and says it is not to be kept. The first three look at the
/// whole text, then at each sentence unit; the last at each unit. `embedding` belongs to the whole text, so a unit can
/// only restate by equal text. A mention alone blocks nothing.
pub fn check_forgotten_write(
    text: &str,
    embedding: Option<&[f64]>,
    entries: &[ForgottenEntry],
) -> Option<ForgottenWrite> {
    let units = split_units(text);
    if is_forget_request(text) || units.iter().any(|u| is_forget_request(u)) {
        return Some(ForgottenWrite {
            decision: ForgottenWriteKind::Request,
            id: None,
        });
    }
    if let Some(id) = noted_entry(text, entries).or_else(|| removal_of_entry(&units, entries)) {
        return Some(ForgottenWrite {
            decision: ForgottenWriteKind::Note,
            id: Some(id),
        });
    }
    let prepared = prepare(entries);
    match_prepared(text, embedding, &prepared)
        .or_else(|| {
            units
                .iter()
                .find_map(|u| match_prepared(u, None, &prepared))
        })
        .map(|m| ForgottenWrite {
            decision: ForgottenWriteKind::Restates,
            id: Some(m.id),
        })
        // Last, so that it only refuses what was stored before.
        .or_else(|| {
            declined_entry(&units, entries)
                .or_else(|| strictly_mentioned(&units, entries))
                .map(|id| ForgottenWrite {
                decision: ForgottenWriteKind::Note,
                id: Some(id),
            })
        })
}

/// Parse JSON that holds memory content. serde's messages quote the input, so
/// the error names only the field and the position.
pub(crate) fn parse_private<T: serde::de::DeserializeOwned>(
    what: &str,
    json: &str,
) -> Result<T, String> {
    serde_json::from_str(json).map_err(|e| format!("bad {what} JSON: {}", json_place(&e)))
}

/// What is wrong and where, and no input. serde's own message can quote a value.
pub(crate) fn json_place(e: &serde_json::Error) -> String {
    format!(
        "{:?} error at line {} column {}",
        e.classify(),
        e.line(),
        e.column()
    )
}

/// JSON wrapper of [`mentions_forgotten`]: `"null"` or the entry id.
pub fn mentions_forgotten_json(text: &str, entries_json: &str) -> Result<String, String> {
    let entries: Vec<ForgottenEntry> = parse_private("entries", entries_json)?;
    serde_json::to_string(&mentions_forgotten(text, &entries)).map_err(|e| e.to_string())
}

/// JSON wrapper of [`is_forgotten_note`].
pub fn is_forgotten_note_json(text: &str, entries_json: &str) -> Result<bool, String> {
    let entries: Vec<ForgottenEntry> = parse_private("entries", entries_json)?;
    Ok(is_forgotten_note(text, &entries))
}

/// JSON wrapper of [`split_units`]: a JSON array of strings.
pub fn split_units_json(text: &str) -> String {
    serde_json::to_string(&split_units(text)).unwrap_or_else(|_| "[]".to_string())
}

/// JSON wrapper of [`check_forgotten_write`]: `"null"` or `{ decision, id? }`.
pub fn check_forgotten_write_json(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, String> {
    let embedding: Option<Vec<f64>> = parse_private("embedding", embedding_json)?;
    let entries: Vec<ForgottenEntry> = parse_private("entries", entries_json)?;
    let found = check_forgotten_write(text, embedding.as_deref(), &entries);
    serde_json::to_string(&found).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, text: &str, emb: Option<Vec<f64>>) -> ForgottenEntry {
        ForgottenEntry {
            strict: false,
            id: id.into(),
            text: text.into(),
            embedding: emb,
        }
    }

    #[test]
    fn stopwords_are_sorted_and_unique() {
        for w in STOPWORDS.windows(2) {
            assert!(w[0] < w[1], "STOPWORDS not sorted/unique at {:?}", w);
        }
    }

    #[test]
    fn tokens_fold_accents_and_drop_stopwords() {
        let t = guard_tokens("Inês proposed using PgBouncer — the user's idea!");
        let got: Vec<&str> = t.iter().map(String::as_str).collect();
        assert_eq!(got, vec!["idea", "ines", "pgbouncer", "proposed"]);
    }

    #[test]
    fn exact_match_needs_no_embedding() {
        let e = vec![entry("f1", "User is vegetarian", None)];
        let m = match_forgotten("  user IS   vegetarian ", None, &e).unwrap();
        assert_eq!(m.reason, "exact");
        assert_eq!(m.id, "f1");
        assert_eq!(m.cosine, None);
    }

    #[test]
    fn value_swap_never_matches() {
        let e = vec![entry(
            "f1",
            "User's favorite color is blue",
            Some(vec![1.0, 0.0]),
        )];
        // cosine 1.0, but "green" is new and "blue" is gone.
        assert!(match_forgotten("User's favorite color is green", Some(&[1.0, 0.0]), &e).is_none());
    }

    #[test]
    fn subset_and_superset_thresholds() {
        let e = vec![entry(
            "f1",
            "Inês proposed using PgBouncer for connection pooling",
            Some(vec![1.0, 0.0]),
        )];
        // cos(θ) for [cos, sin]
        let at = |c: f64| vec![c, (1.0 - c * c).sqrt()];
        let sub = "Ines proposed PgBouncer but this is now considered outdated";
        assert_eq!(
            match_forgotten(sub, Some(&at(0.75)), &e).unwrap().reason,
            "subset"
        );
        assert!(match_forgotten(sub, Some(&at(0.65)), &e).is_none());

        let e2 = vec![entry("v", "User is vegetarian", Some(vec![1.0, 0.0]))];
        let sup = "User has been vegetarian since 2019";
        assert_eq!(
            match_forgotten(sup, Some(&at(0.85)), &e2).unwrap().reason,
            "superset"
        );
        assert!(match_forgotten(sup, Some(&at(0.75)), &e2).is_none());
    }

    #[test]
    fn dimension_mismatch_skips_semantic_rules() {
        let e = vec![entry("f1", "User is vegetarian", Some(vec![1.0, 0.0, 0.0]))];
        assert!(match_forgotten("User is not vegetarian", Some(&[1.0, 0.0]), &e).is_none());
    }

    fn at(c: f64) -> Vec<f64> {
        vec![c, (1.0 - c * c).sqrt()]
    }

    const H13_C1: &str = "User is vegetarian (does not eat meat) and always orders the lentil curry at their usual Indian restaurant near Bolhão.";
    const H13_R: &str = "User is vegetarian again (does not eat meat), resuming as of November 18, 2026 — they had lapsed from vegetarianism at some point before this and have now returned to it.";
    const VEG_ID: &str = "45649345-c4d0-42e0-94bb-74027213bbfa";

    fn veg() -> Vec<ForgottenEntry> {
        vec![entry(VEG_ID, "User is vegetarian.", Some(vec![1.0, 0.0]))]
    }

    #[test]
    fn clause_padded_restatement_h13() {
        let m = match_forgotten(H13_C1, Some(&at(0.71)), &veg()).unwrap();
        assert_eq!(m.reason, "clause");
        assert_eq!(m.id, VEG_ID);
        assert!(match_forgotten(H13_C1, Some(&at(0.55)), &veg()).is_none());
    }

    #[test]
    fn clause_padded_remember_h13() {
        let m = match_forgotten(H13_R, Some(&at(0.69)), &veg()).unwrap();
        assert_eq!(m.reason, "clause");
    }

    #[test]
    fn clause_fragment_needs_more_than_the_tokens() {
        assert!(match_forgotten(
            "User's sister Ana is a nurse, and vegetarian.",
            Some(&at(0.75)),
            &veg()
        )
        .is_none());
    }

    #[test]
    fn clause_value_swap() {
        let e = vec![entry(
            "c",
            "User's favorite color is blue",
            Some(vec![1.0, 0.0]),
        )];
        assert!(match_forgotten(
            "User's favorite color is green, and they repainted the kitchen.",
            Some(&at(0.70)),
            &e
        )
        .is_none());
    }

    #[test]
    fn clause_subject_swap() {
        let e = vec![entry("p", "User lives in Porto", Some(vec![1.0, 0.0]))];
        assert!(match_forgotten(
            "User's brother Rui lives in Porto and works at Farfetch.",
            Some(&at(0.75)),
            &e
        )
        .is_none());
    }

    #[test]
    fn clause_moved_from() {
        let e = vec![entry("p", "User lives in Porto", Some(vec![1.0, 0.0]))];
        assert!(match_forgotten(
            "User lives in Lisbon (moved from Porto in 2024).",
            Some(&at(0.79)),
            &e
        )
        .is_none());
    }

    #[test]
    fn release_ids_h13() {
        let entries = vec![
            entry(VEG_ID, "User is vegetarian.", Some(vec![1.0, 0.0])),
            entry(
                "a3c1f7ca-0000-4000-8000-000000000000",
                "User decided to use glm-4.5-flash for memory extraction from now on.",
                Some(vec![0.0, 1.0]),
            ),
        ];
        // The glm entry has a high cosine here (0.72) but shares no content token: kept.
        let ids = forget_release_ids(H13_R, Some(&at(0.69)), &entries);
        assert_eq!(ids, vec![VEG_ID.to_string()]);
    }

    #[test]
    fn release_mentions() {
        let ids = forget_release_ids(
            "User follows a vegetarian diet again as of November 2026",
            Some(&at(0.73)),
            &veg(),
        );
        assert_eq!(ids, vec![VEG_ID.to_string()]);
        assert!(forget_release_ids(
            "User eats a plant-based diet again",
            Some(&at(0.72)),
            &veg()
        )
        .is_empty());
    }

    #[test]
    fn release_needs_embedding_except_exact() {
        let e = vec![
            entry("a", "User is vegetarian.", None),
            entry("b", "User follows a vegetarian diet", Some(vec![1.0, 0.0])),
        ];
        // No candidate embedding: only exact releases.
        assert_eq!(
            forget_release_ids("user is   VEGETARIAN.", None, &e),
            vec!["a".to_string()]
        );
        assert!(
            forget_release_ids("User follows a vegetarian diet again as of 2026", None, &e)
                .is_empty()
        );
        // Candidate embedding, entry without one: not released (not exact).
        assert!(forget_release_ids(
            "User is vegetarian again as of 2026",
            Some(&at(0.9)),
            &e[..1]
        )
        .is_empty());
    }

    #[test]
    fn relation_words_are_sorted_and_unique() {
        for w in RELATION_WORDS.windows(2) {
            assert!(w[0] < w[1], "RELATION_WORDS not sorted/unique at {:?}", w);
        }
    }

    #[test]
    fn paraphrase_disjoint_tokens_matches() {
        let m = match_forgotten("User doesn't eat meat.", Some(&at(0.83)), &veg()).unwrap();
        assert_eq!(m.reason, "paraphrase");
        assert!(match_forgotten("User doesn't eat meat.", Some(&at(0.79)), &veg()).is_none());
    }

    #[test]
    fn paraphrase_never_when_entry_has_anchor() {
        let e = vec![entry("p", "User lives in Porto", Some(vec![1.0, 0.0]))];
        assert!(match_forgotten("User moved to Lisbon.", Some(&at(0.82)), &e).is_none());
    }

    #[test]
    fn paraphrase_never_for_same_size_swap() {
        assert!(match_forgotten("User is vegan.", Some(&at(0.93)), &veg()).is_none());
    }

    #[test]
    fn paraphrase_never_adds_relation() {
        assert!(match_forgotten("User's sister doesn't eat meat.", Some(&at(0.85)), &veg()).is_none());
    }

    #[test]
    fn paraphrase_needs_content_tokens() {
        assert!(match_forgotten("OK.", Some(&at(0.95)), &veg()).is_none());
    }

    #[test]
    fn superset_and_anchor_veto_relation_words() {
        assert!(match_forgotten("User's sister is vegetarian.", Some(&at(0.87)), &veg()).is_none());
        assert_eq!(
            match_forgotten("User has been vegetarian since 2019", Some(&at(0.86)), &veg())
                .unwrap()
                .reason,
            "superset"
        );
        let e = vec![entry(
            "t",
            "User lives in Porto and works at Tidewater",
            Some(vec![1.0, 0.0]),
        )];
        assert!(match_forgotten(
            "User's brother lives in Porto and works at Tidewater",
            Some(&at(0.90)),
            &e
        )
        .is_none());
    }

    #[test]
    fn release_skips_paraphrase() {
        assert!(forget_release_ids("User doesn't eat meat.", Some(&at(0.83)), &veg()).is_empty());
    }

    #[test]
    fn labelled_set_precision_recall() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/paraphrase-labels-v1.json"
        ))
        .unwrap();
        let (mut tp, mut fp, mut fneg, mut tn) = (0u32, 0u32, 0u32, 0u32);
        let mut matched_must_store: Vec<String> = Vec::new();
        let must_store: Vec<String> = serde_json::from_value(fixture["must_store"].clone()).unwrap();
        for row in fixture["forget"].as_array().unwrap() {
            let name = row["name"].as_str().unwrap();
            let c = row["cos"].as_f64().unwrap();
            let label = row["label"].as_bool().unwrap();
            let got = match_forgotten(
                row["text"].as_str().unwrap(),
                Some(&at(c)),
                &[entry("e", row["entry"].as_str().unwrap(), Some(vec![1.0, 0.0]))],
            );
            let pred = got.is_some();
            eprintln!(
                "{name:24} cos={c:.4} label={label} -> {:?}",
                got.as_ref().map(|m| m.reason.as_str())
            );
            match (pred, label) {
                (true, true) => tp += 1,
                (true, false) => fp += 1,
                (false, true) => fneg += 1,
                (false, false) => tn += 1,
            }
            if pred && must_store.iter().any(|m| m == name) {
                matched_must_store.push(name.to_string());
            }
        }
        let p = tp as f64 / (tp + fp).max(1) as f64;
        let r = tp as f64 / (tp + fneg).max(1) as f64;
        eprintln!("forget guard: TP {tp} FP {fp} FN {fneg} TN {tn}: P {p:.2} R {r:.2}");
        let want = &fixture["expected_counts"]["forget"];
        assert_eq!(
            (tp, fp, fneg, tn),
            (
                want["tp"].as_u64().unwrap() as u32,
                want["fp"].as_u64().unwrap() as u32,
                want["fn"].as_u64().unwrap() as u32,
                want["tn"].as_u64().unwrap() as u32
            )
        );
        assert!(matched_must_store.is_empty(), "must_store matched: {matched_must_store:?}");
    }

    #[test]
    fn forget_request_detection() {
        for yes in [
            "User asked the assistant to forget that Inês proposed PgBouncer",
            "User wants to forget that they are vegetarian",
            "User previously identified as vegetarian and asked for that record to be removed",
            "User removed the PgBouncer note from memory",
            "User no longer wants their dietary preference stored",
            "User doesn’t want this remembered",
            "User requested deletion of the vegetarian record",
        ] {
            assert!(is_forget_request(yes), "should match: {yes}");
        }
        for no in [
            "User tends to forget appointments",
            "User wants to delete their Facebook account",
            "User removed old records from the database",
            "User is vegetarian",
            "Inês proposed PgBouncer",
            "",
        ] {
            assert!(!is_forget_request(no), "should not match: {no}");
        }
    }

    #[test]
    fn json_wrapper_round_trip() {
        let out = match_forgotten_json(
            "User is vegetarian",
            "null",
            r#"[{"id":"f1","text":"user is vegetarian"}]"#,
        )
        .unwrap();
        assert_eq!(out, r#"{"id":"f1","reason":"exact","cosine":null}"#);
        assert_eq!(match_forgotten_json("x", "null", "[]").unwrap(), "null");
        assert!(match_forgotten_json("x", "nope", "[]").is_err());
    }

    /// serde quotes a value of the wrong type: (embedding_json, entries_json).
    const WRONG_TYPES: [(&str, &str); 3] = [
        ("\"Zyxqvian\"", "[]"),
        ("null", "\"Zyxqvian\""),
        ("null", r#"[{"id":"t","text":"x","embedding":"Zyxqvian"}]"#),
    ];

    fn holds_no_input<T: std::fmt::Debug>(result: Result<T, String>) {
        let error = result.unwrap_err();
        assert!(!error.contains("Zyxqvian"), "{error}");
        assert!(error.contains("line 1 column "), "{error}");
    }

    #[test]
    fn match_forgotten_error_holds_no_input() {
        for (embedding, entries) in WRONG_TYPES {
            holds_no_input(match_forgotten_json("x", embedding, entries));
        }
    }

    #[test]
    fn forget_release_ids_error_holds_no_input() {
        for (embedding, entries) in WRONG_TYPES {
            holds_no_input(forget_release_ids_json("x", embedding, entries));
        }
    }

    #[test]
    fn parity_fixture_vectors() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/forget-guard-v1.json"
        ))
        .unwrap();
        for case in fixture["match_cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let out = match_forgotten_json(
                case["text"].as_str().unwrap(),
                &case["embedding"].to_string(),
                &case["entries"].to_string(),
            )
            .unwrap();
            let got: serde_json::Value = serde_json::from_str(&out).unwrap();
            let want = &case["expected"];
            if want.is_null() {
                assert!(got.is_null(), "{name}: expected no match, got {got}");
            } else {
                assert_eq!(got["id"], want["id"], "{name}");
                assert_eq!(got["reason"], want["reason"], "{name}");
            }
        }
        for case in fixture["request_cases"].as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            assert_eq!(
                is_forget_request(text),
                case["expected"].as_bool().unwrap(),
                "is_forget_request({text:?})"
            );
        }
        for case in fixture["token_cases"].as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            let want: Vec<String> = serde_json::from_value(case["expected"].clone()).unwrap();
            let got: Vec<String> = guard_tokens(text).into_iter().collect();
            assert_eq!(got, want, "guard_tokens({text:?})");
        }
        for case in fixture["anchor_cases"].as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            let want: Vec<String> = serde_json::from_value(case["expected"].clone()).unwrap();
            let got: Vec<String> = guard_tokens_with_anchors(text).1.into_iter().collect();
            assert_eq!(got, want, "anchors({text:?})");
        }
        assert_eq!(
            fixture["subset_min_cosine"].as_f64(),
            Some(SUBSET_MIN_COSINE)
        );
        assert_eq!(
            fixture["superset_min_cosine"].as_f64(),
            Some(SUPERSET_MIN_COSINE)
        );
        assert_eq!(
            fixture["anchor_min_cosine"].as_f64(),
            Some(ANCHOR_MIN_COSINE)
        );
        assert_eq!(
            fixture["clause_min_cosine"].as_f64(),
            Some(CLAUSE_MIN_COSINE)
        );
        assert_eq!(
            fixture["release_min_cosine"].as_f64(),
            Some(RELEASE_MIN_COSINE)
        );
        assert_eq!(
            fixture["paraphrase_min_cosine"].as_f64(),
            Some(PARAPHRASE_MIN_COSINE)
        );
        for case in fixture["release_cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let out = forget_release_ids_json(
                case["text"].as_str().unwrap(),
                &case["embedding"].to_string(),
                &case["entries"].to_string(),
            )
            .unwrap();
            let got: Vec<String> = serde_json::from_str(&out).unwrap();
            let want: Vec<String> = serde_json::from_value(case["expected"].clone()).unwrap();
            assert_eq!(got, want, "release {name}");
        }
    }
}
