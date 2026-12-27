//! Reading TotalReclaw's own export files, for the import of them.
//!
//! One reader for every file a client of ours wrote: the current format
//! (`docs/specs/totalreclaw/export-format.md`), Hermes before it, the OpenClaw
//! `tr export` (an array, or `--json`), and the web vault. Markdown is for
//! reading only and is refused. The plan rule for these files is in
//! [`crate::import_gate::own_export_gate`].
//!
//! Shared cases: `tests/parity/fixtures/own-export-v1.json`.

use std::collections::BTreeMap;

use serde::de::{Deserializer as _, Error as _, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::{Map, Value};

/// The largest file read. A memory in a file is about 500 bytes, so this holds
/// about 100,000 of them: several years at the highest monthly limit we sell.
pub const MAX_EXPORT_BYTES: usize = 50 * 1024 * 1024;

/// The largest entry read; a longer one is rejected and counted. A parsed entry
/// of many small values takes about 100 times its size in memory.
pub const MAX_ENTRY_BYTES: usize = 256 * 1024;

/// The most entries a file may have.
pub const MAX_ENTRIES: usize = 200_000;

/// `serde_json`'s own limit, checked here because skipped values are not.
const MAX_DEPTH: usize = 127;

/// Why a file cannot be imported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportReadError {
    NotJson,
    NotATotalreclawExport,
    /// Written by a newer version than this reader knows.
    NewerVersion,
    /// Over [`MAX_EXPORT_BYTES`].
    TooLarge,
    /// Over [`MAX_ENTRIES`].
    TooManyEntries,
}

impl ExportReadError {
    pub fn as_str(self) -> &'static str {
        match self {
            ExportReadError::NotJson => "not_json",
            ExportReadError::NotATotalreclawExport => "not_a_totalreclaw_export",
            ExportReadError::NewerVersion => "newer_version",
            ExportReadError::TooLarge => "too_large",
            ExportReadError::TooManyEntries => "too_many_entries",
        }
    }
}

/// A value kept as JSON text: a parsed tree of it could take far more memory.
#[derive(Clone, PartialEq)]
pub struct Json(Box<str>);

impl Json {
    fn of(value: &impl Serialize) -> Self {
        Json(serde_json::to_string(value).expect("parsed JSON always serializes").into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Serialize for Json {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serde_json::from_str::<&RawValue>(&self.0).map_err(serde::ser::Error::custom)?.serialize(serializer)
    }
}

/// One memory of the file, in the current names. Absent values are left out.
#[derive(Clone, Default, PartialEq, Serialize)]
pub struct ExportedMemory {
    /// The 1-based place of the entry in the file's list, counting every entry,
    /// so that a user can be told which one is meant.
    pub entry: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub text: String,
    /// Absent when the file does not say it: the client chooses, and says so.
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub memory_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub importance: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volatility: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// A list of objects with `name` and `type`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entities: Option<Json>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Json>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stored: Option<Json>,
}

/// Without the memory's text or anything else the user wrote.
impl std::fmt::Debug for ExportedMemory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExportedMemory")
            .field("entry", &self.entry)
            .field("type", &self.memory_type)
            .field("pinned", &self.pinned)
            .field("text_bytes", &self.text.len())
            .finish_non_exhaustive()
    }
}

/// What a file holds.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExportFile {
    /// `current`, `hermes`, `openclaw` or `web`.
    pub file: &'static str,
    pub memories: Vec<ExportedMemory>,
    /// Entries of the file with no text. Never dropped without this count.
    pub rejected: usize,
    /// Their places in the file, as [`ExportedMemory::entry`] counts them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rejected_entries: Vec<usize>,
    /// Memories the export itself could not read.
    pub unreadable_at_export: u64,
    /// `yes`: the file says, or shows, that it does not hold every memory.
    /// `no`: a current file that does not. `unknown`: an older file, which
    /// could not say it.
    pub incomplete: &'static str,
    /// Per field, how many values were there and could not be read. The memory
    /// is kept without them.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub left_out: BTreeMap<&'static str, u64>,
}

fn string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string)
}

fn one_of(value: Option<&Value>, allowed: &[&str]) -> Option<String> {
    string(value).filter(|s| allowed.contains(&s.as_str()))
}

fn memory_type(name: &str) -> Option<&'static str> {
    Some(match name {
        "claim" | "fact" | "context" | "decision" | "ctx" | "dec" => "claim",
        "preference" | "pref" => "preference",
        "directive" | "rule" => "directive",
        "commitment" | "goal" => "commitment",
        "episode" | "episodic" | "epi" => "episode",
        "summary" | "sum" => "summary",
        _ => return None,
    })
}

/// 1 to 10. A fraction is the old 0 to 1 scale. So is a 1 in the `metadata` of
/// a `tr export` (`old_scale`); every other writer's 1 is the lowest rank.
fn importance(value: Option<&Value>, old_scale: bool) -> Option<u8> {
    let n = value.and_then(Value::as_f64)?;
    let n = if n > 0.0 && (n < 1.0 || (old_scale && n == 1.0)) { n * 10.0 } else { n };
    Some(n.round().clamp(1.0, 10.0) as u8)
}

/// An RFC 3339 time is kept as written. Other forms of ISO 8601 and Hermes'
/// `YYYY-MM-DD HH:MM:SS UTC` are rewritten; without a zone they are UTC.
fn date(value: Option<&Value>) -> Option<String> {
    let s = string(value)?;
    if chrono::DateTime::parse_from_rfc3339(&s).is_ok() {
        return Some(s);
    }
    let zoned = ["%Y-%m-%dT%H:%M:%S%.f%z", "%Y-%m-%dT%H:%M%z"]
        .iter()
        .find_map(|form| chrono::DateTime::parse_from_str(&s, form).ok());
    if let Some(t) = zoned {
        return Some(t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    }
    let bare = s.strip_suffix(" UTC").or_else(|| s.strip_suffix('Z')).unwrap_or(&s);
    ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M"]
        .iter()
        .find_map(|form| chrono::NaiveDateTime::parse_from_str(bare, form).ok())
        .or_else(|| chrono::NaiveDate::parse_from_str(bare, "%Y-%m-%d").ok()?.and_hms_opt(0, 0, 0))
        .map(|t| t.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

/// A value that is there: not `null` and not an empty string.
fn present(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(_) => true,
    }
}

/// `read(value)`, counted under `name` when the value is there and is not read.
fn take<'a, T>(
    left_out: &mut BTreeMap<&'static str, u64>,
    name: &'static str,
    value: Option<&'a Value>,
    read: impl FnOnce(Option<&'a Value>) -> Option<T>,
) -> Option<T> {
    let got = read(value);
    if got.is_none() && present(value) {
        *left_out.entry(name).or_default() += 1;
    }
    got
}

/// `marked`: a file in the current format, where every field is on the entry.
/// Older files also have fields in the entry's `metadata`.
fn memory(
    entry: &Map<String, Value>,
    marked: bool,
    tr_export: bool,
    left_out: &mut BTreeMap<&'static str, u64>,
) -> Option<ExportedMemory> {
    let text = string(entry.get("text"))?;
    let metadata = entry.get("metadata").and_then(Value::as_object).filter(|m| !m.is_empty());
    let older = metadata.filter(|_| !marked);
    let field = |key: &str| entry.get(key).or_else(|| older.and_then(|m| m.get(key)));
    let listed = take(left_out, "entities", field("entities"), |v| v.and_then(Value::as_array));
    let entities: Vec<&Value> = listed
        .into_iter()
        .flatten()
        .filter(|e| e.get("name").is_some_and(Value::is_string) && e.get("type").is_some_and(Value::is_string))
        .collect();
    let lost = listed.map_or(0, |l| l.len() - entities.len()) as u64;
    if lost > 0 {
        *left_out.entry("entities").or_default() += lost;
    }
    // Read before `left_out` is borrowed by the closures below.
    let pinned = take(left_out, "pinned", entry.get("pinned"), |v| v.and_then(Value::as_bool));
    let status = take(left_out, "pin_status", field("pin_status"), |v| one_of(v, &["pinned", "unpinned"]));
    let [reasoning, import_source, session_id, agent_name] =
        ["reasoning", "import_source", "session_id", "agent_name"].map(|name| take(left_out, name, field(name), string));
    let stored = take(left_out, "stored", entry.get("stored"), |v| v.filter(|v| v.is_object()).map(Json::of));
    take(left_out, "metadata", entry.get("metadata"), |v| v.and_then(Value::as_object));
    let date_of = |name: &'static str, left_out: &mut _| take(left_out, name, field(name), date);
    let allowed = |name: &'static str, values: &[&str], left_out: &mut _| {
        take(left_out, name, field(name), |v| one_of(v, values))
    };
    Some(ExportedMemory {
        entry: 0, // set by the caller, which knows the place
        id: string(entry.get("id")),
        text,
        memory_type: take(left_out, "type", field("type"), |v| {
            v.and_then(Value::as_str).and_then(memory_type).map(str::to_string)
        }),
        importance: take(left_out, "importance", field("importance"), |v| {
            importance(v, tr_export && entry.get("importance").is_none())
        }),
        created_at: date_of("created_at", left_out).or_else(|| date(entry.get("timestamp"))),
        source: allowed("source", &["user", "user-inferred", "assistant", "external", "derived"], left_out),
        scope: allowed(
            "scope",
            &["work", "personal", "health", "family", "creative", "finance", "misc", "unspecified"],
            left_out,
        ),
        volatility: allowed("volatility", &["stable", "updatable", "ephemeral"], left_out),
        reasoning,
        entities: (!entities.is_empty()).then(|| Json::of(&entities)),
        pinned: pinned == Some(true) || status.as_deref() == Some("pinned"),
        import_source,
        session_id,
        agent_name,
        confidence: take(left_out, "confidence", field("confidence"), |v| v.and_then(Value::as_f64)),
        expires_at: date_of("expires_at", left_out),
        metadata: metadata.map(Json::of),
        stored,
    })
}

/// `serde_json` refuses a `\u` escape of half a surrogate pair, and JavaScript
/// writes one for a text cut in the middle of an emoji. Each becomes U+FFFD, so
/// that one such memory does not make the whole file unreadable.
fn without_lone_surrogates(json: &str) -> std::borrow::Cow<'_, str> {
    let bytes = json.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        let escape = bytes.get(at..at + 6)?;
        if !escape.starts_with(b"\\u") {
            return None;
        }
        u32::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()
    };
    let mut lone = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match unit(at) {
            Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => at += 12,
            Some(0xD800..=0xDFFF) => {
                lone.push(at);
                at += 6;
            }
            // Any other escape, also `\\`: its second byte starts nothing.
            _ => at += 2,
        }
    }
    if lone.is_empty() {
        return json.into();
    }
    let mut out = json.to_string();
    for at in lone {
        out.replace_range(at..at + 6, "\\ufffd");
    }
    out.into()
}

/// The named keys of an object, each as its raw text; other keys are skipped
/// and the last of two same keys wins. `None` for anything but an object.
fn pick<'a>(json: &'a str, keys: &[&'static str]) -> Option<BTreeMap<&'static str, &'a str>> {
    struct Pick<'k>(&'k [&'static str]);
    impl<'de> Visitor<'de> for Pick<'_> {
        type Value = BTreeMap<&'static str, &'de str>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an object")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut found = BTreeMap::new();
            while let Some(key) = map.next_key::<String>()? {
                match self.0.iter().find(|wanted| **wanted == key) {
                    Some(wanted) => {
                        found.insert(*wanted, map.next_value::<&RawValue>()?.get());
                    }
                    None => {
                        map.next_value::<IgnoredAny>()?;
                    }
                }
            }
            Ok(found)
        }
    }
    serde_json::Deserializer::from_str(json).deserialize_map(Pick(keys)).ok()
}

/// The entries of a list, each as its raw text.
fn list(json: &str) -> Result<Vec<&str>, ExportReadError> {
    struct List<'f>(&'f mut bool);
    impl<'de> Visitor<'de> for List<'_> {
        type Value = Vec<&'de str>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a list")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut entries = Vec::new();
            while let Some(entry) = seq.next_element::<&RawValue>()? {
                if entries.len() == MAX_ENTRIES {
                    *self.0 = true;
                    return Err(A::Error::custom("too many"));
                }
                entries.push(entry.get());
            }
            Ok(entries)
        }
    }
    let mut over = false;
    let entries = serde_json::Deserializer::from_str(json).deserialize_seq(List(&mut over));
    entries.map_err(|_| {
        if over {
            ExportReadError::TooManyEntries
        } else {
            ExportReadError::NotATotalreclawExport
        }
    })
}

/// Whether lists and objects are nested deeper than [`MAX_DEPTH`].
fn too_deep(json: &str) -> bool {
    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    for byte in json.bytes() {
        match byte {
            _ if escaped => escaped = false,
            b'\\' if in_string => escaped = true,
            b'"' => in_string = !in_string,
            b'[' | b'{' if !in_string => {
                depth += 1;
                if depth > MAX_DEPTH {
                    return true;
                }
            }
            b']' | b'}' if !in_string => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

/// A top-level value that is a string.
fn top_string(value: Option<&&str>) -> Option<String> {
    value.and_then(|raw| serde_json::from_str(raw).ok())
}

/// A top-level value that is a whole number from 0.
fn top_number(value: Option<&&str>) -> Option<u64> {
    value.and_then(|raw| raw.parse().ok())
}

/// What a file says, or shows, about memories that are not in it. The values
/// are not parsed: each could be a list of millions.
fn says_incomplete(top: &BTreeMap<&str, &str>, entries: usize) -> bool {
    let flag = |key: &str| {
        top.get(key).is_some_and(|raw| match raw.as_bytes().first() {
            Some(b't') => true,
            Some(b'[') => !raw[1..].trim_start().starts_with(']'),
            Some(b'-' | b'0'..=b'9') => *raw != "0",
            _ => false,
        })
    };
    ["incomplete", "unreadable", "unconfirmed", "changed_during_export"].into_iter().any(flag)
        || top_number(top.get("count")).is_some_and(|n| n != entries as u64)
}

const TOP_KEYS: [&str; 8] =
    ["format", "version", "facts", "count", "incomplete", "unreadable", "unconfirmed", "changed_during_export"];

/// Read an export file of ours.
///
/// Only one entry at a time is parsed into a tree; see [`MAX_ENTRY_BYTES`].
pub fn read_export_file(content: &str) -> Result<ExportFile, ExportReadError> {
    if content.len() > MAX_EXPORT_BYTES {
        return Err(ExportReadError::TooLarge);
    }
    let content = without_lone_surrogates(content.trim_start_matches('\u{feff}'));
    // The whole file's syntax, without building anything from it.
    let doc = serde_json::from_str::<&RawValue>(&content).map_err(|_| ExportReadError::NotJson)?.get();
    if too_deep(doc) {
        return Err(ExportReadError::NotJson);
    }
    let top = pick(doc, &TOP_KEYS).unwrap_or_default();
    let marked = top_string(top.get("format")).as_deref() == Some("totalreclaw-export");
    if marked && top_number(top.get("version")) != Some(1) {
        return Err(ExportReadError::NewerVersion);
    }
    let entries = list(top.get("facts").copied().unwrap_or(doc))?;

    let web = top_string(top.get("version")).is_some_and(|v| v.starts_with("1."));
    // Every entry our older clients wrote has an id and a date field or
    // `metadata`, so a file without the format marker must have that in all of
    // them: import from other programs has another plan rule.
    const SHAPE: [&str; 4] = ["id", "created_at", "timestamp", "metadata"];
    let (mut all_ours, mut timestamps) = (true, false);
    if !marked {
        for entry in &entries {
            let shape = pick(entry, &SHAPE).unwrap_or_default();
            all_ours &= shape.contains_key("id") && SHAPE[1..].iter().any(|k| shape.contains_key(k));
            timestamps |= shape.contains_key("timestamp");
        }
    }
    if !all_ours {
        return Err(ExportReadError::NotATotalreclawExport);
    }
    let file = if marked {
        "current"
    } else if web {
        "web"
    } else if timestamps {
        "hermes"
    } else {
        "openclaw"
    };

    let mut left_out = BTreeMap::new();
    let mut memories = Vec::new();
    let mut rejected_entries = Vec::new();
    for (place, raw) in (1..).zip(&entries) {
        let read = if raw.len() <= MAX_ENTRY_BYTES {
            let entry: Value = serde_json::from_str(raw).map_err(|_| ExportReadError::NotJson)?;
            entry.as_object().and_then(|e| memory(e, marked, file == "openclaw", &mut left_out))
        } else {
            None
        };
        match read {
            Some(read) => memories.push(ExportedMemory { entry: place, ..read }),
            None => rejected_entries.push(place),
        }
    }
    Ok(ExportFile {
        file,
        rejected: rejected_entries.len(),
        rejected_entries,
        memories,
        unreadable_at_export: top_number(top.get("unreadable")).unwrap_or(0),
        incomplete: if says_incomplete(&top, entries.len()) {
            "yes"
        } else if marked {
            "no"
        } else {
            "unknown"
        },
        left_out,
    })
}

/// [`read_export_file`] as JSON: the file, or `{"error":"<code>"}` (with
/// `max_bytes` for `too_large` and `max_entries` for `too_many_entries`).
pub fn read_export_file_json(content: &str) -> String {
    match read_export_file(content) {
        Ok(file) => serde_json::to_string(&file).expect("export file always serializes"),
        Err(ExportReadError::TooLarge) => {
            serde_json::json!({ "error": "too_large", "max_bytes": MAX_EXPORT_BYTES }).to_string()
        }
        Err(ExportReadError::TooManyEntries) => {
            serde_json::json!({ "error": "too_many_entries", "max_entries": MAX_ENTRIES }).to_string()
        }
        Err(e) => serde_json::json!({ "error": e.as_str() }).to_string(),
    }
}

#[cfg(feature = "wasm")]
mod wasm_bindings {
    use wasm_bindgen::prelude::*;

    /// Read an export file of ours. See `read_export_file_json`.
    #[wasm_bindgen(js_name = "readExportFile")]
    pub fn wasm_read_export_file(content: &str) -> String {
        super::read_export_file_json(content)
    }
}

/// PyO3 binding: read an export file of ours.
#[cfg(feature = "python")]
#[pyo3::prelude::pyfunction]
#[pyo3(name = "read_export_file")]
fn py_read_export_file(content: &pyo3::Bound<'_, pyo3::types::PyString>) -> String {
    read_export_file_json(&crate::python::lossy(content))
}

/// Register the PyO3 functions of this module.
#[cfg(feature = "python")]
pub(crate) fn register_python_functions(
    m: &pyo3::Bound<'_, pyo3::types::PyModule>,
) -> pyo3::PyResult<()> {
    use pyo3::prelude::*;
    m.add_function(pyo3::wrap_pyfunction!(py_read_export_file, m)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import_gate::own_export_gate;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../tests/parity/fixtures/own-export-v1.json")).unwrap()
    }

    #[test]
    fn reads_the_shared_cases() {
        for case in fixture()["read"].as_array().unwrap() {
            let input = &case["input"];
            let content = input.as_str().map_or_else(|| input.to_string(), str::to_string);
            let got: Value = serde_json::from_str(&read_export_file_json(&content)).unwrap();
            let want = &case["expect"];
            if let Some(memories) = want.get("memories") {
                for key in ["file", "rejected", "rejected_entries", "unreadable_at_export", "incomplete", "left_out"] {
                    assert_eq!(got[key], want[key], "{} {key}", case["case"]);
                }
                let got = got["memories"].as_array().unwrap();
                assert_eq!(got.len(), memories.as_array().unwrap().len(), "{}", case["case"]);
                for (g, w) in got.iter().zip(memories.as_array().unwrap()) {
                    let mut g = g.clone();
                    // `metadata` is compared only where the case names it.
                    if w.get("metadata").is_none() {
                        g.as_object_mut().unwrap().remove("metadata");
                    }
                    assert_eq!(&g, w, "{}", case["case"]);
                }
            } else {
                assert_eq!(&got, want, "{}", case["case"]);
            }
        }
    }

    #[test]
    fn refuses_a_file_over_the_limit() {
        let at_limit = " ".repeat(MAX_EXPORT_BYTES);
        assert_eq!(read_export_file(&at_limit), Err(ExportReadError::NotJson));
        assert_eq!(
            read_export_file_json(&(at_limit + " ")),
            format!(r#"{{"error":"too_large","max_bytes":{MAX_EXPORT_BYTES}}}"#),
        );
    }

    fn read(facts: &str) -> String {
        read_export_file_json(&format!(r#"{{"format":"totalreclaw-export","version":1,"facts":[{facts}]}}"#))
    }

    #[test]
    fn an_entry_over_the_limit_is_rejected_and_counted() {
        let at = |bytes: usize| format!(r#"{{"text":"{}"}}"#, "a".repeat(bytes - r#"{"text":""}"#.len()));
        let got = read_export_file(&format!(
            r#"{{"format":"totalreclaw-export","version":1,"facts":[{},{}]}}"#,
            at(MAX_ENTRY_BYTES),
            at(MAX_ENTRY_BYTES + 1),
        ))
        .unwrap();
        assert_eq!((got.memories.len(), got.rejected), (1, 1));
        assert_eq!((got.memories[0].entry, got.rejected_entries), (1, vec![2]));
    }

    #[test]
    fn refuses_more_entries_than_the_limit() {
        assert!(read(&vec!["0"; MAX_ENTRIES].join(",")).contains("\"rejected\""));
        assert_eq!(
            read(&vec!["0"; MAX_ENTRIES + 1].join(",")),
            format!(r#"{{"error":"too_many_entries","max_entries":{MAX_ENTRIES}}}"#),
        );
    }

    #[test]
    fn refuses_nesting_over_127_anywhere_in_the_file() {
        // The file's own object is the first level.
        let nested = |levels: usize| {
            let v = format!("{}{}", "[".repeat(levels - 1), "]".repeat(levels - 1));
            read_export_file_json(&format!(r#"{{"other":{v},"facts":[],"s":"[[[["}}"#))
        };
        assert!(nested(127).contains("\"memories\""));
        assert_eq!(nested(128), r#"{"error":"not_json"}"#);
    }

    #[test]
    fn the_last_of_two_same_keys_wins() {
        let got = read_export_file(
            r#"{"facts":1,"format":"totalreclaw-export","version":1,"facts":[{"text":"a","text":"b"}]}"#,
        )
        .unwrap();
        assert_eq!(got.memories[0].text, "b");
    }

    #[test]
    fn gates_the_shared_cases() {
        for case in fixture()["gate"].as_array().unwrap() {
            let decision = own_export_gate(
                case["managed"].as_bool().unwrap(),
                case["tier"].as_str(),
                case["limit"].as_u64(),
                case["used"].as_u64(),
                case["wanted"].as_u64().unwrap(),
            );
            let got: Value = serde_json::from_str(&decision.to_json()).unwrap();
            assert_eq!(got, case["expect"], "{}", case["case"]);
        }
    }
}
