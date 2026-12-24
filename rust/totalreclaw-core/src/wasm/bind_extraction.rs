//! `bind_extraction` wasm-bindgen bindings (split out of the former monolithic wasm.rs).
//!
//! Shared imports + helpers (`to_js_error`, `parse_key_hex`, `keys_to_js`)
//! come from the parent module via `use super::*;`. Each `#[wasm_bindgen]`
//! export keeps its exact `js_name`, so the JS-visible surface is unchanged.

use super::*;

// ---------------------------------------------------------------------------
// Debrief
// ---------------------------------------------------------------------------

/// Parse a debrief LLM response into validated items.
///
/// Returns a JSON array of `{ text, type, importance }` objects.
#[wasm_bindgen(js_name = "parseDebriefResponse")]
pub fn wasm_parse_debrief_response(response: &str) -> Result<JsValue, JsError> {
    let items = debrief::parse_debrief_response(response);
    serde_wasm_bindgen::to_value(&items).map_err(|e| JsError::new(&e.to_string()))
}

/// Get the canonical debrief system prompt template.
///
/// Contains `{already_stored_facts}` placeholder.
#[wasm_bindgen(js_name = "getDebriefSystemPrompt")]
pub fn wasm_get_debrief_system_prompt() -> String {
    debrief::DEBRIEF_SYSTEM_PROMPT.to_string()
}

/// Get the canonical v1 merged-topic extraction system prompt.
///
/// Single source of truth across all TotalReclaw clients — TS/WASM
/// callers get the same bytes the Python `totalreclaw_core` module
/// returns from `get_extraction_system_prompt()`. Includes the Rule 6
/// meta-request filter (see the docstring on `prompts.rs`).
#[wasm_bindgen(js_name = "getExtractionSystemPrompt")]
pub fn wasm_get_extraction_system_prompt() -> String {
    crate::prompts::get_extraction_system_prompt().to_string()
}

/// The line that tells the extraction LLM when the conversation took place.
///
/// `date`: `YYYY-MM-DD`, the user's local date when the messages were said.
/// Returns `""` for anything else.
#[wasm_bindgen(js_name = "conversationDateNote")]
pub fn wasm_conversation_date_note(date: &str) -> String {
    crate::prompts::conversation_date_note(date)
}

/// Get the canonical v1 compaction system prompt.
///
/// Used on end-of-context surfaces where the importance floor is 5 rather
/// than the default 6.
#[wasm_bindgen(js_name = "getCompactionSystemPrompt")]
pub fn wasm_get_compaction_system_prompt() -> String {
    crate::prompts::get_compaction_system_prompt().to_string()
}

/// Build the debrief prompt with already-stored facts filled in.
///
/// `stored_facts_json`: JSON array of strings (fact texts already stored).
#[wasm_bindgen(js_name = "buildDebriefPrompt")]
pub fn wasm_build_debrief_prompt(stored_facts_json: &str) -> Result<String, JsError> {
    let facts: Vec<String> = serde_json::from_str(stored_facts_json)
        .map_err(|e| JsError::new(&format!("invalid JSON array: {}", crate::forget_guard::json_place(&e))))?;
    let refs: Vec<&str> = facts.iter().map(|s| s.as_str()).collect();
    Ok(debrief::build_debrief_prompt(&refs))
}

/// Render the "Existing memories" block appended to the extraction user
/// prompt (PRD-04 DEP-3).
///
/// Each argument is a JSON array of `{ id: string, text: string }` objects
/// (`"null"` = empty section; extra fields such as `embedding` are ignored).
/// Pinned first, then topical, then recent; dedupe by fact id; at most `cap`
/// lines; returns `""` when no line survives. Malformed JSON → `JsError`.
///
/// `cap` defaults to 30 when omitted (`undefined` / `null`). It must be a
/// non-negative integer: a negative, fractional, `NaN` or infinite value
/// throws instead of being coerced (a plain `usize` parameter would turn `-1`
/// into "no cap" and `NaN` into an empty block).
#[wasm_bindgen(js_name = "buildDedupContext")]
pub fn wasm_build_dedup_context(
    topical_json: &str,
    pinned_json: &str,
    recent_json: &str,
    cap: Option<f64>,
) -> Result<String, JsError> {
    let cap = match cap {
        None => crate::dedup_context::DEFAULT_DEDUP_CONTEXT_CAP,
        Some(c) if c.is_finite() && c >= 0.0 && c.fract() == 0.0 => c as usize,
        Some(c) => {
            return Err(JsError::new(&format!(
                "buildDedupContext: cap must be a non-negative integer, got {c}"
            )))
        }
    };
    crate::dedup_context::build_dedup_context_json(topical_json, pinned_json, recent_json, cap)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Normalize a fact for the write gate's exact-duplicate check.
#[wasm_bindgen(js_name = "normalizeFactText")]
pub fn wasm_normalize_fact_text(text: &str) -> String {
    crate::write_gate::normalize_fact_text(text)
}

/// Decide whether a new fact should be written (store-time write gate).
///
/// `embeddingJson`: JSON number array, or `"null"` / `"[]"`.
/// `candidatesJson`: JSON array of `{id, text, embedding?, pinned?}`.
/// `mode`: `"auto"` | `"explicit"` | `"exact_only"`.
/// `threshold`: cosine threshold in (0, 1]; omitted means 0.85.
///
/// Returns JSON `{action: "store"|"skip"|"confirm", match: null | {...}}`.
#[wasm_bindgen(js_name = "decideWrite")]
pub fn wasm_decide_write(
    text: &str,
    embedding_json: &str,
    candidates_json: &str,
    mode: &str,
    threshold: Option<f64>,
) -> Result<String, JsError> {
    crate::write_gate::decide_write_json(text, embedding_json, candidates_json, threshold, mode)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// The same-fact judge prompt for one pair: JSON `{system, user}`. Line
/// breaks in either text are collapsed to spaces.
#[wasm_bindgen(js_name = "judgePrompt")]
pub fn wasm_judge_prompt(existing: &str, candidate: &str) -> Result<String, JsError> {
    crate::same_fact_judge::judge_prompt_json(existing, candidate)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Parse a judge reply. Returns JSON: `"SAME"` (one of the seven relation
/// words, upper case) or `null`.
#[wasm_bindgen(js_name = "parseJudgeAnswer")]
pub fn wasm_parse_judge_answer(raw: &str) -> Result<String, JsError> {
    crate::same_fact_judge::parse_judge_answer_json(raw).map_err(|e| JsError::new(&e.to_string()))
}

/// The second question about an `UPDATE` verdict: JSON `{system, user}`.
#[wasm_bindgen(js_name = "updateCheckPrompt")]
pub fn wasm_update_check_prompt(existing: &str, candidate: &str) -> Result<String, JsError> {
    crate::same_fact_judge::update_check_prompt_json(existing, candidate)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Parse its reply. Returns JSON: `"CHANGED"`, `"COVERED"`, `"SEPARATE"` or
/// `null`.
#[wasm_bindgen(js_name = "parseUpdateCheck")]
pub fn wasm_parse_update_check(raw: &str) -> Result<String, JsError> {
    crate::same_fact_judge::parse_update_check_json(raw).map_err(|e| JsError::new(&e.to_string()))
}

/// Pick the pairs the LLM should judge for a new fact (auto mode).
///
/// `candidatesJson`: JSON array of `{id, text, embedding?, pinned?, pending?}`.
/// Returns a plan: `{"kind":"decided","decision":{...}}` or
/// `{"kind":"ask","pairs":[...],"fallback":{...}}`.
#[wasm_bindgen(js_name = "planJudgedWrite")]
pub fn wasm_plan_judged_write(
    text: &str,
    embedding_json: &str,
    candidates_json: &str,
) -> Result<String, JsError> {
    crate::same_fact_judge::plan_judged_write_json(text, embedding_json, candidates_json)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Map the verdicts (JSON array, one relation word or `null` per pair) to a
/// decision `{action, match, relation, judged}`.
#[wasm_bindgen(js_name = "resolveJudgedWrite")]
pub fn wasm_resolve_judged_write(
    text: &str,
    plan_json: &str,
    verdicts_json: &str,
) -> Result<String, JsError> {
    crate::same_fact_judge::resolve_judged_write_json(text, plan_json, verdicts_json)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Pick the forgotten entries the LLM should judge for a candidate.
///
/// `entriesJson`: JSON array of `{id, text, embedding?}`. Returns a plan:
/// `{"kind":"decided","match":null|{...}}` or
/// `{"kind":"ask","pairs":[...],"fallback":...,"unjudged":...}`.
#[wasm_bindgen(js_name = "planForgetJudge")]
pub fn wasm_plan_forget_judge(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, JsError> {
    crate::same_fact_judge::plan_forget_judge_json(text, embedding_json, entries_json)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Map the verdicts to `null` (store) or the blocking match `{id, reason, cosine}`.
#[wasm_bindgen(js_name = "resolveForgetJudge")]
pub fn wasm_resolve_forget_judge(plan_json: &str, verdicts_json: &str) -> Result<String, JsError> {
    crate::same_fact_judge::resolve_forget_judge_json(plan_json, verdicts_json)
        .map_err(|e| JsError::new(&e.to_string()))
}

// ---------------------------------------------------------------------------
// Constants (exposed as getter functions since wasm_bindgen doesn't support statics)
// ---------------------------------------------------------------------------

/// Minimum messages for debrief (8 = 4 turns).
#[wasm_bindgen(js_name = "getMinDebriefMessages")]
pub fn wasm_min_debrief_messages() -> usize {
    debrief::MIN_DEBRIEF_MESSAGES
}

/// Maximum debrief items (5).
#[wasm_bindgen(js_name = "getMaxDebriefItems")]
pub fn wasm_max_debrief_items() -> usize {
    debrief::MAX_DEBRIEF_ITEMS
}

/// Source tag for debrief items.
#[wasm_bindgen(js_name = "getDebriefSource")]
pub fn wasm_debrief_source() -> String {
    debrief::DEBRIEF_SOURCE.to_string()
}


// ---------------------------------------------------------------------------
// Forget guard (internal#605 / #640)
// ---------------------------------------------------------------------------

/// Does an extracted candidate restate a fact the user explicitly forgot?
///
/// `embeddingJson` is a JSON array of numbers or `"null"`. `entriesJson` is a
/// JSON array of `{ id, text, embedding? }` (the client's forgotten-facts
/// ledger, decrypted in memory). Returns `"null"` or
/// `{ id, reason, cosine }` as JSON, where reason is `exact` / `subset` /
/// `superset` / `anchor` / `clause`. Malformed JSON → `JsError`.
#[wasm_bindgen(js_name = "matchForgotten")]
pub fn wasm_match_forgotten(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, JsError> {
    crate::forget_guard::match_forgotten_json(text, embedding_json, entries_json)
        .map_err(|e| JsError::new(&e))
}

/// Ids of the forgotten entries an explicit remember of `text` releases.
///
/// Same JSON inputs as `matchForgotten`. Returns a JSON array of entry ids.
/// Malformed JSON → `JsError`.
#[wasm_bindgen(js_name = "forgetReleaseIds")]
pub fn wasm_forget_release_ids(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, JsError> {
    crate::forget_guard::forget_release_ids_json(text, embedding_json, entries_json)
        .map_err(|e| JsError::new(&e))
}

/// True when `text` is a note about deleting a memory ("User asked to forget
/// X") rather than a fact about the user.
#[wasm_bindgen(js_name = "isForgetRequest")]
pub fn wasm_is_forget_request(text: &str) -> bool {
    crate::forget_guard::is_forget_request(text)
}

// ---------------------------------------------------------------------------
// Complete forget (#934). Errors never quote the input.
// ---------------------------------------------------------------------------

/// Id of the first forgotten entry `text` mentions, as JSON (`"null"` if none).
#[wasm_bindgen(js_name = "mentionsForgotten")]
pub fn wasm_mentions_forgotten(text: &str, entries_json: &str) -> Result<String, JsError> {
    crate::forget_guard::mentions_forgotten_json(text, entries_json).map_err(|e| JsError::new(&e))
}

/// True when a sentence of `text` is a note that quotes a forgotten entry.
#[wasm_bindgen(js_name = "isForgottenNote")]
pub fn wasm_is_forgotten_note(text: &str, entries_json: &str) -> Result<bool, JsError> {
    crate::forget_guard::is_forgotten_note_json(text, entries_json).map_err(|e| JsError::new(&e))
}

/// The sentence units of `text` as a JSON array of strings.
#[wasm_bindgen(js_name = "splitUnits")]
pub fn wasm_split_units(text: &str) -> String {
    crate::forget_guard::split_units_json(text)
}

/// Would storing `text` bring forgotten content back? `"null"` or
/// `{ decision: "request" | "note" | "restates", id? }` as JSON.
#[wasm_bindgen(js_name = "checkForgottenWrite")]
pub fn wasm_check_forgotten_write(
    text: &str,
    embedding_json: &str,
    entries_json: &str,
) -> Result<String, JsError> {
    crate::forget_guard::check_forgotten_write_json(text, embedding_json, entries_json)
        .map_err(|e| JsError::new(&e))
}

/// Plan one forget over the whole vault. `targetJson` is one ledger entry,
/// `rowsJson` an array of `{ id, blob, cosine? }`. Returns
/// `{ tombstone, rewrite, remaining, similar }` as JSON.
#[wasm_bindgen(js_name = "planForgetSweep")]
pub fn wasm_plan_forget_sweep(
    target_json: &str,
    target_active: bool,
    rows_json: &str,
) -> Result<String, JsError> {
    crate::forget_sweep::plan_forget_sweep_json(target_json, target_active, rows_json)
        .map_err(|e| JsError::new(&e))
}

/// `"digest"`, `"summary"` or `"fact"`.
#[wasm_bindgen(js_name = "rowKind")]
pub fn wasm_row_kind(blob: &str) -> String {
    crate::forget_sweep::row_kind_name(blob).to_string()
}

/// True when a decrypted row still holds a forgotten entry.
#[wasm_bindgen(js_name = "rowHits")]
pub fn wasm_row_hits(blob: &str, entries_json: &str) -> Result<bool, JsError> {
    crate::forget_sweep::row_hits_json(blob, entries_json).map_err(|e| JsError::new(&e))
}

/// The ids of the rows that hit a forgotten entry, as a JSON array.
#[wasm_bindgen(js_name = "rowsHits")]
pub fn wasm_rows_hits(rows_json: &str, entries_json: &str) -> Result<String, JsError> {
    crate::forget_sweep::rows_hits_json(rows_json, entries_json).map_err(|e| JsError::new(&e))
}

/// A summary without its forgotten parts: `{ blob, dropped }` as JSON, or
/// `"null"` when nothing is left.
#[wasm_bindgen(js_name = "cleanSummary")]
pub fn wasm_clean_summary(blob: &str, entries_json: &str) -> Result<String, JsError> {
    crate::forget_sweep::clean_summary_json(blob, entries_json).map_err(|e| JsError::new(&e))
}

/// What the agent tells the user after a forget.
#[wasm_bindgen(js_name = "forgetUserNote")]
pub fn wasm_forget_user_note(deleted: bool, reason: Option<String>) -> String {
    crate::forget_sweep::forget_user_note(deleted, reason.as_deref())
}

/// What the agent does next after a forget.
#[wasm_bindgen(js_name = "forgetNextStep")]
pub fn wasm_forget_next_step(
    has_remaining: bool,
    has_similar: bool,
    is_summary: bool,
) -> String {
    crate::forget_sweep::forget_next_step(has_remaining, has_similar, is_summary)
}
