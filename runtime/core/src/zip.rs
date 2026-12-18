// SPDX-License-Identifier: AGPL-3.0-only
//! RC-01 import/export: the rules for what a project ZIP may contain, kept apart from reading and writing the archive itself
//! (zip.js and client-zip stay the codec). The caller lists the entries' metadata; these functions decide what is accepted.
//!   zip.limits           -> {maxEntries, maxImportBytes, historyBytes, history}
//!   zip.checkInput       {count, total}: the files handed to an import
//!   zip.planImport       {archive, entries:[{name, ill, size, encrypted, symlink, mode}]} -> {items:[{i, kind, path}], folders}
//!   zip.classify         bytes -> {text}: whether a file is kept as source text (valid UTF-8, no NUL, at most 2,000,000 characters)
//!   zip.checkExport      {files:[{path, ill, text, data}]|null, history, review} -> {history, review: member names or null}
//!   zip.checkExportSize  {sizes:[bytes per file]}
//! `ill` is true when the JavaScript string had a lone surrogate (JSON cannot carry one; the caller sends it repaired).
use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_ENTRIES: usize = 1000;
const MAX_IMPORT: f64 = 64.0 * 1024.0 * 1024.0;
const MAX_EXPORT: usize = 80 * 1024 * 1024; // unsaved recovery text may exceed the saved workspace's 64 MiB
const HISTORY_BYTES: f64 = 12.0 * 1024.0 * 1024.0;
const MAX_TEXT_CHARS: usize = 2_000_000;
const HISTORY: &str = ".latex-local/history.json";
const REVIEW: &str = ".latex-local/review.json"; // written into a copy for reading (the removal backup); an import never turns it into a project file
// A GitHub snapshot also carries these; they describe the snapshot and are never project files.
const MARKER: &str = ".latex-local/project.json";
const SNAPSHOT_ONLY: [&str; 4] = [MARKER, ".latex-local/snapshot.json", ".latex-local/output.pdf", ".latex-local/review.json"];
const PATHS: &str = "Invalid, duplicate or excessive project paths";

/// Names that differ only in case or Unicode form are one file on a case-insensitive disk.
use crate::transfer::path_key as key; // one NFC + lowercase collision key for ZIP and transfers
/// Relative, no control characters, backslash or colon, no empty/`.`/`..` part; at most 1024 UTF-16 units (JavaScript's `length`).
fn safe(path: &str) -> bool {
    !path.is_empty() && path.encode_utf16().count() <= 1024 && !path.chars().any(|c| c == '\\' || c == ':' || c < ' ' || c == '\x7f')
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}
fn proper_prefixes(key: &str) -> impl Iterator<Item = &str> { key.match_indices('/').filter(|(i, _)| *i > 0).map(|(i, _)| &key[..i]) }
fn ill(entry: &Value) -> bool { entry["ill"].as_bool().unwrap_or(false) }
/// A JSON number that is a non-negative integer JavaScript can hold exactly.
fn size_of(value: &Value) -> Option<f64> { value.as_f64().filter(|n| n.fract() == 0.0 && (0.0..9007199254740992.0).contains(n)) }

fn plan_import(args: &Value) -> Result<Value, String> {
    let archive = args["archive"].as_bool().unwrap_or(false);
    let entries = args["entries"].as_array().ok_or(PATHS)?;
    if entries.len() > MAX_ENTRIES { return Err(PATHS.into()) }
    let name_of = |e: &Value| e["name"].as_str().map(str::to_owned);
    // GitHub's own "Download ZIP" wraps everything in one folder, which is dropped when it holds the snapshot marker.
    let names = entries.iter().map(|e| name_of(e).ok_or(PATHS)).collect::<Result<Vec<_>, _>>()?;
    let first = names.first().map_or("", |n| n.split('/').next().unwrap_or(""));
    let wrapper = if archive && !names.is_empty() && names.iter().all(|n| n.split('/').next() == Some(first) && n.contains('/'))
        && names.iter().any(|n| n.strip_prefix(first).and_then(|r| r.strip_prefix('/')) == Some(MARKER)) { format!("{first}/") } else { String::new() };
    let snapshot = !wrapper.is_empty() || names.iter().any(|n| n == MARKER);
    let (mut items, mut folders, mut keys, mut count, mut reserved) = (Vec::new(), Vec::new(), HashSet::new(), 0usize, 0f64);
    for (i, (entry, full)) in entries.iter().zip(&names).enumerate() {
        if !wrapper.is_empty() && *full == wrapper { continue } // the wrapper folder itself
        let relative = if wrapper.is_empty() { full.as_str() } else { &full[wrapper.len()..] };
        let directory = relative.ends_with('/');
        let path = if directory { &relative[..relative.len() - 1] } else { relative };
        let k = key(path);
        if !safe(path) || ill(entry) || keys.contains(&k) || count >= MAX_ENTRIES { return Err(PATHS.into()) }
        count += 1; keys.insert(k.clone());
        if !archive { items.push(json!({"i": i, "kind": "file", "path": path})); continue }
        if (snapshot && SNAPSHOT_ONLY.contains(&path)) || (path == REVIEW && !directory) { continue }
        let size = size_of(&entry["size"]);
        if path == HISTORY && !directory {
            // anything wrong with the history member means no history, not a failed import
            if entry["encrypted"].as_bool().unwrap_or(false) || !size.is_some_and(|s| s <= HISTORY_BYTES) { continue }
            items.push(json!({"i": i, "kind": "history", "path": path})); continue;
        }
        if directory && path == HISTORY.split('/').next().unwrap() { keys.remove(&k); continue } // our own folder: not a project folder, and its members are no conflict (GitHub's "Download ZIP" lists it)
        // Only regular files and folders: a symbolic link, device or other unix entry is no project file.
        let unix = entry["mode"].as_u64().unwrap_or(0) & 0xF000;
        if entry["symlink"].as_bool().unwrap_or(false) || (unix != 0 && unix != if directory { 0x4000 } else { 0x8000 }) { return Err("Unsupported ZIP entry type".into()) }
        // The declared sizes of all entries are claimed against the budget first; the caller then writes each entry into a buffer of its declared size.
        let size = match size { Some(s) if !entry["encrypted"].as_bool().unwrap_or(false) && s <= MAX_IMPORT - reserved => s, _ => return Err("Encrypted or oversized ZIP entry".into()) };
        if directory { if size != 0.0 { return Err("Invalid directory entry".into()) } folders.push(path.to_owned()); continue }
        reserved += size;
        items.push(json!({"i": i, "kind": "file", "path": path, "size": size}));
    }
    if archive && count == 0 { return Err("Empty ZIP archive".into()) }
    // a file may not also be a folder of another entry (an explicit folder entry of that name is fine)
    let folder_keys: HashSet<String> = folders.iter().map(|f| key(f)).collect();
    if keys.iter().any(|k| proper_prefixes(k).any(|p| keys.contains(p) && !folder_keys.contains(p))) { return Err("Conflicting project paths".into()) }
    Ok(json!({"items": items, "folders": folders}))
}

fn is_text(bytes: &[u8]) -> bool {
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes); // a TextDecoder drops the byte order mark
    if body.len() / 3 > MAX_TEXT_CHARS { return false } // too long however it decodes: skip the scan
    match std::str::from_utf8(body) { Ok(s) => !s.contains('\0') && s.encode_utf16().count() <= MAX_TEXT_CHARS, Err(_) => false }
}

fn check_export(args: &Value) -> Result<Value, String> {
    let files = args["files"].as_array().filter(|f| f.len() <= MAX_ENTRIES).ok_or("Invalid project export")?;
    let mut keys = HashSet::new();
    for file in files {
        let path = file["path"].as_str().unwrap_or("");
        // exactly one of text content or base64 data
        if !safe(path) || ill(file) || file["text"].as_bool().unwrap_or(false) == file["data"].as_bool().unwrap_or(false) || !keys.insert(key(path)) { return Err("Invalid project file".into()) }
    }
    if keys.iter().any(|k| proper_prefixes(k).any(|p| keys.contains(p))) { return Err("Invalid project file".into()) }
    let wanted = args["history"].as_bool().unwrap_or(false) && files.len() < MAX_ENTRIES && !files.iter().any(|f| f["path"] == HISTORY);
    let review = args["review"].as_bool().unwrap_or(false) && files.len() + usize::from(wanted) < MAX_ENTRIES && !files.iter().any(|f| f["path"] == REVIEW);
    Ok(json!({"history": wanted.then_some(HISTORY), "review": review.then_some(REVIEW)}))
}

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    let value = match name {
        "limits" => json!({"maxEntries": MAX_ENTRIES, "maxImportBytes": MAX_IMPORT, "historyBytes": HISTORY_BYTES, "history": HISTORY}),
        "checkInput" => {
            let (count, total) = (args["count"].as_f64().unwrap_or(0.0), args["total"].as_f64().unwrap_or(f64::INFINITY));
            if count < 1.0 || count > MAX_ENTRIES as f64 || total > MAX_IMPORT { return Err("Import supports at most 1000 entries and 64 MB".into()) }
            Value::Null
        }
        "planImport" => plan_import(args)?,
        "classify" => json!({"text": is_text(bytes)}),
        "checkExport" => check_export(args)?,
        "checkExportSize" => {
            let sizes = args["sizes"].as_array().ok_or("Invalid project export")?;
            if sizes.iter().map(|s| s.as_u64().unwrap_or(u64::MAX)).fold(0u64, u64::saturating_add) > MAX_EXPORT as u64 { return Err("Export exceeds local limits. Export unsaved files separately.".into()) }
            Value::Null
        }
        _ => return Err(format!("Unknown zip operation: {name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(name: &str) -> Value { json!({"name": name, "size": 1, "mode": 0}) }
    fn plan(archive: bool, entries: Vec<Value>) -> Result<Value, String> { plan_import(&json!({"archive": archive, "entries": entries})) }
    fn paths(plan: &Value) -> Vec<&str> { plan["items"].as_array().unwrap().iter().map(|i| i["path"].as_str().unwrap()).collect() }

    #[test]
    fn accepts_plain_archives_and_folders() {
        let got = plan(true, vec![entry("main.tex"), json!({"name": "dir/", "size": 0, "mode": 0x41ed}), entry("dir/a.tex"), json!({"name": "run.sh", "size": 2, "mode": 0x81ed})]).unwrap();
        assert_eq!(paths(&got), ["main.tex", "dir/a.tex", "run.sh"]); assert_eq!(got["folders"], json!(["dir"]));
    }
    #[test]
    fn refuses_hostile_names() {
        for name in ["../x", "/abs", "a\\b", "a/./b", "a//b", "a:b", "a\u{1}b", "", ".", "x/.."] { assert_eq!(plan(true, vec![entry("ok"), entry(name)]).unwrap_err(), PATHS, "{name:?}"); }
        assert!(plan(true, vec![json!({"name": "bad\u{fffd}", "ill": true})]).is_err());
        assert!(plan(true, vec![entry(&"a".repeat(1025))]).is_err() && plan(true, vec![entry(&"a".repeat(1024))]).is_ok());
        assert!(plan(true, vec![entry(&"\u{1f600}".repeat(513))]).is_err(), "length counts UTF-16 units");
    }
    #[test]
    fn refuses_collisions() {
        for pair in [("a.tex", "A.TEX"), ("caf\u{e9}", "cafe\u{301}"), ("a.tex", "a.tex"), ("a", "a/")] { assert_eq!(plan(true, vec![entry(pair.0), entry(pair.1)]).unwrap_err(), PATHS, "{pair:?}"); }
        assert_eq!(plan(true, vec![entry("a"), entry("a/b")]).unwrap_err(), "Conflicting project paths");
        assert_eq!(plan(false, vec![json!({"name": "B"}), json!({"name": "b/c"})]).unwrap_err(), "Conflicting project paths");
        assert!(plan(true, vec![json!({"name": "a/", "size": 0}), entry("a/b")]).is_ok(), "an explicit folder entry may parent a file");
        assert!(plan(true, vec![json!({"name": ".latex-local/", "size": 0}), entry(".latex-local/history.json"), entry("main.tex")]).is_ok(), "an explicit .latex-local/ folder entry is no conflict");
    }
    #[test]
    fn refuses_entry_types_and_sizes() {
        let t = "Unsupported ZIP entry type";
        assert_eq!(plan(true, vec![json!({"name": "l", "size": 1, "mode": 0xA1ff})]).unwrap_err(), t);
        assert_eq!(plan(true, vec![json!({"name": "l", "size": 1, "symlink": true})]).unwrap_err(), t);
        assert_eq!(plan(true, vec![json!({"name": "d", "size": 0, "mode": 0x11b6})]).unwrap_err(), t);
        assert_eq!(plan(true, vec![json!({"name": "d/", "size": 0, "mode": 0x81a4})]).unwrap_err(), t, "a folder must not carry a file type");
        let (big, mib) = ("Encrypted or oversized ZIP entry", 1024u64 * 1024);
        assert_eq!(plan(true, vec![json!({"name": "e", "size": 1, "encrypted": true})]).unwrap_err(), big);
        assert_eq!(plan(true, vec![json!({"name": "e", "size": 64 * mib + 1})]).unwrap_err(), big);
        assert_eq!(plan(true, vec![json!({"name": "a", "size": 40 * mib}), json!({"name": "b", "size": 40 * mib})]).unwrap_err(), big, "the budget is shared");
        assert_eq!(plan(true, vec![json!({"name": "e"})]).unwrap_err(), big, "no declared size");
        assert_eq!(plan(true, vec![json!({"name": "e", "size": 1.5})]).unwrap_err(), big);
        assert_eq!(plan(true, vec![json!({"name": "d/", "size": 3})]).unwrap_err(), "Invalid directory entry");
        assert!(plan(true, vec![json!({"name": "a", "size": 64 * mib})]).is_ok());
    }
    #[test]
    fn counts_and_empty() {
        assert_eq!(plan(true, vec![]).unwrap_err(), "Empty ZIP archive");
        assert!(plan(true, (0..1000).map(|i| entry(&format!("f{i}"))).collect()).is_ok());
        assert_eq!(plan(true, (0..1001).map(|i| entry(&format!("f{i}"))).collect()).unwrap_err(), PATHS);
        assert!(plan(false, (0..1000).map(|i| json!({"name": format!("f{i}")})).collect()).is_ok());
        assert!(call("checkInput", &json!({"count": 0, "total": 0}), &[]).is_err() && call("checkInput", &json!({"count": 1001, "total": 0}), &[]).is_err());
        assert!(call("checkInput", &json!({"count": 1, "total": 64 * 1024 * 1024 + 1}), &[]).is_err() && call("checkInput", &json!({"count": 1000, "total": 64 * 1024 * 1024}), &[]).is_ok());
    }
    #[test]
    fn snapshot_wrapper_and_history() {
        let got = plan(true, vec![entry("repo-main/"), entry("repo-main/main.tex"), entry("repo-main/.latex-local/project.json"), entry("repo-main/.latex-local/snapshot.json"), entry("repo-main/.latex-local/history.json")]).unwrap();
        assert_eq!(paths(&got), ["main.tex", ".latex-local/history.json"]); assert_eq!(got["items"][1]["kind"], "history");
        // without the marker nothing is dropped, and a folder that only wraps stays a folder
        let got = plan(true, vec![entry("top/a.tex"), entry("top/b.tex")]).unwrap(); assert_eq!(paths(&got), ["top/a.tex", "top/b.tex"]);
        let got = plan(true, vec![entry("a.tex"), entry(".latex-local/project.json"), entry(".latex-local/output.pdf")]).unwrap(); assert_eq!(paths(&got), ["a.tex"]);
        // a history member that is encrypted or too large is left out, not an error
        assert!(paths(&plan(true, vec![entry("a"), json!({"name": HISTORY, "size": 13 * 1024 * 1024}), json!({"name": "b", "size": 1})]).unwrap()) == ["a", "b"]);
        assert_eq!(paths(&plan(true, vec![entry("a"), json!({"name": HISTORY, "size": 5, "encrypted": true})]).unwrap()), ["a"]);
    }
    #[test]
    fn plain_files() {
        let got = plan(false, vec![json!({"name": "x/a.tex"}), json!({"name": "b.tex"})]).unwrap(); assert_eq!(paths(&got), ["x/a.tex", "b.tex"]);
        assert!(plan(false, vec![json!({"name": "a/"})]).is_ok());
    }
    #[test]
    fn classifies_text() {
        assert!(is_text(b"") && is_text("h\u{e9} \u{1f600}".as_bytes()) && is_text(b"\xEF\xBB\xBFabc"));
        assert!(!is_text(b"a\0b") && !is_text(b"\xff\xfe") && !is_text(&[0xC3]));
        assert!(is_text(&vec![b'a'; MAX_TEXT_CHARS]) && !is_text(&vec![b'a'; MAX_TEXT_CHARS + 1]));
        assert!(!is_text("\u{1f600}".repeat(MAX_TEXT_CHARS / 2 + 1).as_bytes()), "astral characters count as two units");
    }
    #[test]
    fn export_rules() {
        let f = |path: &str| json!({"path": path, "text": true});
        let ok = |files: Vec<Value>, history: bool| check_export(&json!({"files": files, "history": history}));
        for bad in [vec![f("A.tex"), f("a.tex")], vec![f("caf\u{e9}"), f("cafe\u{301}")], vec![f("a"), f("a/b.tex")], vec![f("b/c.tex"), f("B")], vec![f("../x")], vec![f("a\\b")], vec![f("x:y")], vec![f("/a")],
            vec![json!({"path": "a", "ill": true, "text": true})], vec![json!({"path": "a"})], vec![json!({"path": "a", "text": true, "data": true})], vec![json!({"text": true})]] {
            assert_eq!(ok(bad.clone(), false).unwrap_err(), "Invalid project file", "{bad:?}");
        }
        assert_eq!(check_export(&json!({"files": null})).unwrap_err(), "Invalid project export");
        assert_eq!(ok((0..1001).map(|i| f(&format!("f{i}"))).collect(), false).unwrap_err(), "Invalid project export");
        assert_eq!(ok(vec![f("a/b.tex"), json!({"path": "a/c", "data": true})], true).unwrap()["history"], HISTORY);
        assert!(ok(vec![f("a")], false).unwrap()["history"].is_null() && ok(vec![f(HISTORY)], true).unwrap()["history"].is_null());
        assert!(ok((0..1000).map(|i| f(&format!("f{i}"))).collect(), true).unwrap()["history"].is_null());
        let with_review = |files: Vec<Value>| check_export(&json!({"files": files, "history": false, "review": true})).unwrap()["review"].clone();
        assert_eq!(with_review(vec![f("a")]), REVIEW, "the review log gets its own member");
        assert!(with_review(vec![f(REVIEW)]).is_null() && ok(vec![f("a")], false).unwrap()["review"].is_null(), "never over a project file, and only when asked");
        let archive = plan(true, vec![entry("main.tex"), entry(REVIEW)]).unwrap();
        assert_eq!(paths(&archive), ["main.tex"], "an import leaves the review log out of the project");
        let mb = 1024 * 1024;
        assert!(call("checkExportSize", &json!({"sizes": [40 * mb, 40 * mb]}), &[]).is_ok());
        assert!(call("checkExportSize", &json!({"sizes": [40 * mb, 40 * mb + 1]}), &[]).is_err() && call("checkExportSize", &json!({"sizes": [-1]}), &[]).is_err());
    }
}
