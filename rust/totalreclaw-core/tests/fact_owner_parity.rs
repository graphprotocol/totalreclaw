use totalreclaw_core::protobuf::fact_owner;

#[test]
fn fact_owner_vectors() {
    let f: serde_json::Value = serde_json::from_str(include_str!(
        "../../../tests/parity/fixtures/fact-owner-v1.json"
    ))
    .unwrap();
    let cases = f["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let payload = hex::decode(c["payload_hex"].as_str().unwrap()).unwrap();
        assert_eq!(
            fact_owner(&payload).as_deref(),
            c["owner"].as_str(),
            "{}",
            c["name"]
        );
    }
}
