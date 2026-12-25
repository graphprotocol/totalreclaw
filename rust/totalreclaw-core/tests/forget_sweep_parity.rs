//! Shared vectors for complete forget (#934). The PyO3 and WASM legs read the
//! same two files: `tests/parity/test_forget_sweep_parity.py` and
//! `tests/parity/forget-sweep-parity.test.ts`.

use serde_json::{json, Value};
use totalreclaw_core::forget_guard as fg;
use totalreclaw_core::forget_sweep as fs;

fn fixture(name: &str) -> Value {
    let path = format!(
        "{}/../../tests/parity/fixtures/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn cases<'a>(f: &'a Value, key: &str) -> &'a Vec<Value> {
    let list = f[key].as_array().unwrap_or_else(|| panic!("missing {key}"));
    assert!(!list.is_empty());
    list
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn entries(v: &Value) -> Vec<fg::ForgottenEntry> {
    serde_json::from_value(v.clone()).unwrap()
}

fn parse(json_text: String) -> Value {
    serde_json::from_str(&json_text).unwrap()
}

#[test]
fn guard_vectors() {
    let f = fixture("forget-guard-v1.json");
    for c in cases(&f, "mention_cases") {
        let got = fg::mentions_forgotten(s(&c["text"]), &entries(&c["entries"]));
        assert_eq!(json!(got), c["expected"], "mention {}", c["name"]);
    }
    for c in cases(&f, "note_cases") {
        let got = fg::is_forgotten_note(s(&c["text"]), &entries(&c["entries"]));
        assert_eq!(json!(got), c["expected"], "note {}", c["name"]);
    }
    for c in cases(&f, "unit_cases") {
        let got = fg::split_units(s(&c["text"]));
        assert_eq!(json!(got), c["expected"], "unit {}", c["name"]);
    }
    for c in cases(&f, "write_cases") {
        let out = fg::check_forgotten_write_json(
            s(&c["text"]),
            &c["embedding"].to_string(),
            &c["entries"].to_string(),
        )
        .unwrap();
        assert_eq!(parse(out), c["expected"], "write {}", c["name"]);
    }
}

#[test]
fn sweep_vectors() {
    let f = fixture("forget-sweep-v1.json");
    for c in cases(&f, "sweep_cases") {
        let out = fs::plan_forget_sweep_json(
            &c["target"].to_string(),
            c["target_active"].as_bool().unwrap(),
            &c["rows"].to_string(),
        )
        .unwrap();
        assert_eq!(summarize(&parse(out)), c["expected"], "sweep {}", c["name"]);
    }
}

#[test]
fn plan_output_vectors() {
    let f = fixture("forget-sweep-v1.json");
    for c in cases(&f, "plan_output_cases") {
        let out = fs::plan_forget_sweep_json(
            &c["target"].to_string(),
            c["target_active"].as_bool().unwrap(),
            &c["rows"].to_string(),
        )
        .unwrap();
        let plan = parse(out);
        let by_id = |key: &str, field: &str, json: bool| -> Value {
            let items = plan[key].as_array().unwrap().iter();
            Value::Object(
                items
                    .map(|i| {
                        let value = if json {
                            parse(s(&i[field]).to_string())
                        } else {
                            i[field].clone()
                        };
                        (s(&i["id"]).to_string(), value)
                    })
                    .collect(),
            )
        };
        assert_eq!(by_id("rewrite", "blob", true), c["rewrite_blobs"]);
        assert_eq!(by_id("remaining", "text", false), c["remaining_text"]);
    }
}

/// A plan reduced to what the vectors state: ids, counts and flags.
fn summarize(plan: &Value) -> Value {
    let pick = |key: &str, fields: &[&str]| -> Vec<Value> {
        plan[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                Value::Object(
                    fields
                        .iter()
                        .map(|f| (f.to_string(), item[*f].clone()))
                        .collect(),
                )
            })
            .collect()
    };
    json!({
        "unreadable": plan["unreadable"],
        "weak_target": plan["weak_target"],
        "tombstone": plan["tombstone"],
        "rewrite": pick("rewrite", &["id", "dropped"]),
        "emptied": pick("emptied", &["id", "dropped"]),
        "remaining": pick("remaining", &["id", "kind", "pinned"]),
        "similar": pick("similar", &["id"]).iter().map(|v| v["id"].clone()).collect::<Vec<_>>(),
    })
}

#[test]
fn clean_kind_hit_and_message_vectors() {
    let f = fixture("forget-sweep-v1.json");
    for c in cases(&f, "clean_cases") {
        let got = fs::clean_summary(s(&c["blob"]), &entries(&c["entries"]));
        match got {
            None => assert!(c["expected"].is_null(), "clean {}", c["name"]),
            Some(cleaned) => {
                assert_eq!(
                    json!(cleaned.dropped),
                    c["expected"]["dropped"],
                    "{}",
                    c["name"]
                );
                assert_eq!(parse(cleaned.blob), c["expected"]["blob"], "{}", c["name"]);
            }
        }
    }
    for c in cases(&f, "unchanged_clean_cases") {
        let got = fs::clean_summary(s(&c["blob"]), &entries(&c["entries"])).unwrap();
        assert_eq!(got.blob, s(&c["blob"]), "{}", c["name"]);
        assert!(got.dropped.is_empty());
    }
    for c in cases(&f, "row_kind_cases") {
        assert_eq!(
            json!(fs::row_kind(s(&c["blob"]))),
            c["expected"],
            "kind {}",
            c["blob"]
        );
    }
    for c in cases(&f, "row_hits_cases") {
        let got = fs::row_hits(s(&c["blob"]), &entries(&c["entries"]));
        assert_eq!(json!(got), c["expected"], "hits {}", c["name"]);
    }
    for c in cases(&f, "rows_hits_cases") {
        let out = fs::rows_hits_json(&c["rows"].to_string(), &c["entries"].to_string()).unwrap();
        assert_eq!(parse(out), c["expected"], "rows {}", c["name"]);
    }
    for c in cases(&f, "user_note_cases") {
        let got = fs::forget_user_note(c["deleted"].as_bool().unwrap(), c["reason"].as_str());
        assert_eq!(json!(got), c["expected"], "note {}", c["reason"]);
    }
    for c in cases(&f, "next_step_cases") {
        let flag = |k: &str| c[k].as_bool().unwrap();
        let got = fs::forget_next_step(
            flag("has_remaining"),
            flag("has_similar"),
            flag("is_summary"),
        );
        assert_eq!(json!(got), c["expected"]);
    }
}

// ---------------------------------------------------------------------------
// Properties the vectors cannot state
// ---------------------------------------------------------------------------

const SECRET: &str = "Zyxqvian";

fn secret_entries() -> Vec<fg::ForgottenEntry> {
    entries(&json!([{"id": "t", "text": format!("User is {SECRET}")}]))
}

#[test]
fn clean_summary_keeps_unknown_keys_and_large_numbers_byte_for_byte() {
    let kept = [
        r#""future_key":{"b":1,"a":[9007199254740993,123456789012345678901234567890]}"#,
        r#""ratio":0.1000000000000000055511151231257827"#,
        r#""huge":1e400"#,
    ];
    let blob = format!(
        r#"{{"text":"We met. User is {SECRET}.","type":"summary","source":"derived",{},"metadata":{{"subtype":"session_crystal","n":18446744073709551617,"title":"{SECRET}"}}}}"#,
        kept.join(",")
    );
    let cleaned = fs::clean_summary(&blob, &secret_entries()).unwrap();
    assert_eq!(cleaned.dropped.len(), 2);
    for part in kept {
        assert!(cleaned.blob.contains(part), "lost {part}: {}", cleaned.blob);
    }
    assert!(cleaned.blob.contains(r#""n":18446744073709551617"#));
    assert!(!cleaned.blob.contains(SECRET));
    assert_eq!(fs::row_kind(&blob), fs::RowKind::Summary);
}

#[test]
fn errors_and_debug_output_hold_no_memory_text() {
    // serde echoes a string it did not expect; the wrappers must not.
    let bad = format!(r#"[{{"id":"t","text":"x","embedding":"{SECRET}"}}]"#);
    let errors = [
        fg::check_forgotten_write_json("x", "null", &bad).unwrap_err(),
        fg::check_forgotten_write_json("x", &format!("\"{SECRET}\""), "[]").unwrap_err(),
        fg::mentions_forgotten_json("x", &bad).unwrap_err(),
        fg::is_forgotten_note_json("x", &bad).unwrap_err(),
        fs::plan_forget_sweep_json(
            &format!(r#"{{"id":"t","text":"x","embedding":"{SECRET}"}}"#),
            true,
            "[]",
        )
        .unwrap_err(),
        fs::plan_forget_sweep_json(r#"{"id":"t"}"#, true, &format!("\"{SECRET}\"")).unwrap_err(),
        fs::row_hits_json("x", &bad).unwrap_err(),
        fs::clean_summary_json("x", &bad).unwrap_err(),
    ];
    for e in errors {
        assert!(!e.contains(SECRET), "{e}");
    }

    let entry = secret_entries().remove(0);
    let row = fs::SweepRow {
        id: "r".into(),
        blob: json!({"text": format!("User is not {SECRET}")}).to_string(),
        cosine: None,
    };
    let crystal = json!({"text": format!("Kept. User is {SECRET}."), "metadata": {"subtype": "session_crystal"}});
    let rows = vec![
        row.clone(),
        fs::SweepRow {
            id: "s".into(),
            blob: crystal.to_string(),
            cosine: None,
        },
    ];
    let plan = fs::plan_forget_sweep(&entry, true, &rows).unwrap();
    assert_eq!((plan.rewrite.len(), plan.remaining.len()), (1, 1));
    let cleaned = fs::clean_summary(&crystal.to_string(), &[]).unwrap();
    let debug = format!("{entry:?} {row:?} {plan:?} {cleaned:?}");
    assert_eq!(plan.rewrite[0].dropped.len(), 1);
    assert!(!debug.contains(SECRET) && !debug.contains("Kept"), "{debug}");
}

#[test]
fn bad_empty_and_huge_input_does_not_panic() {
    let e = secret_entries();
    let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    let nested = format!(r#"{{"text":"x","k":{deep},"metadata":{{"k":{deep}}}}}"#);
    for blob in [
        "",
        " ",
        "{",
        "null",
        "[]",
        "\"x\"",
        "{\"text\":5,\"metadata\":7,\"entities\":{}}",
        &deep,
        &nested,
    ] {
        fs::row_kind(blob);
        fs::row_hits(blob, &e);
        fs::clean_summary(blob, &e);
    }
    assert!(fg::split_units("").is_empty());

    // Quadratic code would take minutes on these.
    let start = std::time::Instant::now();
    let abbreviations = "Dr. ".repeat(100_000);
    assert_eq!(fg::split_units(&abbreviations).len(), 1);
    let long = format!("User is {SECRET}. ").repeat(20_000);
    fg::check_forgotten_write_json(&long, "null", &json!([{"id":"t","text":"a b c"}]).to_string())
        .unwrap();
    fg::is_forgotten_note(&"deleted ".repeat(100_000), &e);
    fg::mentions_forgotten(&"sister and ".repeat(100_000), &e);
    let crystal = json!({"text": long, "metadata": {"subtype": "session_crystal"}}).to_string();
    assert!(fs::clean_summary(&crystal, &e).is_none());
    assert!(start.elapsed().as_secs() < 60, "{:?}", start.elapsed());
}

#[test]
fn a_target_without_text_is_an_error() {
    for target in [r#"{"id":"t"}"#, r#"{"id":"t","text":"  "}"#] {
        assert!(fs::plan_forget_sweep_json(target, true, "[]").is_err());
    }
}

/// The dropped sentences are memory content: they reach the plan, not `Debug`.
#[test]
fn many_rows_and_a_full_ledger_stay_fast() {
    let ledger: Vec<fg::ForgottenEntry> = entries(&Value::Array(
        (0..500)
            .map(|n| json!({"id": format!("f{n}"), "text": format!("User keeps item{n} in the shed{n} near Porto")}))
            .collect(),
    ));
    let rows: Vec<fs::SweepRow> = (0..200)
        .map(|n| fs::SweepRow {
            id: format!("r{n}"),
            blob: json!({"text": format!("User planned a long weekend walk number {n} with good food")}).to_string(),
            cosine: None,
        })
        .collect();
    let start = std::time::Instant::now();
    assert!(fs::rows_hits(&rows, &ledger).is_empty());
    assert!(start.elapsed().as_secs() < 20, "{:?}", start.elapsed());
}

#[test]
fn a_plan_over_odd_rows_does_not_panic() {
    let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    let summary = |rest: &str| format!(r#"{{"type":"summary","source":"derived",{rest}}}"#);
    let blobs = [
        String::new(),
        "{".into(),
        "null".into(),
        "[]".into(),
        deep.clone(),
        summary(r#""text":5"#),
        summary(r#""text":" ""#),
        summary(r#""text":"\ud83d""#),
        summary(r#""text":"x","superseded_by":7,"metadata":7"#),
        summary(r#""text":"x","superseded_by":"","metadata":{"session_summary":[1]}"#),
        summary(r#""text":"x","superseded_by":":","metadata":{"session_summary":"...","agent_name":5}"#),
        summary(&format!(r#""text":"User is {SECRET}","metadata":{{"session_summary":""}}"#)),
        summary(&format!(r#""text":"x","metadata":{{"k":{deep}}}"#)),
    ];
    for target in [format!("User is {SECRET}"), "...".into(), "User is 36".into(), "\u{1F600}".into()] {
        let target = entries(&json!([{"id": "t", "text": target}])).remove(0);
        for active in [true, false] {
            for cosine in [None, Some(f64::NAN), Some(f64::INFINITY), Some(-2.0), Some(1.0)] {
                let rows: Vec<fs::SweepRow> = blobs
                    .iter()
                    .enumerate()
                    .map(|(n, blob)| fs::SweepRow {
                        id: format!("r{n}"),
                        blob: blob.clone(),
                        cosine,
                    })
                    .collect();
                fs::plan_forget_sweep(&target, active, &rows).unwrap();
            }
        }
    }
}

/// No time limit: a loaded machine must not fail it.
#[test]
fn a_plan_over_ten_thousand_rows() {
    let target = json!({"id": "t", "text": "User is allergic to peanuts"}).to_string();
    let rows: Vec<Value> = (0..10_000)
        .map(|n| {
            let blob = match n {
                7 => json!({"text": "User is allergic to peanuts. We booked a hotel.",
                    "type": "summary", "source": "derived"}),
                8 => json!({"text": "Safe food for the peanut allergy", "type": "summary", "source": "derived"}),
                _ if n % 10 == 0 => json!({"text": format!("Trip plan {n}"), "type": "summary",
                    "source": "derived", "metadata": {"topics_discussed": ["hotel", "food"]}}),
                _ => json!({"text": format!("User keeps box {n} in the shed")}),
            };
            json!({"id": format!("r{n}"), "blob": blob.to_string(), "cosine": if n == 8 { 0.7 } else { 0.1 }})
        })
        .collect();
    let plan = parse(fs::plan_forget_sweep_json(&target, true, &json!(rows).to_string()).unwrap());
    let ids = |key: &str| -> Vec<&str> {
        plan[key].as_array().unwrap().iter().map(|r| s(&r["id"])).collect()
    };
    assert_eq!(ids("rewrite"), ["r7"]);
    assert_eq!(ids("remaining"), ["r8"]);
    assert_eq!(plan["tombstone"], json!(["t"]));
}

#[test]
fn a_duplicate_row_is_planned_once() {
    let e = secret_entries().remove(0);
    let row = fs::SweepRow {
        id: "c".into(),
        blob: format!("User is {SECRET}"),
        cosine: None,
    };
    let plan = fs::plan_forget_sweep(&e, false, &[row.clone(), row]).unwrap();
    assert_eq!(plan.tombstone, vec!["c"]);
}

/// Whatever the write check refuses as a note in one sentence, the summary cleaning cuts:
/// a summary must not be lost as a whole for one sentence.
#[test]
fn a_cleaned_summary_passes_the_write_check() {
    let f = fixture("forget-guard-v1.json");
    let mut seen = 0;
    for c in cases(&f, "write_cases") {
        // A request to forget that names no forgotten fact stays in a summary.
        if c["expected"]["decision"] != "note" {
            continue;
        }
        let entries = entries(&c["entries"]);
        let text = format!(
            "We wrote an agenda for Monday. {}. We named the wiki.",
            s(&c["text"]).trim_end_matches(['.', '!', '?'])
        );
        let blob = json!({"id": "s", "text": text, "type": "summary", "source": "derived",
            "created_at": "2026-01-01T00:00:00Z", "schema_version": "1.0"})
        .to_string();
        let cleaned = fs::clean_summary(&blob, &entries).expect("the other sentences stay");
        let kept = parse(cleaned.blob);
        let kept = s(&kept["text"]);
        assert!(kept.contains("agenda") && kept.contains("wiki"), "{}: {kept}", c["name"]);
        assert_eq!(
            fg::check_forgotten_write(kept, None, &entries),
            None,
            "{}: {kept}",
            c["name"]
        );
        seen += 1;
    }
    assert!(seen > 15, "only {seen}");
}
