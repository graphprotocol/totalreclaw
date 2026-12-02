//! Blind index generation (SHA-256 token hashing + Porter stemming).
//!
//! Delegates to `totalreclaw_core::blind` — the canonical implementation.
//! Re-exports all public items for backward compatibility.

pub use totalreclaw_core::blind::*;

#[cfg(test)]
mod tests {
    use super::*;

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

    // Query stop-word filter (internal plan 2026-12-01): the recall path in
    // backend.rs uses `generate_query_blind_indices`; writes (store.rs) keep
    // `generate_blind_indices`.
    fn set(text: &str) -> std::collections::HashSet<String> {
        generate_blind_indices(text).into_iter().collect()
    }

    #[test]
    fn query_indices_drop_stop_words_but_writes_keep_them() {
        let q: std::collections::HashSet<String> =
            generate_query_blind_indices("what is my dog name").into_iter().collect();
        assert_eq!(q, set("dog name"));
        assert!(set("what").is_disjoint(&q));
        // Write side still indexes the stop words.
        assert!(set("what").is_subset(&set("what is my dog name")));
    }

    #[test]
    fn all_stop_word_query_keeps_unfiltered_indices() {
        assert_eq!(
            generate_query_blind_indices("who am I"),
            generate_blind_indices("who am I")
        );
    }
}
