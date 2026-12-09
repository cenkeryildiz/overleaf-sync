// SPDX-License-Identifier: AGPL-3.0-only
//! Edit-log rules (lan-sync.mjs, lan-guest.mjs, p2p-replica.mjs): whether an operation, a rejoin, a catch-up or a log entry is
//! acceptable and what happens next. The coordinator's and the members' logs, the text and the OT transform stay in JavaScript.
//! A refusal reason is the word the owner sends back; `throw` is a message for input that can only be malformed, replayed or forged.
use super::{hex, nat, ok, safe_int, Res};
use serde_json::{json, Value};

pub const PENDING_OPS: u64 = 200;
pub const PENDING_BYTES: u64 = 256 * 1024;
pub const OP_BYTES: u64 = 128 * 1024;
pub const LOG_ENTRIES: u64 = 5000;
pub const LOG_BYTES: u64 = 4 * 1024 * 1024;
pub const PAGE_BYTES: u64 = 200 * 1024;
pub const SNAPSHOT_BYTES: u64 = 300 * 1024;

/// Index of the first log entry after `base`, or why the log cannot cover it. `first` is the version of the oldest kept entry.
fn since(base: u64, version: u64, first: u64) -> Result<u64, &'static str> {
    if base > version { Err("unknown_base") } else if base + 1 < first { Err("base_too_old") } else { Ok(base + 1 - first) }
}
fn u(a: &Value, k: &str) -> u64 { a[k].as_u64().unwrap_or(0) }
fn out(bind: bool, then: &str, extra: Value) -> crate::Output {
    let mut v = json!({"bind": bind, "then": then});
    if let Some(o) = extra.as_object() { for (k, x) in o { v[k] = x.clone(); } }
    ok(v)
}
/// A client id is 32 lowercase hex digits and belongs to one participant name. Err: the message; Ok(bind): must the caller record it.
fn client(a: &Value) -> Res<bool> {
    if !a["cid"].as_str().is_some_and(|c| hex(c, 32)) { return Err("Malformed client id".into()); }
    match a["client"].as_object() {
        None => Ok(true),
        Some(c) if c.get("name") == Some(&a["name"]) => Ok(false),
        Some(_) => Err("Client id belongs to another participant".into()),
    }
}

pub fn call(op: &str, a: &Value) -> crate::Output {
    match op {
        // Coordinator, one `update/op` from a participant. then: throw | refuse | ack | apply. `bind`: record the client id first, even
        // when the op is then refused, so another participant cannot claim it.
        "op" => {
            let (n, base) = (nat(&a["n"]), nat(&a["base"]));
            let (hi, unknown) = match a["client"].as_object() { Some(c) => (c.get("hi").and_then(Value::as_u64).unwrap_or(0), c.get("unknown") == Some(&json!(true))), None => (0, a["seeded"] == true) };
            if n.is_none_or(|n| n < 1) || base.is_none() || a["ops"] != true || u(a, "opBytes") > u(a, "opLimit") { return out(false, "throw", json!({"message": "Malformed op"})); }
            if a["srcOk"] != true { return out(false, "refuse", json!({"reason": "update_extension"})); }
            let (n, base) = (n.unwrap(), base.unwrap());
            let bind = match client(a) { Ok(b) => b, Err(m) => return out(false, "throw", json!({"message": m})) };
            if let Some(same) = a["seen"].get("same") { // the same op again: acknowledge, never apply twice; other content under a used id is tampering
                return if *same == true { out(bind, "ack", json!({})) } else { out(bind, "throw", json!({"message": "Op id reused with different content"})) };
            }
            // A seeded coordinator may meet a client whose numbering predates its log: the first op the log covers sets the mark.
            if n != hi + 1 && !(unknown && n > hi) { return out(bind, "throw", json!({"message": "Replayed or skipped op id"})); }
            match since(base, u(a, "version"), u(a, "first")) { Err(r) => out(bind, "refuse", json!({"reason": r})), Ok(from) => out(bind, "apply", json!({"from": from})) }
        }
        // Coordinator, `update/sync` (rejoin). `ours`: the entry id this log holds at `base`; a different one at the same place means
        // separately edited histories. refuse: reason (the caller adds the client's high mark); else send the log from index `from`.
        "resume" => {
            let Some(base) = nat(&a["base"]) else { return out(false, "throw", json!({"message": "Malformed sync"})) };
            let bind = match client(a) { Ok(b) => b, Err(m) => return out(false, "throw", json!({"message": m})) };
            let found = since(base, u(a, "version"), u(a, "first"));
            if let (Some(at), Ok(_), true, Some(ours)) = (a["at"].as_str(), &found, base > 0, a["ours"].as_str()) {
                if ours != at { return out(bind, "refuse", json!({"reason": "diverged"})); }
            }
            match found { Err(r) => out(bind, "refuse", json!({"reason": r})), Ok(from) => out(bind, "send", json!({"from": from})) }
        }
        // Coordinator, `update/fill` before anything: bounded, and open only while the successor has committed nothing of its own.
        "fill_open" => {
            if a["array"] != true || u(a, "count") > u(a, "maxEntries") || u(a, "bytes") > u(a, "maxBytes") { return Err("Malformed fill".into()); }
            let scope = &a["scope"];
            if a["ops"] == true || !(scope == &json!(true) || scope.as_str().is_some_and(|s| !s.is_empty())) { return ok(json!({"open": false})); }
            ok(json!({"open": true, "own": scope == "own"}))
        }
        // Each entry must continue the coordinator's version exactly, carry a valid source and ops, and (own) belong to the sender.
        "fill_check" => {
            let (version, own, name) = (u(a, "version"), a["own"] == true, &a["name"]);
            let good = a["entries"].as_array().is_some_and(|list| list.iter().enumerate().all(|(i, e)| {
                nat(&e["v"]) == Some(version + 1 + i as u64) && e["id"].is_string() && e["srcOk"] == true && e["ops"] == true
                    && (!own || (e["by"] == *name && (e["bound"].is_null() || e["bound"] == *name)))
            }));
            ok(json!(good))
        }
        // Participant: may this edit be queued now? Err is the message the person sees.
        "edit" => {
            if a["state"] != "live" { return Err(format!("Editing is paused ({})", a["state"].as_str().unwrap_or(""))); }
            if a["isArray"] != true || u(a, "bytes") > u(a, "opLimit") { return Err("Edit is too large".into()); }
            if u(a, "pendingOps") >= u(a, "maxPending") || u(a, "pendingBytes") + u(a, "bytes") > u(a, "maxPendingBytes") { return Err("Too many unsent edits; stop editing and save a copy".into()); }
            ok(json!(true))
        }
        // Participant: a snapshot arrived. ignore | adopt (first join, nothing to lose) | offer (explicit step, never automatic).
        "snapshot" => {
            if nat(&a["v"]).is_none() || a["textOk"] != true { return ok(json!("ignore")); }
            ok(json!(if a["noText"] == true && a["pending"].as_u64() == Some(0) { "adopt" } else { "offer" }))
        }
        "accept" => {
            if a["offered"] != true { return Err("No snapshot offered".into()); }
            let recovering = a["state"] == "diverged" || a["state"] == "needs_snapshot";
            if u(a, "offerV") <= u(a, "version") && !recovering { return Err("Stale snapshot: this copy is already newer".into()); }
            if u(a, "pending") > 0 && a["discard"] != true { return Err("Unsent edits would be lost; save a copy first, then accept with discardPending".into()); }
            ok(json!(true))
        }
        // Participant on a fresh or re-established session: a first join asks for a snapshot, a rejoin replays the missed entries.
        "attach" => ok(if a["hasText"] != true { json!({"send": "snapshot"}) } else if ["live", "syncing", "locked"].iter().any(|s| a["state"] == *s) { json!({"state": "syncing", "send": "sync"}) } else { json!({}) }),
        // Host or connection lost: editing locks, pending edits stay in memory.
        "lost" => ok(if a["state"] == "live" || a["state"] == "syncing" { json!({"state": "locked"}) } else { json!({}) }),
        // The owner refused an edit: a log that cannot cover us needs a snapshot; anything else means the copies diverged.
        "refused" => {
            let r = a["reason"].as_str().unwrap_or("");
            ok(if ["base_too_old", "unknown_base", "too_large"].contains(&r) { json!({"state": "needs_snapshot"}) } else { json!({"state": "diverged", "reason": format!("The owner refused an edit ({r})")}) })
        }
        _ => Err(format!("Unknown collab operation: sync_{op}")),
    }
}

/// How one log entry (`v`, `id`) relates to a copy at version `known`. Shared by the participant, the guest session and the replica:
/// malformed | old (already applied) | gap (ask for the log again) | next; with `cid`: own (acknowledges the pending head `pendingHead`),
/// unpending (acknowledges something that is not pending), noops (a remote entry without ops) or remote.
pub fn log(op: &str, a: &Value) -> crate::Output {
    match op {
        "classify" => {
            let (Some(v), Some(id)) = (safe_int(&a["v"]).filter(|v| *v >= 0), a["id"].as_str()) else { return ok(json!("malformed")) };
            let known = u(a, "known") as i64;
            // strict: a remote entry without ops is refused even when it is old (the guest's catch-up pages); otherwise old wins.
            if a["strict"] == true && a["hasOps"] != true && a["cid"].as_str().is_some_and(|c| !id.starts_with(&format!("{c}."))) { return ok(json!("noops")); }
            if v <= known { return ok(json!("old")); }
            if v != known + 1 { return ok(json!("gap")); }
            let Some(cid) = a["cid"].as_str() else { return ok(json!("next")) };
            if id.starts_with(&format!("{cid}.")) {
                return ok(json!(if a.get("pendingHead").is_some_and(|h| h.as_str() != Some(id)) { "unpending" } else { "own" }));
            }
            ok(json!(if a["hasOps"] == true { "remote" } else { "noops" }))
        }
        // After an entry applied with nothing pending, the copy must be exactly as long as the owner says.
        "length" => ok(json!(a["pending"].as_u64() == Some(0) && a["len"].is_number() && a["len"].as_u64() != a["textLen"].as_u64())),
        _ => Err(format!("Unknown collab operation: log_{op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::t;
    use serde_json::{json, Value};
    fn cid() -> String { "a".repeat(32) }
    fn op(extra: Value) -> Value {
        let mut v = json!({"n": 1, "base": 0, "ops": true, "opBytes": 10, "opLimit": 1000, "srcOk": true, "cid": cid(), "name": "Ann", "client": null, "seeded": false, "seen": null, "version": 0, "first": 1});
        for (k, x) in extra.as_object().unwrap() { v[k] = x.clone(); }
        t("sync_op", v).unwrap()
    }
    #[test]
    fn owner_op_decisions_in_order() {
        assert_eq!(op(json!({}))["then"], "apply"); assert_eq!(op(json!({}))["bind"], true);
        assert_eq!(op(json!({"n": 0}))["message"], "Malformed op");
        assert_eq!(op(json!({"ops": false}))["message"], "Malformed op");
        assert_eq!(op(json!({"opBytes": 2000}))["message"], "Malformed op");
        let c = |hi: u64, unknown: bool| json!({"name": "Ann", "hi": hi, "unknown": unknown});
        assert_eq!(op(json!({"srcOk": false, "cid": "bad"}))["reason"], "update_extension"); // the source is checked before the id
        assert_eq!(op(json!({"cid": "bad"}))["message"], "Malformed client id");
        assert_eq!(op(json!({"client": {"name": "Bob", "hi": 0}}))["message"], "Client id belongs to another participant");
        assert_eq!(op(json!({"client": c(0, false), "seen": {"same": true}}))["then"], "ack");
        assert_eq!(op(json!({"client": c(0, false), "seen": {"same": false}}))["message"], "Op id reused with different content");
        let skipped = op(json!({"n": 3}));
        assert_eq!((skipped["message"].as_str(), skipped["bind"].as_bool()), (Some("Replayed or skipped op id"), Some(true))); // still binds the id
        assert_eq!(op(json!({"n": 3, "client": c(0, true)}))["then"], "apply"); // a seeded coordinator accepts a later number once
        assert_eq!(op(json!({"n": 3, "client": c(5, true)}))["message"], "Replayed or skipped op id");
        assert_eq!(op(json!({"base": 5, "version": 3}))["reason"], "unknown_base");
        assert_eq!(op(json!({"base": 0, "version": 10, "first": 5}))["reason"], "base_too_old");
        assert_eq!(op(json!({"base": 6, "version": 10, "first": 5}))["from"], 2);
    }
    #[test]
    fn rejoin_and_forks() {
        let r = |extra: Value| { let mut v = json!({"base": 2, "cid": cid(), "name": "Ann", "client": {"name": "Ann", "hi": 1}, "seeded": false, "version": 3, "first": 1, "at": "x.1", "ours": "x.1"}); for (k, x) in extra.as_object().unwrap() { v[k] = x.clone(); } t("sync_resume", v).unwrap() };
        assert_eq!((r(json!({}))["then"].as_str(), r(json!({}))["from"].as_u64()), (Some("send"), Some(2)));
        assert_eq!(r(json!({"ours": "y.1"}))["reason"], "diverged");
        assert_eq!(r(json!({"base": 0, "ours": "y.1"}))["then"], "send"); // nothing held: nothing to compare
        assert_eq!(r(json!({"base": 9}))["reason"], "unknown_base");
        assert_eq!(r(json!({"base": 9, "ours": "y.1"}))["reason"], "unknown_base");
        assert_eq!(r(json!({"base": "x"}))["message"], "Malformed sync");
        assert_eq!(r(json!({"client": {"name": "Bob", "hi": 1}}))["message"], "Client id belongs to another participant");
    }
    #[test]
    fn handover_fill() {
        let open = |extra: Value| { let mut v = json!({"array": true, "count": 1, "bytes": 10, "maxEntries": 5000, "maxBytes": 4194304, "ops": false, "scope": "own"}); for (k, x) in extra.as_object().unwrap() { v[k] = x.clone(); } t("sync_fill_open", v) };
        assert_eq!(open(json!({})).unwrap(), json!({"open": true, "own": true}));
        assert_eq!(open(json!({"scope": true})).unwrap(), json!({"open": true, "own": false}));
        assert_eq!(open(json!({"scope": false})).unwrap(), json!({"open": false}));
        assert_eq!(open(json!({"ops": true})).unwrap(), json!({"open": false}));
        assert_eq!(open(json!({"count": 5001})).unwrap_err(), "Malformed fill");
        assert_eq!(open(json!({"array": false})).unwrap_err(), "Malformed fill");
        let e = |v: u64, by: &str, bound: Value| json!({"v": v, "id": "a.1", "srcOk": true, "ops": true, "by": by, "bound": bound});
        let check = |own: bool, list: Value| t("sync_fill_check", json!({"version": 4, "own": own, "name": "Ann", "entries": list})).unwrap();
        assert_eq!(check(false, json!([e(5, "Bob", Value::Null), e(6, "Cy", Value::Null)])), true);
        assert_eq!(check(false, json!([e(6, "Bob", Value::Null)])), false); // not contiguous
        assert_eq!(check(true, json!([e(5, "Ann", Value::Null)])), true);
        assert_eq!(check(true, json!([e(5, "Bob", Value::Null)])), false); // authorship cannot be forged
        assert_eq!(check(true, json!([e(5, "Ann", json!("Bob"))])), false);
    }
    #[test]
    fn participant_transitions() {
        let edit = |extra: Value| { let mut v = json!({"state": "live", "isArray": true, "bytes": 10, "opLimit": 100, "pendingOps": 0, "pendingBytes": 0, "maxPending": 200, "maxPendingBytes": 100}); for (k, x) in extra.as_object().unwrap() { v[k] = x.clone(); } t("sync_edit", v) };
        assert!(edit(json!({})).is_ok());
        assert_eq!(edit(json!({"state": "locked"})).unwrap_err(), "Editing is paused (locked)");
        assert_eq!(edit(json!({"bytes": 101})).unwrap_err(), "Edit is too large");
        assert_eq!(edit(json!({"pendingOps": 200})).unwrap_err(), "Too many unsent edits; stop editing and save a copy");
        assert_eq!(edit(json!({"pendingBytes": 95})).unwrap_err(), "Too many unsent edits; stop editing and save a copy");
        assert_eq!(t("sync_snapshot", json!({"v": 1, "textOk": true, "noText": true, "pending": 0})).unwrap(), "adopt");
        assert_eq!(t("sync_snapshot", json!({"v": 1, "textOk": true, "noText": true, "pending": 1})).unwrap(), "offer");
        assert_eq!(t("sync_snapshot", json!({"v": -1, "textOk": true, "noText": true, "pending": 0})).unwrap(), "ignore");
        let acc = |v: Value| t("sync_accept", v);
        assert_eq!(acc(json!({"offered": false})).unwrap_err(), "No snapshot offered");
        assert!(acc(json!({"offered": true, "offerV": 3, "version": 3, "state": "live", "pending": 0})).unwrap_err().starts_with("Stale"));
        assert!(acc(json!({"offered": true, "offerV": 3, "version": 3, "state": "diverged", "pending": 0})).is_ok());
        assert!(acc(json!({"offered": true, "offerV": 4, "version": 3, "state": "live", "pending": 2})).unwrap_err().starts_with("Unsent"));
        assert!(acc(json!({"offered": true, "offerV": 4, "version": 3, "state": "live", "pending": 2, "discard": true})).is_ok());
        assert_eq!(t("sync_attach", json!({"hasText": false, "state": "awaiting_snapshot"})).unwrap(), json!({"send": "snapshot"}));
        assert_eq!(t("sync_attach", json!({"hasText": true, "state": "locked"})).unwrap(), json!({"state": "syncing", "send": "sync"}));
        assert_eq!(t("sync_attach", json!({"hasText": true, "state": "diverged"})).unwrap(), json!({}));
        assert_eq!(t("sync_lost", json!({"state": "syncing"})).unwrap(), json!({"state": "locked"}));
        assert_eq!(t("sync_lost", json!({"state": "diverged"})).unwrap(), json!({}));
        assert_eq!(t("sync_refused", json!({"reason": "base_too_old"})).unwrap()["state"], "needs_snapshot");
        assert_eq!(t("sync_refused", json!({"reason": "invalid_op"})).unwrap()["reason"], "The owner refused an edit (invalid_op)");
    }
    #[test]
    fn log_entries_continue_exactly() {
        let c = |v: Value| t("log_classify", v).unwrap();
        assert_eq!(c(json!({"v": "x", "id": "a", "known": 1})), "malformed");
        assert_eq!(c(json!({"v": 1, "id": 7, "known": 1})), "malformed");
        assert_eq!(c(json!({"v": 1, "id": "a.1", "known": 1})), "old");
        assert_eq!(c(json!({"v": 3, "id": "a.1", "known": 1})), "gap");
        assert_eq!(c(json!({"v": 2, "id": "a.1", "known": 1})), "next");
        assert_eq!(c(json!({"v": 2, "id": "me.1", "known": 1, "cid": "me", "pendingHead": "me.1"})), "own");
        assert_eq!(c(json!({"v": 2, "id": "me.2", "known": 1, "cid": "me", "pendingHead": "me.1"})), "unpending");
        assert_eq!(c(json!({"v": 2, "id": "me.2", "known": 1, "cid": "me", "pendingHead": null})), "unpending");
        assert_eq!(c(json!({"v": 2, "id": "me.2", "known": 1, "cid": "me"})), "own");
        assert_eq!(c(json!({"v": 2, "id": "you.1", "known": 1, "cid": "me", "hasOps": true})), "remote");
        assert_eq!(c(json!({"v": 2, "id": "you.1", "known": 1, "cid": "me", "hasOps": false})), "noops");
        assert_eq!(c(json!({"v": 1, "id": "you.1", "known": 1, "cid": "me", "hasOps": false})), "old");
        assert_eq!(c(json!({"v": 1, "id": "you.1", "known": 1, "cid": "me", "hasOps": false, "strict": true})), "noops");
        assert_eq!(c(json!({"v": 1, "id": "me.1", "known": 1, "cid": "me", "hasOps": false, "strict": true})), "old");
        assert_eq!(t("log_length", json!({"pending": 0, "len": 5, "textLen": 4})).unwrap(), true);
        assert_eq!(t("log_length", json!({"pending": 0, "len": 5, "textLen": 5})).unwrap(), false);
        assert_eq!(t("log_length", json!({"pending": 1, "len": 5, "textLen": 4})).unwrap(), false);
        assert_eq!(t("log_length", json!({"pending": 0, "textLen": 4})).unwrap(), false);
    }
}
