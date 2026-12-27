//! Blind index generation.
//!
//! Index scheme 1 ([`BlindIndexer`]): HMAC-SHA256 tags under a per-vault key,
//! word stems only. There is no unkeyed tag function (core 3.0.0).
//!
//! Tokenization (frozen by the scheme):
//!   1. Lowercase, then NFC
//!   2. Replace non-alphanumeric/whitespace with space (Unicode-aware)
//!   3. Split on whitespace
//!   4. Drop tokens under 2 bytes
//!   5. Drop stop words ([`QUERY_STOP_WORDS`])
//!   6. Porter stem; a stem under 2 bytes falls back to the token

use std::collections::BTreeSet;

use crate::crypto::{derive_blind_index_key, SecretKey};
use crate::fingerprint::lowercase_nfc;
use crate::{stemmer, Result};

/// English stop words that get no tag ([`BlindIndexer::stem_tags`], writes and
/// queries alike). The list is part of index scheme 1: changing it means a new
/// scheme.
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

/// Steps 2-4 of the tokenizer, on already-lowercased text.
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
/// a list.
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

    /// Stem tags of a text, sorted and deduplicated. One function for writes
    /// and queries, so a stored fact and a query for the same words always
    /// meet.
    ///
    /// Stop words get no tag: a token in [`QUERY_STOP_WORDS`] is skipped (the
    /// token is tested, not its stem). A text made only of stop words ("who am
    /// I") has no stem tags.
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

    /// Tag of an entity name: `tag("entity:", normalize_entity_name(name))`.
    pub fn entity_tag(&self, name: &str) -> String {
        self.tag(DOMAIN_ENTITY, &crate::claims::normalize_entity_name(name))
    }

    /// Tag of the digest-fact marker: `tag("type:", "digest")`.
    pub fn digest_marker_tag(&self) -> String {
        self.tag(DOMAIN_TYPE, "digest")
    }
}

/// The strings that get a stem tag: the stem input of each token of `text`
/// that is not a stop word.
fn stem_inputs(text: &str) -> Vec<String> {
    split_tokens(&lowercase_nfc(text))
        .into_iter()
        .filter(|token| !is_query_stop_word(token))
        .map(stem_input)
        .collect()
}

/// The stem input of one token: its Porter stem, or the token itself when the
/// stem is under 2 bytes (`"ies"` stems to `"i"`).
fn stem_input(token: String) -> String {
    let stem = stemmer::stem(&token);
    if stem.len() >= 2 { stem } else { token }
}

/// How many stem tags [`BlindIndexer::stem_tags`] gives for `text`, without a
/// key. For size estimates.
pub(crate) fn stem_tag_count(text: &str) -> usize {
    stem_inputs(text).into_iter().collect::<BTreeSet<_>>().len()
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
    use std::collections::HashSet;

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

    // ---- keyed stem tags: no tag for a stop word, writes and queries ----

    fn keyed() -> BlindIndexer {
        BlindIndexer::new(&[0x5a; 32]).unwrap()
    }

    /// Sorted, deduplicated union of `stem_tags` of each part.
    fn stem_tags_of(ix: &BlindIndexer, parts: &[&str]) -> Vec<String> {
        sort_dedup_tags(parts.iter().flat_map(|p| ix.stem_tags(p)).collect())
    }

    #[test]
    fn keyed_stem_tags_skip_stop_words() {
        let ix = keyed();
        let got = ix.stem_tags("what is my favourite colour");
        assert_eq!(got.len(), 2);
        assert_eq!(got, stem_tags_of(&ix, &["favourite", "colour"]));
        let fact = ix.stem_tags("My favourite colour is blue");
        assert!(got.iter().all(|t| fact.contains(t)));
        assert_eq!(fact.len(), 3);
    }

    #[test]
    fn keyed_stem_tags_test_the_token_not_the_stem() {
        let ix = keyed();
        // "dos" is not a stop word although its stem "do" is.
        assert_eq!(crate::stemmer::stem("dos"), "do");
        assert_eq!(ix.stem_tags("dos"), vec![ix.tag(DOMAIN_STEM, "do")]);
        // "does" is a stop word although its stem "doe" is not.
        assert_eq!(crate::stemmer::stem("does"), "doe");
        assert!(ix.stem_tags("does").is_empty());
        assert_eq!(ix.stem_tags("does keys"), ix.stem_tags("keys"));
    }

    #[test]
    fn keyed_stem_tags_of_stop_words_only_are_empty() {
        let ix = keyed();
        for q in ["who am I", "what is the", "to be or not to be", "", "*", "?!"] {
            assert!(ix.stem_tags(q).is_empty(), "{q:?}");
        }
    }

    #[test]
    fn keyed_stem_tags_ignore_case_and_are_sorted() {
        let ix = keyed();
        assert_eq!(ix.stem_tags("The Lisbon office"), ix.stem_tags("the lisbon office"));
        assert_eq!(ix.stem_tags("The Lisbon office"), stem_tags_of(&ix, &["Lisbon", "office"]));
        // "cats" -> cat; "running" and "runs" -> run: three tokens, two tags.
        let got = ix.stem_tags("the cats running, runs!");
        assert_eq!(got.len(), 2);
        assert!(got.windows(2).all(|w| w[0] < w[1]), "ascending");
    }

    #[test]
    fn stop_list_is_the_frozen_one() {
        let fx: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/keyed-blind-indices-v1.json"
        ))
        .unwrap();
        let frozen: Vec<&str> =
            fx["meta"]["stop_words"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(frozen, QUERY_STOP_WORDS.to_vec(), "changing the list is a new index scheme");
    }

    #[test]
    fn stem_tag_count_is_the_number_of_stem_tags() {
        let ix = keyed();
        // Split accents (NFD): the tokenizer joins them before it cuts words.
        let nfd = "cafe\u{301} e\u{301}t e\u{301}b nai\u{308}ve the running runs";
        for text in [nfd, "who am I", "", "My favourite colour is blue"] {
            assert_eq!(stem_tag_count(text), ix.stem_tags(text).len(), "{text:?}");
        }
        assert_eq!(stem_tag_count(nfd), 5);
    }
}
