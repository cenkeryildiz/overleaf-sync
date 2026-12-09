// SPDX-License-Identifier: AGPL-3.0-only
//! The offline project store (browser IndexedDB): what may be created, edited, renamed, removed or restored, and the state that results.
//! The host reads the stored records, passes file metadata (path, revision, size) and applies the returned plan inside one transaction.
use super::*;
use serde_json::{json, Map};

const COMPILERS: [&str; 3] = ["pdflatex", "xelatex", "lualatex"];
const MAX_ENTRIES: usize = 1000;
const MAX_PDF: f64 = 16.0 * 1024.0 * 1024.0;
const BAD_BASE64: &str = "The string to be decoded is not correctly encoded.";
const NAME_ERROR: &str = "Enter a project name of 1–200 characters";

pub(super) fn call(name: &str, a: &Value) -> Option<R> {
    Some(match name {
        "workspace_id" => if a["value"].as_str().is_some_and(is_uuid) { Ok(Value::Null) } else { fail("Invalid local project") },
        "project_name" => project_name(&a["name"]).map(|_| Value::Null).ok_or_else(|| NAME_ERROR.to_owned()),
        "create_check" => create_check(a),
        "native_check" => native_check(a),
        "pdf_check" => pdf_check(a),
        "output_check" => output_check(a),
        "local_check" => local_check(a),
        "save_check" => if is_id(&a["file"]["doc"]) && is_path(&a["file"]["path"]) { text_ok("edit", &a["text"]) } else { fail("Unsupported local source edit") },
        "save_current" => save_current(a),
        "save_size" => save_size(a),
        "add_check" => if matches!(a["kind"].as_str(), Some("doc" | "folder")) && is_path(&a["name"]) { Ok(Value::Null) } else { fail("Invalid local file or folder") },
        "add_decide" => add_decide(a),
        "change_kind" => if matches!(a["kind"].as_str(), Some("relocate" | "remove" | "put" | "restore" | "settings")) { Ok(Value::Null) } else { fail("Invalid local project action") },
        "change" => change(a),
        "structure" => structure(a),
        "files_match" => files_match(a),
        "meta_check" => meta_check(a),
        _ => return None,
    })
}

/// Size of a file the host measured (UTF-8 length of text, decoded length of base64); `null` means the base64 did not decode.
fn size(v: &Value) -> Result<u64, String> { v.as_u64().ok_or_else(|| BAD_BASE64.to_owned()) }

fn create_check(a: &Value) -> R {
    let p = &a["payload"];
    if !is_id(&a["account"]) || !is_id(&a["project"]) || p["user"] != a["account"] || p["project"] != a["project"] { return fail("Offline preparation identity changed"); }
    let source = &p["source"];
    if source.is_null() || !is_path(&source["main"]) || !source["compiler"].as_str().is_some_and(|c| COMPILERS.contains(&c)) || !source["resources"].is_array()
        || arr(&source["resources"]).len() > MAX_ENTRIES || !p["documents"].is_array() { return fail("Invalid offline project"); }
    let mut documents = Names::default();
    for d in arr(&p["documents"]) {
        if !is_path(&d["path"]) || !is_id(&d["id"]) || count(&d["version"]).is_none() || !documents.insert(d["path"].as_str().unwrap_or("")) { return fail("Invalid document identity"); }
    }
    let (mut keys, mut bytes) = (Names::default(), 0u64);
    for f in arr(&source["resources"]) {
        if !is_path(&f["path"]) || keys.has(f["path"].as_str().unwrap_or("")) || (f["text"] == true) == (f["binary"] == true) { return fail("Invalid project file"); }
        let path = f["path"].as_str().unwrap_or(""); keys.insert(path);
        bytes += size(&f["size"])?;
        if bytes > WORKSPACE_BYTES || (documents.has(path) && f["text"] != true) { return fail("Project exceeds offline limits"); }
    }
    if !keys.has(source["main"].as_str().unwrap_or("")) || documents.iter().any(|d| !keys.has(d)) { return fail("Project files are incomplete"); }
    let mut folders = Names::from_values(arr(&a["folders"]));
    let snapshot: Vec<String> = keys.iter().chain(folders.clone().iter()).cloned().collect();
    for name in &snapshot {
        if !is_path(&json!(name)) { return fail("Invalid project folder"); }
        let mut parts: Vec<&str> = name.split('/').collect(); parts.pop();
        while !parts.is_empty() { let parent = parts.join("/"); if keys.has(&parent) { return fail("A project file cannot also be a folder"); } folders.insert(&parent); parts.pop(); }
    }
    if folders.iter().any(|f| keys.has(f)) || keys.len() + folders.len() > MAX_ENTRIES { return fail("Invalid project file and folder count"); }
    Ok(json!({ "bytes": bytes, "folders": folders.to_vec() }))
}
/// Editor metadata copied from the server page: names, sizes and public asset paths only; never tokens, sessions or analytics.
fn native_check(a: &Value) -> R {
    let n = &a["native"];
    let public = |v: &Value| v.as_str().is_some_and(|s| ["/js/", "/stylesheets/", "/fonts/"].iter().any(|p| s.starts_with(p)));
    let meta_ok = |m: &Value| m["name"].as_str().is_some_and(|s| s.strip_prefix("ol-").is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        && !["csrf", "token", "session", "analytics"].iter().any(|w| s.to_ascii_lowercase().contains(w))) && m["content"].is_string();
    if !n["meta"].is_array() || arr(&n["meta"]).len() > 256 || !n["scripts"].is_array() || arr(&n["scripts"]).len() > 256 || !n["styles"].is_array() || arr(&n["styles"]).len() > 64
        || a["size"].as_f64().is_none_or(|s| s > 4.0 * 1024.0 * 1024.0) || !arr(&n["meta"]).iter().all(meta_ok)
        || !arr(&n["scripts"]).iter().chain(arr(&n["styles"])).all(public) { return fail("Invalid native editor metadata"); }
    Ok(Value::Null)
}

/// A PDF is a Blob of at most 16 MB that starts with `%PDF-`. `context` picks the message the person already knows.
fn pdf_check(a: &Value) -> R {
    let p = &a["pdf"];
    if p["blob"] == true && p["size"].as_f64().is_some_and(|s| s <= MAX_PDF) && p["magic"].as_str() == Some("%PDF-") { return Ok(Value::Null); }
    fail(if a["context"] == "view" { "Choose a PDF of at most 16 MB" } else { "Invalid saved PDF" })
}
fn output_check(a: &Value) -> R {
    let (p, s) = (&a["pdf"], &a["synctex"]);
    if p["blob"] == true && p["size"].as_f64().is_some_and(|n| n <= MAX_PDF) && p["magic"].as_str() == Some("%PDF-") && s["bytes"] == true
        && s["length"].as_f64().is_some_and(|n| n <= 8.0 * 1024.0 * 1024.0) && a["digest"].as_str().is_some_and(|d| d.len() == 64 && d.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))) { return Ok(Value::Null); }
    fail("Invalid compiled output")
}

/// A new local-only project: a native editor bundle, a valid name, valid folders and a text main document among the files.
fn local_check(a: &Value) -> R {
    if count(&a["native"]["scripts"]).is_none_or(|n| n == 0.0) || count(&a["native"]["meta"]).is_none_or(|n| n == 0.0) { return fail("The bundled native editor is unavailable"); }
    project_name(&a["name"]).ok_or(NAME_ERROR)?;
    if !a["folders"].is_array() || arr(&a["folders"]).len() > MAX_ENTRIES || !arr(&a["folders"]).iter().all(is_path) { return fail("Invalid local folders"); }
    if !arr(&a["resources"]).iter().any(|f| f["path"] == a["main"] && f["text"] == true) { return fail("Choose a text source as the main document"); }
    Ok(Value::Null)
}

/// A save is applied only to the exact file revision the editor last read.
fn save_current(a: &Value) -> R {
    let (f, c) = (&a["file"], &a["current"]);
    if c.is_null() || c["doc"] != f["doc"] || c["revision"] != f["revision"] { return fail("Another tab saved this file. Your unsaved text is retained here; export it before reloading."); }
    Ok(Value::Null)
}
/// New project size after a save. Projects stored before sizes were kept have none: the host recounts and asks again.
fn save_size(a: &Value) -> R {
    let Some(bytes) = count(&a["bytes"]) else { return Ok(json!({ "recount": true })); };
    let next = bytes + a["newSize"].as_f64().unwrap_or(0.0) - a["oldSize"].as_f64().unwrap_or(0.0);
    if next + a["deletedBytes"].as_f64().unwrap_or(0.0) > WORKSPACE_BYTES as f64 { return fail("Project exceeds the supported local storage size. Export your unsaved text."); }
    Ok(json!({ "size": next }))
}

fn add_decide(a: &Value) -> R {
    let (name, kind) = (a["name"].as_str().unwrap_or(""), a["kind"].as_str().unwrap_or(""));
    let files: Vec<&str> = arr(&a["files"]).iter().filter_map(Value::as_str).collect();
    let mut folders = Names::from_values(arr(&a["folders"]));
    for f in &files { folders.insert_parents(f); }
    let parent = name.split('/').rev().skip(1).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("/");
    if !parent.is_empty() && !folders.has(&parent) { return fail("Local parent folder is missing"); }
    if folders.has(name) || files.contains(&name) { return fail("A file or folder with this name already exists"); }
    let deleted: f64 = arr(&a["deleted"]).iter().map(|d| counter(&d["files"]) + counter(&d["folders"])).sum();
    if files.len() as f64 + folders.len() as f64 + deleted >= MAX_ENTRIES as f64 { return fail("Project exceeds the supported file and folder limit"); }
    let mut all = folders.to_vec(); all.push(name.to_owned());
    Ok(json!({ "structure": counter(&a["structure"]) + 1.0, "folders": (kind == "folder").then_some(all) }))
}

/// The project was changed by another tab (or is gone) since the page read it. `intent` picks the message.
fn structure(a: &Value) -> R {
    let held = counter(&a["held"]);
    if !a["current"].is_null() && counter(&a["current"]) == held { return Ok(Value::Null); }
    fail(match (a["intent"].as_str(), a["current"].is_null()) {
        (Some("output"), true) => "Local project is missing",
        (Some("output"), false) => "Project settings or files changed during compilation. Compile again.",
        (Some("add"), _) => "Another tab changed the project files. Reload before creating a file.",
        (Some("change"), _) => "Another tab changed this project. Reload before changing files or settings.",
        _ => "Another tab changed this project. Reload before opening the PDF.",
    })
}
/// The files a compile or action started from are still exactly the stored files.
fn files_match(a: &Value) -> R {
    let (e, c) = (arr(&a["expected"]), arr(&a["current"]));
    if c.len() != e.len() || c.iter().any(|f| !e.iter().any(|o| o["path"] == f["path"] && o["revision"] == f["revision"])) { return fail("Source changed during compilation. Compile again."); }
    Ok(Value::Null)
}

fn meta_check(a: &Value) -> R {
    let limit = match a["key"].as_str() { Some("review") => 2.5 * 1024.0 * 1024.0, Some("github") => 64.0 * 1024.0, Some("room") => 12.0 * 1024.0 * 1024.0, _ => -1.0 };
    if limit < 0.0 || !a["workspace"].as_str().is_some_and(|w| is_uuid(w) || is_id(&a["workspace"])) { return fail("Invalid local project record"); }
    if a["value"] != "null" && (a["value"] != "object" || a["size"].as_f64().is_none_or(|s| s > limit)) { return fail("The record is too large to keep with the project"); }
    Ok(Value::Null)
}

// ---- change: relocate, remove, put, restore, settings -------------------------------------------------------------------------------

#[derive(Clone)]
enum Src { Prev(usize), Deleted(usize, usize), New }
#[derive(Clone)]
struct F { src: Src, path: String, rev: f64, doc: bool, size: Option<u64> }
struct Entry { keep: Option<usize>, id: String, prev: Vec<usize>, sizes: Vec<Option<u64>>, folders: Vec<String>, removed_at: Value }

fn meta(v: &Value, src: Src) -> F { F { src, path: v["path"].as_str().unwrap_or("").to_owned(), rev: counter(&v["revision"]), doc: v["doc"] == true, size: v["size"].as_u64() } }
fn rename(name: &str, from: &str, to: &str) -> String { if name == from || name.starts_with(&format!("{from}/")) { format!("{to}{}", &name[from.len()..]) } else { name.to_owned() } }
fn inside(name: &str, from: &str) -> bool { name == from || name.starts_with(&format!("{from}/")) }

fn change(a: &Value) -> R {
    let (act, cur) = (&a["action"], &a["current"]);
    let prev: Vec<F> = arr(&a["files"]).iter().enumerate().map(|(i, f)| meta(f, Src::Prev(i))).collect();
    let expected = arr(&a["expected"]);
    let revisions: std::collections::HashMap<&str, f64> = expected.iter().map(|f| (f["path"].as_str().unwrap_or(""), counter(&f["revision"]))).collect();
    if prev.len() != expected.len() || prev.iter().any(|f| revisions.get(f.path.as_str()) != Some(&f.rev)) { return fail("Source changed. Reload before changing project files."); }
    let mut files = prev.clone();
    let mut folders = Names::from_values(arr(&cur["folders"]));
    let mut deleted: Vec<Entry> = arr(&cur["deleted"]).iter().enumerate().map(|(i, d)| Entry { keep: Some(i), id: d["id"].as_str().unwrap_or("").to_owned(), prev: vec![],
        sizes: arr(&d["files"]).iter().map(|f| f["size"].as_u64()).collect(), folders: arr(&d["folders"]).iter().filter_map(Value::as_str).map(str::to_owned).collect(), removed_at: Value::Null }).collect();
    let (mut main, mut compiler, mut name) = (cur["main"].clone(), cur["compiler"].clone(), Value::Null);
    let from = act["from"].as_str().unwrap_or("");
    let kind = act["kind"].as_str().unwrap_or("");
    let mut preferences = false;
    match kind {
        "relocate" | "remove" => {
            if !is_path(&act["from"]) || (!folders.has(from) && !files.iter().any(|f| f.path == from)) { return fail("Local file or folder is missing"); }
            if kind == "remove" {
                if inside(main.as_str().unwrap_or(""), from) { return fail("Choose another main document before deleting this one"); }
                let gone: Vec<usize> = files.iter().filter(|f| inside(&f.path, from)).filter_map(|f| if let Src::Prev(i) = f.src { Some(i) } else { None }).collect();
                deleted.push(Entry { keep: None, id: a["ids"]["removal"].as_str().unwrap_or("").to_owned(), sizes: gone.iter().map(|&i| prev[i].size).collect(), prev: gone,
                    folders: folders.iter().filter(|n| inside(n, from)).cloned().collect(), removed_at: a["now"].clone() });
                files.retain(|f| !inside(&f.path, from)); folders = folders.retain(|n| !inside(n, from));
            } else {
                let to = act["to"].as_str().unwrap_or("");
                if !is_path(&act["to"]) || inside(to, from) { return fail("Choose a different valid destination outside this folder"); }
                let parent = to.rsplit_once('/').map_or("", |p| p.0);
                if !parent.is_empty() && !folders.has(parent) { return fail("The destination folder is missing"); }
                if folders.has(to) || files.iter().any(|f| f.path == to) { return fail("A file or folder with this name already exists"); }
                for f in files.iter_mut().filter(|f| inside(&f.path, from)) { f.path = rename(&f.path, from, to); f.rev += 1.0; }
                folders = folders.map(|n| rename(n, from, to)); main = json!(rename(main.as_str().unwrap_or(""), from, to));
            }
        }
        "put" => {
            let f = &act["file"];
            if !is_path(&f["path"]) || (f["text"] == true) == (f["binary"] == true) { return fail("Invalid uploaded file"); }
            if f["text"] == true { text_ok("upload", &f["facts"])?; }
            let path = f["path"].as_str().unwrap_or("");
            if files.iter().any(|o| o.path == path) || folders.has(path) { return fail("A file or folder with this name already exists; rename it before uploading"); }
            files.push(F { src: Src::New, path: path.to_owned(), rev: 0.0, doc: f["text"] == true, size: f["size"].as_u64() });
        }
        "restore" => {
            let id = act["id"].as_str().unwrap_or("");
            let Some(entry) = deleted.iter().position(|e| e.id == id) else { return fail("Deleted copy is missing"); };
            let (entry_files, entry_folders) = (arr(&cur["deleted"][entry]["files"]), &deleted[entry].folders);
            for f in entry_files { let p = f["path"].as_str().unwrap_or(""); if files.iter().any(|o| o.path == p) || folders.has(p) { return fail("Rename the existing file before restoring this copy"); } }
            for n in entry_folders { if files.iter().any(|f| &f.path == n) { return fail("A file blocks this restored folder"); } }
            for (j, f) in entry_files.iter().enumerate() { let mut m = meta(f, Src::Deleted(entry, j)); m.rev += 1.0; files.push(m); }
            for n in entry_folders { folders.insert(n); }
            deleted.retain(|e| e.id != id);
        }
        _ => {
            if let Some(v) = act.get("main") { main = v.clone(); }
            if let Some(v) = act.get("compiler") { compiler = v.clone(); }
            if let Some(v) = act.get("name") { name = json!(project_name(v).ok_or(NAME_ERROR)?); }
            if let Some(p) = act.get("preferences") {
                if p["object"] != true || p["size"].as_f64().is_none_or(|s| s > 65536.0) { return fail("Invalid editor preferences"); }
                if cur["settings"] != true { return fail("Editor settings are unavailable"); }
                preferences = true;
            }
        }
    }
    if !compiler.as_str().is_some_and(|c| COMPILERS.contains(&c)) || !files.iter().any(|f| Some(f.path.as_str()) == main.as_str() && f.doc) { return fail("Choose an existing text main document and supported compiler"); }
    let (mut names, mut bytes, mut deleted_bytes) = (Names::default(), 0u64, 0u64);
    for f in &files {
        if !is_path(&json!(f.path)) || !names.insert(&f.path) { return fail("Conflicting local file paths"); }
        folders.insert_parents(&f.path);
        bytes += f.size.ok_or(BAD_BASE64)?;
    }
    for e in &deleted { for s in &e.sizes { deleted_bytes += s.ok_or(BAD_BASE64)?; } }
    let deleted_count: usize = deleted.iter().map(|e| e.sizes.len() + e.folders.len()).sum();
    if folders.iter().any(|n| !is_path(&json!(n)) || names.has(n)) || names.len() + folders.len() + deleted_count > MAX_ENTRIES || bytes + deleted_bytes > WORKSPACE_BYTES { return fail("Project and recovery copies exceed local file or size limits"); }
    let src = |s: &Src| match s { Src::Prev(i) => json!({ "prev": i }), Src::Deleted(e, f) => json!({ "deleted": [e, f] }), Src::New => json!({ "new": true }) };
    let mut out = Map::new();
    out.insert("structure".into(), json!(counter(&a["structure"]) + 1.0));
    out.insert("main".into(), main); out.insert("compiler".into(), compiler); out.insert("name".into(), name); out.insert("preferences".into(), json!(preferences));
    out.insert("bytes".into(), json!(bytes)); out.insert("deletedBytes".into(), json!(deleted_bytes)); out.insert("folders".into(), json!(folders.to_vec()));
    out.insert("deleted".into(), Value::Array(deleted.iter().map(|e| match e.keep { Some(i) => json!({ "keep": i }), None => json!({ "id": e.id, "files": e.prev, "folders": e.folders, "removedAt": e.removed_at }) }).collect()));
    out.insert("files".into(), Value::Array(files.iter().map(|f| json!({ "src": src(&f.src), "path": f.path, "revision": f.rev,
        "changed": !matches!(f.src, Src::Prev(i) if prev[i].path == f.path && prev[i].rev == f.rev) })).collect()));
    out.insert("delete".into(), json!(prev.iter().filter(|f| !names.has(&f.path)).map(|f| &f.path).collect::<Vec<_>>()));
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(op: &str, args: Value) -> Result<Value, String> { crate::store::call(op, &args, &[]).map(|(v, _)| v) }
    fn id(c: char) -> String { c.to_string().repeat(24) }
    fn payload() -> Value {
        json!({ "account": id('a'), "project": id('b'),
            "payload": { "user": id('a'), "project": id('b'), "source": { "main": "main.tex", "compiler": "pdflatex", "resources": [{ "path": "main.tex", "text": true, "binary": false, "size": 6 }] },
                "documents": [{ "path": "main.tex", "id": id('c'), "version": 7 }] }, "folders": [] })
    }

    #[test]
    fn create_refuses_wrong_identity_unsafe_paths_and_incompatible_projects() {
        let ok = run("create_check", payload()).unwrap(); assert_eq!(ok["bytes"], 6); assert_eq!(ok["folders"], json!([]));
        let mut v = payload(); v["account"] = json!(id('d')); assert_eq!(run("create_check", v).unwrap_err(), "Offline preparation identity changed");
        for path in ["../private", "/absolute", "a//b", "a\\b"] { let mut v = payload(); v["payload"]["source"]["resources"][0]["path"] = json!(path); assert_eq!(run("create_check", v).unwrap_err(), "Invalid project file"); }
        let mut v = payload(); let r = v["payload"]["source"]["resources"][0].clone(); v["payload"]["source"]["resources"].as_array_mut().unwrap().push(r); assert_eq!(run("create_check", v).unwrap_err(), "Invalid project file");
        let mut v = payload(); v["payload"]["documents"][0]["version"] = json!(-1); assert_eq!(run("create_check", v).unwrap_err(), "Invalid document identity");
        let mut v = payload(); v["payload"]["source"]["compiler"] = json!("tex"); assert_eq!(run("create_check", v).unwrap_err(), "Invalid offline project");
        let mut v = payload(); v["payload"]["source"]["resources"][0]["binary"] = json!(true); assert_eq!(run("create_check", v).unwrap_err(), "Invalid project file");
        let mut v = payload(); v["payload"]["source"]["resources"][0]["size"] = Value::Null; assert_eq!(run("create_check", v).unwrap_err(), BAD_BASE64);
        let mut v = payload(); v["payload"]["source"]["resources"][0]["size"] = json!(65 * 1024 * 1024); assert_eq!(run("create_check", v).unwrap_err(), "Project exceeds offline limits");
        let mut v = payload(); v["payload"]["source"]["main"] = json!("other.tex"); assert_eq!(run("create_check", v).unwrap_err(), "Project files are incomplete");
        // A text document that is really binary, folders colliding with files, and parent folders derived from paths.
        let mut v = payload(); v["payload"]["source"]["resources"].as_array_mut().unwrap().push(json!({ "path": "d/x.png", "text": false, "binary": true, "size": 3 }));
        v["payload"]["documents"].as_array_mut().unwrap().push(json!({ "path": "d/x.png", "id": id('e'), "version": 0 }));
        assert_eq!(run("create_check", v).unwrap_err(), "Project exceeds offline limits");
        let mut v = payload(); v["payload"]["source"]["resources"].as_array_mut().unwrap().push(json!({ "path": "d/x.png", "text": false, "binary": true, "size": 3 }));
        assert_eq!(run("create_check", v.clone()).unwrap()["folders"], json!(["d"]));
        v["folders"] = json!(["main.tex/sub"]); assert_eq!(run("create_check", v.clone()).unwrap_err(), "A project file cannot also be a folder");
        v["folders"] = json!(["../x"]); assert_eq!(run("create_check", v).unwrap_err(), "Invalid project folder");
    }

    #[test]
    fn native_pdf_output_and_names() {
        let native = json!({ "meta": [{ "name": "ol-user_id", "content": "x" }], "scripts": ["/js/a.js"], "styles": ["/stylesheets/a.css"] });
        assert!(run("native_check", json!({ "native": native, "size": 100 })).is_ok());
        for bad in [json!({ "meta": [{ "name": "ol-csrfToken", "content": "x" }], "scripts": [], "styles": [] }), json!({ "meta": [{ "name": "csrf", "content": "x" }], "scripts": [], "styles": [] }),
            json!({ "meta": [{ "name": "ol-x", "content": 1 }], "scripts": [], "styles": [] }), json!({ "meta": [], "scripts": ["https://evil/x.js"], "styles": [] }), json!({ "meta": [], "scripts": [] })] {
            assert_eq!(run("native_check", json!({ "native": bad, "size": 10 })).unwrap_err(), "Invalid native editor metadata");
        }
        assert!(run("native_check", json!({ "native": native, "size": 5 * 1024 * 1024 })).is_err());
        let pdf = |size: f64, magic: &str, ctx: &str| run("pdf_check", json!({ "pdf": { "blob": true, "size": size, "magic": magic }, "context": ctx }));
        assert!(pdf(10.0, "%PDF-", "create").is_ok());
        assert_eq!(pdf(10.0, "<html", "create").unwrap_err(), "Invalid saved PDF"); assert_eq!(pdf(17.0 * 1048576.0, "%PDF-", "view").unwrap_err(), "Choose a PDF of at most 16 MB");
        let out = |digest: &str, len: f64| run("output_check", json!({ "pdf": { "blob": true, "size": 1, "magic": "%PDF-" }, "synctex": { "bytes": true, "length": len }, "digest": digest }));
        assert!(out(&"a".repeat(64), 5.0).is_ok());
        for r in [out("zz", 5.0), out(&"a".repeat(64), 9.0 * 1048576.0)] { assert_eq!(r.unwrap_err(), "Invalid compiled output"); }
        for n in ["", " ", &"a".repeat(201), "bad\0name"] { assert_eq!(run("project_name", json!({ "name": n })).unwrap_err(), NAME_ERROR); }
        assert_eq!(run("workspace_id", json!({ "value": "x" })).unwrap_err(), "Invalid local project");
        assert!(run("workspace_id", json!({ "value": "12345678-1234-4234-8234-123456789abc" })).is_ok());
    }

    #[test]
    fn save_add_structure_and_meta_decisions() {
        let sv = |current: Value| run("save_current", json!({ "file": { "doc": id('c'), "path": "main.tex", "revision": 2 }, "current": current }));
        assert!(sv(json!({ "doc": id('c'), "revision": 2 })).is_ok());
        for stale in [Value::Null, json!({ "doc": id('c'), "revision": 3 }), json!({ "doc": id('d'), "revision": 2 })] { assert!(sv(stale).unwrap_err().starts_with("Another tab saved this file")); }
        let facts = json!({ "string": true, "length": 3, "wellFormed": true, "surrogate": false, "nul": false });
        assert!(run("save_check", json!({ "file": { "doc": id('c'), "path": "main.tex" }, "text": facts })).is_ok());
        for file in [json!({ "doc": "x", "path": "main.tex" }), json!({ "doc": id('c'), "path": "../x" }), json!({ "path": "main.tex" })] {
            assert_eq!(run("save_check", json!({ "file": file, "text": facts })).unwrap_err(), "Unsupported local source edit");
        }
        assert!(run("save_check", json!({ "file": { "doc": id('c'), "path": "main.tex" }, "text": { "string": true, "length": 3, "wellFormed": false, "surrogate": true, "nul": false } })).is_err());
        assert_eq!(run("save_size", json!({ "bytes": 100, "newSize": 30, "oldSize": 10, "deletedBytes": 0 })).unwrap()["size"], 120.0);
        assert_eq!(run("save_size", json!({ "newSize": 30 })).unwrap()["recount"], true);
        assert!(run("save_size", json!({ "bytes": 64 * 1024 * 1024, "newSize": 1, "oldSize": 0, "deletedBytes": 0 })).unwrap_err().starts_with("Project exceeds"));

        let add = |kind: &str, name: &str, files: Value, deleted: Value| run("add_decide", json!({ "kind": kind, "name": name, "structure": 1, "folders": ["d"], "files": files, "deleted": deleted }));
        assert_eq!(add("doc", "d/new.tex", json!(["main.tex"]), json!([])).unwrap()["structure"], 2.0);
        assert_eq!(add("folder", "d/sub", json!(["main.tex", "x/y.tex"]), json!([])).unwrap()["folders"], json!(["d", "x", "d/sub"]));
        assert_eq!(add("doc", "z/new.tex", json!([]), json!([])).unwrap_err(), "Local parent folder is missing");
        assert_eq!(add("doc", "main.tex", json!(["main.tex"]), json!([])).unwrap_err(), "A file or folder with this name already exists");
        assert_eq!(add("folder", "d", json!([]), json!([])).unwrap_err(), "A file or folder with this name already exists");
        assert!(add("doc", "n.tex", json!([]), json!([{ "files": 999, "folders": 0 }])).unwrap_err().contains("file and folder limit"));
        assert!(run("add_check", json!({ "kind": "linked_file", "name": "a.tex" })).is_err()); assert!(run("add_check", json!({ "kind": "doc", "name": "../x" })).is_err());
        assert!(run("change_kind", json!({ "kind": "wipe" })).is_err());

        let st = |intent: &str, held: Value, current: Value| run("structure", json!({ "intent": intent, "held": held, "current": current }));
        assert!(st("change", json!(null), json!(0)).is_ok()); assert!(st("view", json!(2), json!(2)).is_ok());
        assert_eq!(st("output", json!(1), Value::Null).unwrap_err(), "Local project is missing");
        assert!(st("output", json!(1), json!(2)).unwrap_err().starts_with("Project settings or files changed"));
        assert!(st("add", json!(1), json!(2)).unwrap_err().contains("creating a file")); assert!(st("view", json!(1), json!(2)).unwrap_err().contains("opening the PDF"));
        let fm = |e: Value, c: Value| run("files_match", json!({ "expected": e, "current": c }));
        assert!(fm(json!([{ "path": "a", "revision": 1 }]), json!([{ "path": "a", "revision": 1 }])).is_ok());
        assert!(fm(json!([{ "path": "a", "revision": 1 }]), json!([{ "path": "a", "revision": 2 }])).is_err()); assert!(fm(json!([]), json!([{ "path": "a", "revision": 1 }])).is_err());

        let m = |ws: &str, key: &str, value: &str, size: f64| run("meta_check", json!({ "workspace": ws, "key": key, "value": value, "size": size }));
        assert!(m(&id('a'), "github", "object", 10.0).is_ok()); assert!(m("12345678-1234-4234-8234-123456789abc", "review", "null", 0.0).is_ok());
        assert_eq!(m(&id('a'), "chat", "object", 1.0).unwrap_err(), "Invalid local project record"); assert_eq!(m("x", "github", "object", 1.0).unwrap_err(), "Invalid local project record");
        assert!(m(&id('a'), "github", "object", 65537.0).unwrap_err().contains("too large")); assert!(m(&id('a'), "github", "string", 1.0).is_err());

        let lc = |native: Value, name: &str, folders: Value, res: Value| run("local_check", json!({ "native": native, "name": name, "folders": folders, "resources": res, "main": "main.tex" }));
        let res = json!([{ "path": "main.tex", "text": true }]); let nat = json!({ "scripts": 1, "meta": 2 });
        assert!(lc(nat.clone(), "Thesis", json!([]), res.clone()).is_ok());
        assert!(lc(json!({ "scripts": 0, "meta": 2 }), "Thesis", json!([]), res.clone()).unwrap_err().contains("native editor is unavailable"));
        assert_eq!(lc(nat.clone(), "", json!([]), res.clone()).unwrap_err(), NAME_ERROR);
        assert_eq!(lc(nat.clone(), "T", json!(["../x"]), res.clone()).unwrap_err(), "Invalid local folders");
        assert_eq!(lc(nat, "T", json!([]), json!([{ "path": "main.tex", "text": false }])).unwrap_err(), "Choose a text source as the main document");
    }

    fn project() -> Value {
        // main.tex (doc), sub/a.tex (doc), fig.png (binary); folder sub; one deleted copy of old.tex.
        json!({ "structure": 4, "ids": { "removal": "rm-id" }, "now": 99,
            "current": { "main": "main.tex", "compiler": "pdflatex", "folders": ["sub"], "settings": true,
                "deleted": [{ "id": "del1", "files": [{ "path": "old.tex", "revision": 1, "doc": true, "size": 5 }], "folders": [] }] },
            "files": [{ "path": "main.tex", "revision": 1, "doc": true, "size": 10 }, { "path": "sub/a.tex", "revision": 0, "doc": true, "size": 20 }, { "path": "fig.png", "revision": 0, "doc": false, "size": 30 }],
            "expected": [{ "path": "main.tex", "revision": 1 }, { "path": "sub/a.tex", "revision": 0 }, { "path": "fig.png", "revision": 0 }], "action": Value::Null })
    }
    fn act(action: Value) -> Result<Value, String> { let mut p = project(); p["action"] = action; run("change", p) }

    #[test]
    fn change_relocate_remove_put_restore_and_settings() {
            let r = act(json!({ "kind": "relocate", "from": "sub/a.tex", "to": "b.tex" })).unwrap();
        assert_eq!(r["structure"], 5.0); assert_eq!(r["files"][1]["path"], "b.tex"); assert_eq!(r["files"][1]["revision"], 1.0); assert_eq!(r["files"][1]["changed"], true); assert_eq!(r["files"][0]["changed"], false);
        assert_eq!(r["delete"], json!(["sub/a.tex"])); assert_eq!(r["bytes"], 60); assert_eq!(r["deletedBytes"], 5);
        let r = act(json!({ "kind": "relocate", "from": "main.tex", "to": "sub/root.tex" })).unwrap(); assert_eq!(r["main"], "sub/root.tex");
        let r = act(json!({ "kind": "relocate", "from": "sub", "to": "alpha" })).unwrap(); assert_eq!(r["files"][1]["path"], "alpha/a.tex"); assert_eq!(r["folders"], json!(["alpha"]));
        for (from, to, msg) in [("nope", "x", "Local file or folder is missing"), ("sub", "sub/in", "Choose a different valid destination outside this folder"), ("fig.png", "main.tex", "A file or folder with this name already exists"),
            ("fig.png", "none/fig.png", "The destination folder is missing"), ("fig.png", "../x", "Choose a different valid destination outside this folder")] {
            assert_eq!(act(json!({ "kind": "relocate", "from": from, "to": to })).unwrap_err(), msg);
        }
        let r = act(json!({ "kind": "remove", "from": "sub" })).unwrap();
        assert_eq!(r["files"].as_array().unwrap().len(), 2); assert_eq!(r["delete"], json!(["sub/a.tex"])); assert_eq!(r["folders"], json!([]));
        assert_eq!(r["deleted"][1], json!({ "id": "rm-id", "files": [1], "folders": ["sub"], "removedAt": 99 })); assert_eq!(r["deleted"][0], json!({ "keep": 0 })); assert_eq!(r["deletedBytes"], 25);
        assert_eq!(act(json!({ "kind": "remove", "from": "main.tex" })).unwrap_err(), "Choose another main document before deleting this one");

        let put = |p: Value| act(json!({ "kind": "put", "file": p }));
        let r = put(json!({ "path": "new.tex", "text": true, "binary": false, "size": 4, "facts": { "string": true, "length": 4, "wellFormed": true, "surrogate": false, "nul": false } })).unwrap();
        assert_eq!(r["files"][3]["src"], json!({ "new": true })); assert_eq!(r["bytes"], 64);
        assert_eq!(put(json!({ "path": "x.tex", "text": true, "binary": false, "size": 1, "facts": { "string": true, "length": 1, "wellFormed": false, "surrogate": true, "nul": false } })).unwrap_err(), "Unsupported text file");
        assert_eq!(put(json!({ "path": "main.tex", "text": false, "binary": true, "size": 1 })).unwrap_err(), "A file or folder with this name already exists; rename it before uploading");
        assert_eq!(put(json!({ "path": "sub", "text": false, "binary": true, "size": 1 })).unwrap_err(), "A file or folder with this name already exists; rename it before uploading");
        assert_eq!(put(json!({ "path": "a.bin", "text": false, "binary": false })).unwrap_err(), "Invalid uploaded file"); assert_eq!(put(Value::Null).unwrap_err(), "Invalid uploaded file");
        assert_eq!(put(json!({ "path": "a.bin", "text": false, "binary": true, "size": Value::Null })).unwrap_err(), BAD_BASE64);

        let r = act(json!({ "kind": "restore", "id": "del1" })).unwrap();
        assert_eq!(r["files"][3], json!({ "src": { "deleted": [0, 0] }, "path": "old.tex", "revision": 2.0, "changed": true })); assert_eq!(r["deleted"], json!([])); assert_eq!(r["deletedBytes"], 0);
        assert_eq!(act(json!({ "kind": "restore", "id": "nope" })).unwrap_err(), "Deleted copy is missing");

        let s = act(json!({ "kind": "settings", "compiler": "xelatex", "name": "  New name ", "main": "sub/a.tex", "preferences": { "object": true, "size": 20 } })).unwrap();
        assert_eq!((s["compiler"].as_str(), s["name"].as_str(), s["main"].as_str(), s["preferences"].as_bool()), (Some("xelatex"), Some("New name"), Some("sub/a.tex"), Some(true)));
        assert!(s["files"].as_array().unwrap().iter().all(|f| f["changed"] == false));
        for (action, msg) in [(json!({ "kind": "settings", "compiler": "word" }), "Choose an existing text main document and supported compiler"), (json!({ "kind": "settings", "main": "fig.png" }), "Choose an existing text main document and supported compiler"),
            (json!({ "kind": "settings", "main": Value::Null }), "Choose an existing text main document and supported compiler"), (json!({ "kind": "settings", "name": "" }), NAME_ERROR),
            (json!({ "kind": "settings", "preferences": { "object": false, "size": 1 } }), "Invalid editor preferences"), (json!({ "kind": "settings", "preferences": { "object": true, "size": 70000 } }), "Invalid editor preferences")] {
            assert_eq!(act(action).unwrap_err(), msg);
        }
        let mut p = project(); p["current"]["settings"] = json!(false); p["action"] = json!({ "kind": "settings", "preferences": { "object": true, "size": 2 } });
        assert_eq!(run("change", p).unwrap_err(), "Editor settings are unavailable");
    }

    #[test]
    fn change_refuses_stale_sources_and_oversized_projects() {
        let mut p = project(); p["expected"][0]["revision"] = json!(0); p["action"] = json!({ "kind": "settings" });
        assert_eq!(run("change", p).unwrap_err(), "Source changed. Reload before changing project files.");
        let mut p = project(); p["expected"].as_array_mut().unwrap().pop(); p["action"] = json!({ "kind": "settings" });
        assert!(run("change", p).is_err());
        let mut p = project(); p["files"][2]["size"] = json!(WORKSPACE_BYTES); p["action"] = json!({ "kind": "settings" });
        assert_eq!(run("change", p).unwrap_err(), "Project and recovery copies exceed local file or size limits");
        let mut p = project(); p["files"][2]["size"] = Value::Null; p["action"] = json!({ "kind": "settings" });
        assert_eq!(run("change", p).unwrap_err(), BAD_BASE64);
    }
}
