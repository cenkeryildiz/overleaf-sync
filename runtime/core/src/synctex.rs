// SPDX-License-Identifier: AGPL-3.0-only
//! RC-02 source <-> PDF navigation: SyncTeX parsing, index construction and lookup (section 6.4 of the plan).
//! A Rust port of the browser adaptation of LaTeX Workshop 10.20.0 synctexjs plus the lookup rules of project-compile.mjs.
//! Upstream notice (MIT): Copyright (c) 2018 Thomas Durieux; Copyright (c) 2016 James Yu (LaTeX Workshop adaptations);
//! https://github.com/tdurieux/synctex-js. Permission is granted, free of charge, to use, copy, modify, merge, publish,
//! distribute, sublicense and sell copies, provided this notice is included in all copies or substantial portions; the
//! software is provided "AS IS", without warranty of any kind.
//!
//! Operations: `synctex.load` (gzip bytes; args {main, known}) returns {id, count, skipped}; `synctex.forward` {id, path, line}
//! and `synctex.backward` {id, page, x, y} return a node or null; `synctex.drop` {id}. The parsed index stays in this
//! instance behind the id; at most MAX_LIVE indexes are kept (the least recently used is evicted).
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::{Arc, Mutex};

const UNIT: f64 = 65781.76; // scaled points per PDF point
const MAX_COMPRESSED: usize = 8 * 1024 * 1024;
const MAX_TEXT: usize = 32 * 1024 * 1024;
const MAX_LIVE: usize = 4;
const NONE: u32 = u32::MAX;
const BOX: u32 = u32::MAX; // node type of a whole hbox (element types are single characters)
const PAGE_BIT: u32 = 1 << 31; // parent ids: a page when set, else an index into the block chain

struct Node { path: u32, ty: u32, rank: u32, boxi: u32, line: f64, page: f64, x: f64, y: f64, width: f64, height: f64 }
/// A typeset line (hbox) with its geometry; `filled` once a project record sits in it.
struct HBox { line: f64, x: f64, y: f64, width: f64, height: f64, previous: u32, parent: u32, path: u32, page: f64, filled: bool }
struct Index { paths: Vec<String>, path_ids: HashMap<String, u32>, nodes: Vec<Node>, boxes: Vec<HBox>, by_path: Vec<Vec<u32>>, by_page: HashMap<u64, Vec<u32>> }

// ---- line patterns (the unanchored regular expressions of synctexjs, matched by hand) ----
struct Cur<'a> { s: &'a str, i: usize }
impl<'a> Cur<'a> {
    fn eat(&mut self, c: u8) -> Option<()> { if self.s.as_bytes().get(self.i) == Some(&c) { self.i += 1; Some(()) } else { None } }
    fn digits(&mut self) -> Option<&'a str> {
        let (b, start) = (self.s.as_bytes(), self.i);
        while b.get(self.i).is_some_and(u8::is_ascii_digit) { self.i += 1; }
        (self.i > start).then(|| &self.s[start..self.i])
    }
    fn int(&mut self) -> Option<&'a str> { let start = self.i; let _ = self.eat(b'-'); self.digits()?; Some(&self.s[start..self.i]) }
}
fn num(s: &str) -> f64 { s.parse().unwrap_or(f64::NAN) }
fn terminator(c: char) -> bool { matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') }
/// `Input:<n>:<path>`
fn input_line(line: &str) -> Option<(&str, &str)> {
    line.match_indices("Input:").find_map(|(at, _)| {
        let mut c = Cur { s: line, i: at + 6 };
        let key = c.digits()?; c.eat(b':')?;
        let rest = &line[c.i..]; let path = &rest[..rest.find(terminator).unwrap_or(rest.len())];
        (!path.is_empty()).then_some((key, path))
    })
}
/// `X Offset:<n>` / `Y Offset:<n>`
fn offset_line(line: &str) -> Option<(u8, &str)> {
    line.match_indices(" Offset:").find_map(|(at, _)| {
        let axis = *line.as_bytes().get(at.checked_sub(1)?)?; if axis != b'X' && axis != b'Y' { return None; }
        Cur { s: line, i: at + 8 }.digits().map(|d| (axis, d))
    })
}
/// `{<n>` or `}<n>` at the end of the line.
fn page_line(line: &str, mark: char) -> Option<&str> {
    let head = line.trim_end_matches(|c: char| c.is_ascii_digit());
    (head.len() < line.len() && head.ends_with(mark)).then(|| &line[head.len()..])
}
/// `[` or `(` followed by file,line:x,y:w,h,depth
fn block_line(line: &str, open: u8) -> Option<[&str; 7]> {
    line.bytes().enumerate().filter(|&(_, b)| b == open).find_map(|(at, _)| {
        let mut c = Cur { s: line, i: at + 1 };
        let f = c.digits()?; c.eat(b',')?; let l = c.digits()?; c.eat(b':')?;
        let a = c.int()?; c.eat(b',')?; let b = c.int()?; c.eat(b':')?;
        let w = c.int()?; c.eat(b',')?; let h = c.int()?; c.eat(b',')?; let d = c.int()?;
        Some([f, l, a, b, w, h, d])
    })
}
type Element<'a> = (char, &'a str, &'a str, &'a str, &'a str, Option<&'a str>);
/// `<any char><file>,<line>:<x>,<y>[:][width]`
fn element_line(line: &str) -> Option<Element<'_>> {
    line.char_indices().filter(|&(_, c)| !terminator(c)).find_map(|(at, ch)| {
        let mut c = Cur { s: line, i: at + ch.len_utf8() };
        let f = c.digits()?; c.eat(b',')?; let l = c.digits()?; c.eat(b':')?;
        let x = c.int()?; c.eat(b',')?; let y = c.int()?;
        let _ = c.eat(b':');
        Some((ch, f, l, x, y, c.int()))
    })
}

// ---- parsing and index construction ----
struct Blk { parent: u32, height: f64, hbox: u32 }
struct PathInfo { norm: u32, rank: u32 }
/// Closing a block returns to its parent only when that parent is a block too: a page's top block stays current, as in synctexjs.
fn close(cur: &mut Option<u32>, blks: &[Blk]) {
    if let Some(c) = cur.filter(|c| c & PAGE_BIT == 0) { let p = blks[c as usize].parent; if p & PAGE_BIT == 0 { *cur = Some(p); } }
}
fn safe_line(line: f64) -> bool { line > 0.0 && line.fract() == 0.0 && line <= 9007199254740991.0 }

fn build(text: &str, main: &str, known: &HashSet<&str>) -> (Index, u32) {
    let root = main.rfind('/').map_or("", |at| &main[..=at]);
    let mut paths: Vec<String> = Vec::new(); let mut path_ids: HashMap<String, u32> = HashMap::new();
    let (mut raw_ids, mut infos): (HashMap<String, u32>, Vec<PathInfo>) = (HashMap::new(), Vec::new());
    let mut files: HashMap<String, u32> = HashMap::new();
    let (mut nodes, mut boxes, mut blks): (Vec<Node>, Vec<HBox>, Vec<Blk>) = (Vec::new(), Vec::new(), Vec::new());
    let (mut ox, mut oy, mut skipped, mut ranks, mut pages) = (0.0, 0.0, 0u32, 0u32, 0u32);
    let (mut page, mut cur): (Option<f64>, Option<u32>) = (None, None);
    let mut lines = text.split('\n'); lines.next();
    for line in lines {
        if let Some((key, raw)) = input_line(line) {
            let id = *raw_ids.entry(raw.to_owned()).or_insert_with(|| {
                let p = raw.strip_prefix("/home/web_user/project_dir/").unwrap_or(raw); let p = p.strip_prefix("./").unwrap_or(p);
                let full = if known.contains(p) { Some(p.to_owned()) } else { Some(format!("{root}{p}")).filter(|r| known.contains(r.as_str())) };
                let norm = full.map_or(NONE, |p| *path_ids.entry(p.clone()).or_insert_with(|| { paths.push(p); paths.len() as u32 - 1 }));
                infos.push(PathInfo { norm, rank: NONE }); infos.len() as u32 - 1
            });
            files.insert(key.to_owned(), id); continue;
        }
        if let Some((axis, digits)) = offset_line(line) { if axis == b'X' { ox = num(digits) / UNIT } else { oy = num(digits) / UNIT } continue; }
        if let Some(n) = page_line(line, '{') { page = Some(num(n)); pages += 1; cur = Some(PAGE_BIT | pages); continue; }
        if page_line(line, '}').is_some() && page.is_some() { page = None; continue; }
        let horizontal = if let Some(m) = block_line(line, b'[') { Some((m, false)) } else if line.ends_with(']') { close(&mut cur, &blks); continue; }
            else { block_line(line, b'(').map(|m| (m, true)) };
        if let Some(([f, l, a, b, w, h, d], h_block)) = horizontal {
            let (Some(page), Some(parent)) = (page, cur) else { skipped += 1; continue };
            let (left, bottom, width, height, depth, bline) = (num(a) / UNIT, num(b) / UNIT, num(w) / UNIT, num(h) / UNIT, num(d) / UNIT, num(l));
            let mut hbox = NONE;
            if h_block && [left, bottom, width, height, depth].iter().all(|v| v.is_finite()) {
                let path = files.get(f).map_or(NONE, |&id| infos[id as usize].norm);
                boxes.push(HBox { line: bline, x: left, y: bottom - height, width: width.max(0.0), height: (height + depth).max(0.0), previous: NONE, parent,
                    path: if path != NONE && safe_line(bline) && page > 0.0 { path } else { NONE }, page, filled: false });
                hbox = boxes.len() as u32 - 1;
            }
            blks.push(Blk { parent, height, hbox }); cur = Some(blks.len() as u32 - 1); continue;
        }
        if line.ends_with(')') { close(&mut cur, &blks); continue; }
        if let Some((ty, f, l, a, b, w)) = element_line(line) {
            let (Some(page), Some(parent)) = (page, cur.filter(|c| c & PAGE_BIT == 0)) else { skipped += 1; continue };
            let key = f.trim_start_matches('0'); // synctexjs looks elements up by the parsed number, blocks by the written digits
            let Some(&id) = files.get(if key.is_empty() { "0" } else { key }) else { continue };
            let (line_no, left, bottom, width) = (num(l), num(a) / UNIT, num(b) / UNIT, w.map_or(0.0, |w| num(w) / UNIT));
            let blk = &blks[parent as usize];
            let info = &mut infos[id as usize]; if info.rank == NONE { info.rank = ranks; ranks += 1; }
            if info.norm == NONE || !safe_line(line_no) || page <= 0.0 || ![left, bottom, blk.height, width].iter().all(|v| v.is_finite()) { continue; }
            if blk.hbox != NONE { boxes[blk.hbox as usize].filled = true; }
            nodes.push(Node { path: info.norm, ty: ty as u32, rank: info.rank, boxi: blk.hbox, line: line_no, page, x: left, y: bottom - blk.height,
                width: width.max(0.0), height: blk.height.max(0.0) });
        }
    }
    // Records in synctexjs' iteration order: file, then line, then page (numeric keys ascending), then reading order.
    nodes.sort_by(|a, b| a.rank.cmp(&b.rank).then(a.line.total_cmp(&b.line)).then(a.page.total_cmp(&b.page)));
    // The preceding line of the same paragraph or list dates a lone word on the next line.
    let mut last: HashMap<u32, u32> = HashMap::new();
    for (i, hbox) in boxes.iter_mut().enumerate() { hbox.previous = last.insert(hbox.parent, i as u32).unwrap_or(NONE); }
    // An hbox without project records of its own (e.g. an included graphic) still resolves to the line that built it.
    for (i, b) in boxes.iter().enumerate() {
        if !b.filled && b.width > 0.0 && b.height > 0.0 && b.path != NONE {
            nodes.push(Node { path: b.path, ty: BOX, rank: 0, boxi: i as u32, line: b.line, page: b.page, x: b.x, y: b.y, width: b.width, height: b.height });
        }
    }
    for n in &mut nodes { n.x += ox; n.y += oy; }
    for b in &mut boxes { b.x += ox; b.y += oy; }
    let (mut by_path, mut by_page): (Vec<Vec<u32>>, HashMap<u64, Vec<u32>>) = (vec![Vec::new(); paths.len()], HashMap::new());
    for (i, n) in nodes.iter().enumerate() {
        // Kerns, rules and whole boxes serve backward search only; they would widen the highlighted region.
        if !matches!(char::from_u32(n.ty), Some('k' | 'r')) && n.ty != BOX { by_path[n.path as usize].push(i as u32); }
        // Zero-width rules are struts, tagged with whatever input TeX was reading when a macro built them.
        if !(n.ty == 'r' as u32 && n.width == 0.0) { by_page.entry(n.page.to_bits()).or_default().push(i as u32); }
    }
    (Index { paths, path_ids, nodes, boxes, by_path, by_page }, skipped)
}

// ---- lookup ----
fn first<'a>(l: &[&'a Node]) -> Option<&'a Node> { l.iter().copied().reduce(|a, b| if b.x < a.x { b } else { a }) }
fn last<'a>(l: &[&'a Node]) -> Option<&'a Node> { l.iter().copied().reduce(|a, b| if b.x > a.x { b } else { a }) }
impl Index {
    fn json(&self, n: &Node, rect: Option<[f64; 4]>) -> Value {
        let [x, y, width, height] = rect.unwrap_or([n.x, n.y, n.width, n.height]);
        let ty = if n.ty == BOX { "box".to_owned() } else { char::from_u32(n.ty).unwrap_or('\u{fffd}').to_string() };
        json!({ "path": self.paths[n.path as usize], "line": n.line, "page": n.page, "type": ty, "x": x, "y": y, "width": width, "height": height })
    }
    fn forward(&self, path: &str, line: f64) -> Option<Value> {
        if !safe_line(line) { return None; }
        let list = &self.by_path[*self.path_ids.get(path)? as usize];
        let mut best: Option<&Node> = None;
        for &i in list { let n = &self.nodes[i as usize]; if best.is_none_or(|b| (n.line - line).abs() < (b.line - line).abs()) { best = Some(n); } }
        let best = best?;
        let (mut count, mut x, mut y, mut right, mut bottom) = (0, f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for &i in list {
            let n = &self.nodes[i as usize];
            if n.line == best.line && n.page == best.page { count += 1; x = x.min(n.x); y = y.min(n.y); right = right.max(n.x + n.width); bottom = bottom.max(n.y + n.height); }
        }
        Some(self.json(best, (count > 1).then_some([x, y, right - x, bottom - y])))
    }
    /// Geometry of the typeset line a record belongs to (the record itself when it has none): [x, y, width, height, line].
    fn line_of(&self, key: u64) -> [f64; 5] {
        if key >> 32 == 0 { let b = &self.boxes[key as usize]; [b.x, b.y, b.width, b.height, b.line] }
        else { let n = &self.nodes[(key & 0xffff_ffff) as usize]; [n.x, n.y, n.width, n.height, n.line] }
    }
    // Like SyncTeX's edit query: find the clicked typeset line first (smallest containing hbox, else the vertically then
    // horizontally nearest one), never the nearest record on the whole page, which often sits on another line.
    fn backward(&self, page: f64, x: f64, y: f64) -> Option<Value> {
        if !(page >= 1.0 && page.fract() == 0.0 && page <= 9007199254740991.0 && x.is_finite() && y.is_finite()) { return None; }
        let on_page = self.by_page.get(&page.to_bits())?;
        let boxed = on_page.iter().any(|&i| self.nodes[i as usize].boxi != NONE);
        let (mut order, mut slot): (Vec<(u64, Vec<u32>)>, HashMap<u64, usize>) = (Vec::new(), HashMap::new());
        for &i in on_page {
            let n = &self.nodes[i as usize];
            if boxed && n.boxi == NONE { continue; }
            let key = if n.boxi != NONE { n.boxi as u64 } else { 1 << 32 | i as u64 };
            let at = *slot.entry(key).or_insert_with(|| { order.push((key, Vec::new())); order.len() - 1 });
            order[at].1.push(i);
        }
        let gap = |from: f64, size: f64, at: f64| 0f64.max(from - at).max(at - from - size);
        let near = |a: f64, b: f64| (a - b).abs() <= 0.5;
        let mut pick: Option<(usize, [f64; 3])> = None;
        for (at, (key, _)) in order.iter().enumerate() {
            let [bx, by, bw, bh, _] = self.line_of(*key); let next = [gap(by, bh, y), gap(bx, bw, x), bw * bh];
            let better = pick.is_none_or(|(_, rank)| next[0] < rank[0] && !near(next[0], rank[0])
                || near(next[0], rank[0]) && (next[1] < rank[1] && !near(next[1], rank[1]) || near(next[1], rank[1]) && next[2] < rank[2]));
            if better { pick = Some((at, next)); }
        }
        let (chosen_at, _) = pick?; let (chosen, list) = &order[chosen_at];
        let chosen_line = self.line_of(*chosen)[4];
        let mut records: Vec<&Node> = list.iter().map(|&i| &self.nodes[i as usize]).collect();
        // pdfTeX tags the glue/kern that follows a word, placed at the next word's start, with the word's own line;
        // 'x' records lag one word behind, and a line's first one carries the paragraph's last line.
        let is_x = |n: &&Node| n.ty == 'x' as u32;
        if records.iter().any(|n| !is_x(n)) { records.retain(|n| !is_x(n)); }
        let right: Vec<&Node> = records.iter().copied().filter(|n| n.x > x).collect();
        let left: Vec<&Node> = records.iter().copied().filter(|n| n.x <= x).collect();
        if right.is_empty() { return last(&records).map(|n| self.json(n, None)); }
        let previous = if *chosen >> 32 == 0 { self.boxes[*chosen as usize].previous } else { NONE };
        let earlier: Vec<&Node> = (previous != NONE).then(|| slot.get(&(previous as u64))).flatten()
            .map(|&s| order[s].1.iter().map(|&i| &self.nodes[i as usize]).filter(|n| !is_x(n)).collect()).unwrap_or_default();
        // A preceding line that ended its own paragraph (final record tagged with its box line) says nothing about this one.
        let carried = last(&earlier).filter(|l| l.line != self.boxes[previous as usize].line);
        let before = if left.is_empty() { carried } else { last(&left) };
        // At a paragraph's last word, the word's own glue and the paragraph-closing glue share one x: prefer the record that
        // continues the clicked text over the line TeX read to end the paragraph.
        let nearest = first(&right)?; let tied: Vec<&Node> = right.iter().copied().filter(|n| (n.x - nearest.x).abs() <= 0.5).collect();
        let after = before.and_then(|b| tied.iter().copied().find(|n| n.line == b.line)).or_else(|| tied.iter().copied().find(|n| n.line != chosen_line)).unwrap_or(nearest);
        // Material closing a box (paragraph fill, cell glue) carries the line TeX read to end it, as does the box itself:
        // usually the blank line or the next row, so the record before the click dates the clicked text instead.
        Some(self.json(match before { Some(b) if b.line != chosen_line && right.iter().all(|n| n.line == chosen_line) => b, _ => after }, None))
    }
}

// ---- handles ----
struct Registry { next: u32, live: Vec<(u32, Arc<Index>)> } // least recently used first
static REGISTRY: Mutex<Registry> = Mutex::new(Registry { next: 1, live: Vec::new() });
fn registry() -> std::sync::MutexGuard<'static, Registry> { REGISTRY.lock().unwrap_or_else(|e| e.into_inner()) }
fn handle(args: &Value) -> Result<Arc<Index>, String> {
    let id = args["id"].as_u64().unwrap_or(0) as u32; let mut reg = registry();
    let at = reg.live.iter().position(|(i, _)| *i == id).ok_or("Navigation data is no longer loaded")?;
    let entry = reg.live.remove(at); let index = entry.1.clone(); reg.live.push(entry); Ok(index)
}

fn load(args: &Value, bytes: &[u8]) -> crate::Output {
    if bytes.len() > MAX_COMPRESSED { return Err("Invalid navigation data".into()); }
    let mut raw = Vec::new();
    flate2::read::GzDecoder::new(bytes).take(MAX_TEXT as u64 + 1).read_to_end(&mut raw).map_err(|_| "Navigation data could not be read")?;
    if raw.len() > MAX_TEXT { return Err("Navigation data exceeds limits".into()); }
    let text = String::from_utf8_lossy(&raw); let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if !text.starts_with("SyncTeX Version:1\n") || !text.contains("\nContent:\n") { return Err("Unsupported navigation data".into()); }
    let main = args["main"].as_str().unwrap_or("");
    let known: HashSet<&str> = args["known"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let (index, skipped) = build(text, main, &known); drop(raw);
    if index.nodes.is_empty() { return Err("No project source locations were found".into()); }
    let count = index.nodes.len(); let mut reg = registry(); let id = reg.next; reg.next = reg.next.wrapping_add(1).max(1);
    reg.live.push((id, Arc::new(index))); if reg.live.len() > MAX_LIVE { reg.live.remove(0); }
    Ok((json!({ "id": id, "count": count, "skipped": skipped }), Vec::new()))
}

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    let out = |v: Option<Value>| Ok((v.unwrap_or(Value::Null), Vec::new()));
    match name {
        "load" => load(args, bytes),
        "forward" => { let i = handle(args)?; out(args["line"].as_f64().and_then(|l| i.forward(args["path"].as_str().unwrap_or("\0"), l))) }
        "backward" => { let i = handle(args)?; out(match (args["page"].as_f64(), args["x"].as_f64(), args["y"].as_f64()) { (Some(p), Some(x), Some(y)) => i.backward(p, x, y), _ => None }) }
        "drop" => { let id = args["id"].as_u64().unwrap_or(0) as u32; registry().live.retain(|(i, _)| *i != id); out(Some(Value::Bool(true))) }
        _ => Err(format!("Unknown synctex operation: {name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn gz(text: &str) -> Vec<u8> { let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()); e.write_all(text.as_bytes()).unwrap(); e.finish().unwrap() }
    fn args() -> Value { json!({ "main": "main.tex", "known": ["main.tex"] }) }
    const HEAD: &str = "SyncTeX Version:1\nInput:1:./main.tex\nX Offset:0\nY Offset:0\nContent:\n";

    fn loads_looks_up_and_drops() {
        let text = format!("{HEAD}{{1\n[1,1:0,0:6578176,6578176,0\n(1,5:657817,1315634:6578176,657817,0\nx1,5:657817,1315634\n)\n]\n}}1\n");
        let (loaded, _) = call("load", &args(), &gz(&text)).unwrap(); let id = loaded["id"].clone();
        assert_eq!(loaded["count"], 1);
        let (hit, _) = call("forward", &json!({ "id": id, "path": "main.tex", "line": 5 }), &[]).unwrap();
        assert_eq!(hit["line"].as_f64(), Some(5.0)); assert_eq!(hit["type"], "x"); assert!((hit["x"].as_f64().unwrap() - 10.0).abs() < 1e-3);
        let (back, _) = call("backward", &json!({ "id": id, "page": 1, "x": 12, "y": 12 }), &[]).unwrap(); assert_eq!(back["path"], "main.tex");
        assert_eq!(call("backward", &json!({ "id": id, "page": 1, "x": null, "y": 1 }), &[]).unwrap().0, Value::Null);
        call("drop", &json!({ "id": id }), &[]).unwrap();
        assert!(call("forward", &json!({ "id": id, "path": "main.tex", "line": 5 }), &[]).is_err());
    }

    #[test]
    fn refuses_malformed_oversized_and_empty_input() {
        assert!(call("load", &args(), &vec![0; MAX_COMPRESSED + 1]).is_err());
        assert_eq!(call("load", &args(), b"not gzip").unwrap_err(), "Navigation data could not be read");
        assert_eq!(call("load", &args(), &gz("not SyncTeX")).unwrap_err(), "Unsupported navigation data");
        assert_eq!(call("load", &args(), &gz(&format!("{HEAD}{}", "a".repeat(MAX_TEXT)))).unwrap_err(), "Navigation data exceeds limits");
        assert_eq!(call("load", &args(), &gz(HEAD)).unwrap_err(), "No project source locations were found");
        assert!(call("forward", &json!({ "id": 0 }), &[]).is_err());
        // Garbage records (huge numbers, stray marks, a lone minus) must neither panic nor produce nodes.
        let junk = format!("{HEAD}{{99999999999999999999999999\n[1,1:-,-:\n(((\n)]}}\n\u{2028}é1,2:3,4\n,,,:::\n");
        assert!(call("load", &args(), &gz(&junk)).is_err());
    }

    #[test]
    fn registry_keeps_at_most_four_indexes() {
        // One test body for everything that registers indexes: the registry is process-wide and tests run in parallel.
        loads_looks_up_and_drops();
        let text = format!("{HEAD}{{1\n[1,1:0,0:1,1,0\n(1,5:1,1:1,1,0\ng1,5:1,1\n)\n]\n}}1\n");
        let ids: Vec<u64> = (0..MAX_LIVE + 2).map(|_| call("load", &args(), &gz(&text)).unwrap().0["id"].as_u64().unwrap()).collect();
        let lookup = |id: u64| call("forward", &json!({ "id": id, "path": "main.tex", "line": 5 }), &[]);
        assert!(lookup(ids[0]).is_err()); assert!(lookup(*ids.last().unwrap()).is_ok());
    }
}
