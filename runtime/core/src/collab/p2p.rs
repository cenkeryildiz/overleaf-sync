// SPDX-License-Identifier: AGPL-3.0-only
//! Internet-room rules (p2p-room.mjs, p2p-replica.mjs) and the checks on messages the host and guest sessions receive (lan-host.mjs,
//! lan-guest.mjs). The central rule: the coordinator orders edits, but only the signed member list grants roles, so winning an election
//! or serving as coordinator never makes anyone owner. Timers, sockets, WebRTC and the room finder stay in JavaScript.
use super::{key, nat, ok, review_id, room, safe_int, utf16};
use serde_json::{json, Value};

pub const STEP: f64 = 1500.0;
pub const FILL_WINDOW: u64 = 10_000;
pub const GIVE_UP: f64 = 30_000.0;
pub const HEARTBEAT: u64 = 500;
pub const LOSS: u64 = 2000;
pub const REPLICA_ENTRIES: u64 = 2000;
pub const REPLICA_BYTES: u64 = 2 * 1024 * 1024;
pub const REPLICA_DOCS: u64 = 1000;
pub const REPLICA_WAIT: u64 = 5_000;
pub const REPLICA_SETTLE: u64 = 2_000;

fn within(path: &str, root: &str) -> bool { path == root || path.strip_prefix(root).is_some_and(|r| r.starts_with('/')) }
fn strings(v: &Value) -> Vec<Value> { v.as_array().map(|a| a.iter().filter(|x| x.is_string()).cloned().collect()).unwrap_or_default() }

pub fn call(group: &str, op: &str, a: &Value) -> crate::Output {
    match (group, op) {
        // Who takes over when the coordinator is gone, in order: the owner, then copy members, then edit members; ties by first appearance. Viewers and non-members never do.
        ("p2p", "succession") => {
            let (me, owner) = (&a["me"], &a["owner"]);
            let rank = |e: &Value| if e["id"] == *owner { 0 } else if e["role"] == "copy" { 1 } else { 2 };
            let mut list: Vec<&Value> = a["entries"].as_array().map(|l| l.iter().filter(|e| e["id"].as_str().is_some_and(|s| !s.is_empty()) && e["id"] != *me && matches!(e["role"].as_str(), Some("online" | "copy"))).collect()).unwrap_or_default();
            list.sort_by(|x, y| rank(x).cmp(&rank(y)).then(x["order"].as_f64().unwrap_or(f64::MAX).total_cmp(&y["order"].as_f64().unwrap_or(f64::MAX))));
            ok(json!(list.into_iter().map(|e| e["id"].clone()).collect::<Vec<_>>()))
        }
        // A member reports a newer coordinator: does it outrank us (a higher epoch, or an equal one with the lower key) and is it a
        // member? The caller then verifies its signature before stepping down.
        ("p2p", "supersedes") => {
            let (epoch, ours) = (safe_int(&a["epoch"]), safe_int(&a["ctxEpoch"]));
            let (Some(epoch), Some(ours), Some(k), Some(me)) = (epoch, ours, a["key"].as_str(), a["me"].as_str()) else { return ok(json!(false)) };
            ok(json!((epoch > ours || (epoch == ours && k < me)) && a["isMember"] == true))
        }
        // A coordinator's claim of an epoch for this room, from a member (signature checked by the caller).
        ("p2p", "claim") => ok(json!(a["room"] == a["roomId"] && safe_int(&a["epoch"]).is_some() && a["isMember"] == true)),
        // A rejoin found a coordinator: it must have proved its epoch, and not be older than the one we know.
        ("p2p", "adopt") => {
            if a["hasClaim"] != true { return Err("The room did not prove who coordinates it".into()); }
            if safe_int(&a["epoch"]) < safe_int(&a["ctxEpoch"]) { return ok(json!({"refuse": "That computer coordinated an older session of this room"})); }
            ok(json!({"catchUp": a["replicaDocs"].as_u64().unwrap_or(0) > 0 && a["key"] != a["me"]}))
        }
        // Coordinator gone: members in the succession list take over in turn (`rank` x STEP after the loss); everyone gives up after
        // GIVE_UP more. Being first in line only lets a member TRY: the room finder decides who actually holds the room.
        ("p2p", "elect") => {
            let (rank, elapsed) = (a["rank"].as_f64().unwrap_or(-1.0), a["elapsed"].as_f64().unwrap_or(0.0));
            ok(json!({"takeover": a["hasCoord"] != true && rank >= 0.0 && elapsed >= rank * STEP, "giveUp": elapsed > rank.max(0.0) * STEP + GIVE_UP}))
        }
        // The handover catch-up window: copy members may fill anyone's entries, other members only their own.
        ("p2p", "fill") => ok(match (a["inWindow"] == true, a["role"].as_str()) { (true, Some("copy")) => json!("all"), (true, Some("online")) => json!("own"), _ => json!(false) }),
        // A signed identity wants to join: its place in the signed list decides. add: the owner lets a new member in.
        ("p2p", "join") => {
            if let Some(m) = a["member"].as_object() {
                return ok(if m.get("name") == Some(&a["name"]) { json!({"grant": m["role"]}) } else { json!({"refuse": format!("Join with the name you have in this room ({})", m["name"].as_str().unwrap_or(""))}) });
            }
            ok(if a["removed"] == true { json!({"refuse": "The owner removed you from this room"}) }
               else if a["retired"] == true { json!({"refuse": "This passcode was replaced. Ask the owner for the current one"}) }
               else if a["owner"] != true { json!({"refuse": "The owner must be online to let someone new in"}) }
               else { json!({"add": true}) })
        }
        // The coordinator's current and retired passcodes, as a member may accept them.
        ("p2p", "passcodes") => {
            if room::passcode(a["current"].as_str().unwrap_or("")).is_none() || !a["retired"].is_array() { return ok(Value::Null); }
            let retired: Vec<Value> = a["retired"].as_array().unwrap().iter().filter(|r| r.as_str().is_some_and(|s| room::passcode(s).is_some())).take(8).cloned().collect();
            ok(json!({"current": a["current"], "retired": retired}))
        }
        ("p2p", "keys") => ok(json!(a["keys"].as_array().is_some_and(|k| k.len() <= 64 && k.iter().all(key)))),
        // The replica follows a file-tree change: documents that move, documents that go, a document to fetch.
        ("replica", "tree") => {
            let (op, docs) = (&a["op"], strings(&a["docs"]));
            let (kind, from, to) = (op["kind"].as_str().unwrap_or(""), op["from"].as_str(), op["to"].as_str());
            let mut out = json!({"relocate": [], "remove": [], "join": null});
            if let (true, Some(from), Some(to)) = (kind == "relocate", from, to) {
                out["relocate"] = json!(docs.iter().filter_map(|p| p.as_str().filter(|p| within(p, from)).map(|p| json!([p, format!("{to}{}", &p[from.len()..])]))).collect::<Vec<_>>());
            } else if let (true, Some(from)) = (kind == "remove", from) {
                out["remove"] = json!(docs.iter().filter_map(|p| p.as_str().filter(|p| within(p, from)).map(|p| json!(p))).collect::<Vec<_>>());
            } else if (kind == "doc" || (kind == "put" && truthy(&op["doc"]))) && op["path"].is_string() {
                out["join"] = op["path"].clone();
            }
            ok(out)
        }
        // Handover catch-up for one document: `theirs` is the new coordinator's head. skip (it is not behind us) | refused (our log no
        // longer reaches back to its head) | diverged (its head is not an entry of ours: a fork) | fill from index `from`.
        ("replica", "plan") => {
            let (theirs_v, v) = (nat(&a["theirs"]["v"]).unwrap_or(0), nat(&a["v"]).unwrap_or(0));
            // Same version, another head: a fork (S4-06), not "nothing to send". A coordinator further ahead cannot be checked from its head alone.
            let head = a["ids"].as_array().and_then(|l| l.last()).and_then(Value::as_str);
            if theirs_v == v && head.is_some() && head != a["theirs"]["at"].as_str() { return ok(json!({"action": "diverged"})); }
            if theirs_v >= v { return ok(json!({"action": "skip"})); }
            let first = nat(&a["first"]).unwrap_or(v + 1) as i64;
            let i = theirs_v as i64 - first + 1;
            if i < 0 { return ok(json!({"action": "refused"})); }
            if i > 0 && a["ids"].as_array().is_none_or(|l| l.len() < i as usize) { return ok(json!({"action": "diverged"})); } // our log lacks the entry it should hold there
            let ours = if i == 0 { a["base"].as_str() } else { a["ids"][i as usize - 1].as_str() };
            if theirs_v > 0 && ours != a["theirs"]["at"].as_str() { return ok(json!({"action": "diverged"})); }
            ok(json!({"action": "fill", "from": i}))
        }
        // The project tree a coordinator sends right after the welcome: bounded lists, and the earlier names of renamed files.
        ("guest", "tree") => {
            let (docs, seq) = (a["docs"].as_array().filter(|d| d.len() <= 1000 && d.iter().all(Value::is_string)), safe_int(&a["seq"]));
            let (Some(docs), Some(seq)) = (docs, seq) else { return ok(Value::Null) };
            let folders = a["folders"].as_array().filter(|f| f.len() <= 1000).map(|_| strings(&a["folders"])).unwrap_or_default();
            let moved: Vec<Value> = a["moved"].as_object().filter(|m| m.len() <= 1000).map(|m| m.iter().filter(|(f, t)| t.is_string() && t.as_str() != Some(f.as_str())).map(|(f, t)| json!([f, t])).collect()).unwrap_or_default();
            ok(json!({"docs": docs, "seq": seq, "folders": folders, "moved": moved}))
        }
        // Who is present: at most 64 names; `others` leaves out this participant.
        ("guest", "presence") => {
            let Some(names) = a["names"].as_array().filter(|n| n.len() <= 64) else { return ok(Value::Null) };
            ok(json!({"names": names, "others": names.iter().filter(|n| n.is_string() && **n != a["me"]).collect::<Vec<_>>()}))
        }
        ("host", _) => host(op, a),
        _ => Err(format!("Unknown collab operation: {group}_{op}")),
    }
}
/// JavaScript truthiness of a JSON value.
fn truthy(v: &Value) -> bool {
    match v { Value::Null => false, Value::Bool(b) => *b, Value::Number(n) => n.as_f64() != Some(0.0), Value::String(s) => !s.is_empty(), _ => true }
}

/// Requests a participant sends the coordinator: the header fields only (never the ops or file bytes), bounded and typed.
fn host(op: &str, a: &Value) -> crate::Output {
    let bad = |m: &str| -> crate::Output { Err(m.into()) };
    match op {
        "cursor" if !a["path"].as_str().is_some_and(|p| utf16(p) <= 1024) || nat(&a["row"]).is_none() || nat(&a["column"]).is_none() => bad("Malformed cursor"),
        "review" if a["k"] == "sync" => {
            let at_ok = a.get("at").is_some_and(|x| x.is_null() || x.is_string()); // an absent `at` is not null
            if nat(&a["have"]).is_none() || !at_ok { bad("Malformed review sync") } else { ok(json!("sync")) }
        }
        "review" => if a["k"] != "add" || !a["id"].as_str().is_some_and(review_id) { bad("Malformed review request") } else { ok(json!("add")) },
        "dm" if !a["to"].as_str().is_some_and(|t| utf16(t) <= 64) => bad("Malformed private message"),
        "fs" if a["k"] != "op" || !a["ref"].as_str().is_some_and(|r| (1..=64).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) => bad("Malformed file change"),
        "snapshot" if a["req"] != true => bad("Unknown snapshot request"),
        "snapshot" if a["asked"].as_u64().unwrap_or(0) >= 3 => bad("Repeated snapshot request"), // a join asks once; each request hashes the whole project
        "cursor" | "dm" | "fs" | "snapshot" => ok(json!(true)),
        _ => Err(format!("Unknown collab operation: host_{op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::t;
    use serde_json::{json, Value};
    fn k(c: char) -> String { c.to_string().repeat(87) }
    #[test]
    fn succession_ranks_owner_then_copy_then_arrival() {
        let e = |id: &str, role: &str, order: u32| json!({"id": id, "role": role, "order": order});
        let out = t("p2p_succession", json!({"me": "me", "owner": "own", "entries": [e("z", "online", 0), e("c", "copy", 1), e("me", "copy", 2), e("own", "copy", 5), e("y", "online", 3), {"id": null, "order": 9}]})).unwrap();
        assert_eq!(out, json!(["own", "c", "z", "y"]));
    }
    #[test]
    fn competing_coordinators_resolve_without_granting_ownership() {
        let sup = |epoch: i64, key: &str, member: bool| t("p2p_supersedes", json!({"epoch": epoch, "key": key, "ctxEpoch": 3, "me": "m", "isMember": member})).unwrap();
        assert_eq!((sup(4, "z", true), sup(3, "a", true), sup(3, "z", true), sup(2, "a", true), sup(4, "a", false)), (json!(true), json!(true), json!(false), json!(false), json!(false)));
        assert_eq!(t("p2p_supersedes", json!({"epoch": 1.5, "key": "a", "ctxEpoch": 0, "me": "m", "isMember": true})).unwrap(), false);
        assert_eq!(t("p2p_claim", json!({"room": "r", "roomId": "r", "epoch": 2, "isMember": true})).unwrap(), true);
        assert_eq!(t("p2p_claim", json!({"room": "x", "roomId": "r", "epoch": 2, "isMember": true})).unwrap(), false);
        assert_eq!(t("p2p_claim", json!({"room": "r", "roomId": "r", "epoch": 2, "isMember": false})).unwrap(), false);
        assert_eq!(t("p2p_adopt", json!({"hasClaim": false})).unwrap_err(), "The room did not prove who coordinates it");
        assert_eq!(t("p2p_adopt", json!({"hasClaim": true, "epoch": 1, "ctxEpoch": 2})).unwrap()["refuse"], "That computer coordinated an older session of this room");
        assert_eq!(t("p2p_adopt", json!({"hasClaim": true, "epoch": 2, "ctxEpoch": 2, "replicaDocs": 3, "key": "a", "me": "b"})).unwrap(), json!({"catchUp": true}));
        assert_eq!(t("p2p_adopt", json!({"hasClaim": true, "epoch": 3, "ctxEpoch": 2, "replicaDocs": 3, "key": "a", "me": "a"})).unwrap(), json!({"catchUp": false}));
        assert_eq!(t("p2p_adopt", json!({"hasClaim": true, "epoch": 3, "ctxEpoch": 2, "replicaDocs": 0, "key": "a", "me": "b"})).unwrap(), json!({"catchUp": false}));
    }
    #[test]
    fn election_timing_and_fill_scope() {
        let el = |rank: i64, elapsed: u64, coord: bool| t("p2p_elect", json!({"rank": rank, "elapsed": elapsed, "hasCoord": coord})).unwrap();
        assert_eq!(el(0, 0, false), json!({"takeover": true, "giveUp": false}));
        assert_eq!(el(2, 2999, false)["takeover"], false);
        assert_eq!(el(2, 3000, false)["takeover"], true);
        assert_eq!(el(2, 3000, true)["takeover"], false);
        assert_eq!(el(-1, 99_999, false)["takeover"], false);
        assert_eq!(el(-1, 30_001, false)["giveUp"], true);
        assert_eq!(el(2, 33_000, false)["giveUp"], false);
        assert_eq!(el(2, 33_001, false)["giveUp"], true);
        let fill = |w: bool, r: Value| t("p2p_fill", json!({"inWindow": w, "role": r})).unwrap();
        assert_eq!((fill(true, json!("copy")), fill(true, json!("online")), fill(true, Value::Null), fill(false, json!("copy"))), (json!("all"), json!("own"), json!(false), json!(false)));
    }
    #[test]
    fn join_verdicts() {
        let j = |v: Value| t("p2p_join", v).unwrap();
        assert_eq!(j(json!({"member": {"name": "Ann", "role": "copy"}, "name": "Ann"})), json!({"grant": "copy"}));
        assert!(j(json!({"member": {"name": "Ann", "role": "copy"}, "name": "Bob"}))["refuse"].as_str().unwrap().contains("(Ann)"));
        assert_eq!(j(json!({"removed": true, "owner": true}))["refuse"], "The owner removed you from this room");
        assert_eq!(j(json!({"retired": true, "owner": true}))["refuse"], "This passcode was replaced. Ask the owner for the current one");
        assert_eq!(j(json!({"owner": false}))["refuse"], "The owner must be online to let someone new in");
        assert_eq!(j(json!({"owner": true})), json!({"add": true}));
    }
    #[test]
    fn message_shapes() {
        let ok = "ABCD-EFGH-JKMN-PQRS";
        assert_eq!(t("p2p_passcodes", json!({"current": ok, "retired": [ok, "bad", 7, "abcdefghjkmnpqrs"]})).unwrap(), json!({"current": ok, "retired": [ok, "abcdefghjkmnpqrs"]}));
        assert!(t("p2p_passcodes", json!({"current": "bad", "retired": []})).unwrap().is_null());
        assert!(t("p2p_passcodes", json!({"current": ok, "retired": "x"})).unwrap().is_null());
        let many: Vec<Value> = (0..65).map(|_| json!(k('a'))).collect();
        assert_eq!(t("p2p_keys", json!({"keys": many[..64]})).unwrap(), true);
        assert_eq!(t("p2p_keys", json!({"keys": many})).unwrap(), false);
        assert_eq!(t("p2p_keys", json!({"keys": [k('a'), "short"]})).unwrap(), false);
        let tree = t("guest_tree", json!({"docs": ["a", "b"], "seq": 4, "folders": ["f", 1], "moved": {"old": "new", "same": "same", "x": 5}})).unwrap();
        assert_eq!(tree, json!({"docs": ["a", "b"], "seq": 4, "folders": ["f"], "moved": [["old", "new"]]}));
        assert!(t("guest_tree", json!({"docs": ["a", 1], "seq": 4})).unwrap().is_null());
        assert!(t("guest_tree", json!({"docs": ["a"], "seq": "4"})).unwrap().is_null());
        assert_eq!(t("guest_tree", json!({"docs": [], "seq": 0, "folders": "x"})).unwrap()["folders"], json!([]));
        assert_eq!(t("guest_presence", json!({"names": ["me", "you", 3], "me": "me"})).unwrap()["others"], json!(["you"]));
        assert!(t("guest_presence", json!({"names": vec!["a"; 65], "me": "me"})).unwrap().is_null());
    }
    #[test]
    fn replica_follows_tree_changes_and_plans_catch_up() {
        let tree = |op: Value| t("replica_tree", json!({"op": op, "docs": ["a/x.tex", "a/y.tex", "ab.tex", "b.tex"]})).unwrap();
        assert_eq!(tree(json!({"kind": "relocate", "from": "a", "to": "c"}))["relocate"], json!([["a/x.tex", "c/x.tex"], ["a/y.tex", "c/y.tex"]]));
        assert_eq!(tree(json!({"kind": "remove", "from": "a/x.tex"}))["remove"], json!(["a/x.tex"]));
        assert_eq!(tree(json!({"kind": "put", "doc": true, "path": "n.tex"}))["join"], "n.tex");
        assert!(tree(json!({"kind": "put", "doc": false, "path": "n.tex"}))["join"].is_null());
        assert_eq!(tree(json!({"kind": "doc", "path": "m.tex"}))["join"], "m.tex");
        let plan = |theirs_v: u64, at: &str, v: u64, first: Value, ids: Value| t("replica_plan", json!({"theirs": {"v": theirs_v, "at": at}, "v": v, "first": first, "base": "b0", "ids": ids})).unwrap();
        assert_eq!(plan(5, "x", 5, json!(1), json!([]))["action"], "skip");
        assert_eq!(plan(4, "i4", 4, json!(1), json!(["i1", "i2", "i3", "i4"]))["action"], "skip");
        assert_eq!(plan(4, "other", 4, json!(1), json!(["i1", "i2", "i3", "i4"]))["action"], "diverged"); // same version, another head
        assert_eq!(plan(6, "other", 4, json!(1), json!(["i1", "i2", "i3", "i4"]))["action"], "skip");
        assert_eq!(plan(2, "i2", 4, json!(1), json!(["i1", "i2", "i3", "i4"])), json!({"action": "fill", "from": 2}));
        assert_eq!(plan(2, "other", 4, json!(1), json!(["i1", "i2", "i3", "i4"]))["action"], "diverged");
        assert_eq!(plan(1, "i1", 4, json!(3), json!(["i3", "i4"]))["action"], "refused");
        assert_eq!(plan(2, "b0", 4, json!(3), json!(["i3", "i4"])), json!({"action": "fill", "from": 0}));
        assert_eq!(plan(0, "", 2, json!(1), json!(["i1", "i2"])), json!({"action": "fill", "from": 0}));
    }
    #[test]
    fn host_requests_are_typed_and_bounded() {
        let h = |op: &str, v: Value| t(&format!("host_{op}"), v);
        assert!(h("cursor", json!({"path": "a", "row": 0, "column": 3})).is_ok());
        assert_eq!(h("cursor", json!({"path": "a", "row": -1, "column": 3})).unwrap_err(), "Malformed cursor");
        assert_eq!(h("cursor", json!({"path": "p".repeat(1025), "row": 0, "column": 3})).unwrap_err(), "Malformed cursor");
        assert_eq!(h("review", json!({"k": "sync", "have": 3, "at": null})).unwrap(), "sync");
        assert_eq!(h("review", json!({"k": "sync", "have": 3})).unwrap_err(), "Malformed review sync");
        assert_eq!(h("review", json!({"k": "sync", "have": 1.5, "at": "x"})).unwrap_err(), "Malformed review sync");
        assert_eq!(h("review", json!({"k": "add", "id": format!("{}.r1", "a".repeat(32))})).unwrap(), "add");
        assert_eq!(h("review", json!({"k": "add", "id": "x"})).unwrap_err(), "Malformed review request");
        assert_eq!(h("review", json!({"k": "pages"})).unwrap_err(), "Malformed review request");
        assert_eq!(h("dm", json!({"to": "x".repeat(65)})).unwrap_err(), "Malformed private message");
        assert_eq!(h("fs", json!({"k": "op", "ref": "abc1"})).unwrap(), true);
        assert_eq!(h("fs", json!({"k": "op", "ref": "ABC"})).unwrap_err(), "Malformed file change");
        assert_eq!(h("fs", json!({"k": "op", "ref": "a".repeat(65)})).unwrap_err(), "Malformed file change");
        assert_eq!(h("fs", json!({"k": "x", "ref": "a"})).unwrap_err(), "Malformed file change");
        assert_eq!(h("snapshot", json!({"req": false})).unwrap_err(), "Unknown snapshot request");
        assert_eq!(h("snapshot", json!({"req": true, "asked": 3})).unwrap_err(), "Repeated snapshot request");
        assert!(h("snapshot", json!({"req": true, "asked": 2})).is_ok());
        assert!(h("nope", json!({})).is_err());
    }
}
