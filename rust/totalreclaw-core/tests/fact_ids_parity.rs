//! Fact ids on DataEdge V1 and V2 (Rust leg).
//!
//! Fixture: `tests/parity/fixtures/fact-ids-v1.json`. Siblings:
//! tests/parity/fact-ids-parity.test.ts (WASM; also executes the real
//! `compositeId` from subgraph/src/mapping.ts) and
//! tests/parity/test_fact_ids_parity.py (PyO3).
use serde_json::Value;
use totalreclaw_core::confirm::{confirm_lookup_query, parse_lookup_response};
use totalreclaw_core::fact_id::{lookup_ids, to_payload_id, to_subgraph_id};
use totalreclaw_core::{Error, Result};

const FIXTURE: &str = include_str!("../../../tests/parity/fixtures/fact-ids-v1.json");
const MAPPING_TS: &str = include_str!("../../../subgraph/src/mapping.ts");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("fact-ids-v1.json parses")
}

fn check<T: serde::Serialize + std::fmt::Debug>(name: &str, got: Result<T>, want: &Value) {
    match want.get("error") {
        Some(sub) => match got {
            Err(Error::InvalidInput(m)) => assert!(m.contains(sub.as_str().unwrap()), "{name}: {m}"),
            other => panic!("{name}: expected InvalidInput, got {other:?}"),
        },
        None => assert_eq!(&serde_json::to_value(got.expect(name)).unwrap(), want, "{name}"),
    }
}

#[test]
fn cases_match_fixture() {
    for c in fixture()["cases"].as_array().unwrap() {
        let (name, owner, id) = (c["name"].as_str().unwrap(), c["owner"].as_str().unwrap(), c["id"].as_str().unwrap());
        check(name, to_subgraph_id(owner, id), &c["subgraph_id"]);
        check(name, to_payload_id(owner, id), &c["payload_id"]);
        check(name, lookup_ids(owner, id), &c["lookup_ids"]);
    }
}

/// For every accepted id: both conversions are idempotent, and a write under
/// the payload id lands on the entity the lookup asks for.
#[test]
fn round_trips() {
    for c in fixture()["cases"].as_array().unwrap() {
        let (owner, id) = (c["owner"].as_str().unwrap(), c["id"].as_str().unwrap());
        let Ok(sub) = to_subgraph_id(owner, id) else { continue };
        let pay = to_payload_id(owner, id).unwrap();
        assert_eq!(to_subgraph_id(owner, &sub).unwrap(), sub, "{id}");
        assert_eq!(to_payload_id(owner, &pay).unwrap(), pay, "{id}");
        assert_eq!(to_payload_id(owner, &sub).unwrap(), pay, "{id}");
        assert_eq!(to_subgraph_id(owner, &pay).unwrap(), sub, "{id}");
    }
}

#[test]
fn invalid_owners_are_rejected() {
    let want = serde_json::json!({"error": "owner is not an address"});
    for o in fixture()["invalid_owners"].as_array().unwrap() {
        let o = o.as_str().unwrap();
        check(o, to_subgraph_id(o, "f1"), &want);
        check(o, to_payload_id(o, "f1"), &want);
        check(o, lookup_ids(o, "f1"), &want);
        check(o, parse_lookup_response(o, "f1", r#"{"facts":[]}"#).map(|s| s.as_str()), &want);
    }
}

#[test]
fn lookup_responses_match_fixture() {
    let fx = fixture();
    let owner = fx["lookup_owner"].as_str().unwrap();
    let id = fx["lookup_id"].as_str().unwrap();
    for c in fx["lookup_responses"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let body = c["response"].to_string();
        // The caller may hold either form of the id.
        for form in [id.to_string(), to_subgraph_id(owner, id).unwrap()] {
            let got = parse_lookup_response(owner, &form, &body);
            match c.get("state") {
                Some(s) => assert_eq!(got.expect(name).as_str(), s.as_str().unwrap(), "{name}"),
                None => match got {
                    Err(Error::Parse(m)) => assert!(m.contains(c["error"].as_str().unwrap()), "{name}: {m}"),
                    other => panic!("{name}: expected Parse error, got {other:?}"),
                },
            }
        }
    }
    assert!(matches!(parse_lookup_response(owner, id, "{not json"), Err(Error::Parse(_))));
    // A foreign id is an input error, never "missing".
    let foreign = "0x00000000000000000000000000000000000000cd:f1";
    assert!(matches!(parse_lookup_response(owner, foreign, r#"{"facts":[]}"#), Err(Error::InvalidInput(_))));
}

#[test]
fn lookup_query_is_owner_scoped() {
    let q = confirm_lookup_query();
    assert!(q.contains("$ids: [ID!]!, $owner: Bytes!"));
    assert!(q.contains("id_in: $ids, owner: $owner }"));
    for field in [" id\n", " owner\n", " isActive\n", " blockNumber\n"] {
        assert!(q.contains(field), "{field}");
    }
}

/// Drift guard: the exact key rule of the V2 mapping. The TS leg executes it.
#[test]
fn mapping_key_rule_is_unchanged() {
    for text in [
        "  let prefix = senderHex + \":\";\n  if (payloadId.startsWith(prefix)) {\n    return payloadId;\n  }\n  return prefix + payloadId;\n}",
        "let sender: Address = event.params.sender;\n  let senderHex = sender.toHexString();",
        "let factId = compositeId(senderHex, payloadId);",
        "fact!.owner = sender;",
    ] {
        assert!(MAPPING_TS.contains(text), "subgraph/src/mapping.ts key rule changed, update fact_id.rs: {text}");
    }
}
