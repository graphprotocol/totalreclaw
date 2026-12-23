//! A stored vector with a number that is not finite reaches core as JSON with a
//! `null` element (`JSON.stringify`). It must not stop the whole call.

use totalreclaw_core::{consolidation, forget_guard, forget_sweep, kg_ffi, reranker, write_gate};

/// One good row and one with a broken vector.
const CANDIDATES: &str = r#"[
    {"id":"a","text":"tea time","embedding":[1.0,0.0],"timestamp":"1"},
    {"id":"b","text":"tea pot","embedding":[null,1.0],"timestamp":"1"}
]"#;

#[test]
fn rerank_reads_a_broken_vector_as_none() {
    let candidates: Vec<reranker::Candidate> = serde_json::from_str(CANDIDATES).unwrap();
    assert!(candidates[1].embedding.is_empty());
    let results = reranker::rerank("pot", &[1.0, 0.0], &candidates, 2).unwrap();
    let broken = results.iter().find(|r| r.id == "b").unwrap();
    assert_eq!(broken.cosine_score, 0.0);
    assert!(broken.bm25_score > 0.0);
}

#[test]
fn the_other_fields_stay_strict() {
    for bad in [
        r#"{"id":null,"text":"t","embedding":[],"timestamp":""}"#,
        r#"{"id":"a","text":"t","embedding":null,"timestamp":""}"#,
        r#"{"id":"a","text":"t","embedding":["1"],"timestamp":""}"#,
        r#"{"id":"a","text":"t","timestamp":""}"#,
    ] {
        assert!(serde_json::from_str::<reranker::Candidate>(bad).is_err(), "{bad}");
    }
}

#[test]
fn a_broken_vector_is_no_duplicate() {
    // Only the broken row: the good one is a duplicate by its vector.
    let rows = r#"[{"id":"b","text":"tea pot","embedding":[null,1.0]}]"#;
    let out = write_gate::decide_write_json("green tea", "[0.0,1.0]", rows, None, "auto").unwrap();
    assert!(out.contains(r#""action":"store""#), "{out}");

    let clusters: Vec<consolidation::ConsolidationCandidate> = serde_json::from_str(
        r#"[{"id":"a","text":"t","embedding":[null,1.0],"importance":0.5,"decay_score":1.0,"created_at":1,"version":1},
            {"id":"b","text":"u","embedding":[null,1.0],"importance":0.5,"decay_score":1.0,"created_at":1,"version":1}]"#,
    )
    .unwrap();
    assert!(consolidation::cluster_facts(&clusters, 0.85)
        .iter()
        .all(|c| c.duplicates.is_empty()));
}

#[test]
fn a_broken_vector_is_no_contradiction() {
    let claim = r#"{"t":"Ann lives in Porto","c":"fact","cf":0.9,"i":5,"sa":"a","e":[{"n":"Ann","tp":"person"}]}"#;
    let existing = format!(r#"[{{"claim":{claim},"id":"old","embedding":[null,1.0]}}]"#);
    let out = kg_ffi::kg_detect_contradictions_inner(claim, "new", "[1.0,0.0]", &existing, 0.3, 0.85)
        .unwrap();
    assert_eq!(out, "[]");
}

#[test]
fn a_forgotten_entry_with_a_broken_vector_still_matches_by_words() {
    let entries = r#"[{"id":"f","text":"User is vegetarian","embedding":[null,1.0]}]"#;
    let out = forget_guard::check_forgotten_write_json("User is vegetarian", "[1.0,0.0]", entries)
        .unwrap();
    assert_eq!(out, r#"{"decision":"restates","id":"f"}"#);
}

/// The clients pass core's cosine to the sweep. `null` there means "unknown",
/// which is not the same as "not close".
#[test]
fn a_summary_with_an_unknown_cosine_is_still_named() {
    let nan = reranker::cosine_similarity_f32(&[f32::NAN, 1.0], &[1.0, 0.0]);
    assert!(nan.is_nan(), "{nan}");

    let remaining = |cosine: serde_json::Value| {
        let blob = serde_json::json!({
            "id": "x", "text": "We walked Pixel by the river.", "type": "summary",
            "source": "derived", "created_at": "2026-01-01T00:00:00Z", "schema_version": "1.0",
            "metadata": {"subtype": "session_crystal"},
        });
        let rows = serde_json::json!([{"id": "s", "blob": blob.to_string(), "cosine": cosine}]);
        let plan = forget_sweep::plan_forget_sweep_json(
            r#"{"id":"t","text":"User adopted a greyhound named Pixel"}"#,
            true,
            &rows.to_string(),
        )
        .unwrap();
        serde_json::from_str::<serde_json::Value>(&plan).unwrap()["remaining"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!(remaining(serde_json::Value::Null), 1);
    assert_eq!(remaining(serde_json::json!(0.0)), 0);
}
