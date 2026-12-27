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
//!
//! ## Rules for a client
//!
//! The types enforce none of these.
//!
//! 1. Give payload ids only, for the target and the rows.
//! 2. A forget is complete only when `remaining` and `unreadable` are empty,
//!    `weak_target` is false and the client itself read every row. Call
//!    [`forget_user_note`] with no reason only then.
//! 3. Core does not check whether the TARGET is pinned: ask the user first.
//! 4. Do not call [`plan_forget_sweep`] with a summary as target; check
//!    [`row_kind`] first.
//! 5. Never pass ciphertext or a failed decryption as `blob`: count it as a
//!    row that was not read.
//! 6. An error from any of these functions stops the forget, or gives
//!    `complete: false`.
//! 7. The first summary pair ignores the byte limit. If the relay refuses that
//!    batch, send the target tombstone alone.
//! 8. Repeat a forget of the same id until nothing more is removed.
//! 9. Show the agent `dropped`, for `rewrite` and for `emptied`.
//! 10. Call [`rows_hits`] with at most 200 rows at a time.
//! 11. `remaining` can name a summary that is also in `rewrite`. List it once:
//!     under its new id, or with its old text when the rewrite was not written.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;

use crate::forget_guard::{
    self as guard, split_units, ForgottenEntry, Haystack, Needle, Needles,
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
/// Minimum cosine for a summary whose text has one telling word of the fact.
pub const TELLING_WORD_MIN_COSINE: f64 = 0.55;
/// Most summaries listed in `remaining` that may only speak of the fact.
pub const MAX_MAY_MENTION: usize = 3;

/// Keys that hold ids, at any depth.
const ID_KEYS: [&str; 5] = [
    "id",
    "session_id",
    "source_message_ids",
    "superseded_by",
    "supersedes",
];
/// Keys that name the writer, at the top level or in the metadata.
const WRITER_KEYS: [&str; 2] = ["agent_name", "import_source"];
/// Top-level keys whose value is a fixed code, a date or a model id.
const CODE_KEYS: [&str; 12] = [
    "type",
    "source",
    "scope",
    "volatility",
    "created_at",
    "expires_at",
    "schema_version",
    "embedding_model_id",
    "pin_status",
    "st",
    "c",
    "ea",
];
/// Deeper than any client writes; more is reported as unreadable.
const MAX_DEPTH: usize = 32;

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
    /// The sentence units, list items and entity names removed, so that the
    /// agent can save a wrongly removed one again. Memory content: never log.
    pub dropped: Vec<String>,
    /// Nothing was left of `text`, so a sentence of the metadata took its
    /// place. The title was the forgotten fact: the rest can be about it too.
    #[serde(skip)]
    lost_title: bool,
}

/// A summary to replace: tombstone `id` and store `blob` in the same batch.
#[derive(Clone, Serialize)]
pub struct SummaryRewrite {
    pub id: String,
    pub blob: String,
    pub dropped: Vec<String>,
}

/// A summary that is removed whole, with what it held, so that the agent can
/// save a part that is still true. The id is also in `tombstone`.
#[derive(Clone, Serialize)]
pub struct EmptiedSummary {
    pub id: String,
    /// Sentence units of `text` and `reasoning`, entity names, and metadata
    /// strings and list items. Memory content: never log.
    pub dropped: Vec<String>,
}

/// A row that holds the content, or may hold it, shown to the agent.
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
    /// Target, digest, exact copies, emptied summaries.
    pub tombstone: Vec<String>,
    /// Summaries to clean, newest first.
    pub rewrite: Vec<SummaryRewrite>,
    /// The summaries in `tombstone` that are removed whole, newest first.
    pub emptied: Vec<EmptiedSummary>,
    /// Rows that still hold the content, including any that did not fit; every
    /// cleaned summary whose title was the content; and up to
    /// [`MAX_MAY_MENTION`] summaries that may speak of it in other words.
    /// A summary here can also be in `rewrite`: `text` is then the cleaned text,
    /// and a second forget lists the summary under its new id.
    pub remaining: Vec<RemainingRow>,
    /// Facts close in meaning that no word rule caught.
    pub similar: Vec<RemainingRow>,
    /// Rows with a part that could not be read and so was not checked.
    pub unreadable: Vec<String>,
    /// The target has no content word: only equal text could be found.
    pub weak_target: bool,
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
    CleanedSummary {}
    SummaryRewrite { id }
    EmptiedSummary { id }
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
    /// The writer's names, which are in `checked` too.
    writer: Vec<String>,
    /// No text, or a string that could not be decoded.
    unreadable: bool,
    created_at: i64,
}

/// Where an object sits in a row.
#[derive(Clone, Copy, PartialEq)]
enum Level {
    Top,
    Metadata,
    Entity,
    Deeper,
}

impl Level {
    fn holds_content(self, key: &str) -> bool {
        !ID_KEYS.contains(&key)
            && match self {
                Level::Top => !CODE_KEYS.contains(&key),
                Level::Metadata => key != "subtype",
                Level::Entity => !matches!(key, "type" | "tp"),
                Level::Deeper => true,
            }
    }
}

/// Add every string under `obj` to `out`. False when something could not be
/// read. A loop, not recursion, so that deep nesting cannot overflow.
fn strings_of(obj: &Object, out: &mut Vec<String>) -> bool {
    let mut readable = true;
    let mut queue: Vec<(Box<RawValue>, Level, usize)> = Vec::new();
    let push_object = |queue: &mut Vec<_>, obj: Object, level: Level, depth: usize| {
        for (key, value) in obj {
            if !level.holds_content(&key) {
                continue;
            }
            let below = match (level, key.as_str()) {
                (Level::Top, "metadata") => Level::Metadata,
                (Level::Top, "entities" | "e") => Level::Entity,
                _ => Level::Deeper,
            };
            queue.push((value, below, depth + 1));
        }
    };
    push_object(&mut queue, obj.clone(), Level::Top, 0);
    let mut next = 0;
    while next < queue.len() {
        let (value, level, depth) = (queue[next].0.clone(), queue[next].1, queue[next].2);
        next += 1;
        let json = value.get().trim_start();
        match json.as_bytes().first() {
            Some(b'"') => match serde_json::from_str::<String>(json) {
                Ok(s) => out.push(s),
                Err(_) => readable = false,
            },
            Some(b'{' | b'[') if depth > MAX_DEPTH => readable = false,
            Some(b'{') => match object(json) {
                Some(obj) => push_object(&mut queue, obj, level, depth),
                None => readable = false,
            },
            Some(b'[') => match serde_json::from_str::<Vec<Box<RawValue>>>(json) {
                Ok(items) => queue.extend(items.into_iter().map(|i| (i, level, depth + 1))),
                Err(_) => readable = false,
            },
            _ => {}
        }
    }
    readable
}

fn read_row(blob: &str) -> Row {
    let Some(obj) = object(blob) else {
        return Row {
            kind: RowKind::Fact,
            pinned: false,
            text: blob.to_string(),
            checked: vec![blob.to_string()],
            writer: Vec::new(),
            unreadable: true,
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

    // Blank text says nothing about what the row is about: it cannot be judged.
    let text = string(&obj, text_key(&obj)).filter(|t| !t.trim().is_empty());
    let mut checked: Vec<String> = text.iter().cloned().collect();
    let readable = strings_of(&obj, &mut checked);

    let created_at = string(&obj, "created_at")
        .or_else(|| string(&obj, "ea"))
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok())
        .map_or(i64::MIN, |t| t.timestamp_millis());

    Row {
        kind,
        pinned: is(&obj, "pin_status", "pinned") || is(&obj, "st", "p"),
        unreadable: !readable || text.is_none(),
        text: text.unwrap_or_default(),
        checked,
        writer: [&obj, &meta]
            .into_iter()
            .flat_map(|o| WRITER_KEYS.iter().filter_map(|k| string(o, k)))
            .collect(),
        created_at,
    }
}

/// True when a sentence unit goes from a summary: it hits, or it is a sentence
/// of a forgotten text.
fn unit_hits(unit: &str, needles: &Needles<'_>) -> bool {
    needles.hit(&Haystack::new(unit)) || needles.is_sentence(unit)
}

/// A string of the row hits as a whole, or one of its sentences does in a
/// summary, or one of its sentences is a sentence of a forgotten text.
fn row_has_hit(row: &Row, needles: &Needles<'_>) -> bool {
    row.checked.iter().any(|s| {
        needles.hit(&Haystack::new(s))
            || split_units(s).iter().any(|u| {
                needles.is_sentence(u)
                    || (row.kind == RowKind::Summary && needles.hit(&Haystack::new(u)))
            })
    })
}

/// A string of the row is kept from a hit only by a relation word.
fn row_vetoed(row: &Row, needles: &Needles<'_>) -> bool {
    row.checked
        .iter()
        .any(|s| needles.vetoed(&Haystack::new(s)))
}

/// Digest, summary or fact.
pub fn row_kind(blob: &str) -> RowKind {
    read_row(blob).kind
}

/// True when any checked string of the row hits a forgotten entry. A digest
/// compile leaves these rows out. For many rows use [`rows_hits`].
pub fn row_hits(blob: &str, entries: &[ForgottenEntry]) -> bool {
    row_has_hit(&read_row(blob), &guard::needles(entries))
}

/// The ids of the rows that hit, in row order. The entries are prepared once.
pub fn rows_hits(rows: &[SweepRow], entries: &[ForgottenEntry]) -> Vec<String> {
    let needles = guard::needles(entries);
    rows.iter()
        .filter(|r| row_has_hit(&read_row(&r.blob), &needles))
        .map(|r| r.id.clone())
        .collect()
}

// ---------------------------------------------------------------------------
// Cleaning a summary
// ---------------------------------------------------------------------------

struct Cleaner<'a> {
    needles: Needles<'a>,
    /// The summary hits somewhere, so bare tags of a forgotten fact go too.
    hit: bool,
    /// Take everything: lists what an emptied summary held.
    all: bool,
    dropped: Vec<String>,
    /// What `dropped` holds, to add each entry once.
    seen: HashSet<String>,
    /// The entries for the write check: a sentence it would refuse as a note
    /// goes too.
    refused: &'a [ForgottenEntry],
}

impl Cleaner<'_> {
    fn drops(&self, unit: &str) -> bool {
        self.all
            || unit_hits(unit, &self.needles)
            // Else the check refuses the cleaned summary as a whole.
            || guard::check_forgotten_write(unit, None, self.refused).is_some()
    }

    fn record(&mut self, removed: &str) {
        if self.seen.insert(removed.to_string()) {
            self.dropped.push(removed.to_string());
        }
    }

    /// A list item, entity name or role: it or one of its sentences hits, or
    /// the summary hits and all its content words are in one forgotten fact.
    fn drops_item(&self, item: &str) -> bool {
        if self.drops(item) || split_units(item).iter().any(|u| self.drops(u)) {
            return true;
        }
        let words = guard::guard_tokens(item);
        self.hit && self.needles.list.iter().any(|n| n.holds_all(&words))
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
                self.record(unit);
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
        (removed > 0).then_some(out)
    }

    /// Clean every part of a summary that is cleaned. True when something went.
    fn clean(&mut self, obj: &mut Object) -> bool {
        let text = text_key(obj);
        let mut changed = self.string_key(obj, text);
        changed |= self.string_key(obj, "reasoning");
        let entities = entities_key(obj);
        changed |= self.list_key(obj, entities, |item| {
            object(item.get()).as_ref().and_then(entity_name)
        });
        changed |= self.entity_roles(obj, entities);

        if let Some(mut meta) = metadata(obj) {
            let keys: Vec<String> = meta.keys().cloned().collect();
            let mut meta_changed = false;
            for key in keys {
                // The names of the writer stay.
                if WRITER_KEYS.contains(&key.as_str()) || !Level::Metadata.holds_content(&key) {
                    continue;
                }
                meta_changed |= self.string_key(&mut meta, &key);
                meta_changed |= self.list_key(&mut meta, &key, |item| {
                    serde_json::from_str(item.get()).ok()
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
        changed
    }

    /// Remove a forgotten role from each entity. The entity stays.
    fn entity_roles(&mut self, obj: &mut Object, key: &str) -> bool {
        let Some(mut items) = field::<Vec<Box<RawValue>>>(obj, key) else {
            return false;
        };
        let mut changed = false;
        for item in &mut items {
            let Some(mut entity) = object(item.get()) else {
                continue;
            };
            let mut edited = false;
            for role in ["role", "r"] {
                if let Some(value) = string(&entity, role).filter(|v| self.drops_item(v)) {
                    self.record(&value);
                    entity.remove(role);
                    edited = true;
                }
            }
            if edited {
                if let Some(value) = raw(&entity) {
                    *item = value;
                    changed = true;
                }
            }
        }
        if changed {
            if let Some(value) = raw(&items) {
                obj.insert(key.to_string(), value);
            }
        }
        changed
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

    /// Remove the items of the list at `key` whose label is forgotten.
    fn list_key(
        &mut self,
        obj: &mut Object,
        key: &str,
        label: impl Fn(&RawValue) -> Option<String>,
    ) -> bool {
        let Some(mut items) = field::<Vec<Box<RawValue>>>(obj, key) else {
            return false;
        };
        let before = items.len();
        items.retain(|item| match label(item) {
            Some(label) if self.drops_item(&label) => {
                self.record(&label);
                false
            }
            _ => true,
        });
        if items.len() == before {
            return false;
        }
        match raw(&items) {
            Some(value) if !items.is_empty() => obj.insert(key.to_string(), value),
            _ => obj.remove(key),
        };
        true
    }
}

/// The first sentence with a content word in `metadata.session_summary`.
fn first_sentence(obj: &Object) -> Option<String> {
    let summary = string(&metadata(obj)?, "session_summary")?;
    split_units(&summary)
        .into_iter()
        .find(|u| !guard::guard_tokens(u).is_empty())
        .map(str::to_string)
}

/// True when an earlier forget took the title of this summary: it replaced a
/// row, and its text is what [`clean_summary`] puts in the place of a title.
fn lost_its_title(blob: &str) -> bool {
    object(blob).is_some_and(|obj| {
        string(&obj, "superseded_by").is_some_and(|old| !old.is_empty())
            && first_sentence(&obj).is_some_and(|s| string(&obj, text_key(&obj)) == Some(s))
    })
}

/// A summary without the sentences, list items and entities that hit a
/// forgotten entry. In a summary with a hit, list
/// items and entity names made only of a forgotten fact's words go too. Keys
/// left empty are removed.
///
/// The writer's names (`agent_name`, `import_source`) are never changed.
/// A summary whose `text` is missing, blank or not a string is returned
/// unchanged.
///
/// When no text is left, the first sentence left in `metadata.session_summary`
/// becomes the text: an imported summary keeps its title in `text`. `None` when
/// there is none: the summary is only removed. Also `None` for a blob that is
/// not a JSON object and hits. When nothing is removed, `blob` is returned unchanged.
///
/// The result can still hit as a whole, or in a place that is not cleaned:
/// check it with [`row_hits`] before storing it.
pub fn clean_summary(blob: &str, entries: &[ForgottenEntry]) -> Option<CleanedSummary> {
    let needles = guard::needles(entries);
    let mut cleaner = Cleaner {
        hit: row_has_hit(&read_row(blob), &needles),
        all: false,
        needles,
        dropped: Vec::new(),
        seen: HashSet::new(),
        refused: entries,
    };
    let unchanged = || CleanedSummary {
        blob: blob.to_string(),
        dropped: Vec::new(),
        lost_title: false,
    };
    let Some(mut obj) = object(blob) else {
        return (!split_units(blob).iter().any(|u| cleaner.drops(u))).then(unchanged);
    };

    let text = text_key(&obj);
    // Nobody could read it all, so it is not removed either.
    if read_row(blob).unreadable {
        return Some(unchanged());
    }
    let changed = cleaner.clean(&mut obj);
    let lost_title = string(&obj, text).map_or(true, |t| t.trim().is_empty());
    if lost_title {
        // An imported summary has its title as `text` and its sentences in
        // the metadata: a hit on the title alone does not remove them.
        obj.insert(text.to_string(), raw(&first_sentence(&obj)?)?);
    }

    if !changed {
        return Some(unchanged());
    }
    Some(CleanedSummary {
        blob: serde_json::to_string(&obj).ok()?,
        dropped: cleaner.dropped,
        lost_title,
    })
}

/// Everything [`clean_summary`] handles in a summary, for one that goes whole.
fn contents(blob: &str) -> Vec<String> {
    let mut cleaner = Cleaner {
        needles: guard::needles(&[]),
        hit: false,
        all: true,
        dropped: Vec::new(),
        seen: HashSet::new(),
        refused: &[],
    };
    if let Some(mut obj) = object(blob) {
        cleaner.clean(&mut obj);
    }
    cleaner.dropped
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
        let tags = crate::blind::stem_tag_count(&row.text)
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

/// A summary that no word rule caught, or the cleaned text of one.
struct MayMention {
    listed: RemainingRow,
    cleaned: bool,
    cosine: Option<f64>,
    created_at: i64,
    /// Listed without its words: the vector says that the text is close to the
    /// fact, or an earlier forget took the title.
    close: bool,
    /// Telling words of the fact that the vector cannot judge.
    words: Vec<usize>,
}

impl MayMention {
    /// `None` when nothing suggests that `row` speaks of the fact. The vector
    /// covers `text` only: it does not judge a word that is only elsewhere.
    /// The writer's name is no mention. `known`: listed whatever they say.
    fn new(
        id: &str,
        row: &Row,
        cosine: Option<f64>,
        telling: &[&String],
        known: bool,
    ) -> Option<Self> {
        let text = Haystack::new(&row.text);
        let mut writer: Vec<&String> = row.writer.iter().collect();
        let others: Vec<Haystack<'_>> = row
            .checked
            .iter()
            .filter(|s| match writer.iter().position(|w| w == s) {
                Some(at) => {
                    writer.swap_remove(at);
                    false
                }
                None => true,
            })
            .map(|s| Haystack::new(s))
            .collect();
        let mut close = known || cosine.is_some_and(|c| c >= SIMILAR_MIN_COSINE);
        let mut words = Vec::new();
        for (index, word) in telling.iter().enumerate() {
            match cosine {
                Some(c) if text.has(word) => close |= c >= TELLING_WORD_MIN_COSINE,
                _ if others.iter().any(|o| o.has(word)) => words.push(index),
                _ => {}
            }
        }
        (close || !words.is_empty()).then(|| MayMention {
            listed: remaining(id, row),
            cleaned: false,
            cosine,
            created_at: row.created_at,
            close,
            words,
        })
    }
}

/// The summaries to list, the most likely first. A word that the vector cannot
/// judge counts only when few summaries have it. A cleaned one held the fact:
/// it is always listed.
fn may_mention(mut found: Vec<MayMention>, summaries: usize) -> Vec<RemainingRow> {
    let mut having: BTreeMap<usize, usize> = BTreeMap::new();
    for word in found.iter().filter(|m| !m.cleaned).flat_map(|m| &m.words) {
        *having.entry(*word).or_default() += 1;
    }
    let few = (summaries / 50).max(3);
    found.retain(|m| m.close || m.cleaned || m.words.iter().any(|w| having[w] <= few));
    let score = |m: &MayMention| m.cosine.unwrap_or(0.0);
    found.sort_by(|a, b| {
        (b.cleaned.cmp(&a.cleaned))
            .then(score(b).total_cmp(&score(a)))
            .then(b.created_at.cmp(&a.created_at))
    });
    found.truncate(MAX_MAY_MENTION);
    found.into_iter().map(|m| m.listed).collect()
}

/// True when `blob` replaced a row that is still in `ids`: that row stands for
/// both until it is gone.
fn replaces_one_of(blob: &str, ids: &HashSet<&str>) -> bool {
    object(blob)
        .and_then(|o| string(&o, "superseded_by"))
        .is_some_and(|old| ids.contains(old.rsplit(':').next().unwrap_or(&old)))
}

/// Plan one forget of `target` over every active row of the vault. An error
/// when the target has no text.
///
/// `target_active` is false when an earlier forget already tombstoned the
/// target; a target that is still in `rows` is removed anyway. A fact is
/// removed only when it is an exact copy: every other hit goes to
/// `remaining`. A summary that may speak of the fact in other words is listed
/// there too, and is never changed for that. So is a cleaned summary whose
/// title was the fact: what is left can be about it in words no rule knows. A
/// repeat (`target_active` false) cannot know which fact a title was: it lists
/// any summary that lost its title, within [`MAX_MAY_MENTION`].
/// Order in the batch: target, digest, copies, then summaries, newest first. What does not fit goes to `remaining`, and a second forget of
/// the same id continues. A pinned fact or summary is never changed; a digest
/// is removed whether pinned or not, since it is compiled again.
pub fn plan_forget_sweep(
    target: &ForgottenEntry,
    target_active: bool,
    rows: &[SweepRow],
) -> Result<SweepPlan, String> {
    if target.text.trim().is_empty() {
        return Err("bad target: no text".to_string());
    }
    let needles = guard::needles(std::slice::from_ref(target));
    let needle = &needles.list[0];
    let parts = guard::unit_needles(&target.id, &target.text);
    let conflicts = conflicting_ids(rows);
    let norm = normalize_fact_text(&target.text);

    // A sentence without a content word cannot be found inside another text.
    let weak = split_units(&target.text)
        .iter()
        .any(|u| guard::guard_tokens(u).is_empty());
    let mut plan = SweepPlan {
        weak_target: needle.tokens.is_empty() || weak || guard::has_unspaced_script(&target.text),
        ..SweepPlan::default()
    };
    let mut batch = Batch::default();
    let still_there = rows.iter().any(|r| r.id == target.id);
    if (target_active || still_there) && batch.tombstone() {
        plan.tombstone.push(target.id.clone());
    }

    let mut digests = Vec::new();
    let mut removals = Vec::new();
    let mut summaries = Vec::new();
    let mut similar: Vec<(f64, RemainingRow)> = Vec::new();
    let telling = needle.telling_words();
    let ids: HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    let mut maybe: Vec<MayMention> = Vec::new();
    let mut summary_count = 0;
    let mut seen = BTreeSet::from([target.id.as_str()]);

    for input in rows {
        if !seen.insert(&input.id) {
            continue;
        }
        let row = read_row(&input.blob);
        // Two contents under one id: neither is known to be the row, so it is
        // not touched. A digest goes only when every content is a digest.
        if conflicts.contains(input.id.as_str()) {
            plan.unreadable.push(input.id.clone());
            continue;
        }
        let same = row.kind == RowKind::Fact
            && !norm.is_empty()
            && normalize_fact_text(&row.text) == norm;
        if row.unreadable && row.kind != RowKind::Digest {
            plan.unreadable.push(input.id.clone());
        }
        let cosine = input.cosine.filter(|c| c.is_finite());
        match row.kind {
            RowKind::Digest => digests.push((input, row)),
            RowKind::Summary => {
                summary_count += 1;
                let hit = row_has_hit(&row, &needles);
                if hit && !row.pinned && !row.unreadable {
                    summaries.push((input, row));
                } else if hit || row_vetoed(&row, &needles) || states_a_part(&row, &parts) {
                    plan.remaining.push(remaining(&input.id, &row));
                } else if !row.unreadable && !replaces_one_of(&input.blob, &ids) {
                    // Not on a first forget: no title was taken for this fact yet.
                    let known = !target_active && !still_there && lost_its_title(&input.blob);
                    maybe.extend(MayMention::new(&input.id, &row, cosine, &telling, known));
                }
            }
            RowKind::Fact => {
                // A copy that also says something else, or holds a string that
                // cannot be read, is shown, not removed.
                if same
                    && !row.pinned
                    && !(row.unreadable && object(&input.blob).is_some())
                    && other_content(&input.blob)
                        .iter()
                        .all(|s| needles.is_sentence(s) || normalize_fact_text(s) == norm)
                {
                    removals.push((input, row));
                    continue;
                }
                let paraphrase = cosine.is_some_and(|c| {
                    let (tokens, anchors) = guard::guard_tokens_with_anchors(&row.text);
                    guard::is_paraphrase((&needle.tokens, &needle.anchors), (&tokens, &anchors), c)
                });
                if same
                    || paraphrase
                    || row_has_hit(&row, &needles)
                    || row_vetoed(&row, &needles)
                    || states_a_part(&row, &parts)
                {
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
                    plan.emptied.push(EmptiedSummary {
                        id: input.id.clone(),
                        dropped: contents(&input.blob),
                    });
                }
                fits
            }
            // What is left can still state the fact: keep the summary as it
            // is and show it.
            Some(cleaned) if cleaned.dropped.is_empty() || still_states(&cleaned, &needles, &parts) => {
                false
            }
            Some(cleaned) => {
                let fits = batch.pair(&cleaned);
                if fits {
                    let left = read_row(&cleaned.blob);
                    if cleaned.lost_title {
                        plan.remaining.push(remaining(&input.id, &left));
                    } else {
                        // The vector is of the text before the cleaning.
                        maybe.extend(
                            MayMention::new(&input.id, &left, None, &telling, false)
                                .map(|m| MayMention { cleaned: true, ..m }),
                        );
                    }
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

    plan.remaining.extend(may_mention(maybe, summary_count));
    similar.sort_by(|a, b| b.0.total_cmp(&a.0));
    plan.similar = similar.into_iter().take(MAX_SIMILAR).map(|s| s.1).collect();
    let tombstone = &plan.tombstone;
    plan.unreadable.retain(|id| !tombstone.contains(id));
    Ok(plan)
}

/// True when a cleaned summary still hits, is kept from a hit only by a
/// relation word, or states one sentence of the forgotten text.
fn still_states(cleaned: &CleanedSummary, needles: &Needles<'_>, parts: &[Needle<'_>]) -> bool {
    let row = read_row(&cleaned.blob);
    row_has_hit(&row, needles) || row_vetoed(&row, needles) || states_a_part(&row, parts)
}

/// True when a string of the row, or in a summary one of its sentences, hits
/// one sentence of the forgotten text, or is kept from it only by a relation
/// word. It only ever puts a row in `remaining`.
fn states_a_part(row: &Row, parts: &[Needle<'_>]) -> bool {
    let hits = |text: &str| {
        let hay = Haystack::new(text);
        parts.iter().any(|n| hay.states(n))
    };
    !parts.is_empty()
        && row.checked.iter().any(|s| {
            hits(s) || (row.kind == RowKind::Summary && split_units(s).into_iter().any(hits))
        })
}

/// The strings of a fact other than its text, its entity names and the codes
/// that name the writer.
fn other_content(blob: &str) -> Vec<String> {
    let Some(mut obj) = object(blob) else {
        return Vec::new();
    };
    obj.remove(text_key(&obj));
    // The writer's name (clients put it at the top level and in the metadata)
    // and v0 codes and ids: agent, conversation, replaced rows, valid from.
    for code in WRITER_KEYS.iter().chain(&["sa", "sc", "sup", "sby", "vf"]) {
        obj.remove(*code);
    }
    let entities = entities_key(&obj);
    if let Some(mut items) = field::<Vec<Object>>(&obj, entities) {
        for entity in &mut items {
            entity.remove("name");
            entity.remove("n");
        }
        if let Some(value) = raw(&items) {
            obj.insert(entities.to_string(), value);
        }
    }
    if let Some(mut meta) = metadata(&obj) {
        for key in WRITER_KEYS {
            meta.remove(key);
        }
        if let Some(value) = raw(&meta) {
            obj.insert("metadata".to_string(), value);
        }
    }
    let mut out = Vec::new();
    strings_of(&obj, &mut out);
    out.retain(|s| !s.trim().is_empty());
    out
}

/// Ids that stand for two different contents, not all of them digests.
fn conflicting_ids(rows: &[SweepRow]) -> BTreeSet<&str> {
    let mut first: BTreeMap<&str, &str> = BTreeMap::new();
    let two: BTreeSet<&str> = rows
        .iter()
        .filter(|r| *first.entry(&r.id).or_insert(&r.blob) != r.blob)
        .map(|r| r.id.as_str())
        .collect();
    rows.iter()
        .filter(|r| two.contains(r.id.as_str()) && row_kind(&r.blob) != RowKind::Digest)
        .map(|r| r.id.as_str())
        .collect()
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
        (Some("unreadable"), false) => "This memory cannot be read here and was not removed.",
        (_, false) => "Nothing was removed.",
        (None, true) => "Removed from your memories.",
        (Some("quota" | "write_failed" | "remaining"), true) => {
            "Removed, but some other memories may also mention it."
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
        out.push_str(" Read each memory in `remaining`; leave one about something else. Without asking, only: forget a memory with the same words, and save a session summary again without the sentence about it, with replaces. For any other memory, name it to the user and ask whether to forget it too, or only that part (save it again without it, with replaces); do that only after a yes. Forget the same id again after a removal: it may list others. Stop when nothing is left to do without asking, even if `complete` is still false.");
    }
    if has_similar {
        out.push_str(" Read `similar`. If one seems to say the same thing in other words, name it to the user and ask whether to forget it too. Forget it only after a yes.");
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
    let plan = plan_forget_sweep(&target, target_active, &rows)?;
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

/// JSON wrapper of [`rows_hits`]: a JSON array of ids.
pub fn rows_hits_json(rows_json: &str, entries_json: &str) -> Result<String, String> {
    let rows: Vec<SweepRow> = guard::parse_private("rows", rows_json)?;
    let entries: Vec<ForgottenEntry> = guard::parse_private("entries", entries_json)?;
    serde_json::to_string(&rows_hits(&rows, &entries)).map_err(|e| e.to_string())
}

/// JSON wrapper of [`clean_summary`]: `"null"` or `{ blob, dropped }`.
pub fn clean_summary_json(blob: &str, entries_json: &str) -> Result<String, String> {
    let entries: Vec<ForgottenEntry> = guard::parse_private("entries", entries_json)?;
    serde_json::to_string(&clean_summary(blob, &entries)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cleaned_summary_is_sized_with_the_keyed_tags_of_its_text() {
        // Split accents (NFD): the tokenizer joins them, so "é" and "éb" are
        // words with a tag each.
        let text = "cafe\u{301} e\u{301} e\u{301}b and the report";
        let blob = serde_json::json!({ "text": text }).to_string();
        let tags = crate::blind::BlindIndexer::new(&[7; 32]).unwrap().stem_tags(&read_row(&blob).text).len();
        assert_eq!(tags, 4);

        let mut batch = Batch::default();
        assert!(batch.pair(&CleanedSummary { blob: blob.clone(), dropped: Vec::new(), lost_title: false }));
        assert_eq!(
            batch.bytes,
            2 * BYTES_PER_CALL + blob.len() + tags * BYTES_PER_SEARCH_TAG + BYTES_PER_EMBEDDING
        );
    }
}
