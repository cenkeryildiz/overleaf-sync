// SPDX-License-Identifier: AGPL-3.0-only
//! TeX Live package database (texlive.tlpdb): parse, dependency closure, file index and what the in-browser compiler can activate
//! (a port of runtime/packages/tlpdb.mjs). A parsed database stays in this instance behind an id (at most MAX_LIVE, least
//! recently used evicted; `drop` frees one); it keeps only what queries need, not every file list. `parse` hands the full records
//! back once, as JSON bytes, because the caller persists them.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

const MAX_TEXT: usize = 128 * 1024 * 1024;
const MAX_LIVE: usize = 2;
const GONE: &str = "Package list is no longer loaded";
const NONFREE: [&str; 6] = ["", "noinfo", "nosell", "nocommercial", "other-nonfree", "unknown"];
const NEEDS: [(&str, &str); 3] = [("addKanjiMap", "Kanji font map"), ("AddFormat", "format file"), ("AddHyphen", "hyphenation patterns")];
const INPUT: [&str; 21] = ["sty", "cls", "clo", "def", "cfg", "fd", "ldf", "tex", "bst", "bbx", "cbx", "lbx", "dbx", "tfm", "vf", "pfb", "otf", "ttf", "enc", "map", "ist"];

/// One package as `parse` reports it and as the caller stores it.
#[derive(Default)]
struct Full { name: String, revision: f64, category: String, depends: Vec<String>, runfiles: Vec<String>, size: f64, sha512: String, license: String, shortdesc: String, executes: Vec<String> }
/// What queries need: runfiles reduced to the font maps (the file index is built once, up front).
struct Slim { name: String, category: String, size: f64, sha512: String, license: String, depends: Vec<String>, executes: Vec<String>, maps: Vec<String> }
struct Db { recs: Vec<Slim>, by_name: HashMap<String, usize>, index: Vec<(String, String)> }

/// `Number(text)` for catalog numbers; anything that is not a finite number counts as 0.
fn number(s: &str) -> f64 { let t = s.trim(); if t.is_empty() { 0.0 } else { t.parse::<f64>().ok().filter(|v| v.is_finite()).unwrap_or(0.0) } }

fn parse(text: &str) -> Vec<Full> {
    let (mut recs, mut by_name): (Vec<Full>, HashMap<String, usize>) = (Vec::new(), HashMap::new());
    let (mut cur, mut run) = (None::<usize>, false);
    for line in text.split('\n') {
        if line.is_empty() { cur = None; run = false; continue; }
        if let Some(name) = line.strip_prefix("name ") {
            let rec = Full { name: name.to_owned(), ..Default::default() };
            let i = match by_name.get(name) { Some(&i) => { recs[i] = rec; i } None => { by_name.insert(name.to_owned(), recs.len()); recs.push(rec); recs.len() - 1 } };   // a repeated name replaces the record in place
            cur = Some(i); run = false; continue;
        }
        let Some(i) = cur else { continue };
        if line.starts_with(' ') {
            if run { let first = line.trim().split(' ').next().unwrap_or(""); recs[i].runfiles.push(first.strip_prefix("RELOC/").or_else(|| first.strip_prefix("texmf-dist/")).unwrap_or(first).to_owned()); }
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        run = key == "runfiles"; let r = &mut recs[i];
        match key {
            "revision" => r.revision = number(value), "category" => r.category = value.to_owned(), "depend" => r.depends.push(value.to_owned()),
            "containersize" => r.size = number(value), "containerchecksum" => r.sha512 = value.to_owned(), "catalogue-license" => r.license = value.to_owned(),
            "shortdesc" => r.shortdesc = value.to_owned(), "execute" => r.executes.push(value.to_owned()), _ => {}
        }
    }
    recs
}

fn full_json(r: &Full) -> Value {
    json!({ "name": r.name, "revision": super::num(r.revision), "category": r.category, "depends": r.depends, "runfiles": r.runfiles, "size": super::num(r.size),
        "sha512": r.sha512, "license": r.license, "shortdesc": r.shortdesc, "executes": r.executes })
}
fn strings(v: &Value) -> Vec<String> { v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default() }
fn from_json(v: &Value) -> Full {
    let text = |k: &str| v[k].as_str().unwrap_or("").to_owned();
    Full { name: text("name"), revision: v["revision"].as_f64().unwrap_or(0.0), category: text("category"), depends: strings(&v["depends"]), runfiles: strings(&v["runfiles"]), size: v["size"].as_f64().unwrap_or(0.0),
        sha512: text("sha512"), license: text("license"), shortdesc: text("shortdesc"), executes: strings(&v["executes"]) }
}
fn slim(r: Full) -> Slim {
    Slim { maps: r.runfiles.into_iter().filter(|p| p.starts_with("fonts/map/")).collect(), name: r.name, category: r.category, size: r.size, sha512: r.sha512, license: r.license, depends: r.depends, executes: r.executes }
}

fn build(recs: Vec<Full>) -> Db {
    let (mut seen, mut index) = (HashSet::new(), Vec::new());
    for r in &recs {
        for path in &r.runfiles {
            let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
            if !ext.is_some_and(|e| INPUT.contains(&e.as_str())) { continue; }
            let base = path.rsplit('/').next().unwrap_or(path);
            if seen.insert(base.to_owned()) { index.push((base.to_owned(), r.name.clone())); }
        }
    }
    let recs: Vec<Slim> = recs.into_iter().map(slim).collect();
    Db { by_name: recs.iter().enumerate().map(|(i, r)| (r.name.clone(), i)).collect(), recs, index }
}

// ---- support rules ----
fn js_space(c: char) -> bool { c.is_whitespace() || c == '\u{feff}' }
/// `^<word>\b`: the command name followed by a non-word character or the end.
fn command<'a>(exec: &'a str, word: &str) -> Option<&'a str> {
    let rest = exec.strip_prefix(word)?;
    (!rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')).then_some(rest)
}
/// Only declared, package-owned maps are activated; no updmap command is executed.
fn font_maps(executes: &[String], maps: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for e in executes {
        let Some(rest) = command(e, "addMixedMap").or_else(|| command(e, "addMap")) else { continue };
        let name = rest.strip_prefix(js_space).map(|r| r.trim_start_matches(js_space)).filter(|n| {
            n.len() >= 5 && n.ends_with(".map") && n.starts_with(|c: char| c.is_ascii_alphanumeric()) && n.bytes().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
        });
        let paths: Vec<&String> = name.map_or(Vec::new(), |n| maps.iter().filter(|p| p.ends_with(&format!("/{n}"))).collect());
        if paths.len() != 1 { return Err("font map must name exactly one file in this package".into()); }
        out.push(paths[0].clone());
    }
    Ok(out)
}
/// Why the in-browser compiler cannot use this package, or None when it can.
fn unsupported(p: Option<&Slim>) -> Option<String> {
    let Some(p) = p else { return Some("not in TeX Live".into()) };
    if p.category != "Package" { return Some(format!("a TeX Live {}, not a single package", if p.category.is_empty() { "entry" } else { &p.category })); }
    for e in &p.executes { for (word, what) in NEEDS { if command(e, word).is_some() { return Some(format!("needs a {what}, which the in-browser compiler cannot add")); } } }
    if let Err(e) = font_maps(&p.executes, &p.maps) { return Some(e); }
    if p.sha512.len() != 128 || !p.sha512.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) || !(p.size > 0.0) { return Some("has no checksum in the catalog".into()); }
    let mut licenses = p.license.split(js_space).filter(|l| !l.is_empty()).peekable();
    if licenses.peek().is_none() || licenses.any(|l| NONFREE.contains(&l)) { return Some(format!("licence {} does not allow redistribution here", if p.license.is_empty() { "not stated" } else { &p.license })); }
    None
}

// ---- handles ----
struct Registry { next: u32, live: Vec<(u32, Arc<Db>)> } // least recently used first
static REGISTRY: Mutex<Registry> = Mutex::new(Registry { next: 1, live: Vec::new() });
fn registry() -> std::sync::MutexGuard<'static, Registry> { REGISTRY.lock().unwrap_or_else(|e| e.into_inner()) }
fn register(db: Db) -> u32 {
    let mut reg = registry(); let id = reg.next; reg.next = reg.next.wrapping_add(1).max(1);
    reg.live.push((id, Arc::new(db))); if reg.live.len() > MAX_LIVE { reg.live.remove(0); }
    id
}
fn handle(args: &Value) -> Result<Arc<Db>, String> {
    let id = args["id"].as_u64().unwrap_or(0) as u32; let mut reg = registry();
    let at = reg.live.iter().position(|(i, _)| *i == id).ok_or(GONE)?;
    let entry = reg.live.remove(at); let db = entry.1.clone(); reg.live.push(entry); Ok(db)
}

fn json_bytes(v: &Value) -> Vec<u8> { v.to_string().into_bytes() }
fn text(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_TEXT { return Err("The package list is larger than expected".into()); }
    let s = String::from_utf8_lossy(bytes); Ok(s.strip_prefix('\u{feff}').unwrap_or(&s).to_owned())
}

/// Names `closure` may consult `present` for: everything reachable through supported packages.
fn reach(db: &Db, names: &[String]) -> Vec<String> {
    let (mut seen, mut out, mut at, mut queue) = (HashSet::new(), Vec::new(), 0, names.to_vec());
    while at < queue.len() {
        let name = queue[at].clone(); at += 1;
        if name.ends_with(".ARCH") || !seen.insert(name.clone()) { continue; }
        if let Some(&i) = db.by_name.get(&name) { if unsupported(Some(&db.recs[i])).is_none() { queue.extend(db.recs[i].depends.iter().cloned()); } }
        out.push(name);
    }
    out
}
/// Packages to install for `names`: transitive dependencies not already present; cycles are visited once.
fn closure(db: &Db, names: &[String], present: &HashSet<String>) -> Value {
    let (mut install, mut blocked, mut seen, mut at, mut queue, mut bytes) = (Vec::new(), Vec::new(), HashSet::new(), 0, names.to_vec(), 0.0);
    while at < queue.len() {
        let name = queue[at].clone(); at += 1;
        if seen.contains(&name) || name.ends_with(".ARCH") { continue; } seen.insert(name.clone());   // .ARCH: platform binaries, not TeX input
        if present.contains(&name) { continue; }
        let rec = db.by_name.get(&name).map(|&i| &db.recs[i]);
        if let Some(why) = unsupported(rec) { blocked.push(json!({ "name": name, "reason": why })); continue; }
        let rec = rec.expect("a supported package exists"); install.push(rec.name.clone()); bytes += rec.size; queue.extend(rec.depends.iter().cloned());
    }
    json!({ "install": install, "blocked": blocked, "bytes": super::num(bytes) })
}

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    match name {
        "parse" => {
            let recs = parse(&text(bytes)?);
            let out = format!("[{}]", recs.iter().map(|r| full_json(r).to_string()).collect::<Vec<_>>().join(","));
            Ok((json!({ "id": register(build(recs)) }), out.into_bytes()))
        }
        "load" => {   // the same records, sent back after a reload from storage or an eviction
            let list: Value = serde_json::from_slice(bytes).map_err(|_| "The package list could not be read")?;
            if bytes.len() > 2 * MAX_TEXT { return Err("The package list is larger than expected".into()); }
            Ok((json!({ "id": register(build(list.as_array().ok_or("The package list could not be read")?.iter().map(from_json).collect())) }), Vec::new()))
        }
        "drop" => { let id = args["id"].as_u64().unwrap_or(0) as u32; registry().live.retain(|(i, _)| *i != id); Ok((Value::Bool(true), Vec::new())) }
        "file_index" => Ok((Value::Null, json_bytes(&json!(handle(args)?.index)))),
        "reach" => { let db = handle(args)?; Ok((json!({ "names": reach(&db, &strings(&args["names"])) }), Vec::new())) }
        "closure" => { let db = handle(args)?; Ok((closure(&db, &strings(&args["names"]), &strings(&args["present"]).into_iter().collect()), Vec::new())) }
        "unsupported" => { let p = if args["pkg"].is_object() { Some(slim(from_json(&args["pkg"]))) } else { None }; Ok((json!({ "reason": unsupported(p.as_ref()) }), Vec::new())) }
        "font_maps" => { let p = slim(from_json(&args["pkg"])); Ok((json!({ "maps": font_maps(&p.executes, &p.maps)? }), Vec::new())) }
        _ => Err(format!("Unknown pkg operation: tlpdb_{name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    static SERIAL: Mutex<()> = Mutex::new(());   // the handle registry is shared and capped: tests that use it run one at a time
    fn serial() -> std::sync::MutexGuard<'static, ()> { SERIAL.lock().unwrap_or_else(|e| e.into_inner()) }
    const SHA: &str = concat!("aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa");
    fn entry(name: &str, extra: &str) -> String { format!("name {name}\ncategory Package\nrevision 7\ncontainersize 100\ncontainerchecksum {SHA}\ncatalogue-license lppl1.3c\n{extra}runfiles size=1\n RELOC/tex/latex/{name}/{name}.sty\n") }
    fn sample() -> String {
        [entry("a", "depend b\ndepend a.ARCH\n"), entry("b", "depend c\ndepend a\n"), entry("c", ""), entry("font", "execute addMap font.map\n"), entry("fmt", "execute AddFormat name=x\n"),
            entry("nonfree", "").replace("lppl1.3c", "nosell"), entry("nosum", "").replace(&format!("containerchecksum {SHA}\n"), ""), "name coll\ncategory Collection\nrevision 1\n".into(), String::new()].join("\n")
    }
    fn names(v: &Value) -> Vec<&str> { v.as_array().unwrap().iter().map(|n| n.as_str().unwrap()).collect() }
    fn load(text: &str) -> Arc<Db> { let (v, _) = call("parse", &Value::Null, text.as_bytes()).unwrap(); handle(&json!({ "id": v["id"] })).unwrap() }
    fn present(list: &[&str]) -> HashSet<String> { list.iter().map(|s| s.to_string()).collect() }

    #[test]
    fn parses_records_closure_and_support_rules() {
        let _guard = serial();
        let (v, out) = call("parse", &Value::Null, sample().as_bytes()).unwrap();
        let recs: Value = serde_json::from_slice(&out).unwrap(); let a = &recs[0];
        assert_eq!((a["name"].as_str(), a["revision"].as_u64(), a["size"].as_u64()), (Some("a"), Some(7), Some(100)));
        assert_eq!(names(&a["runfiles"]), ["tex/latex/a/a.sty"]); assert_eq!(names(&a["depends"]), ["b", "a.ARCH"]);
        let db = handle(&json!({ "id": v["id"] })).unwrap();
        let plan = closure(&db, &["a".into()], &present(&["c"]));
        assert_eq!(names(&plan["install"]), ["a", "b"]); assert_eq!(plan["bytes"], 200);
        let why = |n: &str| unsupported(db.by_name.get(n).map(|&i| &db.recs[i])).unwrap();
        assert!(why("font").contains("font map")); assert!(why("fmt").contains("format")); assert!(why("nonfree").contains("licence nosell")); assert!(why("nosum").contains("checksum"));
        assert!(why("coll").contains("Collection")); assert_eq!(unsupported(None).unwrap(), "not in TeX Live");
        let blocked = closure(&db, &["font".into(), "missing".into()], &present(&[]))["blocked"].clone();
        assert_eq!(blocked.as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap()).collect::<Vec<_>>(), ["font", "missing"]);
        assert_eq!(db.index.iter().find(|(b, _)| b == "b.sty").unwrap().1, "b");
    }
    #[test]
    fn reach_covers_what_closure_consults() {
        let _guard = serial();
        let db = load(&sample());
        assert_eq!(reach(&db, &["a".into()]), ["a", "b", "c"], ".ARCH is skipped, the a-b cycle once");
        assert_eq!(reach(&db, &["font".into(), "missing".into()]), ["font", "missing"]);
    }
    #[test]
    fn font_maps_must_belong_to_the_package() {
        let ok = |exec: &str, maps: &[&str]| font_maps(&[exec.into()], &maps.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(ok("addMap font.map", &["fonts/map/dvips/font/font.map"]).unwrap(), ["fonts/map/dvips/font/font.map"]);
        assert_eq!(ok("addMixedMap font.map", &["fonts/map/dvips/font/font.map"]).unwrap().len(), 1);
        for exec in ["addMap ../font.map", "addMap /font.map", "addMap font.map extra", "addMap missing.map", "addMap", "addMap .map"] { assert!(ok(exec, &["fonts/map/dvips/font/font.map"]).is_err(), "{exec}"); }
        assert!(ok("addMap font.map", &["fonts/map/dvips/font/font.map", "fonts/map/pdftex/font/font.map"]).unwrap_err().contains("exactly one"));
        assert!(ok("addMapfoo", &[]).unwrap().is_empty(), "not a map command");
        let kanji = call("unsupported", &json!({ "pkg": { "category": "Package", "executes": ["addKanjiMap font.map"], "sha512": SHA, "size": 1, "license": "lppl" } }), &[]).unwrap().0;
        assert!(kanji["reason"].as_str().unwrap().contains("Kanji"));
    }
    #[test]
    fn handles_are_capped_dropped_and_reloadable() {
        let _guard = serial();
        let first = call("parse", &Value::Null, sample().as_bytes()).unwrap().0["id"].clone();
        for _ in 0..MAX_LIVE { call("parse", &Value::Null, sample().as_bytes()).unwrap(); }
        assert_eq!(call("reach", &json!({ "id": first, "names": ["a"] }), &[]).unwrap_err(), GONE, "the least recently used is evicted");
        let (_, full) = call("parse", &Value::Null, sample().as_bytes()).unwrap();
        let id = call("load", &Value::Null, &full).unwrap().0["id"].clone();
        assert_eq!(call("closure", &json!({ "id": id, "names": ["a"], "present": ["c"] }), &[]).unwrap().0["install"], json!(["a", "b"]));
        call("drop", &json!({ "id": id }), &[]).unwrap(); assert!(call("reach", &json!({ "id": id, "names": [] }), &[]).is_err());
    }
    #[test]
    fn malformed_input_is_handled() {
        let _guard = serial();
        for text in ["", "\n\n", "category Package\nname x\n", "name \n", "name x\nrevision zzz\ncontainersize -5\n runfiles\n", "\u{feff}name x\nrunfiles size=1\n  \n RELOC/a b\n", "name x\n\u{0}\n"] { assert!(call("parse", &Value::Null, text.as_bytes()).is_ok(), "{text:?}"); }
        assert!(call("parse", &Value::Null, &[0xff, 0xfe, b'n']).is_ok(), "invalid UTF-8 is replaced");
        assert!(call("parse", &Value::Null, &vec![b'x'; MAX_TEXT + 1]).is_err());
        assert!(call("load", &Value::Null, b"[1,2]").is_ok(), "non-record entries become empty records");
        assert!(call("load", &Value::Null, b"not json").is_err() && call("load", &Value::Null, b"{}").is_err());
        let dup = call("parse", &Value::Null, format!("name x\nrevision 1\n\nname x\nrevision 2\n\nname y\n").as_bytes()).unwrap().1;
        let recs: Value = serde_json::from_slice(&dup).unwrap(); assert_eq!(recs.as_array().unwrap().len(), 2); assert_eq!(recs[0]["revision"], 2, "a repeated name replaces the earlier record in place");
        assert!(call("unsupported", &json!({}), &[]).unwrap().0["reason"].as_str().unwrap().contains("not in TeX Live"));
        let long = format!("name x\ncategory Package\nrunfiles size=1\n RELOC/{}\n", "d/".repeat(100_000) + "x.sty");
        assert_eq!(load(&long).index.len(), 1);
    }
}
