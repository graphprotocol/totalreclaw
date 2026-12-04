//! Blind index generation.
//!
//! Two schemes live here. [`generate_blind_indices`] is the legacy UNKEYED one
//! (plain SHA-256 of words and stems; removed in core 3.0.0). [`BlindIndexer`]
//! is index scheme 1: HMAC-SHA256 under a per-vault key, stems only.
//!
//! Legacy scheme:
//!
//! Matches `generateBlindIndices()` in `mcp/src/subgraph/crypto.ts`.
//!
//! Tokenization:
//!   1. Lowercase
//!   2. Replace non-alphanumeric/whitespace with space (Unicode-aware)
//!   3. Split on whitespace
//!   4. Filter tokens shorter than 2 characters
//!   5. SHA-256 each token -> hex
//!   6. Porter stem each token; if len >= 2, SHA-256("stem:" + stem) -> hex (always, even if stem == token)
//!   7. Deduplicate (preserving insertion order)

use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};

use crate::crypto::{derive_blind_index_key, SecretKey};
use crate::fingerprint::lowercase_nfc;
use crate::{stemmer, Result};

/// Generate blind indices for a text string.
///
/// Returns deduplicated hex-encoded SHA-256 hashes of tokens and their stems.
pub fn generate_blind_indices(text: &str) -> Vec<String> {
    let tokens = tokenize(text);
    indices_for_tokens(tokens.iter())
}

/// Word hash then `stem:` hash for each token, deduplicated in token order.
fn indices_for_tokens<'a>(tokens: impl Iterator<Item = &'a String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut indices = Vec::new();

    for token in tokens {
        // Exact word hash
        let hash = sha256_hex(token.as_bytes());
        if seen.insert(hash.clone()) {
            indices.push(hash);
        }

        // Stemmed word hash — ALWAYS generated (even when stem == token).
        // This ensures "prefer" (stem=prefer) and "preferences" (stem=prefer)
        // both produce SHA256("stem:prefer") and match each other.
        let stem = stemmer::stem(token);
        if stem.len() >= 2 {
            let stem_input = format!("stem:{}", stem);
            let stem_hash = sha256_hex(stem_input.as_bytes());
            if seen.insert(stem_hash.clone()) {
                indices.push(stem_hash);
            }
        }
    }

    indices
}

/// English stop words dropped from QUERY trapdoors (not from index writes).
///
/// 153 entries, verbatim from the accuracy replay that measured the filter.
/// Entries are in tokenizer form (lower case, apostrophes already removed, so
/// "don't" is the token "don" and "t" is dropped by the length rule). The
/// one-character entries are inert (tokens shorter than 2 never exist) and
/// stay for traceability. The list is English only: "no", "do" and "me" are
/// also Portuguese words, so Portuguese queries lose those trapdoors too.
pub const QUERY_STOP_WORDS: [&str; 153] = [
    "i", "me", "my", "myself", "we", "our", "ours", "ourselves", "you", "your", "yours",
    "yourself", "yourselves", "he", "him", "his", "himself", "she", "her", "hers", "herself",
    "it", "its", "itself", "they", "them", "their", "theirs", "themselves", "what", "which",
    "who", "whom", "this", "that", "these", "those", "am", "is", "are", "was", "were", "be",
    "been", "being", "have", "has", "had", "having", "do", "does", "did", "doing", "a", "an",
    "the", "and", "but", "if", "or", "because", "as", "until", "while", "of", "at", "by", "for",
    "with", "about", "against", "between", "into", "through", "during", "before", "after",
    "above", "below", "to", "from", "up", "down", "in", "out", "on", "off", "over", "under",
    "again", "further", "then", "once", "here", "there", "when", "where", "why", "how", "all",
    "any", "both", "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not",
    "only", "own", "same", "so", "than", "too", "very", "s", "t", "can", "will", "just", "don",
    "should", "now", "d", "ll", "m", "o", "re", "ve", "y", "ain", "aren", "couldn", "didn",
    "doesn", "hadn", "hasn", "haven", "isn", "ma", "mightn", "mustn", "needn", "shan",
    "shouldn", "wasn", "weren", "won", "wouldn",
];

fn is_query_stop_word(token: &str) -> bool {
    QUERY_STOP_WORDS.contains(&token)
}

/// Generate blind indices for a search QUERY.
///
/// Same tokenizer, word hash and `stem:` hash as [`generate_blind_indices`],
/// but tokens in [`QUERY_STOP_WORDS`] produce no trapdoors (the filter tests
/// the token, not its stem). A query that is only stop words (for example
/// "who am I") returns [`generate_blind_indices`] unchanged. Result is
/// deduplicated, in token order. Index writes must keep using
/// [`generate_blind_indices`].
pub fn generate_query_blind_indices(query: &str) -> Vec<String> {
    let tokens = tokenize(query);
    let kept: Vec<&String> = tokens.iter().filter(|t| !is_query_stop_word(t)).collect();
    if kept.is_empty() {
        return generate_blind_indices(query);
    }
    indices_for_tokens(kept.into_iter())
}

/// Tokenize text for blind indexing.
///
/// 1. Lowercase
/// 2. Replace non-(letter/number/whitespace) with space (Unicode \p{L}\p{N}\s)
/// 3. Split on whitespace
/// 4. Filter tokens shorter than 2 chars
fn tokenize(text: &str) -> Vec<String> {
    split_tokens(&text.to_lowercase())
}

/// Steps 2-4 of [`tokenize`], on already-lowercased text.
fn split_tokens(lowered: &str) -> Vec<String> {
    // Replace non-(letter/number/whitespace) with space
    // This matches the TypeScript regex: /[^\p{L}\p{N}\s]/gu
    let cleaned: String = lowered
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();

    cleaned
        .split_whitespace()
        .filter(|t| t.len() >= 2)
        .map(|t| t.to_string())
        .collect()
}

fn sha256_hex(data: &[u8]) -> String {
    let hash = Sha256::digest(data);
    hex::encode(hash)
}

// ---------------------------------------------------------------------------
// Keyed blind indices (index scheme 1, internal#573)
// ---------------------------------------------------------------------------

/// Domain prefixes of scheme 1. Prefix-free: no domain is a prefix of another,
/// so `domain || value` decodes in exactly one way.
const DOMAIN_STEM: &str = "stem:";
const DOMAIN_ENTITY: &str = "entity:";
const DOMAIN_TYPE: &str = "type:";

/// Keyed blind-tag generator: `tag(domain, value) =
/// hex(HMAC-SHA256(indexKey, domain || value))`, `indexKey =
/// HKDF(encryptionKey, "", "totalreclaw-blind-index-v1")`.
///
/// Holds the key privately. No `Debug`, no `Clone`, no `Serialize`, no key
/// getter. Every method returns tags sorted and deduplicated where it returns
/// a list. Nothing here calls the unkeyed [`generate_blind_indices`].
pub struct BlindIndexer {
    key: SecretKey,
}

impl BlindIndexer {
    /// Build an indexer from the vault's `encryptionKey`.
    pub fn new(encryption_key: &[u8; 32]) -> Result<Self> {
        Ok(Self { key: derive_blind_index_key(encryption_key)? })
    }

    fn tag(&self, domain: &str, value: &str) -> String {
        let mut message = Vec::with_capacity(domain.len() + value.len());
        message.extend_from_slice(domain.as_bytes());
        message.extend_from_slice(value.as_bytes());
        self.key.hmac_hex(&message)
    }

    /// Stem tags of a text, sorted and deduplicated. The write path, and the
    /// base of [`Self::query_stem_tags`] for queries, so a stored fact and a
    /// query for the same words always meet.
    ///
    /// Tokenizer (frozen by scheme 1): lowercase, NFC, replace every character
    /// that is neither alphanumeric nor whitespace with a space, split on
    /// whitespace, drop tokens under 2 BYTES, Porter-stem (ASCII only); a stem
    /// under 2 bytes falls back to the token. Words themselves are not tagged.
    ///
    /// Character classes: alphanumeric = Unicode `Alphabetic` or General_Category
    /// `N*` (Rust `char::is_alphanumeric`); whitespace = `White_Space`
    /// (`char::is_whitespace`); Unicode version = that of the pinned release
    /// toolchain (`rust-toolchain.toml`). Combining marks that are `Alphabetic`
    /// (Devanagari vowel signs, Arabic and Hebrew vowel points, some Thai vowels)
    /// stay in the word; the others (virama, Thai tone marks) split it.
    pub fn stem_tags(&self, text: &str) -> Vec<String> {
        let tags: BTreeSet<String> =
            stem_inputs(text).iter().map(|input| self.tag(DOMAIN_STEM, input)).collect();
        tags.into_iter().collect()
    }

    /// Stem tags of a QUERY, sorted and deduplicated: [`Self::stem_tags`] with
    /// the query stop-word filter of [`generate_query_blind_indices`].
    ///
    /// - Same stop list ([`QUERY_STOP_WORDS`]); there is no second list.
    /// - The token is tested, not its stem.
    /// - A token in the list produces no stem tag. Every other token produces
    ///   exactly the tag [`Self::stem_tags`] gives it.
    /// - A query made only of stop words ("who am I") returns [`Self::stem_tags`]
    ///   of the whole query unchanged.
    /// - An empty query returns an empty list.
    /// - Sorted and deduplicated, like [`Self::stem_tags`].
    ///
    /// Queries only. Writes ([`Self::stem_tags`], `prepare_fact_v1_keyed` and
    /// every store path) keep tagging every token, so a stored fact and a
    /// query for the same words still meet.
    pub fn query_stem_tags(&self, query: &str) -> Vec<String> {
        let inputs = query_stem_inputs(query).unwrap_or_else(|| stem_inputs(query));
        let tags: BTreeSet<String> =
            inputs.iter().map(|input| self.tag(DOMAIN_STEM, input)).collect();
        tags.into_iter().collect()
    }

    /// Tag of an entity name: `tag("entity:", normalize_entity_name(name))`.
    pub fn entity_tag(&self, name: &str) -> String {
        self.tag(DOMAIN_ENTITY, &crate::claims::normalize_entity_name(name))
    }

    /// Tag of the digest-fact marker: `tag("type:", "digest")`.
    pub fn digest_marker_tag(&self) -> String {
        self.tag(DOMAIN_TYPE, "digest")
    }
}

/// The strings that get a stem tag for every token of `text` (the write path;
/// a query filters its tokens first, see [`query_stem_inputs`]).
fn stem_inputs(text: &str) -> Vec<String> {
    split_tokens(&lowercase_nfc(text)).into_iter().map(stem_input).collect()
}

/// The stem input of one token: its Porter stem, or the token itself when the
/// stem is under 2 bytes (`"ies"` stems to `"i"`).
fn stem_input(token: String) -> String {
    let stem = stemmer::stem(&token);
    if stem.len() >= 2 { stem } else { token }
}

/// The strings that get a stem tag when a query is searched: the stem input of
/// each token of `query` that is not in [`QUERY_STOP_WORDS`]. `None` when no
/// token survives (the query is empty or made only of stop words), in which
/// case the caller uses [`stem_inputs`] of the whole query.
fn query_stem_inputs(query: &str) -> Option<Vec<String>> {
    let kept: Vec<String> = split_tokens(&lowercase_nfc(query))
        .into_iter()
        .filter(|token| !is_query_stop_word(token))
        .collect();
    if kept.is_empty() {
        return None;
    }
    Some(kept.into_iter().map(stem_input).collect())
}

/// Sort ascending (byte order of the lowercase hex) and deduplicate.
/// Apply to the combined stem + entity + marker + LSH list before it is
/// written or, for a query, before it is split into batches.
pub fn sort_dedup_tags(tags: Vec<String>) -> Vec<String> {
    tags.into_iter().collect::<BTreeSet<_>>().into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(t: &str) -> String {
        sha256_hex(t.as_bytes())
    }
    fn stem_hash(t: &str) -> String {
        sha256_hex(format!("stem:{}", t).as_bytes())
    }

    #[test]
    fn query_list_has_153_entries_and_is_in_tokenizer_form() {
        assert_eq!(QUERY_STOP_WORDS.len(), 153);
        let unique: HashSet<_> = QUERY_STOP_WORDS.iter().collect();
        assert_eq!(unique.len(), 153);
        for w in QUERY_STOP_WORDS {
            assert_eq!(w, w.to_lowercase());
            assert!(w.chars().all(|c| c.is_alphanumeric()), "{w}");
        }
    }

    #[test]
    fn query_drops_stop_words() {
        // "what", "is", "my" are dropped; "dog" and "name" stay (the "s" of
        // "dog's" is under 2 chars and never a token).
        let got = generate_query_blind_indices("what is my dog's name");
        assert_eq!(
            got,
            vec![word("dog"), stem_hash("dog"), word("name"), stem_hash("name")]
        );
        let unfiltered = generate_blind_indices("what is my dog's name");
        assert!(unfiltered.len() > got.len());
        assert!(unfiltered.contains(&word("what")));
        assert!(!got.contains(&word("what")));
    }

    #[test]
    fn query_contractions() {
        assert_eq!(
            generate_query_blind_indices("what's my dog's name"),
            generate_query_blind_indices("what is my dog's name")
        );
        // "don't" tokenizes to "don" (stop word) and "t" (dropped).
        assert_eq!(
            generate_query_blind_indices("don't forget guitar"),
            generate_blind_indices("forget guitar")
        );
    }

    #[test]
    fn query_kept_token_hashes_match_the_write_path() {
        // The stem hash of a kept token is byte-identical to the write path.
        let q = generate_query_blind_indices("what keys");
        let w = generate_blind_indices("keys");
        assert_eq!(q, w);
        assert!(q.contains(&stem_hash("kei")));
    }

    #[test]
    fn query_filter_tests_the_token_not_the_stem() {
        // "having" is a stop word (token); "ha" is not. A token whose STEM is a
        // stop word is kept: "doing" is a stop word, "dos" stems to "do" but
        // is not listed.
        assert!(is_query_stop_word("having"));
        assert!(!is_query_stop_word("dos"));
        let got = generate_query_blind_indices("dos");
        assert_eq!(got, generate_blind_indices("dos"));
        assert!(got.contains(&word("dos")));
    }

    #[test]
    fn query_all_stop_words_falls_back_to_unfiltered() {
        for q in ["who am I", "what is the", "to be or not to be"] {
            assert_eq!(generate_query_blind_indices(q), generate_blind_indices(q), "{q}");
            assert!(!generate_query_blind_indices(q).is_empty(), "{q}");
        }
    }

    #[test]
    fn query_empty_and_punctuation_only_give_nothing() {
        for q in ["", "*", "   ", "?!"] {
            assert!(generate_query_blind_indices(q).is_empty(), "{q:?}");
            assert_eq!(generate_query_blind_indices(q), generate_blind_indices(q));
        }
    }

    #[test]
    fn query_dedups_in_token_order() {
        let got = generate_query_blind_indices("running runs run");
        assert_eq!(
            got,
            vec![word("running"), stem_hash("run"), word("runs"), word("run")]
        );
    }

    #[test]
    fn query_no_stop_words_equals_write_path() {
        let q = "favorite programming language";
        assert_eq!(generate_query_blind_indices(q), generate_blind_indices(q));
    }

    #[test]
    fn query_portuguese_collision_is_accepted_behaviour() {
        // The list is English. "no", "do" and "me" are Portuguese words too,
        // so their trapdoors vanish from Portuguese queries. Deliberate.
        assert_eq!(
            generate_query_blind_indices("no trabalho"),
            generate_blind_indices("trabalho")
        );
        assert_eq!(
            generate_query_blind_indices("do Pedro"),
            generate_blind_indices("Pedro")
        );
        assert_eq!(
            generate_query_blind_indices("me chama de Pedro"),
            generate_blind_indices("chama de Pedro")
        );
        assert!(!generate_query_blind_indices("no trabalho").contains(&word("no")));
    }

    #[test]
    fn query_parity_fixture() {
        let fx: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/query-blind-indices-v1.json"
        ))
        .unwrap();
        let listed: Vec<&str> = fx["meta"]["stop_words"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(listed, QUERY_STOP_WORDS.to_vec(), "stop list drifted from the fixture");
        for v in fx["vectors"].as_array().unwrap() {
            let query = v["query"].as_str().unwrap();
            let expected: Vec<String> = v["expected"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x.as_str().unwrap().to_string())
                .collect();
            assert_eq!(generate_query_blind_indices(query), expected, "{}", v["name"]);
            if v["fallback_to_unfiltered"].as_bool().unwrap() {
                assert_eq!(generate_blind_indices(query), expected, "{}", v["name"]);
            }
        }
        let c = &fx["unfiltered_contrast"];
        let unf: Vec<String> = c["unfiltered"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        assert_eq!(generate_blind_indices(c["query"].as_str().unwrap()), unf);
    }

    // ---- keyed query stop-word filter (BlindIndexer::query_stem_tags) ----

    fn keyed() -> BlindIndexer {
        BlindIndexer::new(&[0x5a; 32]).unwrap()
    }

    /// Sorted, deduplicated union of `stem_tags` of each part.
    fn stem_tags_of(ix: &BlindIndexer, parts: &[&str]) -> Vec<String> {
        sort_dedup_tags(parts.iter().flat_map(|p| ix.stem_tags(p)).collect())
    }

    #[test]
    fn keyed_query_drops_stop_words_and_keeps_the_other_tags() {
        let ix = keyed();
        let got = ix.query_stem_tags("what is my favourite colour");
        // "what", "is" and "my" give no tag; every other token keeps exactly the
        // tag stem_tags gives it.
        assert_eq!(got, stem_tags_of(&ix, &["favourite", "colour"]));
        assert_eq!(got, stem_tags_of(&ix, &["colour", "favourite"]));
        // A stored fact and the filtered query still meet on every kept word.
        let fact = ix.stem_tags("My favourite colour is blue");
        assert!(got.iter().all(|t| fact.contains(t)));
    }

    #[test]
    fn keyed_query_tests_the_token_not_the_stem() {
        let ix = keyed();
        // "dos" is not a stop word although its stem "do" is: it keeps its tag.
        assert_eq!(crate::stemmer::stem("dos"), "do");
        assert_eq!(ix.query_stem_tags("dos"), ix.stem_tags("dos"));
        assert_eq!(ix.query_stem_tags("dos"), vec![ix.tag(DOMAIN_STEM, "do")]);
        // "does" is a stop word although its stem "doe" is not: no tag for it.
        assert_eq!(crate::stemmer::stem("does"), "doe");
        assert_eq!(ix.query_stem_tags("does keys"), stem_tags_of(&ix, &["keys"]));
        // On its own it is an all-stop-word query: the fallback keeps it.
        assert_eq!(ix.query_stem_tags("does"), ix.stem_tags("does"));
    }

    #[test]
    fn keyed_query_all_stop_words_falls_back_to_stem_tags() {
        let ix = keyed();
        for q in ["who am I", "what is the", "to be or not to be"] {
            assert_eq!(ix.query_stem_tags(q), ix.stem_tags(q), "{q}");
            assert!(!ix.stem_tags(q).is_empty(), "{q}");
        }
    }

    #[test]
    fn keyed_query_empty_and_punctuation_only_give_nothing() {
        let ix = keyed();
        for q in ["", "*", "   ", "?!"] {
            assert!(ix.query_stem_tags(q).is_empty(), "{q:?}");
            assert_eq!(ix.query_stem_tags(q), ix.stem_tags(q), "{q:?}");
        }
    }

    #[test]
    fn keyed_query_is_sorted_and_deduplicated() {
        let ix = keyed();
        let got = ix.query_stem_tags("the cats running, runs!");
        // "cats" -> cat; "running" and "runs" -> run: three tokens, two tags.
        assert_eq!(got, stem_tags_of(&ix, &["cats", "running", "runs"]));
        assert_eq!(got.len(), 2);
        assert!(got.windows(2).all(|w| w[0] < w[1]), "ascending");
        assert_eq!(got, ix.query_stem_tags("runs the cats running"));
    }

    #[test]
    fn keyed_query_matches_a_stop_word_in_any_case() {
        let ix = keyed();
        assert_eq!(ix.query_stem_tags("The Lisbon office"), ix.query_stem_tags("the lisbon office"));
        assert_eq!(ix.query_stem_tags("The Lisbon office"), stem_tags_of(&ix, &["Lisbon", "office"]));
        assert!(ix.stem_tags("The Lisbon office").len() > ix.query_stem_tags("The Lisbon office").len());
    }

    #[test]
    fn keyed_stem_tags_is_unchanged_and_filters_nothing() {
        let ix = keyed();
        // Writes keep tagging every token, stop words included.
        assert_eq!(
            ix.stem_tags("what is my favourite colour"),
            stem_tags_of(&ix, &["what", "is", "my", "favourite", "colour"])
        );
        assert_eq!(ix.stem_tags("what is my favourite colour").len(), 5);
        // A query without stop words is not changed by the filter.
        for q in ["favourite colour", "Lisbon office", "keys"] {
            assert_eq!(ix.query_stem_tags(q), ix.stem_tags(q), "{q}");
        }
    }

    #[test]
    fn test_blind_indices_parity() {
        let fixture: serde_json::Value = serde_json::from_str(
            include_str!("../tests/fixtures/crypto_vectors.json"),
        )
        .unwrap();

        let test_cases = fixture["blind_indices"]["test_cases"].as_array().unwrap();
        for tc in test_cases {
            let text = tc["text"].as_str().unwrap();
            let expected: Vec<String> = tc["indices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect();

            let result = generate_blind_indices(text);
            assert_eq!(
                result, expected,
                "Blind indices mismatch for text: {:?}\n  got:      {:?}\n  expected: {:?}",
                text, result, expected
            );
        }
    }

    #[test]
    fn test_token_hash_mappings() {
        let fixture: serde_json::Value = serde_json::from_str(
            include_str!("../tests/fixtures/crypto_vectors.json"),
        )
        .unwrap();

        let mappings = fixture["blind_indices"]["token_hash_mappings"]
            .as_object()
            .unwrap();
        for (token, expected_hash) in mappings {
            let hash = sha256_hex(token.as_bytes());
            assert_eq!(
                hash,
                expected_hash.as_str().unwrap(),
                "Token hash mismatch for '{}'",
                token
            );
        }
    }
}
