// SPDX-License-Identifier: AGPL-3.0-only
//! SU-09 review log rules: the bounded shape of an item, whether an entry continues a log, and the fold of a log into chat, threads
//! and tracked changes. The logs themselves (coordinator ReviewLog, member ReviewReplica) stay in JavaScript.
use super::{json_size, nat, ok, review_id, utf16, Res};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub const ENTRIES: usize = 5000;
pub const BYTES: usize = 2 * 1024 * 1024;
pub const TEXT: usize = 8000;
pub const MINE: usize = 200;
pub const PAGE: usize = 100 * 1024;
const BAD: &str = "Malformed review item";

fn bad<T>() -> Res<T> { Err(BAD.into()) }
fn str_in(v: &Value, max: usize, min: usize) -> Res<Value> {
    match v.as_str() { Some(s) if (min..=max).contains(&utf16(s)) => Ok(v.clone()), _ => bad() }
}
fn int(v: &Value) -> Res<Value> { nat(v).map(|n| json!(n)).map_or_else(bad, Ok) }
fn rf(v: &Value) -> Res<Value> { match v.as_str() { Some(s) if review_id(s) => Ok(v.clone()), _ => bad() } }
fn flag(v: &Value) -> Res<Value> { if v.is_boolean() { Ok(v.clone()) } else { bad() } }
fn anchor(i: &Value, out: &mut Map<String, Value>) -> Res<()> {
    let (from, to) = (int(&i["from"])?, int(&i["to"])?);
    if to.as_u64() < from.as_u64() { return bad(); }
    out.insert("path".into(), str_in(&i["path"], 1024, 1)?); out.insert("v".into(), int(&i["v"])?);
    out.insert("from".into(), from); out.insert("to".into(), to);
    Ok(())
}

/// The item reduced to its known, bounded fields; an error for anything else.
pub fn clean(item: &Value) -> Res<Map<String, Value>> {
    let k = item.as_object().and_then(|o| o.get("k")).and_then(Value::as_str).ok_or(BAD)?;
    let mut o = Map::new();
    match k {
        "chat" => { o.insert("text".into(), str_in(&item["text"], TEXT, 1)?); }
        "comment" => { anchor(item, &mut o)?; o.insert("text".into(), str_in(&item["text"], TEXT, 1)?); }
        "reply" => { o.insert("to".into(), rf(&item["to"])?); o.insert("text".into(), str_in(&item["text"], TEXT, 1)?); }
        "resolve" => { o.insert("to".into(), rf(&item["to"])?); o.insert("on".into(), flag(&item["on"])?); }
        "remove" => { o.insert("to".into(), rf(&item["to"])?); }
        "track" => {
            anchor(item, &mut o)?;
            let (old, text) = (str_in(&item["old"], TEXT, 0)?, str_in(&item["text"], TEXT, 0)?);
            if old.as_str() == Some("") && text.as_str() == Some("") { return bad(); }
            o.insert("old".into(), old); o.insert("text".into(), text);
        }
        "decide" => { o.insert("to".into(), rf(&item["to"])?); o.insert("accept".into(), flag(&item["accept"])?); }
        _ => return bad(),
    }
    o.insert("k".into(), json!(k));
    Ok(o)
}

/// Does `e` continue a log at position `seq`: its number, a bounded author, a finite time and a well-formed id.
fn is_entry(e: &Value, seq: usize) -> bool {
    nat(&e["seq"]) == Some(seq as u64) && e["by"].as_str().is_some_and(|s| utf16(s) <= 64) && e["at"].is_number()
        && e["id"].as_str().is_some_and(review_id)
}
fn built(seq: usize, id: &Value, by: &Value, at: &Value, item: &Value) -> Res<Value> {
    let mut o = clean(item)?;
    for (k, v) in [("seq", json!(seq)), ("id", id.clone()), ("by", by.clone()), ("at", at.clone())] { if !v.is_null() { o.insert(k.into(), v); } }
    Ok(Value::Object(o))
}

pub fn call(op: &str, a: &Value) -> crate::Output {
    match op {
        "clean" => ok(Value::Object(clean(&a["item"])?)),
        // Coordinator side: may `by` add this item? status ok | dup | full. The caller keeps the entries, ids and byte count.
        "admit" => {
            a["id"].as_str().filter(|s| review_id(s)).ok_or(BAD)?;
            if a["dup"] == true { return ok(json!({"status": "dup"})); }
            let entry = built(a["seq"].as_u64().unwrap_or(0) as usize, &a["id"], &a["by"], &a["at"], &a["item"])?;
            if let Some(owner) = a["owner"].as_str() { if Some(owner) != a["by"].as_str() { return Err("Client id belongs to another participant".into()); } }
            let size = json_size(&entry);
            if a["count"].as_u64().unwrap_or(0) as usize >= ENTRIES || a["bytes"].as_u64().unwrap_or(0) as usize + size > BYTES { return ok(json!({"status": "full"})); }
            if !is_entry(&entry, a["seq"].as_u64().unwrap_or(0) as usize) { return bad(); }
            ok(json!({"status": "ok", "entry": entry, "size": size}))
        }
        // Member side: the coordinator's entry for position `seq`: entry | invalid (does not continue the log: ask again) | malformed (ignore).
        "take" => {
            let (e, seq) = (&a["entry"], a["seq"].as_u64().unwrap_or(0) as usize);
            if !is_entry(e, seq) { return ok(json!({"status": "invalid"})); }
            match built(seq, &e["id"], &e["by"], &e["at"], e) {
                Ok(entry) => ok(json!({"status": "entry", "entry": entry})),
                Err(_) => ok(json!({"status": "malformed"})),
            }
        }
        // A stored or downloaded log reduced to its valid, in-order prefix within the live limits; `bytes` is what a ReviewLog starts with.
        "sanitize" => {
            let Some(list) = a["entries"].as_array() else { return ok(json!({"entries": [], "bytes": 0})) };
            let (mut out, mut ids, mut bytes) = (Vec::new(), HashSet::new(), 0usize);
            for e in list {
                if out.len() >= ENTRIES || bytes + json_size(e) > BYTES { break; }
                let Ok(entry) = built(out.len() + 1, &e["id"], &e["by"], &e["at"], e) else { break };
                if !is_entry(&entry, out.len() + 1) || !ids.insert(entry["id"].as_str().unwrap_or_default().to_owned()) { break; }
                bytes += json_size(&entry); out.push(entry);
            }
            ok(json!({"entries": out, "bytes": bytes}))
        }
        "fold" => ok(fold(a["entries"].as_array().map(Vec::as_slice).unwrap_or(&[]))),
        _ => Err(format!("Unknown collab operation: review_{op}")),
    }
}

fn view(e: &Value) -> Map<String, Value> {
    let mut o = e.as_object().cloned().unwrap_or_default(); o.remove("seq"); o.remove("k"); o
}
/// Insertion-ordered map with JavaScript `Map` semantics (a repeated set keeps its place, a delete then set moves to the end).
#[derive(Default)]
struct Ordered { slots: Vec<Option<(String, Map<String, Value>)>>, at: HashMap<String, usize> }
impl Ordered {
    fn set(&mut self, id: &str, v: Map<String, Value>) {
        match self.at.get(id) { Some(&i) => self.slots[i].as_mut().unwrap().1 = v, None => { self.at.insert(id.into(), self.slots.len()); self.slots.push(Some((id.into(), v))); } }
    }
    fn get(&mut self, id: &str) -> Option<&mut Map<String, Value>> { let i = *self.at.get(id)?; self.slots[i].as_mut().map(|s| &mut s.1) }
    fn delete(&mut self, id: &str) { if let Some(i) = self.at.remove(id) { self.slots[i] = None; } }
}

/// The shared state of an ordered log: chat, comments (with replies) and changes. Dangling references are ignored wherever they sit.
fn fold(entries: &[Value]) -> Value {
    let (mut chat, mut comments, mut changes) = (Vec::new(), Ordered::default(), Ordered::default());
    let kind = |e: &Value| e["k"].as_str().unwrap_or("").to_owned();
    for e in entries {
        let id = e["id"].as_str().unwrap_or("");
        match kind(e).as_str() {
            "chat" => chat.push(Value::Object(view(e))),
            "comment" => { let mut v = view(e); v.insert("resolved".into(), json!(false)); v.insert("replies".into(), json!([])); comments.set(id, v); }
            "track" => { let mut v = view(e); v.insert("state".into(), json!("open")); changes.set(id, v); }
            _ => {}
        }
    }
    for e in entries {
        let to = e["to"].as_str().unwrap_or("\u{0}none");
        match kind(e).as_str() {
            "reply" => if let Some(c) = comments.get(to) { c.get_mut("replies").and_then(Value::as_array_mut).unwrap().push(Value::Object(view(e))); },
            "resolve" => if let Some(c) = comments.get(to) { c.insert("resolved".into(), e["on"].clone()); }, // the last one wins
            "decide" => if let Some(t) = changes.get(to) {
                if t["state"] == "open" { // the first one wins
                    t.insert("state".into(), json!(if e["accept"] == true { "accepted" } else { "rejected" })); t.insert("decidedBy".into(), e["by"].clone());
                }
            },
            "remove" => { // only the author withdraws a comment, a reply or a change that is still open
                let by = &e["by"];
                if comments.get(to).is_some_and(|c| c["by"] == *by) { comments.delete(to); }
                else if changes.get(to).is_some_and(|t| t["by"] == *by && t["state"] == "open") { changes.delete(to); }
                else { for slot in comments.slots.iter_mut().flatten() {
                    let list = slot.1.get_mut("replies").and_then(Value::as_array_mut).unwrap();
                    list.retain(|r| r["id"] != e["to"] || r["by"] != *by);
                } }
            }
            _ => {}
        }
    }
    let flat = |o: Ordered| o.slots.into_iter().flatten().map(|s| Value::Object(s.1)).collect::<Vec<_>>();
    json!({"chat": chat, "comments": flat(comments), "changes": flat(changes)})
}

#[cfg(test)]
mod tests {
    use super::super::t;
    use serde_json::{json, Value};
    fn id(c: char, n: u32) -> String { format!("{}.r{n}", c.to_string().repeat(32)) }
    fn entry(seq: usize, i: &str, by: &str, item: Value) -> Value {
        let mut e = item; e["seq"] = json!(seq); e["id"] = json!(i); e["by"] = json!(by); e["at"] = json!(1_700_000_000_000u64); e
    }
    #[test]
    fn clean_keeps_known_fields_only() {
        let c = t("review_clean", json!({"item": {"k": "chat", "text": "hi", "extra": 1}})).unwrap();
        assert_eq!(c, json!({"k": "chat", "text": "hi"}));
        for bad in [json!({"k": "chat", "text": ""}), json!({"k": "chat", "text": "x".repeat(8001)}), json!({"k": "nope"}), json!(null),
            json!({"k": "comment", "path": "a", "v": 1, "from": 5, "to": 2, "text": "x"}), json!({"k": "comment", "path": "", "v": 1, "from": 1, "to": 2, "text": "x"}),
            json!({"k": "track", "path": "a", "v": 1, "from": 1, "to": 2, "old": "", "text": ""}), json!({"k": "resolve", "to": "x", "on": true}),
            json!({"k": "decide", "to": id('a', 1), "accept": "yes"}), json!({"k": "remove", "to": id('a', 1234567890)})] {
            assert_eq!(t("review_clean", json!({"item": bad})).unwrap_err(), "Malformed review item");
        }
        assert!(t("review_clean", json!({"item": {"k": "track", "path": "a", "v": 1, "from": 1, "to": 2, "old": "", "text": "new"}})).is_ok());
    }
    #[test]
    fn admit_orders_the_checks() {
        let (item, a) = (json!({"k": "chat", "text": "hello"}), id('a', 1));
        let base = |extra: Value| { let mut v = json!({"by": "Ann", "id": a, "item": item, "at": 5, "seq": 1, "count": 0, "bytes": 0, "owner": null, "dup": false}); for (k, x) in extra.as_object().unwrap() { v[k] = x.clone(); } v };
        let ok = t("review_admit", base(json!({}))).unwrap();
        assert_eq!(ok["status"], "ok"); assert_eq!(ok["entry"]["seq"], 1);
        assert_eq!(t("review_admit", base(json!({"dup": true}))).unwrap()["status"], "dup");
        assert_eq!(t("review_admit", base(json!({"owner": "Bob"}))).unwrap_err(), "Client id belongs to another participant");
        assert_eq!(t("review_admit", base(json!({"count": 5000}))).unwrap()["status"], "full");
        assert_eq!(t("review_admit", base(json!({"bytes": 2 * 1024 * 1024}))).unwrap()["status"], "full");
        assert_eq!(t("review_admit", base(json!({"id": "nope"}))).unwrap_err(), "Malformed review item");
        assert_eq!(t("review_admit", base(json!({"by": "x".repeat(65)}))).unwrap_err(), "Malformed review item");
        assert_eq!(t("review_admit", base(json!({"item": {"k": "chat"}, "owner": "Bob"}))).unwrap_err(), "Malformed review item"); // the item is checked before the owner
    }
    #[test]
    fn take_distinguishes_a_gap_from_a_bad_item() {
        let good = entry(1, &id('a', 1), "Ann", json!({"k": "chat", "text": "x"}));
        assert_eq!(t("review_take", json!({"entry": good, "seq": 1})).unwrap()["status"], "entry");
        assert_eq!(t("review_take", json!({"entry": good, "seq": 2})).unwrap()["status"], "invalid");
        let broken = entry(1, &id('a', 1), "Ann", json!({"k": "chat", "text": ""}));
        assert_eq!(t("review_take", json!({"entry": broken, "seq": 1})).unwrap()["status"], "malformed");
    }
    #[test]
    fn sanitize_keeps_the_valid_prefix() {
        let log = json!([entry(1, &id('a', 1), "Ann", json!({"k": "chat", "text": "x"})), entry(2, &id('a', 2), "Ann", json!({"k": "chat", "text": "y"})),
            entry(3, &id('a', 2), "Ann", json!({"k": "chat", "text": "dup"})), entry(4, &id('a', 3), "Ann", json!({"k": "chat", "text": "z"}))]);
        let out = t("review_sanitize", json!({"entries": log})).unwrap();
        assert_eq!(out["entries"].as_array().unwrap().len(), 2);
        assert_eq!(t("review_sanitize", json!({"entries": "x"})).unwrap()["entries"], json!([]));
        let renumbered = json!([entry(7, &id('a', 1), "Ann", json!({"k": "chat", "text": "x"})), entry(9, &id('a', 2), "x".repeat(65).as_str(), json!({"k": "chat", "text": "y"}))]);
        let out = t("review_sanitize", json!({"entries": renumbered})).unwrap(); // positions are assigned, and a bad author ends the prefix
        assert_eq!((out["entries"].as_array().unwrap().len(), out["entries"][0]["seq"].clone()), (1, json!(1)));
    }
    #[test]
    fn fold_applies_threads_changes_and_withdrawals() {
        let c = id('c', 1);
        let log = json!([
            entry(1, &c, "Ann", json!({"k": "comment", "path": "a.tex", "v": 1, "from": 0, "to": 3, "text": "c"})),
            entry(2, &id('c', 2), "Bob", json!({"k": "reply", "to": c, "text": "r"})),
            entry(3, &id('d', 1), "Bob", json!({"k": "track", "path": "a.tex", "v": 1, "from": 0, "to": 1, "old": "a", "text": "b"})),
            entry(4, &id('e', 1), "Ann", json!({"k": "decide", "to": id('d', 1), "accept": true})),
            entry(5, &id('e', 2), "Cy", json!({"k": "decide", "to": id('d', 1), "accept": false})),
            entry(6, &id('f', 1), "Ann", json!({"k": "resolve", "to": c, "on": true})),
            entry(7, &id('f', 2), "Ann", json!({"k": "chat", "text": "hello"})),
            entry(8, &id('f', 3), "Eve", json!({"k": "remove", "to": id('c', 2)})),   // not the author: reply stays
            entry(9, &id('f', 4), "Bob", json!({"k": "remove", "to": id('c', 2)})),   // the author withdraws the reply
        ]);
        let v = t("review_fold", json!({"entries": log})).unwrap();
        assert_eq!(v["changes"][0]["state"], "accepted"); assert_eq!(v["changes"][0]["decidedBy"], "Ann");
        assert_eq!(v["comments"][0]["resolved"], true); assert_eq!(v["comments"][0]["replies"], json!([]));
        assert_eq!(v["chat"][0]["text"], "hello"); assert!(v["chat"][0].get("seq").is_none() && v["chat"][0].get("k").is_none());
        let gone = json!([entry(1, &c, "Ann", json!({"k": "comment", "path": "a", "v": 1, "from": 0, "to": 1, "text": "c"})), entry(2, &id('c', 9), "Ann", json!({"k": "remove", "to": c}))]);
        assert_eq!(t("review_fold", json!({"entries": gone})).unwrap()["comments"], json!([]));
        let dangling = json!([entry(1, &id('a', 1), "Ann", json!({"k": "reply", "to": id('z', 1), "text": "x"}))]);
        assert_eq!(t("review_fold", json!({"entries": dangling})).unwrap()["comments"], json!([]));
    }
}
