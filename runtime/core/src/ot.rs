// SPDX-License-Identifier: AGPL-3.0-only
//! RC-09 live-edit merging: ShareJS text OT ({p,i} / {p,d} components) with the semantics of the native editor's sharejs-text-ot,
//! and the reconnect conflict plan. Positions and lengths are UTF-16 code units (what a JavaScript string index counts), so every text
//! is held as `Vec<u16>` and a lone surrogate survives exactly. In `transform` the left side stays first on equal-position inserts.
//! Wire (lan-ot.mjs): components travel as `[p, kind, length]` (kind 0 insert, 1 delete, 2 unusable); their strings follow, concatenated
//! and in order, as UTF-16LE in the input/output bytes (apply: the document first). Digests stay on the platform; `plan_merge` gets them.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

mod copy; // SU-11 copy merge-back

const SAFE: u64 = (1 << 53) - 1; // Number.isSafeInteger bound for positions

#[derive(Clone, Debug, PartialEq)]
pub struct Comp { pub p: u64, pub ins: bool, pub s: Vec<u16> }
fn ins(p: u64, s: &[u16]) -> Comp { Comp { p, ins: true, s: s.to_vec() } }
fn del(p: u64, s: &[u16]) -> Comp { Comp { p, ins: false, s: s.to_vec() } }

pub fn apply(mut text: Vec<u16>, op: &[Comp]) -> Result<Vec<u16>, String> {
    for c in op {
        let p = usize::try_from(c.p).ok().filter(|p| *p <= text.len()).ok_or("Position out of range")?;
        if c.ins { text.splice(p..p, c.s.iter().copied()); }
        else {
            let end = (p + c.s.len()).min(text.len());
            if text[p..end] != c.s[..] { return Err("Delete does not match the text".into()); }
            text.drain(p..end);
        }
    }
    Ok(text)
}

/// `c` rewritten to apply after `o` (o happened first); `left` keeps c first on an equal-position insert.
fn component(c: &Comp, o: &Comp, left: bool) -> Vec<Comp> {
    let (cl, ol) = (c.s.len() as u64, o.s.len() as u64);
    let at = |p: u64| Comp { p, ..c.clone() };
    if c.ins {
        if o.ins { return vec![if c.p < o.p || (c.p == o.p && left) { c.clone() } else { at(c.p + ol) }]; }
        if c.p <= o.p { return vec![c.clone()]; }
        return vec![if c.p >= o.p + ol { at(c.p - ol) } else { at(o.p) }];
    }
    if o.ins {
        if c.p >= o.p { return vec![at(c.p + ol)]; }
        if c.p + cl > o.p { let k = (o.p - c.p) as usize; return vec![del(c.p, &c.s[..k]), del(c.p + ol, &c.s[k..])]; }
        return vec![c.clone()];
    }
    if c.p >= o.p + ol { return vec![at(c.p - ol)]; }
    if c.p + cl <= o.p { return vec![c.clone()]; }
    let mut d = if c.p < o.p { c.s[..(o.p - c.p) as usize].to_vec() } else { Vec::new() };
    if c.p + cl > o.p + ol { d.extend_from_slice(&c.s[(o.p + ol - c.p) as usize..]); }
    if d.is_empty() { Vec::new() } else { vec![del(c.p.min(o.p), &d)] }
}

fn cross(left: Vec<Comp>, right: Vec<Comp>) -> (Vec<Comp>, Vec<Comp>) {
    if left.is_empty() || right.is_empty() { return (left, right); }
    if left.len() > 1 {
        let (mut out, mut r) = (Vec::new(), right);
        for l in left { let (a, next) = cross(vec![l], r); out.extend(a); r = next; }
        return (out, r);
    }
    if right.len() > 1 {
        let (mut l, mut out) = (left, Vec::new());
        for r in right { let (next, b) = cross(l, vec![r]); out.extend(b); l = next; }
        return (l, out);
    }
    (component(&left[0], &right[0], true), component(&right[0], &left[0], false))
}
pub fn transform_x(left: Vec<Comp>, right: Vec<Comp>) -> (Vec<Comp>, Vec<Comp>) { cross(left, right) }

/// The op that undoes `op` on the text `op` produced.
pub fn invert(op: &[Comp]) -> Vec<Comp> { op.iter().rev().map(|c| Comp { p: c.p, ins: !c.ins, s: c.s.clone() }).collect() }

/// One delete + insert turning `a` into `b` (common prefix and suffix kept), never splitting a surrogate pair.
pub fn diff(a: &[u16], b: &[u16]) -> Vec<Comp> {
    let n = a.len().min(b.len());
    let (mut s, mut e) = (0, 0);
    while s < n && a[s] == b[s] { s += 1; }
    if s > 0 && s < n && a[s - 1] & 0xfc00 == 0xd800 { s -= 1; }
    while e < n - s && a[a.len() - 1 - e] == b[b.len() - 1 - e] { e += 1; }
    if e > 0 && a[a.len() - e] & 0xfc00 == 0xdc00 { e -= 1; }
    let (d, i) = (&a[s..a.len() - e], &b[s..b.len() - e]);
    [(!d.is_empty()).then(|| del(s as u64, d)), (!i.is_empty()).then(|| ins(s as u64, i))].into_iter().flatten().collect()
}

// ---- wire ----
struct Reader { units: Vec<u16>, at: usize }
impl Reader {
    fn new(bytes: &[u8]) -> Self { Reader { units: bytes.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect(), at: 0 } }
    fn take(&mut self, n: u64) -> Result<Vec<u16>, String> {
        let end = usize::try_from(n).ok().and_then(|n| self.at.checked_add(n)).filter(|e| *e <= self.units.len()).ok_or("Invalid core frame")?;
        let s = self.units[self.at..end].to_vec(); self.at = end; Ok(s)
    }
    fn ops(&mut self, list: &Value) -> Result<Vec<Comp>, String> {
        list.as_array().ok_or("Malformed operation")?.iter().map(|c| match (c[0].as_u64().filter(|p| *p <= SAFE), c[1].as_u64(), c[2].as_u64()) {
            (Some(p), Some(k @ 0..=1), Some(n)) => Ok(Comp { p, ins: k == 0, s: self.take(n)? }),
            _ => Err("Unsupported operation component".to_string()),
        }).collect()
    }
}
fn emit(ops: &[Comp], out: &mut Vec<u8>) -> Value {
    Value::Array(ops.iter().map(|c| { for u in &c.s { out.extend(u.to_le_bytes()); } json!([c.p, if c.ins { 0 } else { 1 }, c.s.len()]) }).collect())
}
fn emit_text(text: &[u16]) -> Vec<u8> { text.iter().flat_map(|u| u.to_le_bytes()).collect() }

// ---- reconnect plan ----
/// A free name next to `path` for the other version: "main (my version).tex", then "(my version 2)", ...
pub fn keep_name(path: &str, taken: &HashSet<String>, label: &str) -> String {
    let slash = path.rfind('/').map_or(0, |i| i + 1);
    let (stem, ext) = match path.rfind('.') { Some(dot) if dot > slash => path.split_at(dot), _ => (path, "") };
    (1..).map(|i| format!("{stem} ({label}{}){ext}", if i > 1 { format!(" {i}") } else { String::new() })).find(|n| !taken.contains(&crate::transfer::path_key(n))).unwrap()
}

fn digests<'a>(list: &'a Value) -> Result<HashMap<&'a str, &'a str>, String> {
    let bad = || "Invalid core frame".to_string();
    list.as_array().ok_or_else(bad)?.iter().map(|e| Ok((e[0].as_str().ok_or_else(bad)?, e[1].as_str().ok_or_else(bad)?))).collect()
}
/// base: {path: digest} at the last common point; mine, theirs: [[path, digest]]. See p2p-reconcile.mjs for the plan's shape; a `put` names
/// the path (`of`) of this copy whose bytes it carries, which the host attaches.
fn plan_merge(args: &Value) -> Result<Value, String> {
    let (mine, theirs) = (digests(&args["mine"])?, digests(&args["theirs"])?);
    let base = args["base"].as_object().ok_or("Invalid core frame")?;
    // the name given to the other version of a file changed on both sides; GH-06 calls the incoming one "from GitHub"
    // GH-06: paths that are text on both sides; a change taken from `mine` is then one edit of the existing file, never a removal and a put
    // (the project refuses to remove its main file even for a moment)
    let in_place: HashSet<&str> = args["in_place"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let label = args["label"].as_str().filter(|l| !l.is_empty() && l.len() <= 30 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ')).unwrap_or("my version");
    let mut taken: HashSet<String> = mine.keys().chain(theirs.keys()).map(|p| crate::transfer::path_key(p)).collect();
    let mut paths: Vec<&str> = base.keys().map(String::as_str).chain(mine.keys().copied()).chain(theirs.keys().copied()).collect::<HashSet<_>>().into_iter().collect();
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16())); // JavaScript's default sort order
    let (mut unchanged, mut take, mut remove, mut conflicts, mut ops) = (vec![], vec![], vec![], vec![], vec![]);
    for path in paths {
        if !crate::transfer::valid_path(&Value::from(path)) { return Err("Invalid project path".into()); }
        let (m, t) = (mine.get(path).copied(), theirs.get(path).copied());
        let same_base = |d: Option<&str>| match (base.get(path), d) { (None | Some(Value::Null), None) => true, (Some(Value::String(b)), Some(d)) => b == d, _ => false };
        let put = |to: &str| json!({"kind": "put", "path": to, "of": path});
        if m == t { unchanged.push(json!(path)); continue; }                       // same on both sides (also: both deleted)
        if same_base(m) { take.push(json!({"path": path, "from": "theirs"})); continue; } // only the room changed it
        if same_base(t) {                                                          // only this copy changed it
            if m.is_none() { remove.push(json!(path)); ops.push(json!({"kind": "remove", "from": path})); }
            else if t.is_some() && in_place.contains(path) { take.push(json!({"path": path, "from": "mine"})); ops.push(json!({"kind": "edit", "path": path, "of": path})); }
            else { take.push(json!({"path": path, "from": "mine"})); if t.is_some() { ops.push(json!({"kind": "remove", "from": path})); } ops.push(put(path)); }
            continue;
        }
        // both changed differently, or one deleted what the other changed: keep every surviving version
        if m.is_none() { conflicts.push(json!({"path": path, "kind": "changed-deleted", "keep": ["theirs"]})); continue; }
        if t.is_none() { conflicts.push(json!({"path": path, "kind": "changed-deleted", "keep": ["mine"]})); ops.push(put(path)); continue; }
        let other = keep_name(path, &taken, label); taken.insert(crate::transfer::path_key(&other));
        conflicts.push(json!({"path": path, "kind": "both-changed", "keep": ["theirs", "mine"], "mine": other}));
        ops.push(put(&other));
    }
    Ok(json!({"unchanged": unchanged, "take": take, "remove": remove, "conflicts": conflicts, "ops": ops}))
}

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    let mut out = Vec::new();
    let mut r = Reader::new(bytes);
    let value = match name {
        "apply" => {
            let text = r.take(args["t"].as_u64().ok_or("Invalid core frame")?)?;
            let op = r.ops(&args["ops"])?;
            return Ok((Value::Null, emit_text(&apply(text, &op)?)));
        }
        "transform" => { let (l, rt) = (r.ops(&args["l"])?, r.ops(&args["r"])?); let (l, rt) = transform_x(l, rt); json!({"l": emit(&l, &mut out), "r": emit(&rt, &mut out)}) }
        "invert" => { let op = r.ops(&args["ops"])?; json!({"ops": emit(&invert(&op), &mut out)}) }
        "diff" => { let (a, b) = (r.take(args["a"].as_u64().ok_or("Invalid core frame")?)?, r.take(args["b"].as_u64().ok_or("Invalid core frame")?)?); json!({"ops": emit(&diff(&a, &b), &mut out)}) }
        "keep_name" => {
            let taken = args["taken"].as_array().ok_or("Invalid core frame")?.iter().filter_map(|k| k.as_str().map(String::from)).collect();
            json!(keep_name(args["path"].as_str().ok_or("Invalid core frame")?, &taken, args["label"].as_str().ok_or("Invalid core frame")?))
        }
        "plan_merge" => plan_merge(args)?,
        "copy_changes" => copy::changes(args)?,
        "copy_merge" => copy::merge(args)?,
        _ => return Err(format!("Unknown ot operation: {name}")),
    };
    Ok((value, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u(s: &str) -> Vec<u16> { s.encode_utf16().collect() }
    fn s(v: &[u16]) -> String { String::from_utf16(v).unwrap() }
    fn i(p: u64, t: &str) -> Comp { ins(p, &u(t)) }
    fn d(p: u64, t: &str) -> Comp { del(p, &u(t)) }
    fn ap(text: &str, op: &[Comp]) -> String { s(&apply(u(text), op).unwrap()) }
    /// Both orders of two concurrent ops end on the same text.
    fn converge(base: &str, a: &[Comp], b: &[Comp]) -> String {
        let (a2, b2) = transform_x(a.to_vec(), b.to_vec());
        let (x, y) = (ap(&ap(base, a), &b2), ap(&ap(base, b), &a2));
        assert_eq!(x, y, "base {base:?} a {a:?} b {b:?}"); x
    }

    #[test]
    fn same_position_inserts_keep_left_first() {
        let (l, r) = transform_x(vec![i(1, "L")], vec![i(1, "R")]);
        assert_eq!((l, r), (vec![i(1, "L")], vec![i(2, "R")]));
        assert_eq!(converge("ab", &[i(1, "L")], &[i(1, "R")]), "aLRb");
    }
    #[test]
    fn same_position_and_overlapping_deletes() {
        assert_eq!(converge("abcdef", &[d(1, "bcd")], &[d(1, "bcd")]), "aef");
        assert_eq!(converge("abcdef", &[d(1, "bcd")], &[d(2, "cde")]), "af");
        assert_eq!(converge("abcdef", &[d(1, "bc")], &[i(2, "X")]), "aXdef");   // an insert inside a delete splits it
        assert_eq!(converge("abc", &[i(1, "X")], &[d(0, "abc")]), "X");
    }
    #[test]
    fn astral_characters_count_two_units() {
        assert_eq!(ap("a😀b", &[i(3, "!")]), "a😀!b");
        assert_eq!(ap("a😀b", &[d(1, "😀")]), "ab");
        assert_eq!(converge("😀𝔛y", &[i(2, "🇹🇷")], &[d(0, "😀")]), "🇹🇷𝔛y");
        assert!(apply(u("a😀"), &[i(4, "x")]).is_err());
    }
    #[test]
    fn lone_surrogates_survive_apply_and_diff() {
        let lone = vec![0xd83d_u16];
        assert_eq!(apply(vec![97, 0xd83d], &[Comp { p: 1, ins: false, s: lone.clone() }]).unwrap(), vec![97]);
        let (a, b) = (u("a😀"), u("a😄"));
        let op = diff(&a, &b);   // the pair is replaced whole, never split
        assert_eq!(op, vec![d(1, "😀"), i(1, "😄")]);
        assert_eq!(apply(a, &op).unwrap(), b);
    }
    #[test]
    fn empty_ops_and_errors() {
        assert_eq!(converge("abc", &[], &[i(1, "x")]), "axbc");
        assert_eq!(ap("abc", &[]), "abc");
        assert_eq!(ap("abc", &[i(0, ""), d(3, "")]), "abc");
        assert_eq!(apply(u("abc"), &[i(9, "x")]).unwrap_err(), "Position out of range");
        assert_eq!(apply(u("abc"), &[d(0, "z")]).unwrap_err(), "Delete does not match the text");
        assert_eq!(apply(u("abc"), &[d(2, "cd")]).unwrap_err(), "Delete does not match the text");
        assert_eq!(invert(&[i(1, "x"), d(0, "a")]), vec![i(0, "a"), d(1, "x")]);
        assert_eq!(diff(&u("same"), &u("same")), vec![]);
    }
    fn wire(op: &str, args: Value, units: &[u16]) -> Result<(Value, Vec<u8>), String> { call(op, &args, &units.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<_>>()) }
    #[test]
    fn wire_refuses_malformed_operations() {
        for bad in [json!(null), json!({}), json!("x")] { assert_eq!(wire("transform", json!({"l": bad, "r": []}), &[]).unwrap_err(), "Malformed operation"); }
        for bad in [json!([[-1, 0, 0]]), json!([[1.5, 0, 0]]), json!([["1", 0, 0]]), json!([[0, 2, 0]]), json!([null]), json!([[9007199254740992u64, 0, 0]])] {
            assert_eq!(wire("apply", json!({"t": 0, "ops": bad}), &[]).unwrap_err(), "Unsupported operation component");
        }
        assert_eq!(wire("apply", json!({"t": 3, "ops": []}), &u("a")).unwrap_err(), "Invalid core frame");
        assert!(wire("nope", Value::Null, &[]).is_err());
        let (v, bytes) = wire("transform", json!({"l": [[1, 0, 1]], "r": [[1, 0, 1]]}), &u("LR")).unwrap();
        assert_eq!((v, bytes), (json!({"l": [[1, 0, 1]], "r": [[2, 0, 1]]}), emit_text(&u("LR"))));
    }

    /// Fixed-seed randomized convergence: random concurrent ops, on code-point boundaries and on arbitrary units, converge both ways.
    #[test]
    fn random_convergence() {
        const PIECES: [&str; 8] = ["a", "Türkçe", "😀", "\n", "𝔛y", "ж", "🇹🇷", "e\u{301}"];
        let mut seed = 11u32;
        let mut rnd = move |n: usize| { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); (seed as u64 * n as u64 >> 32) as usize };
        for round in 0..6000 {
            let base: Vec<u16> = (0..rnd(12)).flat_map(|_| u(PIECES[rnd(8)])).collect();
            let boundaries = |t: &[u16]| (0..=t.len()).filter(|k| *k == 0 || *k == t.len() || t[*k] & 0xfc00 != 0xdc00).collect::<Vec<_>>();
            let mut op = || {
                let (mut cur, mut out) = (base.clone(), Vec::new());
                for _ in 0..1 + rnd(3) {
                    let at = if round % 2 == 0 { let b = boundaries(&cur); b[rnd(b.len())] } else { rnd(cur.len() + 1) };
                    let max = cur.len() - at;
                    let c = if rnd(100) < 55 || max == 0 { Comp { p: at as u64, ins: true, s: u(PIECES[rnd(8)]) } }
                        else { let n = 1 + rnd(max.min(3)); Comp { p: at as u64, ins: false, s: cur[at..at + n].to_vec() } };
                    cur = apply(cur, std::slice::from_ref(&c)).unwrap(); out.push(c);
                }
                out
            };
            let (a, b) = (op(), op());
            let (a2, b2) = transform_x(a.clone(), b.clone());
            assert_eq!(apply(apply(base.clone(), &a).unwrap(), &b2).unwrap(), apply(apply(base.clone(), &b).unwrap(), &a2).unwrap(), "round {round}");
        }
    }

    fn hex(c: char) -> String { c.to_string().repeat(64) }
    fn plan(base: Value, mine: &[(&str, char)], theirs: &[(&str, char)]) -> Value {
        let list = |v: &[(&str, char)]| v.iter().map(|(p, h)| json!([p, hex(*h)])).collect::<Vec<_>>();
        plan_merge(&json!({"base": base, "mine": list(mine), "theirs": list(theirs)})).unwrap()
    }
    #[test]
    fn plan_keeps_every_version() {
        let base = json!({"a.tex": hex('1'), "b.tex": hex('1'), "c.tex": hex('1'), "d.tex": hex('1'), "e.tex": hex('1')});
        let p = plan(base, &[("a.tex", '1'), ("b.tex", '2'), ("c.tex", '3'), ("e.tex", '4'), ("f.tex", '5')], &[("a.tex", '1'), ("b.tex", '1'), ("c.tex", '9'), ("d.tex", '1'), ("e.tex", '1')]);
        assert_eq!(p["unchanged"], json!(["a.tex"]));
        assert_eq!(p["take"], json!([{"path": "b.tex", "from": "mine"}, {"path": "e.tex", "from": "mine"}, {"path": "f.tex", "from": "mine"}]));
        assert_eq!(p["remove"], json!(["d.tex"]));   // deleted here, untouched in the room
        assert_eq!(p["conflicts"], json!([{"path": "c.tex", "kind": "both-changed", "keep": ["theirs", "mine"], "mine": "c (my version).tex"}]));
        assert_eq!(p["ops"], json!([{"kind": "remove", "from": "b.tex"}, {"kind": "put", "path": "b.tex", "of": "b.tex"}, {"kind": "put", "path": "c (my version).tex", "of": "c.tex"},
            {"kind": "remove", "from": "d.tex"}, {"kind": "remove", "from": "e.tex"}, {"kind": "put", "path": "e.tex", "of": "e.tex"}, {"kind": "put", "path": "f.tex", "of": "f.tex"}]));
        // changed here, deleted in the room, and the reverse
        let p = plan(json!({"x": hex('1'), "y": hex('1')}), &[("x", '2')], &[("y", '3')]);
        assert_eq!(p["conflicts"], json!([{"path": "x", "kind": "changed-deleted", "keep": ["mine"]}, {"path": "y", "kind": "changed-deleted", "keep": ["theirs"]}]));
        assert_eq!(p["ops"], json!([{"kind": "put", "path": "x", "of": "x"}]));
        assert_eq!(plan_merge(&json!({"base": {}, "mine": [["../x", hex('1')]], "theirs": []})).unwrap_err(), "Invalid project path");
        // GH-06 names the incoming version; a label that is not a plain short name falls back to the default
        let named = |label: &str| plan_merge(&json!({"base": {"m.tex": hex('1')}, "mine": [["m.tex", hex('2')]], "theirs": [["m.tex", hex('3')]], "label": label})).unwrap()["conflicts"][0]["mine"].clone();
        assert_eq!((named("from GitHub"), named("../x"), named("")), (json!("m (from GitHub).tex"), json!("m (my version).tex"), json!("m (my version).tex")));
        // in place: a text file present on both sides becomes one edit; a file not listed (binary) is still removed and put
        let p = plan_merge(&json!({"base": {"m.tex": hex('1'), "f.png": hex('1')}, "mine": [["m.tex", hex('2')], ["f.png", hex('2')]], "theirs": [["m.tex", hex('1')], ["f.png", hex('1')]], "in_place": ["m.tex", 7]})).unwrap();
        assert_eq!(p["ops"], json!([{"kind": "remove", "from": "f.png"}, {"kind": "put", "path": "f.png", "of": "f.png"}, {"kind": "edit", "path": "m.tex", "of": "m.tex"}]));
    }
    #[test]
    fn keep_names_are_free_and_numbered() {
        let taken: HashSet<String> = ["main (my version).tex", "main (my version 2).tex"].map(String::from).into();
        assert_eq!(keep_name("main.tex", &taken, "my version"), "main (my version 3).tex");
        assert_eq!(keep_name("dir.d/Makefile", &HashSet::new(), "my version"), "dir.d/Makefile (my version)");
        assert_eq!(keep_name(".bashrc", &HashSet::new(), "x"), ".bashrc (x)");
    }
}
