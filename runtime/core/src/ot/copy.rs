// SPDX-License-Identifier: AGPL-3.0-only
//! SU-11 copy merge-back: what a copy edited offline changed against the room version it was taken from (`base`), and how those changes
//! enter the room's current files. A side is `{path: {sha256, text?}}` (`text` only for well-formed UTF-8 text). Text is compared by
//! line. A file only the copy changed is one edit of the room's file; a text file both changed is merged when no region was changed
//! differently on both sides; anything else is kept as both versions (the rule GH-06 uses, `plan_merge`). Nothing here drops a version.
use super::plan_merge;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

type Hunk = (usize, usize, usize, usize); // a[0..1) became b[2..3), in lines
type Side<'a> = HashMap<&'a str, (&'a str, Option<&'a str>)>;
const CELLS: usize = 1 << 22; // shortcut: past this many table cells the changed middle is one hunk, never a wrong merge; upgrade when huge files need exact hunks
const BAD: &str = "Invalid core frame";

fn lines(s: &str) -> Vec<&str> { s.split_inclusive('\n').collect() }

/// The changed line ranges between `a` and `b` (a longest-common-subsequence diff of the lines between their common ends).
fn hunks(a: &[&str], b: &[&str]) -> Vec<Hunk> {
    let pre = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..].iter().rev().zip(b[pre..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (ma, mb) = (&a[pre..a.len() - suf], &b[pre..b.len() - suf]);
    let (n, m) = (ma.len(), mb.len());
    if n == 0 && m == 0 { return vec![]; }
    if n == 0 || m == 0 || (n + 1) * (m + 1) > CELLS { return vec![(pre, pre + n, pre, pre + m)]; }
    let w = m + 1;
    let mut t = vec![0u32; (n + 1) * w]; // t[i][j]: longest common subsequence of ma[i..] and mb[j..]
    for i in (0..n).rev() { for j in (0..m).rev() { t[i * w + j] = if ma[i] == mb[j] { t[(i + 1) * w + j + 1] + 1 } else { t[(i + 1) * w + j].max(t[i * w + j + 1]) }; } }
    let (mut i, mut j, mut open, mut out) = (0, 0, None, vec![]);
    while i < n || j < m {
        if i < n && j < m && ma[i] == mb[j] { if let Some((si, sj)) = open.take() { out.push((pre + si, pre + i, pre + sj, pre + j)); } i += 1; j += 1; continue; }
        open.get_or_insert((i, j));
        if i < n && (j == m || t[(i + 1) * w + j] >= t[i * w + j + 1]) { i += 1 } else { j += 1 }
    }
    if let Some((si, sj)) = open { out.push((pre + si, pre + n, pre + sj, pre + m)); }
    out
}

/// `mine` and `theirs` both changed `base`: their text with both sets of changes, or None when a region was changed differently on both sides.
fn merge3(base: &str, mine: &str, theirs: &str) -> Option<String> {
    let (b, m, t) = (lines(base), lines(mine), lines(theirs));
    let mut all: Vec<(Hunk, bool)> = hunks(&b, &m).into_iter().map(|h| (h, true)).chain(hunks(&b, &t).into_iter().map(|h| (h, false))).collect();
    all.sort_by_key(|(h, _)| (h.0, h.1));
    let (mut out, mut at, mut i) = (String::new(), 0, 0);
    while i < all.len() {
        let (lo, mut hi, mut j) = (all[i].0 .0, all[i].0 .1, i + 1);
        while j < all.len() && (all[j].0 .0 < hi || all[j].0 .0 == lo) { hi = hi.max(all[j].0 .1); j += 1; } // overlapping, or both starting at one point
        let pick = |own: bool| all[i..j].iter().filter(|(_, side)| *side == own).map(|(h, _)| *h).collect::<Vec<_>>();
        let (hm, ht) = (pick(true), pick(false));
        let (chosen, from) = if hm.is_empty() { (ht, &t) } else if ht.is_empty() { (hm, &m) } else {
            let same = hm.len() == ht.len() && hm.iter().zip(&ht).all(|(x, y)| x.0 == y.0 && x.1 == y.1 && m[x.2..x.3] == t[y.2..y.3]); // both made this very change
            if !same { return None; }
            (hm, &m)
        };
        for h in chosen { out.extend(b[at..h.0].iter().copied()); out.extend(from[h.2..h.3].iter().copied()); at = h.1; }
        i = j;
    }
    out.extend(b[at..].iter().copied());
    Some(out)
}

fn side(v: &Value) -> Result<Side<'_>, String> {
    v.as_object().ok_or(BAD)?.iter().map(|(path, f)| {
        let sha = f["sha256"].as_str().filter(|s| crate::github::is_sha256(s)).ok_or(BAD)?;
        if !crate::transfer::valid_path(&Value::from(path.as_str())) { return Err("Invalid project path".to_string()); }
        Ok((path.as_str(), (sha, f["text"].as_str())))
    }).collect()
}
fn sorted<'a>(sides: &[&Side<'a>]) -> Vec<&'a str> {
    let mut paths: Vec<&str> = sides.iter().flat_map(|s| s.keys().copied()).collect::<HashSet<_>>().into_iter().collect();
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16())); // JavaScript's default sort order
    paths
}
fn count(h: &[Hunk]) -> (usize, usize) { (h.iter().map(|x| x.3 - x.2).sum(), h.iter().map(|x| x.1 - x.0).sum()) }

/// What the copy changed against its base: `changes` [{path, kind: edited|new|deleted|replaced, added?, removed?}] and `key`, a digest of that
/// change set (the same changes give the same key, so a declined set is not offered again).
pub fn changes(a: &Value) -> Result<Value, String> {
    let (base, mine) = (side(&a["base"])?, side(&a["mine"])?);
    let (mut out, mut key) = (vec![], String::new());
    for path in sorted(&[&base, &mine]) {
        let (b, m) = (base.get(path), mine.get(path));
        let change = match (b, m) {
            (Some(b), Some(m)) if b.0 == m.0 => continue,
            (Some((_, Some(bt))), Some((_, Some(mt)))) => { let (added, removed) = count(&hunks(&lines(bt), &lines(mt))); json!({"kind": "edited", "added": added, "removed": removed}) }
            (Some(_), Some(_)) => json!({"kind": "replaced"}),
            (None, Some((_, text))) => json!({"kind": "new", "added": text.map(|t| lines(t).len())}),
            (Some((_, text)), None) => json!({"kind": "deleted", "removed": text.map(|t| lines(t).len())}),
            (None, None) => continue,
        };
        key += &format!("{path}\0{}\n", m.map_or("", |m| m.0));
        let mut entry = change.as_object().cloned().unwrap_or_default(); entry.insert("path".into(), json!(path)); out.push(Value::Object(entry));
    }
    Ok(json!({"changes": out, "key": crate::sha256_hex(key.as_bytes())}))
}

/// The plan that brings the copy's changes into the room's current files (`theirs`). Same shape as `plan_merge` (put/remove/edit ops; `edit`
/// carries the file's new `text`), plus `merged`: text files both sides changed that merged cleanly.
pub fn merge(a: &Value) -> Result<Value, String> {
    let (base, mine, theirs) = (side(&a["base"])?, side(&a["mine"])?, side(&a["theirs"])?);
    let digests = |s: &Side| Value::Array(s.iter().map(|(p, f)| json!([p, f.0])).collect());
    let in_place: Vec<&str> = mine.iter().filter(|(p, f)| f.1.is_some() && theirs.get(*p).is_some_and(|t| t.1.is_some())).map(|(p, _)| *p).collect();
    let basis: Map<String, Value> = base.iter().map(|(p, f)| (p.to_string(), json!(f.0))).collect();
    let mut plan = plan_merge(&json!({"base": basis, "mine": digests(&mine), "theirs": digests(&theirs), "in_place": in_place}))?;
    let (mut merged, mut kept) = (vec![], vec![]);
    for c in plan["conflicts"].as_array().cloned().unwrap_or_default() {
        let path = c["path"].as_str().unwrap_or("");
        let text = match (base.get(path), mine.get(path), theirs.get(path)) { (Some((_, Some(b))), Some((_, Some(m))), Some((_, Some(t)))) if c["kind"] == "both-changed" => merge3(b, m, t).map(|x| (x, *t)), _ => None };
        let Some((text, theirs_text)) = text else { kept.push(c); continue };
        merged.push(json!(path));
        let other = c["mine"].clone();
        plan["ops"].as_array_mut().unwrap().retain(|op| !(op["kind"] == "put" && op["path"] == other)); // the other copy of the file is not needed
        if text != theirs_text { plan["ops"].as_array_mut().unwrap().push(json!({"kind": "edit", "path": path, "text": text})); }
    }
    let ops = plan["ops"].as_array_mut().unwrap();
    for op in ops.iter_mut().filter(|op| op["kind"] == "edit" && op["text"].is_null()) {
        let text = mine.get(op["of"].as_str().unwrap_or("")).and_then(|f| f.1).ok_or(BAD)?; op["text"] = json!(text);
    }
    plan["conflicts"] = Value::Array(kept); plan["merged"] = Value::Array(merged);
    Ok(plan)
}
