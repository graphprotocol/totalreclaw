//! Read-after-write primitive — confirm a fact id has been indexed by the subgraph.
//!
//! Ships in 2.2.x to fix a class of bugs where on-chain mutation tools
//! (`set_scope`, `retype`, `pin`, `unpin`, `forget`) returned success based on
//! the bundler ack alone — but a follow-up `export` / `recall` then surfaced
//! stale state because the subgraph indexer hadn't yet observed the L1 inclusion
//! (typical lag 5-30s on production Gnosis). User-visible symptom: agent says
//! "scope set to health", user runs export, sees `unspecified`.
//!
//! This module provides the pure-compute halves of the read-after-write
//! sequence: a GraphQL query string and a response-parser that returns whether
//! the new fact id is now visible AND active. Host languages (TypeScript,
//! Python) wrap a polling loop around these helpers — they own HTTP I/O,
//! sleep / timeout primitives, and the caller's tx hash bookkeeping.
//!
//! # Mnemonic isolation
//!
//! By design this module never touches the mnemonic, the encryption key, or
//! any decrypted blob. It only reads the *existence + active flag* of a fact
//! by its UUID — information that is already public in the subgraph. The
//! phrase-safety CI guard (`scripts/check-phrase-safety.sh`) enforces this
//! at the repository level.

/// GraphQL query that resolves a fact by its UUID. The host wraps this in
/// a polling loop after submitting an on-chain mutation: poll until the fact
/// is found AND `isActive == true`, OR the host's timeout elapses.
///
/// The query intentionally also fetches `blockNumber` so callers that DO have
/// access to a block-number lower bound (e.g. from `eth_getTransactionReceipt`)
/// can additionally enforce `block_number >= tx.block`. The default
/// `parse_indexed_response()` parser ignores the block number — confirming
/// presence + active is sufficient for the user-visible read-after-write
/// guarantee.
pub const FACT_BY_ID_INDEXED_QUERY: &str = r#"
  query ConfirmIndexed($id: ID!) {
    fact(id: $id) {
      id
      isActive
      blockNumber
    }
  }
"#;

/// Default polling interval (ms) — 1s per attempt.
pub const DEFAULT_POLL_INTERVAL_MS: u64 = 1_000;

/// Default total timeout (ms) — 30s. Indexer lag on Gnosis production runs
/// 5-30s under normal load; the timeout sits at the high end.
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;

/// Get the GraphQL query string used by `confirm_indexed`. Provided as a
/// function so host bindings can re-export it through their normal calling
/// convention rather than as a raw constant.
pub fn confirm_indexed_query() -> &'static str {
    FACT_BY_ID_INDEXED_QUERY
}

/// Parse a subgraph GraphQL response and return whether the fact is indexed
/// AND active.
///
/// Accepts either the wrapped `{"data": {"fact": ...}}` shape or the inner
/// `{"fact": ...}` shape — different host adapters strip the `data`
/// envelope at different layers, so we accept both for robustness.
///
/// Returns:
/// - `Ok(true)` — fact present, `isActive == true`. Mutation is fully indexed.
/// - `Ok(false)` — fact not present, OR present but `isActive == false`
///   (still propagating). Caller should poll again.
/// - `Err(...)` — response was not valid JSON or did not match either shape.
pub fn parse_indexed_response(response_json: &str) -> crate::Result<bool> {
    // Both shapes deserialize through serde_json::Value first so we don't
    // double-decode and so `serde(rename_all = "camelCase")` propagates
    // consistently regardless of which wrapper landed at the top.
    let value: serde_json::Value = serde_json::from_str(response_json).map_err(|e| {
        crate::Error::Parse(format!(
            "confirm_indexed: response is not valid JSON ({}). Body: {}",
            e,
            response_json.chars().take(200).collect::<String>()
        ))
    })?;

    // Wrapped: `{"data":{"fact":...}}`
    if let Some(data) = value.get("data") {
        if data.is_null() {
            return Ok(false);
        }
        if let Some(fact_field) = data.get("fact") {
            return Ok(parse_fact_value(fact_field));
        }
        return Err(crate::Error::Parse(
            "confirm_indexed: wrapped response missing `fact` field under `data`".to_string(),
        ));
    }

    // Unwrapped: `{"fact":...}`
    if let Some(fact_field) = value.get("fact") {
        return Ok(parse_fact_value(fact_field));
    }

    Err(crate::Error::Parse(format!(
        "confirm_indexed: response did not match either {{data:{{fact}}}} or {{fact}} shape: {}",
        response_json.chars().take(200).collect::<String>()
    )))
}

/// Helper: read a JSON value at the `fact` slot and return whether it
/// corresponds to an indexed-and-active fact.
fn parse_fact_value(fact: &serde_json::Value) -> bool {
    if fact.is_null() {
        return false;
    }
    fact.get("isActive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// V1 + V2 lookup (see `crate::fact_id`)
// ---------------------------------------------------------------------------

/// GraphQL query for the state of one fact on DataEdge V1 or V2. Variables:
/// `ids` = [`crate::fact_id::lookup_ids`], `owner` = the Smart Account.
/// `isActive` is not filtered: a forgotten fact must come back as a row.
pub const FACT_LOOKUP_QUERY: &str = r#"
  query ConfirmLookup($ids: [ID!]!, $owner: Bytes!) {
    facts(where: { id_in: $ids, owner: $owner }, first: 2) {
      id
      owner
      isActive
      blockNumber
    }
  }
"#;

/// [`FACT_LOOKUP_QUERY`], as a function for the host bindings.
pub fn confirm_lookup_query() -> &'static str {
    FACT_LOOKUP_QUERY
}

/// What the subgraph knows about one fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FactState {
    Active,
    /// Indexed with `isActive == false`: forgotten or replaced.
    Inactive,
    /// No row. NOT a confirmed delete: not indexed yet, or not on the
    /// endpoint that answered.
    Missing,
}

impl FactState {
    pub fn as_str(self) -> &'static str {
        match self {
            FactState::Active => "active",
            FactState::Inactive => "inactive",
            FactState::Missing => "missing",
        }
    }
}

/// The state of fact `id` of `owner` in a [`FACT_LOOKUP_QUERY`] response.
///
/// A write confirmation waits for `Active`, a forget confirmation for
/// `Inactive`. Neither may stop on `Missing`. Row choice and errors are those
/// of [`select_fact_row`].
pub fn parse_lookup_response(owner: &str, id: &str, response_json: &str) -> crate::Result<FactState> {
    Ok(match select_row(owner, id, response_json)? {
        Some((_, true)) => FactState::Active,
        Some((_, false)) => FactState::Inactive,
        None => FactState::Missing,
    })
}

/// The row of fact `id` of `owner` in the response to a query of the form
/// `facts(where: { id_in: $ids, owner: $owner }) { id owner isActive ... }`,
/// with `$ids` from [`crate::fact_id::lookup_ids`] and any further fields.
/// Accepts the body with or without the `data` envelope; `id` in either form.
///
/// Returns the row's JSON text byte for byte (active or not: check
/// `isActive`), or `None` when the subgraph answered without a row. A row is
/// never the empty string, so the two cannot be confused.
///
/// Rows of another owner or fact are skipped. The payload id row wins over the
/// V2 row. Identical duplicates count as one row; two rows with the same id
/// and different content are an error, since neither can be trusted.
///
/// Errors: `InvalidInput` as [`crate::fact_id::lookup_ids`]; `Parse` when the
/// body is not JSON, carries GraphQL errors, has no `facts` array, has
/// conflicting rows, or any row lacks `id`, `owner` or `isActive`. An
/// unreadable answer never reads as a row or as missing.
pub fn select_fact_row(owner: &str, id: &str, response_json: &str) -> crate::Result<Option<String>> {
    Ok(select_row(owner, id, response_json)?.map(|(row, _)| row.to_string()))
}

/// The one row-selection implementation: the chosen row's text and `isActive`.
fn select_row<'a>(owner: &str, id: &str, response_json: &'a str) -> crate::Result<Option<(&'a str, bool)>> {
    use serde_json::{from_str, value::RawValue, Value};
    type Object<'a> = std::collections::HashMap<String, &'a RawValue>;

    let ids = crate::fact_id::lookup_ids(owner, id)?;
    // Categorical messages only: the body may carry indexer diagnostics.
    let parse_err = |m: &str| crate::Error::Parse(format!("fact_lookup: {m}"));
    let no_facts = || parse_err("response has no `facts` array");

    let body: &'a RawValue = from_str(response_json).map_err(|_| parse_err("response is not valid JSON"))?;
    let top: Object<'a> = from_str(body.get()).map_err(|_| no_facts())?;
    match top.get("errors").map(|e| e.get()) {
        None | Some("null") => {}
        Some(e) if from_str::<Vec<&RawValue>>(e).is_ok_and(|a| a.is_empty()) => {}
        Some(_) => return Err(parse_err("response carries GraphQL errors")),
    }
    let inner: Object<'a> = match top.get("data") {
        Some(data) => from_str(data.get()).map_err(|_| no_facts())?,
        None => top,
    };
    let facts = inner.get("facts").ok_or_else(no_facts)?;
    let rows: Vec<&'a RawValue> = from_str(facts.get()).map_err(|_| no_facts())?;

    let mut found: Vec<Option<(&'a str, Value)>> = vec![None; ids.len()];
    for raw in rows {
        let row: Value = from_str(raw.get()).map_err(|_| parse_err("malformed row"))?;
        let (Some(row_id), Some(row_owner), Some(_)) =
            (row["id"].as_str(), row["owner"].as_str(), row["isActive"].as_bool())
        else {
            return Err(parse_err("malformed row"));
        };
        if !row_owner.eq_ignore_ascii_case(owner) {
            continue;
        }
        let Some(rank) = ids.iter().position(|i| i == row_id) else {
            continue;
        };
        match &found[rank] {
            Some((_, first)) if *first != row => return Err(parse_err("conflicting rows for one id")),
            Some(_) => {}
            None => found[rank] = Some((raw.get(), row)),
        }
    }
    Ok(found
        .into_iter()
        .flatten()
        .next()
        .map(|(text, row)| (text, row["isActive"] == true)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wrapped_active_true() {
        let r = r#"{"data":{"fact":{"id":"abc","isActive":true,"blockNumber":"123"}}}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), true);
    }

    #[test]
    fn parses_wrapped_active_false() {
        let r = r#"{"data":{"fact":{"id":"abc","isActive":false,"blockNumber":"123"}}}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), false);
    }

    #[test]
    fn parses_wrapped_null_fact() {
        let r = r#"{"data":{"fact":null}}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), false);
    }

    #[test]
    fn parses_wrapped_null_data() {
        let r = r#"{"data":null}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), false);
    }

    #[test]
    fn parses_unwrapped_shape() {
        let r = r#"{"fact":{"id":"abc","isActive":true,"blockNumber":"123"}}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), true);
    }

    #[test]
    fn parses_missing_block_number() {
        // `blockNumber` is optional in our parser — a subgraph that omits it
        // (older schemas, partial response) must still resolve to true.
        let r = r#"{"data":{"fact":{"id":"abc","isActive":true}}}"#;
        assert_eq!(parse_indexed_response(r).unwrap(), true);
    }

    #[test]
    fn rejects_garbage_input() {
        assert!(parse_indexed_response("{not json").is_err());
    }

    #[test]
    fn query_string_contains_fact_isactive() {
        let q = confirm_indexed_query();
        assert!(q.contains("fact(id: $id)"));
        assert!(q.contains("isActive"));
    }
}
