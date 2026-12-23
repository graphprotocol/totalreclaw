//! `bind_recall` wasm-bindgen bindings (split out of the former monolithic wasm.rs).
//!
//! Shared imports + helpers (`to_js_error`, `parse_key_hex`, `keys_to_js`)
//! come from the parent module via `use super::*;`. Each `#[wasm_bindgen]`
//! export keeps its exact `js_name`, so the JS-visible surface is unchanged.

use super::*;

// ---------------------------------------------------------------------------
// Read-after-write (confirm_indexed)
// ---------------------------------------------------------------------------

/// GraphQL query string used to confirm a fact id has been indexed.
/// Pair with `wasmConfirmIndexedParse` in a host-side polling loop.
#[wasm_bindgen(js_name = wasmConfirmIndexedQuery)]
pub fn wasm_confirm_indexed_query() -> String {
    confirm::confirm_indexed_query().to_string()
}

/// Parse a subgraph response JSON and return whether the fact is indexed +
/// active. Returns `true` when the read-after-write loop can stop.
#[wasm_bindgen(js_name = wasmConfirmIndexedParse)]
pub fn wasm_confirm_indexed_parse(response_json: &str) -> Result<bool, JsError> {
    confirm::parse_indexed_response(response_json).map_err(|e| JsError::new(&e.to_string()))
}

/// Default polling interval (ms) — exposed so host adapters share the same
/// default without re-declaring the constant.
#[wasm_bindgen(js_name = wasmConfirmIndexedDefaultPollMs)]
pub fn wasm_confirm_indexed_default_poll_ms() -> u32 {
    confirm::DEFAULT_POLL_INTERVAL_MS as u32
}

/// Default total timeout (ms) — exposed so host adapters share the same default.
#[wasm_bindgen(js_name = wasmConfirmIndexedDefaultTimeoutMs)]
pub fn wasm_confirm_indexed_default_timeout_ms() -> u32 {
    confirm::DEFAULT_TIMEOUT_MS as u32
}

// ---------------------------------------------------------------------------
// Fact ids on DataEdge V1 + V2 (see `crate::fact_id`)
// ---------------------------------------------------------------------------

/// The two error kinds carry different `name`s, so a caller can tell a bad
/// argument (`InvalidInputError`) from an unreadable answer (`ParseError`).
fn fact_error(e: crate::Error) -> JsValue {
    let err = js_sys::Error::new(&e.to_string());
    err.set_name(match e {
        crate::Error::InvalidInput(_) => "InvalidInputError",
        _ => "ParseError",
    });
    err.into()
}

/// V2 subgraph id `<owner>:<payload id>` from either form of a fact id.
/// Throws on a non-address owner, an empty id or another account's prefix.
#[wasm_bindgen(js_name = "toSubgraphId")]
pub fn wasm_to_subgraph_id(owner: &str, id: &str) -> Result<String, JsValue> {
    crate::fact_id::to_subgraph_id(owner, id).map_err(fact_error)
}

/// Payload id: `id` without the owner's own prefix. Use it for every write and
/// every stored id. Throws on a non-address owner or an empty id.
#[wasm_bindgen(js_name = "toPayloadId")]
pub fn wasm_to_payload_id(owner: &str, id: &str) -> Result<String, JsValue> {
    crate::fact_id::to_payload_id(owner, id).map_err(fact_error)
}

/// Ids to request for one fact on V1 or V2 (`id_in`), in precedence order.
/// Throws like `toSubgraphId`.
#[wasm_bindgen(js_name = "lookupIds")]
pub fn wasm_lookup_ids(owner: &str, id: &str) -> Result<Vec<String>, JsValue> {
    crate::fact_id::lookup_ids(owner, id).map_err(fact_error)
}

/// GraphQL query (`$ids` = `lookupIds`, `$owner`) for `confirmLookupParse`.
#[wasm_bindgen(js_name = "confirmLookupQuery")]
pub fn wasm_confirm_lookup_query() -> String {
    confirm::confirm_lookup_query().to_string()
}

/// State of one fact: `"active"`, `"inactive"` or `"missing"`. `"missing"` is
/// not a confirmed delete. Throws on an unreadable response or a bad id/owner.
#[wasm_bindgen(js_name = "confirmLookupParse")]
pub fn wasm_confirm_lookup_parse(owner: &str, id: &str, response_json: &str) -> Result<String, JsValue> {
    confirm::parse_lookup_response(owner, id, response_json)
        .map(|s| s.as_str().to_string())
        .map_err(fact_error)
}

/// JSON text of the fact's row, byte for byte, or `undefined` when the subgraph
/// answered without one. For any `facts(where: {id_in, owner})` query that
/// selects `id`, `owner` and `isActive`. Throws like `confirmLookupParse`.
#[wasm_bindgen(js_name = "selectFactRow")]
pub fn wasm_select_fact_row(owner: &str, id: &str, response_json: &str) -> Result<Option<String>, JsValue> {
    confirm::select_fact_row(owner, id, response_json).map_err(fact_error)
}

// ---------------------------------------------------------------------------
// Recall context formatter
// ---------------------------------------------------------------------------

/// Unix seconds → `"YYYY-MM-DD"` (UTC). Returns `""` for `0` or negative.
///
/// Maps directly to [`crate::recall_context::format_memory_date`].
#[wasm_bindgen(js_name = "formatMemoryDate")]
pub fn wasm_format_memory_date(created_at_unix: i64) -> String {
    crate::recall_context::format_memory_date(created_at_unix)
}

/// Build the recall-context header string (current-date + temporal-reasoning nudge).
///
/// `now_unix`: current time as Unix seconds.
/// Returns the header with a trailing newline, e.g.:
/// `"## Relevant memories from TotalReclaw\nThe current date is 2024-01-15. ..."`
#[wasm_bindgen(js_name = "recallContextHeader")]
pub fn wasm_recall_context_header(now_unix: i64) -> String {
    crate::recall_context::recall_context_header(now_unix)
}

/// Build the full recall-context block: header + one line per memory item.
///
/// `items_json`: JSON array of `{ category, text, created_at }`. Any field
/// may be absent (defaults to empty string / 0). Bad or empty JSON → header
/// only (no panic).
///
/// Output line format:
/// - With date:    `"- [category] (YYYY-MM-DD) text"`
/// - Without date: `"- [category] text"`
///
/// `now_unix`: current time as Unix seconds (used in the header date).
#[wasm_bindgen(js_name = "formatRecallContext")]
pub fn wasm_format_recall_context(items_json: &str, now_unix: i64) -> String {
    crate::recall_context::format_recall_context(items_json, now_unix)
}

/// Escape `<memories` and `</memories` in one memory string (#924).
///
/// Maps to [`crate::recall_context::neutralize_recall_tags`].
#[wasm_bindgen(js_name = "neutralizeRecallTags")]
pub fn wasm_neutralize_recall_tags(text: &str) -> String {
    crate::recall_context::neutralize_recall_tags(text)
}

/// `formatRecallContext` wrapped as data, with the wrapper tags escaped in
/// every item. `""` for no items or unreadable JSON (#924).
///
/// Maps to [`crate::recall_context::wrap_recall_context`].
#[wasm_bindgen(js_name = "wrapRecallContext")]
pub fn wasm_wrap_recall_context(items_json: &str, now_unix: i64) -> String {
    crate::recall_context::wrap_recall_context(items_json, now_unix)
}

/// The wrapped block plus the store-new-facts reminder line; the reminder alone
/// when there is nothing to show (#924).
///
/// Maps to [`crate::recall_context::format_recall_block`].
#[wasm_bindgen(js_name = "formatRecallBlock")]
pub fn wasm_format_recall_block(items_json: &str, now_unix: i64) -> String {
    crate::recall_context::format_recall_block(items_json, now_unix)
}

// ---------------------------------------------------------------------------
// Session segmentation (import Crystal grouping) — #368 core hoist
// ---------------------------------------------------------------------------

/// Centroid-walk session segmentation over time-ordered turns.
///
/// Mirrors `session_segmentation.py:segment_sessions` byte-for-byte.
///
/// # Inputs (JSON strings, per this module's convention)
/// - `timestamps_json`: JSON array of Unix seconds or `null`, e.g.
///   `"[0.0, null, 5000.0]"`. `null` = 0-gap to the previous turn.
/// - `embeddings_json`: JSON array of L2-normalised vectors, e.g.
///   `"[[1.0,0.0],[0.9,0.1]]"`.
/// - `gap_seconds`: min time gap (strict `>`) forcing a new session (e.g. 1800).
/// - `sim_threshold`: cosine threshold (strict `<` splits; e.g. 0.55).
///
/// # Returns
/// A `JsValue` — array of sessions, each an array of turn indices
/// (`number[][]`), contiguous and ascending. Bad JSON → `JsError`.
#[wasm_bindgen(js_name = "segmentSessions")]
pub fn wasm_segment_sessions(
    timestamps_json: &str,
    embeddings_json: &str,
    gap_seconds: f64,
    sim_threshold: f64,
) -> Result<JsValue, JsError> {
    let timestamps: Vec<Option<f64>> =
        serde_json::from_str(timestamps_json)
        .map_err(|e| JsError::new(&format!("invalid timestamps JSON: {}", crate::forget_guard::json_place(&e))))?;
    let embeddings: Vec<Vec<f64>> =
        serde_json::from_str(embeddings_json)
        .map_err(|e| JsError::new(&format!("invalid embeddings JSON: {}", crate::forget_guard::json_place(&e))))?;
    let sessions = crate::session_segmentation::segment_sessions(
        &timestamps,
        &embeddings,
        gap_seconds,
        sim_threshold,
    );
    serde_wasm_bindgen::to_value(&sessions).map_err(|e| JsError::new(&e.to_string()))
}

