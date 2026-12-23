//! `bind_recall` PyO3 bindings (split out of the former monolithic python.rs).
//!
//! Shared imports + helpers (`to_pyerr`, `bytes_to_array32`) come from the
//! parent module via `use super::*;`. Registered in `super`'s `#[pymodule]`.

use super::*;

// ---------------------------------------------------------------------------
// Recall context formatter
// ---------------------------------------------------------------------------

/// The items JSON. Refused with a fixed message when it is not valid Unicode:
/// the standard error would quote every memory in it.
fn input<'a>(value: &'a Bound<'_, PyString>) -> PyResult<&'a str> {
    crate::python::secret_str(value, "invalid input: not valid Unicode")
}

/// Unix seconds → ``"YYYY-MM-DD"`` (UTC).
///
/// Returns an empty string for ``0``, negative values, or any value that
/// cannot be represented as a valid UTC date (overflow).
#[pyfunction]
#[pyo3(name = "format_memory_date")]
pub(crate) fn py_format_memory_date(created_at_unix: i64) -> String {
    recall_context::format_memory_date(created_at_unix)
}

/// Build the recall-context header string (current-date + temporal-reasoning nudge).
///
/// ``now_unix``: current time as Unix seconds.
/// Returns the header with a trailing newline, e.g.:
/// ``"## Relevant memories from TotalReclaw\\nThe current date is 2024-01-15. ..."``
#[pyfunction]
#[pyo3(name = "recall_context_header")]
pub(crate) fn py_recall_context_header(now_unix: i64) -> String {
    recall_context::recall_context_header(now_unix)
}

/// Build the full recall-context block: header + one line per memory item.
///
/// ``items_json``: JSON array of ``{ category, text, created_at }``. Any field
/// may be absent (defaults to empty string / 0). Bad or empty JSON → header
/// only (no exception raised).
///
/// Output line format:
///
/// - With date:    ``"- [category] (YYYY-MM-DD) text"``
/// - Without date: ``"- [category] text"``
///
/// ``now_unix``: current time as Unix seconds (used in the header date).
#[pyfunction]
#[pyo3(name = "format_recall_context")]
pub(crate) fn py_format_recall_context(
    items_json: &Bound<'_, PyString>,
    now_unix: i64,
) -> PyResult<String> {
    Ok(recall_context::format_recall_context(input(items_json)?, now_unix))
}

/// Escape ``<memories`` and ``</memories`` in one memory string (#924).
#[pyfunction]
#[pyo3(name = "neutralize_recall_tags")]
pub(crate) fn py_neutralize_recall_tags(text: &Bound<'_, PyString>) -> String {
    recall_context::neutralize_recall_tags(&text.to_string_lossy())
}

/// ``format_recall_context`` wrapped as data, with the wrapper tags escaped in
/// every item. ``""`` for no items or unreadable JSON (#924).
#[pyfunction]
#[pyo3(name = "wrap_recall_context")]
pub(crate) fn py_wrap_recall_context(
    items_json: &Bound<'_, PyString>,
    now_unix: i64,
) -> PyResult<String> {
    Ok(recall_context::wrap_recall_context(input(items_json)?, now_unix))
}

/// The wrapped block plus the store-new-facts reminder line, as MCP's recall
/// tool returns it. The reminder alone when there is nothing to show (#924).
#[pyfunction]
#[pyo3(name = "format_recall_block")]
pub(crate) fn py_format_recall_block(
    items_json: &Bound<'_, PyString>,
    now_unix: i64,
) -> PyResult<String> {
    Ok(recall_context::format_recall_block(input(items_json)?, now_unix))
}

// ---------------------------------------------------------------------------
// Session segmentation (import Crystal grouping) — #368 core hoist
// ---------------------------------------------------------------------------

/// Centroid-walk session segmentation over time-ordered turns.
///
/// Mirrors `session_segmentation.py:segment_sessions` byte-for-byte. Embedding
/// stays client-side; this is the pure segmentation math only.
///
/// # Parameters
/// - `timestamps`: list of Unix seconds (`float`) or `None`, chronological.
///   `None` entries are treated as a 0-gap to the previous turn.
/// - `embeddings`: list of L2-normalised embedding vectors (`list[list[float]]`).
/// - `gap_seconds`: minimum time gap (strict `>`) that forces a new session
///   (default 1800 = 30 min).
/// - `sim_threshold`: cosine threshold (strict `<` splits; default 0.55).
///
/// # Returns
/// `list[list[int]]` — ordered sessions, each a list of turn indices
/// (contiguous, ascending). Empty input → `[]`.
#[pyfunction]
#[pyo3(name = "segment_sessions")]
#[pyo3(signature = (timestamps, embeddings, gap_seconds=1800.0, sim_threshold=0.55))]
pub(crate) fn py_segment_sessions(
    timestamps: Vec<Option<f64>>,
    embeddings: Vec<Vec<f64>>,
    gap_seconds: f64,
    sim_threshold: f64,
) -> Vec<Vec<usize>> {
    session_segmentation::segment_sessions(&timestamps, &embeddings, gap_seconds, sim_threshold)
}

// ---------------------------------------------------------------------------
// Read-after-write (confirm_indexed)
// ---------------------------------------------------------------------------

/// GraphQL query string for confirm_indexed (`fact(id: $id) { id, isActive,
/// blockNumber }`). Pair with `confirm_indexed_parse` in a host-side polling
/// loop.
#[pyfunction]
#[pyo3(name = "confirm_indexed_query")]
pub(crate) fn py_confirm_indexed_query() -> &'static str {
    confirm::confirm_indexed_query()
}

/// Parse a subgraph response JSON for confirm_indexed and return whether the
/// fact is indexed AND active.
#[pyfunction]
#[pyo3(name = "confirm_indexed_parse")]
pub(crate) fn py_confirm_indexed_parse(response_json: &str) -> PyResult<bool> {
    confirm::parse_indexed_response(response_json).map_err(to_pyerr)
}

/// Default polling interval (ms) — exposed so Python adapters share the
/// same default without re-declaring the constant.
#[pyfunction]
#[pyo3(name = "confirm_indexed_default_poll_ms")]
pub(crate) fn py_confirm_indexed_default_poll_ms() -> u64 {
    confirm::DEFAULT_POLL_INTERVAL_MS
}

/// Default total timeout (ms) — exposed so Python adapters share the same default.
#[pyfunction]
#[pyo3(name = "confirm_indexed_default_timeout_ms")]
pub(crate) fn py_confirm_indexed_default_timeout_ms() -> u64 {
    confirm::DEFAULT_TIMEOUT_MS
}

// ---------------------------------------------------------------------------
// Fact ids on DataEdge V1 + V2 (see `crate::fact_id`)
// ---------------------------------------------------------------------------

/// V2 subgraph id ``<owner>:<payload id>`` from either form of a fact id.
/// Raises ``ValueError`` on a non-address owner, an empty id or another
/// account's prefix.
#[pyfunction]
#[pyo3(name = "to_subgraph_id")]
pub(crate) fn py_to_subgraph_id(owner: &str, id: &str) -> PyResult<String> {
    crate::fact_id::to_subgraph_id(owner, id).map_err(to_pyerr)
}

/// Payload id: ``id`` without the owner's own prefix. Use it for every write
/// and every stored id. Raises ``ValueError`` on a non-address owner or an
/// empty id.
#[pyfunction]
#[pyo3(name = "to_payload_id")]
pub(crate) fn py_to_payload_id(owner: &str, id: &str) -> PyResult<String> {
    crate::fact_id::to_payload_id(owner, id).map_err(to_pyerr)
}

/// Ids to request for one fact on V1 or V2 (``id_in``), in precedence order.
/// Raises like ``to_subgraph_id``.
#[pyfunction]
#[pyo3(name = "lookup_ids")]
pub(crate) fn py_lookup_ids(owner: &str, id: &str) -> PyResult<Vec<String>> {
    crate::fact_id::lookup_ids(owner, id).map_err(to_pyerr)
}

/// GraphQL query (``$ids`` = ``lookup_ids``, ``$owner``) for
/// ``confirm_lookup_parse``.
#[pyfunction]
#[pyo3(name = "confirm_lookup_query")]
pub(crate) fn py_confirm_lookup_query() -> &'static str {
    confirm::confirm_lookup_query()
}

/// State of one fact: ``"active"``, ``"inactive"`` or ``"missing"``.
/// ``"missing"`` is not a confirmed delete. Raises ``ValueError`` on an
/// unreadable response or a bad id / owner.
#[pyfunction]
#[pyo3(name = "confirm_lookup_parse")]
pub(crate) fn py_confirm_lookup_parse(owner: &str, id: &str, response_json: &str) -> PyResult<&'static str> {
    confirm::parse_lookup_response(owner, id, response_json)
        .map(|s| s.as_str())
        .map_err(to_pyerr)
}

/// JSON text of the fact's row, byte for byte, or ``None`` when the subgraph
/// answered without one. For any ``facts(where: {id_in, owner})`` query that
/// selects ``id``, ``owner`` and ``isActive``. Raises like
/// ``confirm_lookup_parse``.
#[pyfunction]
#[pyo3(name = "select_fact_row")]
pub(crate) fn py_select_fact_row(owner: &str, id: &str, response_json: &str) -> PyResult<Option<String>> {
    confirm::select_fact_row(owner, id, response_json).map_err(to_pyerr)
}
