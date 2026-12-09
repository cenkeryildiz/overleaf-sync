// SPDX-License-Identifier: AGPL-3.0-only
//! RC-07 GitHub snapshots: the pure rules for the manifest (built from facts the page already hashed), its canonical digest, the review file's
//! bytes and the checks on a manifest read back from GitHub. File I/O, Blobs, hashing of file bytes and the helper calls stay in JS; the native
//! helper links this module for the constants and `is_sha256`. The digest and the manifest text are byte-identical to the former JavaScript
//! (paths sort by UTF-16 code unit, as JavaScript did, so snapshots already on GitHub keep verifying).
use serde_json::{json, Map, Value};

mod sync; // GH-03: the durable save queue, retry policy and who saves for a shared project
mod remove; // GH-08: which removals and handovers this account may use
mod people; // GH-05: who has access to the repository and what this person may do about it
pub mod history; // GH-07: checkpoint pages, what a restore changes, read limits (shared with the helper and the agent policy)

pub const META: &str = ".latex-local/";
pub const HISTORY: &str = ".latex-local/history.json";
pub const PDF: &str = ".latex-local/output.pdf";
pub const REVIEW: &str = ".latex-local/review.json";
pub const SNAPSHOT: &str = ".latex-local/snapshot.json";
pub const MARKER: &str = ".latex-local/project.json";
/// Names LaTeX Local keeps for its own files; a project file may not use them.
pub const RESERVED: [&str; 5] = [HISTORY, PDF, REVIEW, SNAPSHOT, MARKER];
pub const MAX_FILES: usize = 1000;
pub const MAX_TOTAL: u64 = 96 * 1024 * 1024;
const MAX_HISTORY: u64 = 12 * 1024 * 1024; // counted in characters (UTF-16 units), as the page counted them
const COMPILERS: [&str; 3] = ["pdflatex", "xelatex", "lualatex"];
const INVALID: &str = "The snapshot on GitHub is not valid; nothing was opened";
const MAX_SAFE: u64 = (1 << 53) - 1;
const EXCLUDED: [&str; 5] = ["SyncTeX and compile log (made again by compiling)", "saved research-cell outputs", "installed TeX packages", "private chat", "tokens, keys, passcodes, device paths and permissions"];
// The key order of the manifest file (nested keys never share a name with top-level ones, and their relative order agrees).
const KEY_ORDER: [&str; 20] = ["format", "version", "main", "compiler", "folders", "files", "history", "pdf", "review", "digest", "complete", "omitted", "excluded", "path", "size", "sha256", "entries", "source", "stale", "imported"];

/// A project path: no backslash, colon or control character, 1024 UTF-16 units at most, no empty, `.` or `..` part.
pub fn safe_path(path: &str) -> bool {
    !path.is_empty() && path.encode_utf16().count() <= 1024 && !path.chars().any(|c| c == '\\' || c == ':' || c < ' ' || c == '\x7f') && path.split('/').all(|p| !p.is_empty() && p != "." && p != "..")
}
pub fn is_sha256(value: &str) -> bool { value.len() == 64 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) }
fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering { a.encode_utf16().cmp(b.encode_utf16()) }
fn truthy(v: &Value) -> bool { match v { Value::Null => false, Value::Bool(b) => *b, Value::Number(n) => n.as_f64() != Some(0.0), Value::String(s) => !s.is_empty(), _ => true } }
fn safe_int(v: &Value) -> bool { v.as_u64().is_some_and(|n| n <= MAX_SAFE) || v.as_i64().is_some_and(|n| n.unsigned_abs() <= MAX_SAFE) }
fn hex64(v: &Value) -> bool { v.as_str().is_some_and(is_sha256) }
fn safe_str(v: &Value) -> bool { v.as_str().is_some_and(safe_path) }

/// The canonical digest of a snapshot description: fixed field order, sorted lists, no timestamps. Accepts a stored (untrusted) manifest.
pub fn digest_of(m: &Value) -> Result<String, String> {
    let files: Vec<Value> = m["files"].as_array().ok_or("Invalid snapshot description")?.iter().map(|f| json!([f["path"], f["size"], f["sha256"]])).collect();
    let pdf = if truthy(&m["pdf"]) { json!([m["pdf"]["sha256"], m["pdf"]["source"], truthy(&m["pdf"]["stale"]), truthy(&m["pdf"]["imported"])]) } else { Value::Null };
    let canonical = json!([1, m["main"], m["compiler"], m["folders"], files, m["history"]["sha256"], pdf, m["review"]["sha256"]]);
    Ok(crate::sha256_hex(canonical.to_string().as_bytes()))
}

/// The public log as the file it is stored in: sorted keys inside every entry, one entry per line, so every replica writes the same bytes.
pub fn review_json(entries: &Value) -> Result<String, String> {
    let lines: Vec<String> = entries.as_array().ok_or("Invalid review log")?.iter().map(Value::to_string).collect(); // Map keeps keys sorted
    Ok(format!("{{\"format\":\"latex-local-review\",\"version\":1,\"entries\":[\n{}\n]}}\n", lines.join(",\n")))
}

/// JSON.stringify(value, null, 1) with the manifest's key order.
fn pretty(v: &Value, depth: usize, out: &mut String) {
    let pad = |out: &mut String, d: usize| { out.push('\n'); out.extend(std::iter::repeat(' ').take(d)); };
    match v {
        Value::Array(a) if !a.is_empty() => {
            out.push('[');
            for (i, x) in a.iter().enumerate() { if i > 0 { out.push(','); } pad(out, depth + 1); pretty(x, depth + 1, out); }
            pad(out, depth); out.push(']');
        }
        Value::Object(o) if !o.is_empty() => {
            let rank = |k: &str| KEY_ORDER.iter().position(|x| *x == k).unwrap_or(usize::MAX);
            let mut keys: Vec<&String> = o.keys().collect(); keys.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| a.cmp(b)));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() { if i > 0 { out.push(','); } pad(out, depth + 1); out.push_str(&Value::String(k.clone()).to_string()); out.push_str(": "); pretty(&o[k], depth + 1, out); }
            pad(out, depth); out.push('}');
        }
        _ => out.push_str(&v.to_string()),
    }
}

fn fail<T>(message: &str) -> Result<T, String> { Err(message.into()) }
fn size_of(v: &Value) -> u64 { v["size"].as_u64().unwrap_or(0) }

/// Builds the manifest of a snapshot from facts the page already hashed. args: { main, compiler, folders, files: [{ path, size, sha256, ok }], history: { size, sha256, chars } | null,
/// review: { size, sha256, entries, dropped } | null, pdf: { size, sha256, source, stale, imported } | null }. Returns { text, digest, complete, omitted, total }.
pub fn build(args: &Value) -> Result<Value, String> {
    let (main, compiler) = (&args["main"], &args["compiler"]);
    let files = args["files"].as_array().filter(|f| !f.is_empty() && f.len() <= MAX_FILES).ok_or("A GitHub snapshot holds 1 to 1000 project files")?;
    if !safe_str(main) || !compiler.as_str().is_some_and(|c| COMPILERS.contains(&c)) { return fail("The project settings are not valid"); }
    let (mut seen, mut entries, mut total) = (std::collections::HashSet::new(), Vec::new(), 0u64);
    for file in files {
        let path = file["path"].as_str().filter(|p| safe_path(p) && !seen.contains(*p) && file["ok"] == true).ok_or("The project has an invalid or duplicate file name")?;
        if RESERVED.contains(&path) { return Err(format!("{path} is a name LaTeX Local keeps for its own GitHub files. Rename it before saving")); }
        seen.insert(path);
        total += size_of(file);
        if total > MAX_TOTAL { return fail("The project is larger than the 96 MB that GitHub storage accepts here. Nothing was uploaded"); }
        entries.push((path, file));
    }
    entries.sort_by(|a, b| utf16_order(a.0, b.0));
    let mut implied = std::collections::HashSet::new();
    for (path, _) in &entries { for (at, _) in path.match_indices('/') { if at > 0 { implied.insert(&path[..at]); } } }
    let mut folders: Vec<&str> = args["folders"].as_array().map(|a| a.iter().filter_map(Value::as_str).filter(|f| safe_path(f) && !implied.contains(f) && !seen.contains(f)).collect()).unwrap_or_default();
    folders.sort_by(|a, b| utf16_order(a, b)); folders.dedup(); // only the empty ones: Git cannot hold an empty folder
    let mut omitted: Vec<String> = Vec::new();
    let mut manifest = Map::new();
    let part = |v: &Value, keys: &[&str]| Value::Object(keys.iter().map(|k| (k.to_string(), v[*k].clone())).collect());
    let history = &args["history"];
    let history = if history.is_object() && history["chars"].as_u64().is_some_and(|n| n <= MAX_HISTORY) { total += size_of(history); part(history, &["size", "sha256"]) } else { omitted.push("edit history (unavailable or too large)".into()); Value::Null };
    let review = &args["review"];
    let review = if review.is_object() {
        if review["dropped"].as_u64().is_some_and(|n| n > 0) { omitted.push(format!("part of the review log ({} entries over the limit or not valid)", review["dropped"])); }
        total += size_of(review); part(review, &["size", "sha256", "entries"])
    } else { Value::Null };
    let pdf = &args["pdf"];
    let pdf = if pdf.is_object() { total += size_of(pdf); json!({"size": pdf["size"], "sha256": pdf["sha256"], "source": pdf["source"], "stale": truthy(&pdf["stale"]), "imported": truthy(&pdf["imported"])}) } else { Value::Null };
    if total > MAX_TOTAL { return fail("The project, its PDF and its history together are larger than the 96 MB that GitHub storage accepts here. Nothing was uploaded"); }
    for (k, v) in [("format", json!("latex-local-snapshot")), ("version", json!(1)), ("main", main.clone()), ("compiler", compiler.clone()), ("folders", json!(folders)),
        ("files", Value::Array(entries.iter().map(|(p, f)| json!({"path": p, "size": f["size"], "sha256": f["sha256"]})).collect())), ("history", history), ("pdf", pdf), ("review", review)] { manifest.insert(k.into(), v); }
    let mut manifest = Value::Object(manifest);
    let digest = digest_of(&manifest)?;
    let complete = omitted.is_empty();
    for (k, v) in [("digest", json!(digest)), ("complete", json!(complete)), ("omitted", json!(omitted)), ("excluded", json!(EXCLUDED))] { manifest[k] = v; }
    let mut text = String::new(); pretty(&manifest, 0, &mut text); text.push('\n');
    Ok(json!({"text": text, "digest": digest, "complete": complete, "omitted": omitted, "total": total}))
}

/// The checks on a manifest read from GitHub, before any file is trusted: shape, limits, safe unreserved unique paths, the main file among them.
/// `review_max` is the largest review file the room's limits allow.
pub fn check(m: &Value, review_max: u64) -> Result<(), String> {
    let list = |v: &Value| v.as_array().filter(|a| a.len() <= MAX_FILES).map(|a| a.len());
    let review = &m["review"];
    let ok = m["format"] == "latex-local-snapshot" && m["version"].as_u64() == Some(1) && safe_str(&m["main"]) && m["compiler"].as_str().is_some_and(|c| COMPILERS.contains(&c))
        && list(&m["files"]).is_some_and(|n| n >= 1) && list(&m["folders"]).is_some() && m["folders"].as_array().unwrap().iter().all(safe_str) && hex64(&m["digest"])
        && (review.is_null() || (safe_int(&review["size"]) && review["size"].as_u64().is_some_and(|n| n <= review_max) && hex64(&review["sha256"]) && safe_int(&review["entries"])));
    if !ok { return fail(INVALID); }
    let mut paths = std::collections::HashSet::new();
    for item in m["files"].as_array().unwrap() {
        let path = item["path"].as_str().filter(|p| safe_path(p) && !RESERVED.contains(p) && !paths.contains(*p) && safe_int(&item["size"]) && hex64(&item["sha256"])).ok_or(INVALID)?;
        paths.insert(path);
    }
    if !paths.contains(m["main"].as_str().unwrap()) { return fail(INVALID); }
    Ok(())
}

/// GH-06: reviewing a conflict, which version is missing here and comes in. `local`: the GitHub commit this computer last had in common
/// (null if none); `remote`: GitHub's head now; `base`: the conflict's recorded common version (null if none, or if its record is not valid).
/// This computer has the head: the conflict's version comes in. It is where the conflict came from (it still has the base, or neither has
/// one): the head comes in. Anything else would merge from a wrong base, so it is refused until this computer is up to date.
pub fn review_side(a: &Value) -> Result<Value, String> {
    fn commit(v: &Value) -> Result<Option<&str>, String> { match v { Value::Null => Ok(None), Value::String(s) if s.len() == 40 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => Ok(Some(s)), _ => Err("Invalid commit".into()) } }
    let (local, remote, base) = (commit(&a["local"])?, commit(&a["remote"])?.ok_or("Invalid commit")?, if a["valid"] == true { commit(&a["base"])? } else { None });
    if local == Some(remote) { return Ok(json!({"incoming": "conflict"})); }
    if local == base { return Ok(json!({"incoming": "head"})); }
    Err("This computer has an older version from GitHub. Save to GitHub first, then review the conflict again".into())
}

pub fn call(name: &str, args: &Value, _bytes: &[u8]) -> crate::Output {
    let value = match name {
        "digest" => json!({"digest": digest_of(args)?}),
        "review_json" => json!({"text": review_json(&args["entries"])?}),
        "build" => build(args)?,
        "review_side" => review_side(args)?,
        "check" => { check(&args["manifest"], args["reviewMax"].as_u64().ok_or("Invalid review limit")?)?; json!({}) }
        n if n.starts_with("sync_") => return sync::call(&n[5..], args),
        n if n.starts_with("people_") => return people::call(&n[7..], args),
        n if n.starts_with("remove_") => return remove::call(&n[7..], args),
        n if n.starts_with("history_") => return history::call(&n[8..], args),
        _ => return Err(format!("Unknown github operation: {name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    // Golden values produced by the former JavaScript (buildSnapshot/digestOf/reviewJson) for the same project; "\u{1F600}.tex" sorts before "\u{FF5E}.tex" by UTF-16 unit.
    const GOLD_TEXT: &str = "{\n \"format\": \"latex-local-snapshot\",\n \"version\": 1,\n \"main\": \"main.tex\",\n \"compiler\": \"xelatex\",\n \"folders\": [\n  \"empty\"\n ],\n \"files\": [\n  {\n   \"path\": \"figs/a.bin\",\n   \"size\": 4,\n   \"sha256\": \"3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56\"\n  },\n  {\n   \"path\": \"main.tex\",\n   \"size\": 11,\n   \"sha256\": \"d40f1d803b3f6e4db8c3a14e43e9a4182ed3a19642e936439321b9d6cb2d99f3\"\n  },\n  {\n   \"path\": \"ü/é/x.tex\",\n   \"size\": 0,\n   \"sha256\": \"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\"\n  },\n  {\n   \"path\": \"😀.tex\",\n   \"size\": 1,\n   \"sha256\": \"ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb\"\n  },\n  {\n   \"path\": \"～.tex\",\n   \"size\": 1,\n   \"sha256\": \"3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d\"\n  }\n ],\n \"history\": {\n  \"size\": 14,\n  \"sha256\": \"d801aa1fb7ddcc330a5e3173372ea6af4a3d08ec58074478e85aa5603e926658\"\n },\n \"pdf\": {\n  \"size\": 10,\n  \"sha256\": \"8d9b52ffa64f0175539b161609e57d54cda16015803cc2702e5fab7dd187ee82\",\n  \"source\": \"abababababababababababababababababababababababababababababababab\",\n  \"stale\": true,\n  \"imported\": false\n },\n \"review\": {\n  \"size\": 174,\n  \"sha256\": \"6099130bc7ff8bbb34d6fd138a29ff5520e76f437ce5ba6c7f4eb33546a9e686\",\n  \"entries\": 1\n },\n \"digest\": \"37845b51af9bce9e41e4710872af940bf31c9921a1633c00a64f916b42829ce0\",\n \"complete\": true,\n \"omitted\": [],\n \"excluded\": [\n  \"SyncTeX and compile log (made again by compiling)\",\n  \"saved research-cell outputs\",\n  \"installed TeX packages\",\n  \"private chat\",\n  \"tokens, keys, passcodes, device paths and permissions\"\n ]\n}\n";
    const GOLD_DIGEST: &str = "37845b51af9bce9e41e4710872af940bf31c9921a1633c00a64f916b42829ce0";
    fn facts() -> Value {
        let f = |p: &str, size: u64, sha: &str| json!({"path": p, "ok": true, "size": size, "sha256": sha});
        json!({"main": "main.tex", "compiler": "xelatex", "folders": ["empty", "figs", "ü/é"], "files": [
            f("main.tex", 11, "d40f1d803b3f6e4db8c3a14e43e9a4182ed3a19642e936439321b9d6cb2d99f3"), f("figs/a.bin", 4, "3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56"),
            f("\u{FF5E}.tex", 1, "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d"), f("ü/é/x.tex", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
            f("\u{1F600}.tex", 1, "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb")],
            "history": {"size": 14, "sha256": "d801aa1fb7ddcc330a5e3173372ea6af4a3d08ec58074478e85aa5603e926658", "chars": 14},
            "review": {"size": 174, "sha256": "6099130bc7ff8bbb34d6fd138a29ff5520e76f437ce5ba6c7f4eb33546a9e686", "entries": 1, "dropped": 0},
            "pdf": {"size": 10, "sha256": "8d9b52ffa64f0175539b161609e57d54cda16015803cc2702e5fab7dd187ee82", "source": "ab".repeat(32), "stale": true, "imported": false}})
    }
    #[test]
    fn manifest_text_and_digest_match_the_javascript() {
        let built = build(&facts()).unwrap();
        assert_eq!(built["text"], GOLD_TEXT); assert_eq!(built["digest"], GOLD_DIGEST); assert_eq!(built["total"], 215); assert_eq!(built["complete"], true);
        let manifest: Value = serde_json::from_str(GOLD_TEXT).unwrap();
        assert_eq!(digest_of(&manifest).unwrap(), GOLD_DIGEST);
        check(&manifest, 2 * 1024 * 1024 + 16384).unwrap();
    }
    #[test]
    fn review_file_matches_the_javascript() {
        let entries = json!([{"k": "chat", "seq": 1, "by": "a\"b", "at": 1700000000000u64, "id": format!("{}.r1", "0".repeat(32)), "text": "hi \u{2028} \u{e9}\n"}]);
        assert_eq!(review_json(&entries).unwrap(), "{\"format\":\"latex-local-review\",\"version\":1,\"entries\":[\n{\"at\":1700000000000,\"by\":\"a\\\"b\",\"id\":\"00000000000000000000000000000000.r1\",\"k\":\"chat\",\"seq\":1,\"text\":\"hi \u{2028} é\\n\"}\n]}\n");
        assert_eq!(review_json(&json!([])).unwrap(), "{\"format\":\"latex-local-review\",\"version\":1,\"entries\":[\n\n]}\n");
    }
    #[test]
    fn limits_and_names_are_refused_with_the_same_messages() {
        let mut f = facts();
        f["files"].as_array_mut().unwrap().push(json!({"path": SNAPSHOT, "ok": true, "size": 1, "sha256": "x"}));
        assert!(build(&f).unwrap_err().contains("keeps for its own GitHub files"));
        let mut f = facts(); f["files"][0]["path"] = json!("../x"); assert!(build(&f).unwrap_err().contains("invalid or duplicate"));
        let mut f = facts(); f["files"][1]["path"] = json!("main.tex"); assert!(build(&f).unwrap_err().contains("invalid or duplicate"));
        let mut f = facts(); f["files"][1]["ok"] = json!(false); assert!(build(&f).unwrap_err().contains("invalid or duplicate"));
        let mut f = facts(); f["files"][0]["size"] = json!(MAX_TOTAL + 1); assert!(build(&f).unwrap_err().contains("96 MB"));
        let mut f = facts(); f["compiler"] = json!("tex"); assert_eq!(build(&f).unwrap_err(), "The project settings are not valid");
        let mut f = facts(); f["files"] = json!([]); assert!(build(&f).unwrap_err().contains("1 to 1000"));
        let mut f = facts(); f["history"]["chars"] = json!(MAX_HISTORY + 1); f["review"]["dropped"] = json!(2);
        let built = build(&f).unwrap(); assert_eq!(built["complete"], false);
        assert_eq!(built["omitted"], json!(["edit history (unavailable or too large)", "part of the review log (2 entries over the limit or not valid)"]));
    }
    #[test]
    fn stored_manifests_are_checked() {
        let good: Value = serde_json::from_str(GOLD_TEXT).unwrap();
        let bad = |edit: &dyn Fn(&mut Value)| { let mut m = good.clone(); edit(&mut m); assert_eq!(check(&m, 1 << 21).unwrap_err(), INVALID); };
        bad(&|m| m["version"] = json!(2)); bad(&|m| m["main"] = json!("nope.tex")); bad(&|m| m["compiler"] = json!("tex")); bad(&|m| m["digest"] = json!("AB"));
        bad(&|m| m["files"][0]["path"] = json!(SNAPSHOT)); bad(&|m| m["files"][0]["path"] = json!("a/../b")); bad(&|m| m["files"][1] = m["files"][0].clone());
        bad(&|m| m["files"][0]["size"] = json!(-1.5)); bad(&|m| m["folders"] = json!(["a\\b"])); bad(&|m| m["review"]["size"] = json!(1 << 30)); bad(&|m| m["files"] = json!([]));
        assert!(safe_path("a/b.tex") && !safe_path("") && !safe_path("a//b") && !safe_path("a:b") && !safe_path(&"x".repeat(1025)) && !safe_path("a\u{7f}"));
        assert_eq!(call("check", &json!({"manifest": good}), &[]).unwrap_err(), "Invalid review limit");
    }
    #[test]
    fn review_side_brings_in_the_missing_version_and_refuses_a_wrong_base() {
        let (h, b, o) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
        let side = |local: Value, base: Value, valid: bool| review_side(&json!({"local": local, "remote": h, "base": base, "valid": valid}));
        assert_eq!(side(json!(h), json!(b), true).unwrap()["incoming"], "conflict", "this computer has GitHub's head");
        assert_eq!(side(json!(b), json!(b), true).unwrap()["incoming"], "head", "this computer is where the conflict came from");
        assert_eq!(side(Value::Null, Value::Null, true).unwrap()["incoming"], "head", "no common version on either side");
        assert_eq!(side(Value::Null, json!(b), false).unwrap()["incoming"], "head", "an invalid record claims no base");
        assert!(side(json!(o), json!(b), true).unwrap_err().contains("older version"));
        assert!(side(json!(b), json!(b), false).is_err(), "a base from an invalid record is never trusted");
        assert!(side(json!("x"), Value::Null, true).is_err() && review_side(&json!({"local": h})).is_err());
    }
}
