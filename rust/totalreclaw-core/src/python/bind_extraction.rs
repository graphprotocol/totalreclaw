//! `bind_extraction` PyO3 bindings (split out of the former monolithic python.rs).
//!
//! Shared imports + helpers (`to_pyerr`, `bytes_to_array32`) come from the
//! parent module via `use super::*;`. Registered in `super`'s `#[pymodule]`.

use super::*;

// ---------------------------------------------------------------------------
// Debrief
// ---------------------------------------------------------------------------

/// Parse a debrief LLM response into a list of validated items.
///
/// Returns a list of dicts with keys: text, type, importance.
#[pyfunction]
#[pyo3(name = "parse_debrief_response")]
pub(crate) fn py_parse_debrief_response(py: Python<'_>, response: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<PyObject> {
    let response = &*crate::python::lossy(response);
    let items = debrief::parse_debrief_response(response);
    let list = PyList::empty(py);
    for item in &items {
        let dict = PyDict::new(py);
        dict.set_item("text", &item.text)?;
        dict.set_item("type", item.item_type.to_string())?;
        dict.set_item("importance", item.importance)?;
        list.append(dict)?;
    }
    Ok(list.into())
}

/// Get the canonical debrief system prompt template.
///
/// Contains ``{already_stored_facts}`` placeholder.
#[pyfunction]
#[pyo3(name = "get_debrief_system_prompt")]
pub(crate) fn py_get_debrief_system_prompt() -> &'static str {
    debrief::DEBRIEF_SYSTEM_PROMPT
}

// ---------------------------------------------------------------------------
// Canonical extraction + compaction system prompts (core 2.2.0 hoist)
// ---------------------------------------------------------------------------

/// Get the canonical v1 merged-topic extraction system prompt.
///
/// Single source of truth across Python (via this binding), TypeScript
/// (via the WASM binding `getExtractionSystemPrompt`), and Rust callers.
/// The prompt includes the Rule 6 meta-request filter.
#[pyfunction]
#[pyo3(name = "get_extraction_system_prompt")]
pub(crate) fn py_get_extraction_system_prompt() -> &'static str {
    crate::prompts::get_extraction_system_prompt()
}

/// The line that tells the extraction LLM when the conversation took place.
///
/// ``date``: ``YYYY-MM-DD``, the user's local date when the messages were said.
/// Returns ``""`` for anything else.
#[pyfunction]
#[pyo3(name = "conversation_date_note")]
pub(crate) fn py_conversation_date_note(date: &str) -> String {
    crate::prompts::conversation_date_note(date)
}

/// Get the canonical v1 compaction system prompt.
///
/// Used on the pre-compaction surface (importance floor 5, not 6).
#[pyfunction]
#[pyo3(name = "get_compaction_system_prompt")]
pub(crate) fn py_get_compaction_system_prompt() -> &'static str {
    crate::prompts::get_compaction_system_prompt()
}


// ---------------------------------------------------------------------------
// Forget guard (internal#605 / #640)
// ---------------------------------------------------------------------------

/// Does an extracted candidate restate a fact the user explicitly forgot?
///
/// ``embedding_json`` is a JSON array of numbers or ``"null"``.
/// ``entries_json`` is a JSON array of ``{"id", "text", "embedding"?}``
/// (the client's forgotten-facts ledger, decrypted in memory). Returns
/// ``"null"`` or ``{"id", "reason", "cosine"}`` as JSON, where reason is
/// ``exact`` / ``subset`` / ``superset`` / ``anchor`` / ``clause``. Raises ``ValueError`` on bad JSON.
#[pyfunction]
#[pyo3(name = "match_forgotten")]
pub(crate) fn py_match_forgotten(
    text: &Bound<'_, PyString>,
    embedding_json: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_guard::match_forgotten_json(
        &crate::python::lossy(text),
        input(embedding_json)?,
        input(entries_json)?,
    )
    .map_err(PyValueError::new_err)
}

/// Ids of the forgotten entries an explicit remember of ``text`` releases.
///
/// Same JSON inputs as ``match_forgotten``. Returns a JSON array of entry ids:
/// entries ``match_forgotten`` matches (any reason, incl. ``clause``) plus
/// entries the text mentions (all their content tokens, cosine >= 0.60).
/// Raises ``ValueError`` on bad JSON.
#[pyfunction]
#[pyo3(name = "forget_release_ids")]
pub(crate) fn py_forget_release_ids(
    text: &Bound<'_, PyString>,
    embedding_json: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_guard::forget_release_ids_json(
        &crate::python::lossy(text),
        input(embedding_json)?,
        input(entries_json)?,
    )
    .map_err(PyValueError::new_err)
}

/// True when ``text`` is a note about deleting a memory ("User asked to
/// forget X") rather than a fact about the user.
#[pyfunction]
#[pyo3(name = "is_forget_request")]
pub(crate) fn py_is_forget_request(text: &Bound<'_, PyString>) -> bool {
    crate::forget_guard::is_forget_request(&crate::python::lossy(text))
}
// ---------------------------------------------------------------------------
// Complete forget (#934). Errors never quote the input.
// ---------------------------------------------------------------------------

/// Id of the first forgotten entry ``text`` mentions, as JSON (``"null"`` if none).
#[pyfunction]
#[pyo3(name = "mentions_forgotten")]
pub(crate) fn py_mentions_forgotten(
    text: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_guard::mentions_forgotten_json(&crate::python::lossy(text), input(entries_json)?).map_err(PyValueError::new_err)
}

/// True when a sentence of ``text`` is a note that quotes a forgotten entry.
#[pyfunction]
#[pyo3(name = "is_forgotten_note")]
pub(crate) fn py_is_forgotten_note(
    text: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<bool> {
    crate::forget_guard::is_forgotten_note_json(&crate::python::lossy(text), input(entries_json)?).map_err(PyValueError::new_err)
}

/// The sentence units of ``text`` as a JSON array of strings.
#[pyfunction]
#[pyo3(name = "split_units")]
pub(crate) fn py_split_units(text: &Bound<'_, PyString>) -> String {
    crate::forget_guard::split_units_json(&crate::python::lossy(text))
}

/// Would storing ``text`` bring forgotten content back? ``"null"`` or
/// ``{"decision": "request" | "note" | "restates", "id"?}`` as JSON.
#[pyfunction]
#[pyo3(name = "check_forgotten_write")]
pub(crate) fn py_check_forgotten_write(
    text: &Bound<'_, PyString>,
    embedding_json: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_guard::check_forgotten_write_json(
        &crate::python::lossy(text),
        input(embedding_json)?,
        input(entries_json)?,
    )
        .map_err(PyValueError::new_err)
}

/// Plan one forget over the whole vault. ``target_json`` is one ledger entry,
/// ``rows_json`` an array of ``{"id", "blob", "cosine"?}``. Returns
/// ``{"tombstone", "rewrite", "remaining", "similar"}`` as JSON.
#[pyfunction]
#[pyo3(name = "plan_forget_sweep")]
pub(crate) fn py_plan_forget_sweep(
    target_json: &Bound<'_, PyString>,
    target_active: bool,
    rows_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_sweep::plan_forget_sweep_json(
        input(target_json)?,
        target_active,
        input(rows_json)?,
    )
        .map_err(PyValueError::new_err)
}

/// ``"digest"``, ``"summary"`` or ``"fact"``.
#[pyfunction]
#[pyo3(name = "row_kind")]
pub(crate) fn py_row_kind(blob: &Bound<'_, PyString>) -> PyResult<&'static str> {
    Ok(crate::forget_sweep::row_kind_name(input(blob)?))
}

/// True when a decrypted row still holds a forgotten entry.
#[pyfunction]
#[pyo3(name = "row_hits")]
pub(crate) fn py_row_hits(blob: &Bound<'_, PyString>, entries_json: &Bound<'_, PyString>) -> PyResult<bool> {
    crate::forget_sweep::row_hits_json(input(blob)?, input(entries_json)?).map_err(PyValueError::new_err)
}

/// The ids of the rows that hit a forgotten entry, as a JSON array.
#[pyfunction]
#[pyo3(name = "rows_hits")]
pub(crate) fn py_rows_hits(
    rows_json: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_sweep::rows_hits_json(input(rows_json)?, input(entries_json)?).map_err(PyValueError::new_err)
}

/// A summary without its forgotten parts: ``{"blob", "dropped"}`` as JSON, or
/// ``"null"`` when nothing is left.
#[pyfunction]
#[pyo3(name = "clean_summary")]
pub(crate) fn py_clean_summary(
    blob: &Bound<'_, PyString>,
    entries_json: &Bound<'_, PyString>,
) -> PyResult<String> {
    crate::forget_sweep::clean_summary_json(input(blob)?, input(entries_json)?).map_err(PyValueError::new_err)
}

/// What the agent tells the user after a forget.
#[pyfunction]
#[pyo3(name = "forget_user_note", signature = (deleted, reason = None))]
pub(crate) fn py_forget_user_note(deleted: bool, reason: Option<&Bound<'_, PyString>>) -> String {
    let reason = reason.map(|r| crate::python::lossy(r));
    crate::forget_sweep::forget_user_note(deleted, reason.as_deref())
}

/// What the agent does next after a forget.
#[pyfunction]
#[pyo3(name = "forget_next_step")]
pub(crate) fn py_forget_next_step(
    has_remaining: bool,
    has_similar: bool,
    is_summary: bool,
) -> String {
    crate::forget_sweep::forget_next_step(has_remaining, has_similar, is_summary)
}

// ---------------------------------------------------------------------------
// Topical dedup context (PRD-04 DEP-3)
// ---------------------------------------------------------------------------

/// Render the "Existing memories" block appended to the extraction user prompt.
///
/// Each argument is a JSON array of ``{"id": str, "text": str}`` objects
/// (``"null"`` = empty section; extra keys such as ``embedding`` are ignored).
/// Pinned first, then topical, then recent; dedupe by fact id; at most
/// ``cap`` lines (default 30); returns ``""`` when no line survives.
///
/// Raises ``ValueError`` on malformed JSON or a non-array section, and
/// ``OverflowError`` on a negative ``cap``.
#[pyfunction]
#[pyo3(
    name = "build_dedup_context",
    signature = (topical_json, pinned_json, recent_json, cap = crate::dedup_context::DEFAULT_DEDUP_CONTEXT_CAP)
)]
pub(crate) fn py_build_dedup_context(
    topical_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    pinned_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    recent_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    cap: usize,
) -> PyResult<String> {
    let topical_json = crate::python::input(topical_json)?;
    let pinned_json = crate::python::input(pinned_json)?;
    let recent_json = crate::python::input(recent_json)?;
    crate::dedup_context::build_dedup_context_json(topical_json, pinned_json, recent_json, cap)
        .map_err(to_pyerr)
}

// ---------------------------------------------------------------------------
// Store-time write gate
// ---------------------------------------------------------------------------

/// Normalize a fact for the write gate's exact-duplicate check (NFC,
/// lowercase, typographic folding, whitespace collapse, edge punctuation
/// stripped). See ``write_gate::normalize_fact_text``.
#[pyfunction]
#[pyo3(name = "normalize_fact_text")]
pub(crate) fn py_normalize_fact_text(text: &pyo3::Bound<'_, pyo3::types::PyString>) -> String {
    let text = &*crate::python::lossy(text);
    crate::write_gate::normalize_fact_text(text)
}

/// Decide whether a new fact should be written.
///
/// Args:
///     text: The new fact.
///     embedding_json: JSON array of floats, or ``"null"`` / ``"[]"``.
///     candidates_json: JSON array of ``{"id", "text", "embedding"?, "pinned"?}``.
///     mode: ``"auto"`` | ``"explicit"`` | ``"exact_only"``.
///     threshold: Cosine threshold in (0, 1]; ``None`` means 0.85.
///
/// Returns:
///     JSON ``{"action": "store"|"skip"|"confirm", "match": null | {...}}``.
///     Raises ``ValueError`` on malformed input.
#[pyfunction]
#[pyo3(
    name = "decide_write",
    signature = (text, embedding_json, candidates_json, mode = "auto", threshold = None)
)]
pub(crate) fn py_decide_write(
    text: &pyo3::Bound<'_, pyo3::types::PyString>,
    embedding_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    candidates_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    mode: &str,
    threshold: Option<f64>,
) -> PyResult<String> {
    let text = &*crate::python::lossy(text);
    let embedding_json = crate::python::input(embedding_json)?;
    let candidates_json = crate::python::input(candidates_json)?;
    crate::write_gate::decide_write_json(text, embedding_json, candidates_json, threshold, mode)
        .map_err(to_pyerr)
}

/// The same-fact judge prompt for one pair: JSON ``{"system", "user"}``.
/// Line breaks in either text are collapsed to spaces.
#[pyfunction]
#[pyo3(name = "judge_prompt")]
pub(crate) fn py_judge_prompt(existing: &pyo3::Bound<'_, pyo3::types::PyString>, candidate: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<String> {
    let existing = &*crate::python::lossy(existing);
    let candidate = &*crate::python::lossy(candidate);
    crate::same_fact_judge::judge_prompt_json(existing, candidate).map_err(to_pyerr)
}

/// Parse a judge reply. Returns JSON: ``"SAME"`` (one of the seven relation
/// words, upper case) or ``null``.
#[pyfunction]
#[pyo3(name = "parse_judge_answer")]
pub(crate) fn py_parse_judge_answer(raw: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<String> {
    let raw = &*crate::python::lossy(raw);
    crate::same_fact_judge::parse_judge_answer_json(raw).map_err(to_pyerr)
}

/// The second question about an ``UPDATE`` verdict: JSON ``{"system", "user"}``.
#[pyfunction]
#[pyo3(name = "update_check_prompt")]
pub(crate) fn py_update_check_prompt(existing: &str, candidate: &str) -> PyResult<String> {
    crate::same_fact_judge::update_check_prompt_json(existing, candidate).map_err(to_pyerr)
}

/// Parse its reply. Returns JSON: ``"CHANGED"``, ``"COVERED"``, ``"SEPARATE"``
/// or ``null``.
#[pyfunction]
#[pyo3(name = "parse_update_check")]
pub(crate) fn py_parse_update_check(raw: &str) -> PyResult<String> {
    crate::same_fact_judge::parse_update_check_json(raw).map_err(to_pyerr)
}

/// Pick the pairs the LLM should judge for a new fact (auto mode).
///
/// ``candidates_json``: JSON array of ``{"id", "text", "embedding"?, "pinned"?, "pending"?}``.
/// Returns a plan: ``{"kind": "decided", "decision": {...}}`` or
/// ``{"kind": "ask", "pairs": [...], "fallback": {...}}``. Raises
/// ``ValueError`` on malformed input.
#[pyfunction]
#[pyo3(name = "plan_judged_write")]
pub(crate) fn py_plan_judged_write(
    text: &pyo3::Bound<'_, pyo3::types::PyString>,
    embedding_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    candidates_json: &pyo3::Bound<'_, pyo3::types::PyString>,
) -> PyResult<String> {
    let text = &*crate::python::lossy(text);
    let embedding_json = crate::python::input(embedding_json)?;
    let candidates_json = crate::python::input(candidates_json)?;
    crate::same_fact_judge::plan_judged_write_json(text, embedding_json, candidates_json)
        .map_err(to_pyerr)
}

/// Map the verdicts (JSON array, one relation word or ``null`` per pair) to a
/// decision ``{"action", "match", "relation", "judged"}``.
#[pyfunction]
#[pyo3(name = "resolve_judged_write")]
pub(crate) fn py_resolve_judged_write(
    text: &pyo3::Bound<'_, pyo3::types::PyString>,
    plan_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    verdicts_json: &pyo3::Bound<'_, pyo3::types::PyString>,
) -> PyResult<String> {
    let text = &*crate::python::lossy(text);
    let plan_json = crate::python::input(plan_json)?;
    let verdicts_json = crate::python::input(verdicts_json)?;
    crate::same_fact_judge::resolve_judged_write_json(text, plan_json, verdicts_json)
        .map_err(to_pyerr)
}

/// Pick the forgotten entries the LLM should judge for a candidate.
///
/// ``entries_json``: JSON array of ``{"id", "text", "embedding"?}``. Returns a
/// plan: ``{"kind": "decided", "match": null | {...}}`` or
/// ``{"kind": "ask", "pairs": [...], "fallback": ..., "unjudged": ...}``.
#[pyfunction]
#[pyo3(name = "plan_forget_judge")]
pub(crate) fn py_plan_forget_judge(
    text: &pyo3::Bound<'_, pyo3::types::PyString>,
    embedding_json: &pyo3::Bound<'_, pyo3::types::PyString>,
    entries_json: &pyo3::Bound<'_, pyo3::types::PyString>,
) -> PyResult<String> {
    let text = &*crate::python::lossy(text);
    let embedding_json = crate::python::input(embedding_json)?;
    let entries_json = crate::python::input(entries_json)?;
    crate::same_fact_judge::plan_forget_judge_json(text, embedding_json, entries_json)
        .map_err(to_pyerr)
}

/// Map the verdicts to ``null`` (store) or the blocking match
/// ``{"id", "reason", "cosine"}``.
#[pyfunction]
#[pyo3(name = "resolve_forget_judge")]
pub(crate) fn py_resolve_forget_judge(plan_json: &pyo3::Bound<'_, pyo3::types::PyString>, verdicts_json: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<String> {
    let plan_json = crate::python::input(plan_json)?;
    let verdicts_json = crate::python::input(verdicts_json)?;
    crate::same_fact_judge::resolve_forget_judge_json(plan_json, verdicts_json).map_err(to_pyerr)
}
