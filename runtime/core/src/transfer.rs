// SPDX-License-Identifier: AGPL-3.0-only
//! RC-03 transfer and integrity: the rules both ends of a project transfer apply, in one place. Manifest and parts checks,
//! project paths and their case/Unicode-folded keys, base64, SHA-256, and the accept/refuse decision for each chunk.
//! Hosts keep the queues, buffers, crypto framing and timing; every function here is pure and bounded by its input.
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

pub const CHUNK: i64 = 360_000;      // legacy raw bytes per chunk (a manifest without `chunk` uses it)
pub const PUSH: i64 = 65_536;        // current senders' chunk
pub const MIN_CHUNK: i64 = 16_384;   // a manifest may not ask for more messages than this allows
pub const PART: i64 = 64 * 1024;     // SU-08 content-addressed part size
pub const MAX_FILES: usize = 1000;
pub const MAX_FILE: i64 = 32 * 1024 * 1024;
pub const MAX_TOTAL: i64 = 64 * 1024 * 1024;
const SAFE: i64 = (1 << 53) - 1;     // Number.isSafeInteger: the JSON numbers a JavaScript peer can send exactly

fn size_of(v: &Value) -> Option<i64> { v.as_i64().filter(|n| n.abs() <= SAFE) }
fn hex(v: &Value, len: usize) -> bool { v.as_str().is_some_and(|s| s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))) }
fn chunks_of(size: i64, chunk: i64) -> i64 { (size + chunk - 1) / chunk }

/// Union of project-store.js `path` and native safe_path: controls, backslash, colon, quote, backtick, shell characters refused.
pub fn valid_path(value: &Value) -> bool {
    let Some(s) = value.as_str() else { return false };
    !s.is_empty() && s.encode_utf16().count() <= 1024
        && !s.chars().any(|c| matches!(c, '\\' | ':' | '"' | '`' | '$' | ';' | '&' | '|' | '<' | '>' | '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
        && s.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}
/// Case-insensitive file systems must not see duplicates: NFC, then lowercase.
pub fn path_key(path: &str) -> String { path.nfc().collect::<String>().to_lowercase() }

/// A manifest both sides accept: bounded, unique, non-conflicting, internally consistent. `parts`: the SU-08 form, always legacy-chunk sized.
fn manifest(m: &Value, parts: bool) -> Result<(), String> {
    let bad = || "Invalid snapshot manifest".to_string();
    let files = m["files"].as_array().filter(|f| hex(&m["xfer"], 32) && (1..=MAX_FILES).contains(&f.len())).ok_or_else(bad)?;
    let chunk = match &m["chunk"] { Value::Null => CHUNK, v if !parts => size_of(v).filter(|c| (MIN_CHUNK..=CHUNK).contains(c)).ok_or_else(bad)?, _ => CHUNK };
    let mut keys = std::collections::HashSet::new(); let mut total = 0;
    for file in files {
        if !valid_path(&file["path"]) { return Err("Invalid project path".into()); }
        let size = size_of(&file["size"]).filter(|s| (0..=MAX_FILE).contains(s)).ok_or("File size outside limits")?;
        if !hex(&file["sha256"], 64) || (!parts && size_of(&file["chunks"]) != Some(chunks_of(size, chunk))) { return Err("Invalid file entry".into()); }
        if !keys.insert(path_key(file["path"].as_str().unwrap())) { return Err("Duplicate project path".into()); }
        total += size;
    }
    if total > MAX_TOTAL || size_of(&m["total"]) != Some(total) { return Err("Project size outside limits".into()); }
    for key in &keys { for (i, _) in key.match_indices('/').filter(|(i, _)| *i > 0) { if keys.contains(&key[..i]) { return Err("Conflicting project paths".into()); } } }
    match &m["main"] {
        Value::Null => Ok(()),
        main if files.iter().any(|f| &f["path"] == main) => Ok(()),
        _ => Err("Main file is not in the project".into()),
    }
}
pub fn check_manifest(m: &Value) -> Result<(), String> { manifest(m, false) }

/// check_manifest plus: every file lists the SHA-256 of each PART-sized piece.
pub fn check_parts(m: &Value) -> Result<(), String> {
    let files = m["files"].as_array().filter(|_| m["t"] == "chunks").ok_or("Invalid snapshot manifest")?;
    for file in files {
        let ok = file["parts"].as_array().zip(size_of(&file["size"]).filter(|s| *s >= 0))
            .is_some_and(|(parts, size)| parts.len() as i64 == chunks_of(size, PART) && parts.iter().all(|h| hex(h, 64)));
        if !ok { return Err("Invalid file entry".into()); }
    }
    manifest(m, true)
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
pub fn base64_encode(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let n = group.iter().enumerate().fold(0u32, |n, (i, b)| n | (*b as u32) << (16 - 8 * i));
        for i in 0..4 { out.push(if i <= group.len() { ALPHABET[(n >> (18 - 6 * i) & 63) as usize] } else { b'=' }); }
    }
    out
}
/// Padded standard base64; the unused bits of the last symbol are ignored (as the platform's `fromBase64` does by default).
pub fn base64_decode(text: &[u8]) -> Result<Vec<u8>, String> {
    let pad = text.iter().rev().take_while(|b| **b == b'=').count();
    let body = &text[..text.len() - pad];
    let mut value = [255u8; 256]; for (i, c) in ALPHABET.iter().enumerate() { value[*c as usize] = i as u8; }
    if text.is_empty() || text.len() % 4 != 0 || pad > 2 || body.iter().any(|b| value[*b as usize] == 255) { return Err("Invalid chunk encoding".into()); }
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    for group in body.chunks(4) {
        let n = group.iter().enumerate().fold(0u32, |n, (i, b)| n | (value[*b as usize] as u32) << (18 - 6 * i));
        out.extend([(n >> 16) as u8, (n >> 8) as u8, n as u8].into_iter().take(group.len() * 6 / 8));
    }
    Ok(out)
}

/// Decides one 'file' chunk of the push transfer: the right message type, the file and sequence number the receiver expects, then the
/// decoded length the manifest allows. Returns the raw chunk. `x`: the receiver's position {i, seq, files}; `m`: {t, i, seq}.
fn accept_chunk(args: &Value, text: &[u8]) -> Result<Vec<u8>, String> {
    let (m, x) = (&args["m"], &args["x"]);
    let (i, seq) = (size_of(&x["i"]).ok_or("Invalid core frame")?, size_of(&x["seq"]).ok_or("Invalid core frame")?);
    if m["t"] != "file" || i >= size_of(&x["files"]).ok_or("Invalid core frame")? || size_of(&m["i"]) != Some(i) || size_of(&m["seq"]) != Some(seq) {
        return Err("Out-of-order, repeated or unexpected chunk".into());
    }
    let bytes = base64_decode(text)?;
    let (chunk, size) = (size_of(&x["chunk"]).ok_or("Invalid core frame")?, size_of(&x["size"]).ok_or("Invalid core frame")?);
    if bytes.len() as i64 != chunk.min(size - seq * chunk) { return Err("Chunk length does not match manifest".into()); }
    Ok(bytes)
}
/// Decides one SU-08 'part': it must decode, have the length its place in the file allows and hash to the requested name.
fn accept_part(args: &Value, text: &[u8]) -> Result<Vec<u8>, String> {
    let bytes = base64_decode(text)?;
    let (size, at) = (size_of(&args["size"]).ok_or("Invalid core frame")?, size_of(&args["at"]).ok_or("Invalid core frame")?);
    if bytes.len() as i64 != PART.min(size - at) || args["h"] != crate::sha256_hex(&bytes) { return Err("Chunk content does not match manifest".into()); }
    Ok(bytes)
}

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    let ok = |v: Value| Ok((v, Vec::new()));
    match name {
        "limits" => ok(json!({"CHUNK": CHUNK, "PUSH": PUSH, "MIN_CHUNK": MIN_CHUNK, "PART": PART, "MAX_FILES": MAX_FILES, "MAX_FILE": MAX_FILE, "MAX_TOTAL": MAX_TOTAL})),
        "valid_path" => ok(json!(valid_path(&args["path"]))),
        "path_key" => ok(json!(path_key(args["path"].as_str().ok_or("Invalid project path")?))),
        "check_manifest" => check_manifest(args).and_then(|_| ok(Value::Null)),
        "check_parts" => check_parts(args).and_then(|_| ok(Value::Null)),
        "encode" => Ok((Value::Null, base64_encode(bytes))),
        "decode" => Ok((Value::Null, base64_decode(bytes)?)),
        "sha256" => ok(json!(crate::sha256_hex(bytes))),
        // one pass over a file: its digest and the digest of each PART-sized piece (the sender's offer, the receiver's resume)
        "parts" => ok(json!({"sha256": crate::sha256_hex(bytes), "parts": bytes.chunks(PART as usize).map(crate::sha256_hex).collect::<Vec<_>>()})),
        "accept_chunk" => Ok((Value::Null, accept_chunk(args, bytes)?)),
        "accept_part" => Ok((Value::Null, accept_part(args, bytes)?)),
        _ => Err(format!("Unknown transfer operation: {name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const H: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    fn file(path: &str, size: i64) -> Value { json!({"path": path, "size": size, "sha256": H, "chunks": chunks_of(size, CHUNK)}) }
    fn mf(files: Vec<Value>) -> Value { let total: i64 = files.iter().map(|f| f["size"].as_i64().unwrap()).sum(); json!({"xfer": "a".repeat(32), "main": null, "total": total, "files": files}) }
    fn msg(m: &Value) -> String { check_manifest(m).unwrap_err() }

    #[test] fn paths() {
        for ok in ["main.tex", "a/b/c.tex", "é/ü.tex", "a b.tex"] { assert!(valid_path(&json!(ok)), "{ok}"); }
        for bad in ["", "/a", "a/", "a//b", "./a", "a/../b", "a\\b", "a:b", "a\"b", "a`b", "a$b", "a;b", "a&b", "a|b", "a<b", "a>b", "a\u{0}b", "a\u{7f}b", "a\u{9f}b"] { assert!(!valid_path(&json!(bad)), "{bad:?}"); }
        assert!(!valid_path(&json!(42)) && !valid_path(&Value::Null));
        assert!(valid_path(&json!("x".repeat(1024))) && !valid_path(&json!("x".repeat(1025))));
        assert!(valid_path(&json!("\u{a0}\u{1f600}".repeat(1)))); // U+00A0 is outside the refused 7f-9f range; an astral char counts as two UTF-16 units
        assert!(valid_path(&json!("😀".repeat(512))) && !valid_path(&json!("😀".repeat(513))));
        assert_eq!(path_key("Café.TEX"), path_key("Cafe\u{301}.tex"));
        assert_eq!(path_key("ΑΣ"), "ας");
    }
    #[test] fn manifests() {
        check_manifest(&mf(vec![file("a.tex", 10), file("d/b.tex", 0)])).unwrap();
        assert_eq!(msg(&json!(null)), "Invalid snapshot manifest");
        assert_eq!(msg(&mf(vec![])), "Invalid snapshot manifest");
        assert_eq!(msg(&mf((0..1001).map(|i| file(&format!("f{i}"), 0)).collect())), "Invalid snapshot manifest");
        let mut m = mf(vec![file("a", 1)]); m["xfer"] = json!("A".repeat(32)); assert_eq!(msg(&m), "Invalid snapshot manifest");
        let mut m = mf(vec![file("a", 20_000)]); m["chunk"] = json!(MIN_CHUNK - 1); assert_eq!(msg(&m), "Invalid snapshot manifest");
        m["chunk"] = json!(CHUNK + 1); assert_eq!(msg(&m), "Invalid snapshot manifest");
        m["chunk"] = json!(MIN_CHUNK); m["files"][0]["chunks"] = json!(2); check_manifest(&m).unwrap();
        assert_eq!(msg(&mf(vec![file("../a", 1)])), "Invalid project path");
        assert_eq!(msg(&mf(vec![file("a", -1)])), "File size outside limits");
        assert_eq!(msg(&mf(vec![file("a", MAX_FILE + 1)])), "File size outside limits");
        let mut m = mf(vec![file("a", 1)]); m["files"][0]["chunks"] = json!(2); assert_eq!(msg(&m), "Invalid file entry");
        let mut m = mf(vec![file("a", 1)]); m["files"][0]["sha256"] = json!("X"); assert_eq!(msg(&m), "Invalid file entry");
        assert_eq!(msg(&mf(vec![file("a.tex", 1), file("A.TEX", 1)])), "Duplicate project path");
        assert_eq!(msg(&mf(vec![file("a", 1), file("a/b", 1)])), "Conflicting project paths");
        let mut m = mf(vec![file("a", 1)]); m["total"] = json!(2); assert_eq!(msg(&m), "Project size outside limits");
        let big: Vec<Value> = [MAX_FILE, MAX_FILE, 1].iter().enumerate().map(|(i, s)| file(&format!("f{i}"), *s)).collect(); assert_eq!(msg(&mf(big)), "Project size outside limits");
        let mut m = mf(vec![file("a", 1)]); m["main"] = json!("b"); assert_eq!(msg(&m), "Main file is not in the project");
        m["main"] = json!(7); assert_eq!(msg(&m), "Main file is not in the project"); m["main"] = json!("a"); check_manifest(&m).unwrap();
    }
    #[test] fn parts() {
        let part = |size: i64| json!({"path": "a", "size": size, "sha256": H, "parts": (0..chunks_of(size, PART)).map(|_| H).collect::<Vec<_>>()});
        let m = |f: Value| { let mut v = mf(vec![file("a", f["size"].as_i64().unwrap())]); v["t"] = json!("chunks"); v["files"] = json!([f]); v };
        check_parts(&m(part(PART * 3 + 5))).unwrap(); check_parts(&m(part(0))).unwrap();
        let mut bad = part(PART + 1); bad["parts"] = json!([H]); assert_eq!(check_parts(&m(bad)).unwrap_err(), "Invalid file entry");
        let mut bad = part(1); bad["parts"] = json!(["zz"]); assert_eq!(check_parts(&m(bad)).unwrap_err(), "Invalid file entry");
        let mut wrong = m(part(1)); wrong["t"] = json!("snapshot"); assert_eq!(check_parts(&wrong).unwrap_err(), "Invalid snapshot manifest");
        let mut chunked = m(part(1)); chunked["chunk"] = json!(5); check_parts(&chunked).unwrap(); // the part form ignores `chunk`
    }
    #[test] fn base64() {
        for n in 1..40 { let data: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect(); assert_eq!(base64_decode(&base64_encode(&data)).unwrap(), data); }
        assert_eq!(base64_encode(b"Man"), b"TWFu"); assert_eq!(base64_encode(b"Ma"), b"TWE="); assert_eq!(base64_encode(b"M"), b"TQ==");
        assert_eq!(base64_decode(b"TQ==").unwrap(), b"M");
        for bad in ["abc", "ab=c", "a b=", "", "é===", "====", "A===", "ab=c", "AA=A", "!!!!"] { assert_eq!(base64_decode(bad.as_bytes()).unwrap_err(), "Invalid chunk encoding", "{bad}"); }
    }
    #[test] fn chunks() {
        let args = |i: i64, seq: i64| json!({"m": {"t": "file", "i": i, "seq": seq}, "x": {"i": 1, "seq": 1, "files": 3, "chunk": 4, "size": 6}});
        let text = base64_encode(b"ab");
        assert_eq!(accept_chunk(&args(1, 1), &text).unwrap(), b"ab");
        for (i, seq) in [(0, 1), (1, 0), (1, 2), (2, 1)] { assert_eq!(accept_chunk(&args(i, seq), &text).unwrap_err(), "Out-of-order, repeated or unexpected chunk"); }
        let mut a = args(1, 1); a["m"]["t"] = json!("snapshot"); assert!(accept_chunk(&a, &text).is_err());
        let mut a = args(1, 1); a["x"]["i"] = json!(3); a["m"]["i"] = json!(3); assert_eq!(accept_chunk(&a, &text).unwrap_err(), "Out-of-order, repeated or unexpected chunk");
        assert_eq!(accept_chunk(&args(1, 1), &base64_encode(b"abc")).unwrap_err(), "Chunk length does not match manifest");
        assert_eq!(accept_chunk(&args(1, 1), b"!!!!").unwrap_err(), "Invalid chunk encoding");
        let piece = vec![7u8; 100]; let h = crate::sha256_hex(&piece);
        let p = json!({"size": 100, "at": 0, "h": h});
        assert_eq!(accept_part(&p, &base64_encode(&piece)).unwrap(), piece);
        assert_eq!(accept_part(&json!({"size": 101, "at": 0, "h": h}), &base64_encode(&piece)).unwrap_err(), "Chunk content does not match manifest");
        assert_eq!(accept_part(&json!({"size": 100, "at": 0, "h": H}), &base64_encode(&piece)).unwrap_err(), "Chunk content does not match manifest");
    }
    #[test] fn dispatch_ops() {
        let (v, _) = crate::dispatch("transfer.parts", &Value::Null, &vec![1u8; PART as usize + 1]).unwrap();
        assert_eq!(v["parts"].as_array().unwrap().len(), 2);
        assert_eq!(crate::dispatch("transfer.sha256", &Value::Null, b"").unwrap().0, H);
        assert_eq!(crate::dispatch("transfer.limits", &Value::Null, b"").unwrap().0["PART"], 65536);
        assert!(crate::dispatch("transfer.nope", &Value::Null, b"").is_err());
    }
}
