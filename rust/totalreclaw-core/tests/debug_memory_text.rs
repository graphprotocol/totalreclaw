//! `{:?}` of the claim, store, reranker, write-gate, judge and dedup types holds no memory text (#1008).

use totalreclaw_core::claims::{Claim, Digest, MemoryClaimV1};
use totalreclaw_core::dedup_context::DedupContextItem;
use totalreclaw_core::reranker::Candidate;
use totalreclaw_core::same_fact_judge::JudgePair;
use totalreclaw_core::write_gate::{WriteGateCandidate, WriteGateMatch, WriteGateMatchKind};

const MARKER: &str = "zzmarkerzz";

fn assert_hidden<T: std::fmt::Debug>(value: T) {
    for text in [format!("{value:?}"), format!("{value:#?}")] {
        assert!(!text.contains(MARKER), "memory text is in the Debug output");
    }
}

#[test]
fn debug_of_claims_and_candidates_hides_the_text() {
    let claim: Claim = serde_json::from_str(&format!(
        r#"{{"t":"{MARKER}","c":"fact","cf":0.9,"i":5,"sa":"a","e":[{{"n":"{MARKER}","tp":"person"}}]}}"#
    ))
    .unwrap();
    assert_hidden(claim.entities.clone());
    assert_hidden(claim);

    let v1: MemoryClaimV1 = serde_json::from_str(&format!(
        r#"{{"id":"id-1","text":"{MARKER}","type":"claim","source":"user","created_at":"2026-01-01T00:00:00Z","reasoning":"{MARKER}","entities":[{{"name":"{MARKER}","type":"person"}}]}}"#
    ))
    .unwrap();
    assert!(format!("{v1:?}").contains("id-1"));
    assert_hidden(v1);

    let candidate: Candidate = serde_json::from_str(&format!(
        r#"{{"id":"a","text":"{MARKER}","embedding":[1.0],"timestamp":""}}"#
    ))
    .unwrap();
    assert_hidden(candidate);

    let digest: Digest = serde_json::from_str(&format!(
        r#"{{"version":1,"compiled_at":"","fact_count":1,"entity_count":0,"contradiction_count":0,"identity":"{MARKER}","top_claims":[{{"text":"{MARKER}","category":"fact","confidence":0.9,"age":""}}],"recent_decisions":[],"active_projects":["{MARKER}"],"active_contradictions":0,"prompt_text":"{MARKER}"}}"#
    ))
    .unwrap();
    assert_hidden(digest);
}

#[test]
fn debug_of_the_write_gate_judge_and_dedup_types_hides_the_text() {
    let candidate: WriteGateCandidate =
        serde_json::from_str(&format!(r#"{{"id":"id-1","text":"{MARKER}"}}"#)).unwrap();
    assert!(format!("{candidate:?}").contains("id-1"));
    assert_hidden(candidate);
    assert_hidden(WriteGateMatch {
        fact_id: "id-1".into(),
        text: MARKER.into(),
        kind: WriteGateMatchKind::Contained,
        similarity: 0.9,
        pinned: false,
    });
    assert_hidden(JudgePair {
        fact_id: "id-1".into(),
        text: MARKER.into(),
        pending: false,
        similarity: 0.9,
    });
    assert_hidden(DedupContextItem::new("id-1", MARKER));
}

#[test]
fn debug_of_a_read_export_file_hides_the_text() {
    let file = totalreclaw_core::export_file::read_export_file(&format!(
        r#"{{"format":"totalreclaw-export","version":1,"facts":[{{"id":"id-1","text":"{MARKER}","type":"claim","reasoning":"{MARKER}","agent_name":"{MARKER}","metadata":{{"k":"{MARKER}"}},"stored":{{"k":"{MARKER}"}}}}]}}"#
    ))
    .unwrap();
    assert_hidden(file);
}

#[test]
fn a_rejected_entry_with_text_leaves_only_its_place() {
    let long = format!("{MARKER}{}", "a".repeat(totalreclaw_core::export_file::MAX_ENTRY_BYTES));
    let input = format!(
        r#"{{"format":"totalreclaw-export","version":1,"facts":["{MARKER}",{{"id":"b","text":"{long}"}}]}}"#
    );
    let file = totalreclaw_core::export_file::read_export_file(&input).unwrap();
    assert_eq!(file.rejected_entries, [1, 2]);
    assert_hidden(file);
    assert!(!totalreclaw_core::export_file::read_export_file_json(&input).contains(MARKER));
}
