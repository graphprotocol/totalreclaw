//! Forget sweep: what else in the vault still holds a forgotten fact (#934).
//!
//! A forget tombstones one fact. The content can survive in a session summary
//! (Crystal), a copy, an old note about the request, or a fact with several
//! topics. The client reads every active row, decrypts it, and asks
//! [`plan_forget_sweep`] what to remove, what to rewrite and what to show the
//! agent. Everything here is pure: the client reads, encrypts and writes.
//!
//! `blob` is always the decrypted JSON of one row. Nothing in this module puts
//! a blob or a text into an error or into `Debug` output.
//!
//! Spec: `docs/specs/totalreclaw/complete-forget.md` section 6.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;

use crate::forget_guard::{
    self as guard, is_forget_request, split_units, ForgottenEntry, Haystack, Needle,
};
use crate::write_gate::normalize_fact_text;

/// Most calls in the one batch a forget sends.
pub const MAX_BATCH_CALLS: usize = 15;
/// Most estimated bytes in that batch. The first summary pair ignores it.
pub const MAX_BATCH_BYTES: usize = 32_000;
/// Estimated bytes of one call.
const BYTES_PER_CALL: usize = 620;
/// Estimated bytes per search tag of a rewritten row.
const BYTES_PER_SEARCH_TAG: usize = 68;
/// Estimated bytes of the embedding and its buckets.
const BYTES_PER_EMBEDDING: usize = 6_060;
/// Minimum cosine for a fact to be listed as similar.
pub const SIMILAR_MIN_COSINE: f64 = 0.63;
/// Most similar facts listed.
pub const MAX_SIMILAR: usize = 3;

/// `metadata` keys that hold ids, not memory content.
const UNCHECKED_METADATA: [&str; 4] = [
    "subtype",
    "session_id",
    "source_message_ids",
    "import_source",
];

const CHAIN_NOTE: &str = "An encrypted copy stays on the public blockchain, and some of its words may still be recoverable.";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/// One active row of the vault, decrypted.
#[derive(Clone, Deserialize)]
pub struct SweepRow {
    pub id: String,
    pub blob: String,
    /// Cosine similarity to the target's embedding, when both are known.
    #[serde(default)]
    pub cosine: Option<f64>,
}

/// What a row is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RowKind {
    Digest,
    Summary,
    Fact,
}

/// A summary with the forgotten parts removed.
#[derive(Clone, Serialize)]
pub struct CleanedSummary {
    /// The edited JSON. Every value that was not edited is byte for byte the
    /// same. The client sets `id` and `superseded_by`.
    pub blob: String,
    /// Sentence units, list items and entities removed.
    pub dropped: usize,
}

/// A summary to replace: tombstone `id` and store `blob` in the same batch.
#[derive(Clone, Serialize)]
pub struct SummaryRewrite {
    pub id: String,
    pub blob: String,
    pub dropped: usize,
}

/// A row the forget did not change, shown to the agent.
#[derive(Clone, Serialize)]
pub struct RemainingRow {
    pub id: String,
    /// Empty for a digest.
    pub text: String,
    pub kind: RowKind,
    pub pinned: bool,
}

/// What one forget does. `tombstone` and `rewrite` fit in one batch.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SweepPlan {
    /// Target, digest, copies and old notes, emptied summaries.
    pub tombstone: Vec<String>,
    /// Summaries to clean, newest first.
    pub rewrite: Vec<SummaryRewrite>,
    /// Rows that still hold the content, including any that did not fit.
    pub remaining: Vec<RemainingRow>,
    /// Facts close in meaning that no word rule caught.
    pub similar: Vec<RemainingRow>,
}

macro_rules! redacted_debug {
    ($($ty:ident { $($field:ident),* })*) => {$(
        impl fmt::Debug for $ty {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.debug_struct(stringify!($ty))
                    $(.field(stringify!($field), &self.$field))*
                    .finish_non_exhaustive()
            }
        }
    )*};
}

redacted_debug! {
    SweepRow { id, cosine }
    CleanedSummary { dropped }
    SummaryRewrite { id, dropped }
    RemainingRow { id, kind, pinned }
}

// ---------------------------------------------------------------------------
// Reading a blob
// ---------------------------------------------------------------------------

/// A JSON object whose values stay as the text they were written in, so that
/// editing one key leaves large numbers and unknown keys exactly as they were.
type Object = BTreeMap<String, Box<RawValue>>;

fn object(json: &str) -> Option<Object> {
    serde_json::from_str(json).ok()
}

fn field<T: serde::de::DeserializeOwned>(obj: &Object, key: &str) -> Option<T> {
    serde_json::from_str(obj.get(key)?.get()).ok()
}

fn string(obj: &Object, key: &str) -> Option<String> {
    field(obj, key)
}

fn metadata(obj: &Object) -> Option<Object> {
    object(obj.get("metadata")?.get())
}

fn raw<T: Serialize>(value: &T) -> Option<Box<RawValue>> {
    serde_json::value::to_raw_value(value).ok()
}

/// The keys that hold the text and the entities: v1, or the v0 short keys.
fn text_key(obj: &Object) -> &'static str {
    if !obj.contains_key("text") && obj.contains_key("t") {
        "t"
    } else {
        "text"
    }
}

fn entities_key(obj: &Object) -> &'static str {
    if !obj.contains_key("entities") && obj.contains_key("e") {
        "e"
    } else {
        "entities"
    }
}

fn entity_name(entity: &Object) -> Option<String> {
    string(entity, "name").or_else(|| string(entity, "n"))
}

/// A row as the checks see it.
struct Row {
    kind: RowKind,
    pinned: bool,
    /// The fact text. A blob that is not a JSON object is all text.
    text: String,
    /// Every string that can hold memory content, `text` first.
    checked: Vec<String>,
    created_at: i64,
}

fn read_row(blob: &str) -> Row {
    let Some(obj) = object(blob) else {
        return Row {
            kind: RowKind::Fact,
            pinned: false,
            text: blob.to_string(),
            checked: vec![blob.to_string()],
            created_at: i64::MIN,
        };
    };
    let meta = metadata(&obj).unwrap_or_default();
    let is = |obj: &Object, key: &str, value: &str| string(obj, key).as_deref() == Some(value);

    let derived = is(&obj, "source", "derived") || is(&obj, "source", "assistant");
    let kind = if is(&obj, "c", "dig") {
        RowKind::Digest
    } else if is(&meta, "subtype", "session_crystal") || (is(&obj, "type", "summary") && derived) {
        RowKind::Summary
    } else {
        RowKind::Fact
    };

    let text = string(&obj, text_key(&obj)).unwrap_or_default();
    let mut checked = vec![text.clone()];
    checked.extend(string(&obj, "reasoning"));
    for entity in field::<Vec<Box<RawValue>>>(&obj, entities_key(&obj)).unwrap_or_default() {
        checked.extend(object(entity.get()).as_ref().and_then(entity_name));
    }
    for (key, value) in &meta {
        if UNCHECKED_METADATA.contains(&key.as_str()) {
            continue;
        }
        match serde_json::from_str::<Value>(value.get()) {
            Ok(Value::String(s)) => checked.push(s),
            Ok(Value::Array(items)) => checked.extend(items.into_iter().filter_map(|i| match i {
                Value::String(s) => Some(s),
                _ => None,
            })),
            _ => {}
        }
    }

    let created_at = string(&obj, "created_at")
        .or_else(|| string(&obj, "ea"))
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok())
        .map_or(i64::MIN, |t| t.timestamp_millis());

    Row {
        kind,
        pinned: is(&obj, "pin_status", "pinned") || is(&obj, "st", "p"),
        text,
        checked,
        created_at,
    }
}

fn hits_any(text: &str, needles: &[Needle<'_>]) -> bool {
    let hay = Haystack::new(text);
    needles.iter().any(|n| hay.hits(n))
}

/// A summary is checked one sentence unit at a time, so that cleaning always
/// removes what was found. Anything else is checked string by string.
fn row_has_hit(row: &Row, needles: &[Needle<'_>]) -> bool {
    row.checked.iter().any(|s| {
        if row.kind == RowKind::Summary {
            split_units(s).iter().any(|u| hits_any(u, needles))
        } else {
            hits_any(s, needles)
        }
    })
}

/// Digest, summary or fact.
pub fn row_kind(blob: &str) -> RowKind {
    read_row(blob).kind
}

/// True when any checked string of the row hits a forgotten entry. A digest
/// compile leaves these rows out.
pub fn row_hits(blob: &str, entries: &[ForgottenEntry]) -> bool {
    row_has_hit(&read_row(blob), &guard::needles(entries))
}

// ---------------------------------------------------------------------------
// Cleaning a summary
// ---------------------------------------------------------------------------

struct Cleaner<'a> {
    needles: Vec<Needle<'a>>,
    /// The summary hits somewhere, so bare tags of a forgotten fact go too.
    hit: bool,
    dropped: usize,
}

impl Cleaner<'_> {
    fn drops(&self, unit: &str) -> bool {
        is_forget_request(unit) || hits_any(unit, &self.needles)
    }

    /// A list item or entity name: it hits, or the summary hits and all its
    /// content words are in one forgotten fact.
    fn drops_item(&self, item: &str) -> bool {
        if split_units(item).iter().any(|u| self.drops(u)) {
            return true;
        }
        let words = guard::guard_tokens(item);
        self.hit && !words.is_empty() && self.needles.iter().any(|n| words.is_subset(&n.tokens))
    }

    /// `value` without its hit units, or `None` when no unit hits. Each kept
    /// unit keeps the separator that stood before it, except a dash that
    /// joined it to a dropped unit.
    fn text(&mut self, value: &str) -> Option<String> {
        let mut out = String::new();
        let mut removed = 0;
        let mut previous_end = 0;
        let mut dropped_previous = false;
        let mut line_break = None;
        for (from, to) in guard::unit_spans(value) {
            let unit = &value[from..to];
            let drop = self.drops(unit);
            let before = &value[previous_end..from];
            if before.contains('\n') {
                line_break = Some(before);
            }
            if drop {
                removed += 1;
            } else {
                if !out.is_empty() {
                    // Lines stay apart. A dash joins two units and goes
                    // with a dropped one.
                    match line_break {
                        Some(separator) => out.push_str(separator),
                        None if dropped_previous && before.contains('\u{2014}') => out.push(' '),
                        None => out.push_str(before),
                    }
                }
                out.push_str(unit);
                line_break = None;
            }
            previous_end = to;
            dropped_previous = drop;
        }
        self.dropped += removed;
        (removed > 0).then_some(out)
    }

    /// Edit the string at `key`, removing the key when nothing is left.
    fn string_key(&mut self, obj: &mut Object, key: &str) -> bool {
        let Some(new) = string(obj, key).and_then(|v| self.text(&v)) else {
            return false;
        };
        match raw(&new) {
            Some(value) if !new.is_empty() => obj.insert(key.to_string(), value),
            _ => obj.remove(key),
        };
        true
    }

    /// Remove the items of the list at `key` for which `hit` is true.
    fn list_key(
        &mut self,
        obj: &mut Object,
        key: &str,
        hit: impl Fn(&Self, &RawValue) -> bool,
    ) -> bool {
        let Some(mut items) = field::<Vec<Box<RawValue>>>(obj, key) else {
            return false;
        };
        let before = items.len();
        items.retain(|item| !hit(self, item));
        let removed = before - items.len();
        if removed == 0 {
            return false;
        }
        self.dropped += removed;
        match raw(&items) {
            Some(value) if !items.is_empty() => obj.insert(key.to_string(), value),
            _ => obj.remove(key),
        };
        true
    }
}

/// A summary without the sentences, list items and entities that hit a
/// forgotten entry or ask to forget something. In a summary with a hit, list
/// items and entity names made only of a forgotten fact's words go too. Keys
/// left empty are removed.
///
/// `None` when no text is left: the summary is only removed, and no other
/// field takes the text's place. Also `None` for a blob that is not a JSON
/// object and hits. When nothing is removed, `blob` is returned unchanged.
pub fn clean_summary(blob: &str, entries: &[ForgottenEntry]) -> Option<CleanedSummary> {
    let needles = guard::needles(entries);
    let mut cleaner = Cleaner {
        hit: row_has_hit(&read_row(blob), &needles),
        needles,
        dropped: 0,
    };
    let unchanged = || CleanedSummary {
        blob: blob.to_string(),
        dropped: 0,
    };
    let Some(mut obj) = object(blob) else {
        return (!split_units(blob).iter().any(|u| cleaner.drops(u))).then(unchanged);
    };

    let text = text_key(&obj);
    let mut changed = cleaner.string_key(&mut obj, text);
    if string(&obj, text).map_or(true, |t| t.trim().is_empty()) {
        return None;
    }
    changed |= cleaner.string_key(&mut obj, "reasoning");
    let entities = entities_key(&obj);
    changed |= cleaner.list_key(&mut obj, entities, |c, item| {
        object(item.get())
            .as_ref()
            .and_then(entity_name)
            .is_some_and(|name| c.drops_item(&name))
    });

    if let Some(mut meta) = metadata(&obj) {
        let keys: Vec<String> = meta.keys().cloned().collect();
        let mut meta_changed = false;
        for key in keys {
            if UNCHECKED_METADATA.contains(&key.as_str()) {
                continue;
            }
            meta_changed |= cleaner.string_key(&mut meta, &key);
            meta_changed |= cleaner.list_key(&mut meta, &key, |c, item| {
                serde_json::from_str::<String>(item.get()).is_ok_and(|s| c.drops_item(&s))
            });
        }
        if meta_changed {
            changed = true;
            match raw(&meta) {
                Some(value) if !meta.is_empty() => obj.insert("metadata".to_string(), value),
                _ => obj.remove("metadata"),
            };
        }
    }

    if !changed {
        return Some(unchanged());
    }
    Some(CleanedSummary {
        blob: serde_json::to_string(&obj).ok()?,
        dropped: cleaner.dropped,
    })
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/// Calls and estimated bytes used in the batch.
#[derive(Default)]
struct Batch {
    calls: usize,
    bytes: usize,
    pairs: usize,
}

impl Batch {
    fn tombstone(&mut self) -> bool {
        let fits = self.calls < MAX_BATCH_CALLS && self.bytes + BYTES_PER_CALL <= MAX_BATCH_BYTES;
        if fits {
            self.calls += 1;
            self.bytes += BYTES_PER_CALL;
        }
        fits
    }

    /// The old row out and the cleaned row in. The first pair ignores the byte
    /// limit, or a long summary could never be cleaned.
    fn pair(&mut self, cleaned: &CleanedSummary) -> bool {
        let row = read_row(&cleaned.blob);
        let tags = crate::blind::generate_blind_indices(&row.text).len()
            + object(&cleaned.blob)
                .and_then(|o| field::<Vec<Value>>(&o, entities_key(&o)))
                .map_or(0, |e| e.len());
        let bytes = 2 * BYTES_PER_CALL
            + cleaned.blob.len()
            + tags * BYTES_PER_SEARCH_TAG
            + BYTES_PER_EMBEDDING;
        let fits = self.calls + 2 <= MAX_BATCH_CALLS
            && (self.pairs == 0 || self.bytes + bytes <= MAX_BATCH_BYTES);
        if fits {
            self.calls += 2;
            self.bytes += bytes;
            self.pairs += 1;
        }
        fits
    }
}

fn remaining(id: &str, row: &Row) -> RemainingRow {
    RemainingRow {
        id: id.to_string(),
        text: if row.kind == RowKind::Digest {
            String::new()
        } else {
            row.text.clone()
        },
        kind: row.kind,
        pinned: row.pinned,
    }
}

/// Plan one forget of `target` over every active row of the vault.
///
/// `target_active` is false when an earlier forget already tombstoned the
/// target. Order in the batch: target, digest, copies and old notes, then
/// summaries, newest first. What does not fit goes to `remaining`, and a
/// second forget of the same id continues. A pinned row is never changed.
pub fn plan_forget_sweep(
    target: &ForgottenEntry,
    target_active: bool,
    rows: &[SweepRow],
) -> SweepPlan {
    let needles = guard::needles(std::slice::from_ref(target));
    let needle = &needles[0];
    let norm = normalize_fact_text(&target.text);

    let mut plan = SweepPlan::default();
    let mut batch = Batch::default();
    if target_active && batch.tombstone() {
        plan.tombstone.push(target.id.clone());
    }

    let mut digests = Vec::new();
    let mut removals = Vec::new();
    let mut summaries = Vec::new();
    let mut similar: Vec<(f64, RemainingRow)> = Vec::new();
    let mut seen = BTreeSet::from([target.id.as_str()]);

    for input in rows {
        if !seen.insert(&input.id) {
            continue;
        }
        let row = read_row(&input.blob);
        match row.kind {
            RowKind::Digest => digests.push((input, row)),
            RowKind::Summary => {
                if row_has_hit(&row, &needles) {
                    if row.pinned {
                        plan.remaining.push(remaining(&input.id, &row));
                    } else {
                        summaries.push((input, row));
                    }
                }
            }
            RowKind::Fact => {
                let hit = row_has_hit(&row, &needles);
                let same = !norm.is_empty() && normalize_fact_text(&row.text) == norm;
                let cosine = input.cosine.filter(|c| c.is_finite());
                if hit && row.pinned {
                    plan.remaining.push(remaining(&input.id, &row));
                    continue;
                }
                // `same` implies `hit`, so neither removes a pinned row.
                if same || (hit && is_forget_request(&row.text)) {
                    removals.push((input, row));
                    continue;
                }
                let paraphrase = cosine.is_some_and(|c| {
                    let (tokens, anchors) = guard::guard_tokens_with_anchors(&row.text);
                    guard::is_paraphrase((&needle.tokens, &needle.anchors), (&tokens, &anchors), c)
                });
                if hit || paraphrase {
                    plan.remaining.push(remaining(&input.id, &row));
                } else if let Some(c) = cosine.filter(|c| *c >= SIMILAR_MIN_COSINE) {
                    similar.push((c, remaining(&input.id, &row)));
                }
            }
        }
    }

    for (input, row) in digests.into_iter().chain(removals) {
        if batch.tombstone() {
            plan.tombstone.push(input.id.clone());
        } else {
            plan.remaining.push(remaining(&input.id, &row));
        }
    }

    summaries.sort_by_key(|(_, row)| std::cmp::Reverse(row.created_at));
    for (input, row) in summaries {
        let fitted = match clean_summary(&input.blob, std::slice::from_ref(target)) {
            None => {
                let fits = batch.tombstone();
                if fits {
                    plan.tombstone.push(input.id.clone());
                }
                fits
            }
            Some(cleaned) => {
                let fits = batch.pair(&cleaned);
                if fits {
                    plan.rewrite.push(SummaryRewrite {
                        id: input.id.clone(),
                        blob: cleaned.blob,
                        dropped: cleaned.dropped,
                    });
                }
                fits
            }
        };
        if !fitted {
            plan.remaining.push(remaining(&input.id, &row));
        }
    }

    similar.sort_by(|a, b| b.0.total_cmp(&a.0));
    plan.similar = similar.into_iter().take(MAX_SIMILAR).map(|s| s.1).collect();
    plan
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/// What the agent tells the user. `reason` is the result's `reason`, `None`
/// when the forget is complete. An unknown reason never reads as complete.
pub fn forget_user_note(deleted: bool, reason: Option<&str>) -> String {
    let message = match (reason, deleted) {
        (Some("write_unknown"), _) => {
            "I could not confirm the removal. Ask me again in a minute."
        }
        (_, false) => "Nothing was removed.",
        (None, true) => "Removed from your memories.",
        (Some("quota" | "write_failed" | "remaining"), true) => {
            "Removed, but some other memories still mention it."
        }
        (Some("ledger"), true) => "Removed, but it could come back from a later conversation.",
        (Some(_), true) => "Removed, but some memories could not be checked.",
    };
    if deleted {
        format!("{message} {CHAIN_NOTE}")
    } else {
        message.to_string()
    }
}

/// What the agent does next.
pub fn forget_next_step(has_remaining: bool, has_similar: bool, is_summary: bool) -> String {
    let mut out = String::from(
        "Tell the user `user_note`. Do not save a note about this request, and do not repeat what was removed.",
    );
    if has_remaining {
        out.push_str(" Forget the same id again; it may remove more. Then read what is still in `remaining`. If one says the same thing, forget it. If it also holds other things, save it again without that part, with replaces. Ask the user if you are not sure.");
    }
    if has_similar {
        out.push_str(" Read `similar`. If one says the same thing in other words, forget it.");
    }
    if is_summary {
        out.push_str(" Only this summary was removed. Facts from that session are still stored.");
    }
    out
}

// ---------------------------------------------------------------------------
// JSON wrappers for the PyO3 / WASM bindings
// ---------------------------------------------------------------------------

/// `target_json` is one ledger entry, `rows_json` an array of
/// `{ id, blob, cosine? }`. Returns the [`SweepPlan`].
pub fn plan_forget_sweep_json(
    target_json: &str,
    target_active: bool,
    rows_json: &str,
) -> Result<String, String> {
    let target: ForgottenEntry = guard::parse_private("target", target_json)?;
    let rows: Vec<SweepRow> = guard::parse_private("rows", rows_json)?;
    let plan = plan_forget_sweep(&target, target_active, &rows);
    serde_json::to_string(&plan).map_err(|e| e.to_string())
}

/// `"digest"`, `"summary"` or `"fact"`.
pub fn row_kind_name(blob: &str) -> &'static str {
    match row_kind(blob) {
        RowKind::Digest => "digest",
        RowKind::Summary => "summary",
        RowKind::Fact => "fact",
    }
}

/// JSON wrapper of [`row_hits`].
pub fn row_hits_json(blob: &str, entries_json: &str) -> Result<bool, String> {
    let entries: Vec<ForgottenEntry> = guard::parse_private("entries", entries_json)?;
    Ok(row_hits(blob, &entries))
}

/// JSON wrapper of [`clean_summary`]: `"null"` or `{ blob, dropped }`.
pub fn clean_summary_json(blob: &str, entries_json: &str) -> Result<String, String> {
    let entries: Vec<ForgottenEntry> = guard::parse_private("entries", entries_json)?;
    serde_json::to_string(&clean_summary(blob, &entries)).map_err(|e| e.to_string())
}
