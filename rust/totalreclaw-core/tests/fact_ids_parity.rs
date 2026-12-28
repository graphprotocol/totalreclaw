//! Fact ids on DataEdge V1 and V2 (Rust leg).
//!
//! Fixture: `tests/parity/fixtures/fact-ids-v1.json`. Siblings:
//! tests/parity/fact-ids-parity.test.ts (WASM; also executes the real
//! `compositeId` from subgraph/src/mapping.ts) and
//! tests/parity/test_fact_ids_parity.py (PyO3).
use serde_json::Value;
use totalreclaw_core::confirm::{confirm_lookup_query, parse_lookup_response, select_fact_row};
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
        check(o, select_fact_row(o, "f1", r#"{"facts":[]}"#), &want);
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
            let row = select_fact_row(owner, &form, &body);
            match c.get("row_index") {
                Some(Value::Null) => assert_eq!(row.expect(name), None, "{name}"),
                Some(n) => {
                    let rows = &c["response"].get("data").unwrap_or(&c["response"])["facts"];
                    let want = serde_json::to_string(&rows[n.as_u64().unwrap() as usize]).unwrap();
                    assert_eq!(row.expect(name), Some(want), "{name}");
                }
                None => match row {
                    Err(Error::Parse(m)) => assert!(m.contains(c["error"].as_str().unwrap()), "{name}: {m}"),
                    other => panic!("{name}: expected Parse error, got {other:?}"),
                },
            }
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

/// The row text comes back byte for byte: key order, number spelling, spacing.
#[test]
fn selected_row_is_verbatim() {
    let owner = "0x00000000000000000000000000000000000000ab";
    let row = r#"{ "z":1.10, "id":"f1","n":123456789012345678901234567890, "owner":"0x00000000000000000000000000000000000000AB","isActive":true,"s":"\u00e9"}"#;
    let body = format!(r#"{{"data":{{"facts":[{row}]}}}}"#);
    assert_eq!(select_fact_row(owner, "f1", &body).unwrap().as_deref(), Some(row));
    assert!(matches!(select_fact_row(owner, "f1", "{not json"), Err(Error::Parse(_))));
    assert!(matches!(select_fact_row(owner, "", &body), Err(Error::InvalidInput(_))));
}

#[test]
fn lookup_query_is_owner_scoped() {
    let q = confirm_lookup_query();
    assert!(q.contains("$ids: [ID!]!, $owner: Bytes!"));
    assert!(q.contains("id_in: $ids, owner: $owner }, first: 2)"));
    for field in [" id\n", " owner\n", " isActive\n", " blockNumber\n"] {
        assert!(q.contains(field), "{field}");
    }
}

/// Drift guard: the key rule of the V2 mapping and the code that feeds it,
/// without comments and whitespace. The TS leg has the same guard and also
/// executes `compositeId`.
#[test]
fn mapping_key_rule_is_unchanged() {
    let comments = regex::Regex::new(r"(?s)/\*.*?\*/|//[^\n]*").unwrap();
    // Whitespace inside string literals is kept.
    let tokens = regex::Regex::new(r#"("[^"\n]*")|\s+"#).unwrap();
    let squash = |s: &str| tokens.replace_all(s, "$1").into_owned();
    let mapping = squash(&comments.replace_all(MAPPING_TS, ""));
    for text in [
        r#"function compositeId(senderHex: string, payloadId: string): string { let prefix = senderHex + ":"; if (payloadId.startsWith(prefix)) { return payloadId; } return prefix + payloadId; }"#,
        r#"let sender: Address = event.params.sender; let senderHex = sender.toHexString(); let decoded = decodeFact(data); if (decoded.unexpected) { log.warning("V2: skipping a record outside the expected format (tx {})", [event.transaction.hash.toHexString()]); return; } if (!isKeyedScheme(decoded)) { log.info("Ignoring unmarked payload (index_scheme {}) in tx {}", [ decoded.indexScheme.toString(), event.transaction.hash.toHexString() ]); return; } let payloadId = decoded.id; if (payloadId == "") { payloadId = event.transaction.hash.toHexString() + "-" + event.logIndex.toString(); } let factId = compositeId(senderHex, payloadId); if (factId.length > MAX_FACT_ID_LEN) { log.warning("V2: skipping a fact id outside the expected format (tx {})", [event.transaction.hash.toHexString()]); return; } let fact = Fact.load(factId);"#,
        r#"fact = new Fact(factId);"#,
        r#"fact!.owner = sender;"#,
    ] {
        assert!(mapping.contains(&squash(text)), "subgraph/src/mapping.ts key rule changed, update fact_id.rs: {text}");
    }
}
