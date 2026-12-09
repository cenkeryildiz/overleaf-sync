// SPDX-License-Identifier: AGPL-3.0-only
//! RC-04 persistence and recovery: the deterministic decisions of the browser project store, recovery copies and session checkpoints.
//! Pure: every operation takes facts the host read (records, file metadata, sizes) and answers accept/refuse or the next state.
//! IndexedDB, localStorage, transactions, hashing of file bodies and atomic writes stay in the host (runtime/browser-recovery).
//! Error messages are the ones people already see; persisted record shapes are unchanged.
use serde_json::Value;
use std::collections::HashSet;

mod project;
mod recovery;

pub(crate) const TEXT_LIMIT: u64 = 2_000_000;
pub(crate) const WORKSPACE_BYTES: u64 = 64 * 1024 * 1024;

pub fn call(name: &str, args: &Value, _bytes: &[u8]) -> crate::Output {
    let value = recovery::call(name, args).or_else(|| project::call(name, args)).unwrap_or_else(|| Err(format!("Unknown store operation: {name}")))?;
    // Pure checks answer `{}` (never null) so the host can test the answer for truth.
    Ok((if value.is_null() { serde_json::json!({}) } else { value }, Vec::new()))
}

pub(crate) type R = Result<Value, String>;
pub(crate) fn fail<T>(message: &str) -> Result<T, String> { Err(message.to_owned()) }
pub(crate) fn arr(v: &Value) -> &[Value] { v.as_array().map_or(&[], Vec::as_slice) }

/// /^[a-f0-9]{24}$/
pub(crate) fn is_id(v: &Value) -> bool { v.as_str().is_some_and(|s| s.len() == 24 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))) }
/// /^[a-f0-9-]{36}$/
pub(crate) fn is_uuid(s: &str) -> bool { s.len() == 36 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-')) }
pub(crate) fn utf16_len(s: &str) -> usize { s.encode_utf16().count() }
/// Number.isSafeInteger and >= 0.
pub(crate) fn count(v: &Value) -> Option<f64> { v.as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= 9007199254740991.0) }
/// `x || 0` for a revision/structure counter.
pub(crate) fn counter(v: &Value) -> f64 { v.as_f64().unwrap_or(0.0) }

/// A project-relative path: 1..=1024 UTF-16 units, no backslash, control character or colon, no empty/dot segments.
pub(crate) fn is_path(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty() && utf16_len(s) <= 1024 && !s.chars().any(|c| c == '\\' || c == ':' || c <= '\u{1f}' || c == '\u{7f}')
        && s.split('/').all(|p| !p.is_empty() && p != "." && p != ".."))
}
fn js_space(c: char) -> bool { matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}') }
/// A person-given project name: 1..=200 UTF-16 units after JS `trim`, no control characters. Returns the trimmed name.
pub(crate) fn project_name(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    let trimmed = s.trim_matches(js_space);
    (!trimmed.is_empty() && utf16_len(s) <= 200 && !s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')).then(|| trimmed.to_owned())
}

/// Insertion-ordered set of names (a JS `Set` of strings).
#[derive(Default, Clone)]
pub(crate) struct Names { list: Vec<String>, seen: HashSet<String> }
impl Names {
    pub fn insert(&mut self, s: &str) -> bool { if self.seen.contains(s) { false } else { self.seen.insert(s.to_owned()); self.list.push(s.to_owned()); true } }
    pub fn has(&self, s: &str) -> bool { self.seen.contains(s) }
    pub fn len(&self) -> usize { self.list.len() }
    pub fn iter(&self) -> impl Iterator<Item = &String> { self.list.iter() }
    pub fn to_vec(&self) -> Vec<String> { self.list.clone() }
    pub fn from_values(v: &[Value]) -> Self { let mut n = Self::default(); for s in v.iter().filter_map(Value::as_str) { n.insert(s); } n }
    pub fn map(&self, f: impl Fn(&str) -> String) -> Self { let mut n = Self::default(); for s in &self.list { n.insert(&f(s)); } n }
    pub fn retain(&self, f: impl Fn(&str) -> bool) -> Self { let mut n = Self::default(); for s in self.list.iter().filter(|s| f(s)) { n.insert(s); } n }
    /// Adds every parent directory of `path`, nearest first (as the host did).
    pub fn insert_parents(&mut self, path: &str) { let mut parts: Vec<&str> = path.split('/').collect(); parts.pop(); while !parts.is_empty() { self.insert(&parts.join("/")); parts.pop(); } }
}

/// Facts about a text the host scanned: its UTF-16 length and the three character classes the rules care about.
/// `kind`: "edit" (a saved source edit), "upload" (an uploaded text file) or "resolution" (a reviewed resolution applied to the shared document).
pub(crate) fn text_ok(kind: &str, facts: &Value) -> R {
    let ok = facts["string"] == true && facts["length"].as_f64().is_some_and(|n| n <= TEXT_LIMIT as f64) && facts["nul"] == false
        && if kind == "resolution" { facts["surrogate"] == false } else { facts["wellFormed"] == true };
    if ok { return Ok(Value::Null); }
    fail(match kind { "resolution" => "Resolution exceeds the supported text limits", "upload" => "Unsupported text file", _ => "Unsupported local source edit" })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn run(op: &str, args: Value) -> Result<Value, String> { call(op, &args, &[]).map(|(v, _)| v) }

    #[test]
    fn paths_names_and_text() {
        for good in ["main.tex", "a/b.tex", "é/ü.tex"] { assert!(is_path(&json!(good)), "{good}"); }
        for bad in ["", "../x", "/x", "a//b", "a\\b", "a:b", "a/./b", "a\u{1}", &"a".repeat(1025)] { assert!(!is_path(&json!(bad)), "{bad:?}"); }
        assert!(!is_path(&json!(5)));
        assert_eq!(project_name(&json!("  Thesis \u{a0}")).as_deref(), Some("Thesis"));
        for bad in [json!(""), json!(" \u{feff}"), json!("a".repeat(201)), json!("bad\0"), json!(7)] { assert!(project_name(&bad).is_none(), "{bad}"); }
        let facts = json!({"string": true, "length": 10, "wellFormed": true, "surrogate": false, "nul": false});
        assert!(text_ok("edit", &facts).is_ok());
        assert_eq!(text_ok("edit", &json!({"string": true, "length": 2_000_001, "wellFormed": true, "surrogate": false, "nul": false})).unwrap_err(), "Unsupported local source edit");
        assert_eq!(text_ok("upload", &json!({"string": true, "length": 1, "wellFormed": false, "surrogate": true, "nul": false})).unwrap_err(), "Unsupported text file");
        // A valid emoji pair is well-formed (editable) but a reviewed resolution refuses any surrogate, as before.
        let emoji = json!({"string": true, "length": 2, "wellFormed": true, "surrogate": true, "nul": false});
        assert!(text_ok("edit", &emoji).is_ok()); assert!(text_ok("resolution", &emoji).is_err());
        assert!(run("nope", json!({})).unwrap_err().starts_with("Unknown store operation"));
    }
}
