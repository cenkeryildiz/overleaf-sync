// SPDX-License-Identifier: AGPL-3.0-only
//! Recovery copies (browser localStorage) and session checkpoints: which records are valid, whose they are, what may be offered or removed.
//! Records arrive as a "head": the identity fields plus `typeof` of the bulk text fields, so the text itself never crosses the boundary.
use super::*;
use serde_json::json;

const PREFIX: &str = "overleaf.recovery.v1.";
const MARKER: &str = "overleaf.checkpoint.v1.";

pub(super) fn call(name: &str, a: &Value) -> Option<R> {
    Some(match name {
        "recovery_valid" => Ok(json!({ "valid": valid(&a["record"]) })),
        "recovery_key" => key(&a["record"]).map(|key| json!({ "key": key })),
        "recovery_name" => if a["name"].as_str().is_some_and(|n| n.starts_with(PREFIX)) { Ok(Value::Null) } else { fail("Invalid recovery key") },
        "recovery_read" => read(a),
        "recovery_scope" => scope(a).map(|start| json!({ "start": start })),
        "recovery_select" => select(a),
        "recovery_identity" => identity(a),
        "recovery_owner" => if a["held"]["account"] != a["scoped"]["account"] || a["held"]["project"] != a["scoped"]["project"] { fail("Recovery identity changed") } else { Ok(Value::Null) },
        "recovery_review" => review(a),
        "text_check" => text_ok(a["kind"].as_str().unwrap_or(""), &a["text"]),
        "checkpoint_owned" => checkpoint_owned(a),
        "checkpoint_start" => checkpoint_start(a),
        "checkpoint_marker" => checkpoint_marker(a),
        "checkpoint_orphan" => checkpoint_orphan(a),
        "checkpoint_select" => checkpoint_select(a),
        "checkpoint_proof" => Ok(json!({ "valid": proof_valid(a) })),
        _ => return None,
    })
}

/// Schema 1: identity, writer, revision, baseline and candidate text, name and timestamp.
fn valid(r: &Value) -> bool {
    let string = |v: &Value| v.as_str() == Some("string");
    r["schema"].as_f64() == Some(1.0) && is_id(&r["account"]) && is_id(&r["project"]) && is_id(&r["doc"])
        && r["writer"].as_str().is_some_and(is_uuid) && count(&r["revision"]).is_some() && count(&r["base"]["version"]).is_some()
        && string(&r["base"]["text"]) && string(&r["candidate"]) && string(&r["name"]) && r["updatedAt"].is_number()
}
fn key_of(r: &Value) -> String { format!("{PREFIX}{}.{}.{}.{}", r["account"].as_str().unwrap_or(""), r["project"].as_str().unwrap_or(""), r["doc"].as_str().unwrap_or(""), r["writer"].as_str().unwrap_or("")) }
fn key(r: &Value) -> Result<String, String> { if valid(r) { Ok(key_of(r)) } else { fail("Invalid recovery identity or record") } }

fn read(a: &Value) -> R {
    let name = a["name"].as_str().filter(|n| n.starts_with(PREFIX)).ok_or("Invalid recovery key")?;
    if !valid(&a["record"]) || key_of(&a["record"]) != name { return fail("Recovery copy is missing or malformed"); }
    Ok(Value::Null)
}

fn scope(a: &Value) -> Result<String, String> {
    if !is_id(&a["account"]) || !is_id(&a["project"]) { return fail("Invalid account/project"); }
    Ok(format!("{PREFIX}{}.{}.", a["account"].as_str().unwrap_or(""), a["project"].as_str().unwrap_or("")))
}
/// Offered copies: this account/project only, valid and stored under their own key, newest first. Malformed copies are skipped, never touched.
fn select(a: &Value) -> R {
    let start = scope(a)?;
    let mut hits: Vec<(usize, f64)> = arr(&a["entries"]).iter().enumerate()
        .filter(|(_, e)| e["key"].as_str().is_some_and(|k| k.starts_with(&start)) && valid(&e["record"]) && e["key"].as_str() == Some(key_of(&e["record"]).as_str()))
        .map(|(i, e)| (i, e["record"]["updatedAt"].as_f64().unwrap_or(0.0))).collect();
    hits.sort_by(|x, y| y.1.partial_cmp(&x.1).unwrap_or(std::cmp::Ordering::Equal));
    Ok(json!({ "order": hits.iter().map(|h| h.0).collect::<Vec<_>>() }))
}

/// The page may record only for a well-formed account/project/document, on that project's page or the offline workspace.
fn identity(a: &Value) -> R {
    let project = a["project"].as_str().unwrap_or("");
    if !is_id(&a["account"]) || !is_id(&a["project"]) || !is_id(&a["doc"]) || (a["offline"] != true && a["pathname"].as_str() != Some(&format!("/project/{project}"))) {
        return fail("Recovery identity is unavailable");
    }
    Ok(Value::Null)
}

/// Whether a copy may be compared with / applied to the open shared document, in the order the person needs to fix things.
fn review(a: &Value) -> R {
    if !valid(&a["record"]) || a["current"] != true { return fail("Recovery copy is unavailable"); }
    if ["account", "project", "doc"].iter().any(|k| a["identity"][k] != a["record"][k]) { return fail("Open this copy with its own account, project and document"); }
    if a["connected"] != true || a["doc"] != true || a["buffered"] == true { return fail("Wait for the shared document to connect and finish saving"); }
    let version = count(&a["version"]);
    if version.is_none_or(|v| v < count(&a["record"]["base"]["version"]).unwrap_or(0.0)) || a["readOnly"] == true { return fail("This document is not ready for editing"); }
    Ok(Value::Null)
}

/// A recovery copy this page may checkpoint: valid, not a workspace copy, in this page's own account/project, stored under its own key.
fn checkpoint_owned(a: &Value) -> R {
    let (r, s) = (&a["record"], &a["scope"]);
    if !valid(r) || a["workspace"] == true || s.is_null() || r["account"] != s["account"] || r["project"] != s["project"] || a["key"].as_str() != Some(key_of(r).as_str()) {
        return fail("Unowned recovery copy");
    }
    Ok(Value::Null)
}
fn checkpoint_start(a: &Value) -> R {
    let (n, held) = (&a["next"], &a["held"]);
    let go = is_id(&n["account"]) && is_id(&n["project"]) && a["live"] == true && (held.is_null() || (held["account"] == n["account"] && held["project"] == n["project"]));
    Ok(json!({ "start": go, "prefix": go.then(|| format!("{MARKER}{}.{}.", n["account"].as_str().unwrap_or(""), n["project"].as_str().unwrap_or(""))) }))
}
/// A marker names the recovery copy it guards; only a marker stored under its own name, for a copy this page does not hold yet, is claimed.
fn checkpoint_marker(a: &Value) -> R {
    let claim = a["pending"]["key"].as_str().filter(|k| a["owned"] != true && k.strip_prefix(PREFIX).is_some_and(|rest| a["name"].as_str() == Some(&format!("{MARKER}{rest}"))));
    Ok(json!({ "claim": claim }))
}
/// A retried claim whose recovery copy is gone and is this page's own: the marker is stale and may be removed.
fn checkpoint_orphan(a: &Value) -> R {
    let k = a["key"].as_str().unwrap_or("");
    let own = a["scope"]["account"].as_str().zip(a["scope"]["project"].as_str()).is_some_and(|(x, y)| k.starts_with(&format!("{PREFIX}{x}.{y}.")));
    Ok(json!({ "remove": a["missing"] == true && a["retry"] == true && own }))
}
/// What to send the server: one hash per document (the last ready copy wins), at most 32 documents and 8192 bytes of body.
fn checkpoint_select(a: &Value) -> R {
    let mut docs: Vec<(&Value, &Value)> = Vec::new();
    for item in arr(&a["items"]).iter().filter(|i| i["ready"] == true && i["current"] == true) {
        match docs.iter_mut().find(|d| d.0 == &item["id"]) { Some(d) => d.1 = &item["hash"], None => docs.push((&item["id"], &item["hash"])) }
    }
    docs.truncate(32);
    let docs: Vec<Value> = docs.iter().map(|d| json!({ "id": d.0, "hash": d.1 })).collect();
    if docs.is_empty() || json!({ "op": "checkpoint", "docs": docs }).to_string().len() > 8192 { return Ok(json!({ "docs": [], "captured": [] })); }
    let captured: Vec<usize> = arr(&a["items"]).iter().enumerate().filter(|(_, i)| i["ready"] == true && docs.iter().any(|d| d["id"] == i["id"] && d["hash"] == i["hash"])).map(|(n, _)| n).collect();
    Ok(json!({ "docs": docs, "captured": captured }))
}
/// The server's proof must be durable, for this account and project, and cover exactly the documents and hashes that were sent.
fn proof_valid(a: &Value) -> bool {
    let (p, e, docs) = (&a["proof"], &a["expected"], arr(&a["docs"]));
    let got = arr(&p["documents"]);
    p["durable"] == true && p["project"] == e["project"] && p["user"] == e["account"] && count(&p["version"]).is_some() && p["documents"].is_array() && got.len() == docs.len()
        && got.iter().map(|d| &d["id"]).collect::<HashSet<_>>().len() == docs.len()
        && got.iter().all(|d| count(&d["version"]).is_some() && docs.iter().any(|w| w["id"] == d["id"] && w["hash"] == d["hash"]))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(op: &str, args: Value) -> Result<Value, String> { crate::store::call(op, &args, &[]).map(|(v, _)| v) }
    fn head(updated: f64) -> Value {
        json!({ "schema": 1, "account": "a".repeat(24), "project": "b".repeat(24), "doc": "c".repeat(24), "writer": "12345678-1234-4234-8234-123456789abc", "revision": 3,
            "base": { "version": 7, "text": "string" }, "candidate": "string", "name": "string", "updatedAt": updated })
    }
    fn name_of(h: &Value) -> String { key_of(h) }

    #[test]
    fn valid_records_and_keys() {
        assert_eq!(run("recovery_valid", json!({ "record": head(5.0) })).unwrap()["valid"], true);
        assert_eq!(run("recovery_key", json!({ "record": head(5.0) })).unwrap()["key"], format!("overleaf.recovery.v1.{}.{}.{}.12345678-1234-4234-8234-123456789abc", "a".repeat(24), "b".repeat(24), "c".repeat(24)));
        // Incompatible schema, malformed identity, fractional or negative counters and missing text all refuse.
        for (field, bad) in [("schema", json!(2)), ("account", json!("A".repeat(24))), ("doc", json!("short")), ("writer", json!("x")), ("revision", json!(1.5)), ("revision", json!(-1)),
            ("revision", json!(9007199254740992u64)), ("updatedAt", Value::Null), ("candidate", json!("number")), ("name", Value::Null)] {
            let mut h = head(1.0); h[field] = bad.clone();
            assert_eq!(run("recovery_valid", json!({ "record": h.clone() })).unwrap()["valid"], false, "{field}={bad}");
            assert_eq!(run("recovery_key", json!({ "record": h })).unwrap_err(), "Invalid recovery identity or record");
        }
        let mut h = head(1.0); h["base"]["version"] = json!(-3);
        assert!(!valid(&h)); h["base"] = Value::Null; assert!(!valid(&h));
        assert!(!valid(&Value::Null)); assert!(valid(&json!({ "schema": 1.0, "account": "a".repeat(24), "project": "b".repeat(24), "doc": "c".repeat(24), "writer": "12345678-1234-4234-8234-123456789abc", "revision": 0.0, "base": { "version": 0, "text": "string" }, "candidate": "string", "name": "string", "updatedAt": 0 })));
    }

    #[test]
    fn read_refuses_foreign_keys_and_copies_stored_under_another_name() {
        let (h, name) = (head(1.0), name_of(&head(1.0)));
        assert!(run("recovery_read", json!({ "name": name, "record": h })).is_ok());
        assert_eq!(run("recovery_read", json!({ "name": "other", "record": h })).unwrap_err(), "Invalid recovery key");
        assert_eq!(run("recovery_name", json!({})).unwrap_err(), "Invalid recovery key");
        assert_eq!(run("recovery_read", json!({ "name": format!("{PREFIX}x"), "record": h })).unwrap_err(), "Recovery copy is missing or malformed");
        assert_eq!(run("recovery_read", json!({ "name": name_of(&h), "record": { "schema": 1 } })).unwrap_err(), "Recovery copy is missing or malformed");
        assert_eq!(run("recovery_read", json!({ "name": name_of(&h), "record": Value::Null })).unwrap_err(), "Recovery copy is missing or malformed");
    }

    #[test]
    fn list_offers_only_own_valid_copies_newest_first() {
        let (a, b, c) = (head(10.0), head(30.0), head(20.0));
        let (mut b, mut c) = (b, c); b["writer"] = json!("22345678-1234-4234-8234-123456789abc"); c["writer"] = json!("32345678-1234-4234-8234-123456789abc");
        let mut other = head(99.0); other["account"] = json!("d".repeat(24));
        let entries = json!([{ "key": name_of(&a), "record": a }, { "key": name_of(&b), "record": b }, { "key": name_of(&c), "record": { "schema": 1 } },
            { "key": name_of(&other), "record": other }, { "key": format!("{}wrong", PREFIX), "record": c.clone() }, { "key": "x", "record": c }]);
        let out = run("recovery_select", json!({ "account": "a".repeat(24), "project": "b".repeat(24), "entries": entries })).unwrap();
        assert_eq!(out["order"], json!([1, 0]));
        assert_eq!(run("recovery_select", json!({ "account": "x", "project": "b".repeat(24), "entries": [] })).unwrap_err(), "Invalid account/project");
        assert_eq!(run("recovery_scope", json!({ "account": "a".repeat(24), "project": "b".repeat(24) })).unwrap()["start"], format!("{PREFIX}{}.{}.", "a".repeat(24), "b".repeat(24)));
    }

    #[test]
    fn identity_and_review_decisions() {
        let (a, p, d) = ("a".repeat(24), "b".repeat(24), "c".repeat(24));
        let ok = json!({ "account": a, "project": p, "doc": d, "offline": false, "pathname": format!("/project/{p}") });
        assert!(run("recovery_identity", ok.clone()).is_ok());
        for patch in [json!({ "pathname": "/project/other" }), json!({ "doc": "x" }), json!({ "account": Value::Null })] {
            let mut v = ok.clone(); for (k, x) in patch.as_object().unwrap() { v[k] = x.clone(); }
            assert_eq!(run("recovery_identity", v).unwrap_err(), "Recovery identity is unavailable");
        }
        let mut offline = ok.clone(); offline["pathname"] = json!("/recovery/native-workspace.html"); offline["offline"] = json!(true);
        assert!(run("recovery_identity", offline).is_ok());
        assert_eq!(run("recovery_owner", json!({ "held": { "account": a, "project": p }, "scoped": { "account": a, "project": "x" } })).unwrap_err(), "Recovery identity changed");

        let base = json!({ "record": head(1.0), "current": true, "identity": { "account": a, "project": p, "doc": d }, "connected": true, "doc": true, "buffered": false, "version": 7, "readOnly": false });
        assert!(run("recovery_review", base.clone()).is_ok());
        let case = |k: &str, v: Value| { let mut x = base.clone(); x[k] = v; run("recovery_review", x).unwrap_err() };
        assert_eq!(case("current", json!(false)), "Recovery copy is unavailable");
        assert_eq!(case("identity", json!({ "account": a, "project": p, "doc": "x" })), "Open this copy with its own account, project and document");
        for (k, v) in [("connected", json!(false)), ("doc", json!(false)), ("buffered", json!(true))] { assert_eq!(case(k, v), "Wait for the shared document to connect and finish saving"); }
        for (k, v) in [("version", json!(6)), ("version", json!(1.5)), ("version", Value::Null), ("readOnly", json!(true))] { assert_eq!(case(k, v), "This document is not ready for editing"); }
    }

    #[test]
    fn checkpoint_ownership_and_stale_owners() {
        let h = head(1.0); let key = name_of(&h);
        let scope = json!({ "account": "a".repeat(24), "project": "b".repeat(24) });
        assert!(run("checkpoint_owned", json!({ "key": key, "record": h, "scope": scope })).is_ok());
        let owned = |k: &str, rec: Value, workspace: bool, sc: Value| run("checkpoint_owned", json!({ "key": k, "record": rec, "workspace": workspace, "scope": sc })).unwrap_err();
        assert_eq!(owned(&key, h.clone(), true, scope.clone()), "Unowned recovery copy");                                              // a workspace copy is never checkpointed
        assert_eq!(owned(&key, h.clone(), false, json!({ "account": "d".repeat(24), "project": "b".repeat(24) })), "Unowned recovery copy");   // another account
        assert_eq!(owned(&key, h.clone(), false, Value::Null), "Unowned recovery copy");
        assert_eq!(owned(&format!("{key}x"), h.clone(), false, scope.clone()), "Unowned recovery copy");                                // stored under a different key
        assert_eq!(owned(&key, json!({ "schema": 2 }), false, scope.clone()), "Unowned recovery copy");

        let live = |next: Value, held: Value, live: bool| run("checkpoint_start", json!({ "next": next, "held": held, "live": live })).unwrap();
        let ids = json!({ "account": "a".repeat(24), "project": "b".repeat(24) });
        assert_eq!(live(ids.clone(), Value::Null, true)["prefix"], format!("{MARKER}{}.{}.", "a".repeat(24), "b".repeat(24)));
        assert_eq!(live(ids.clone(), json!({ "account": "d".repeat(24), "project": "b".repeat(24) }), true)["start"], false);
        assert_eq!(live(ids.clone(), Value::Null, false)["start"], false); assert_eq!(live(json!({ "account": "x" }), Value::Null, true)["start"], false);

        let marker = format!("{MARKER}{}.{}.{}.{}", "a".repeat(24), "b".repeat(24), "c".repeat(24), "12345678-1234-4234-8234-123456789abc");
        let claim = |name: &str, pending: Value, owned: bool| run("checkpoint_marker", json!({ "name": name, "pending": pending, "owned": owned })).unwrap()["claim"].clone();
        assert_eq!(claim(&marker, json!({ "key": key }), false), json!(key));
        assert_eq!(claim(&marker, json!({ "key": key }), true), Value::Null);
        assert_eq!(claim(&marker, json!({ "key": "elsewhere" }), false), Value::Null);
        assert_eq!(claim("some-other-marker", json!({ "key": key }), false), Value::Null);
        assert_eq!(claim(&marker, json!({}), false), Value::Null);

        let orphan = |missing: bool, retry: bool, k: &str| run("checkpoint_orphan", json!({ "key": k, "missing": missing, "retry": retry, "scope": scope })).unwrap()["remove"].clone();
        assert_eq!(orphan(true, true, &key), true); assert_eq!(orphan(false, true, &key), false); assert_eq!(orphan(true, false, &key), false);
        assert_eq!(orphan(true, true, &format!("{PREFIX}{}.{}.x", "d".repeat(24), "b".repeat(24))), false);
    }

    #[test]
    fn checkpoint_selection_and_proof() {
        let item = |id: &str, hash: &str, ready: bool, current: bool| json!({ "id": id, "hash": hash, "ready": ready, "current": current });
        let out = run("checkpoint_select", json!({ "items": [item("d1", "h1", true, true), item("d2", "h2", true, false), item("d1", "h3", true, true), item("d3", "h4", false, true)] })).unwrap();
        assert_eq!(out["docs"], json!([{ "id": "d1", "hash": "h3" }]));      // last copy of a document wins; stale/unready copies are not sent
        assert_eq!(out["captured"], json!([2]));                              // only copies whose hash was sent are removed afterwards
        assert_eq!(run("checkpoint_select", json!({ "items": [] })).unwrap()["docs"], json!([]));
        let many: Vec<Value> = (0..40).map(|n| item(&format!("{n:024}"), &"f".repeat(64), true, true)).collect();
        assert_eq!(run("checkpoint_select", json!({ "items": many })).unwrap()["docs"].as_array().unwrap().len(), 32);
        let huge: Vec<Value> = (0..32).map(|n| item(&format!("{n:0>200}"), &"f".repeat(64), true, true)).collect();
        assert_eq!(run("checkpoint_select", json!({ "items": huge })).unwrap()["docs"], json!([]));  // body over 8192 bytes: nothing sent

        let docs = json!([{ "id": "d1", "hash": "h1" }, { "id": "d2", "hash": "h2" }]);
        let proof = json!({ "durable": true, "project": "p", "user": "u", "version": 4, "documents": [{ "id": "d1", "version": 2, "hash": "h1" }, { "id": "d2", "version": 3, "hash": "h2" }] });
        let check = |p: &Value| run("checkpoint_proof", json!({ "proof": p, "expected": { "project": "p", "account": "u" }, "docs": docs })).unwrap()["valid"].clone();
        assert_eq!(check(&proof), true);
        for (k, v) in [("durable", json!(false)), ("project", json!("q")), ("user", json!("v")), ("version", json!(-1)), ("version", json!(0.5)), ("documents", json!([])),
            ("documents", json!([{ "id": "d1", "version": 2, "hash": "h1" }, { "id": "d1", "version": 2, "hash": "h1" }])), ("documents", json!([{ "id": "d1", "version": 2, "hash": "x" }, { "id": "d2", "version": 3, "hash": "h2" }])),
            ("documents", json!([{ "id": "d1", "version": -2, "hash": "h1" }, { "id": "d2", "version": 3, "hash": "h2" }]))] {
            let mut p = proof.clone(); p[k] = v; assert_eq!(check(&p), false, "{k}");
        }
        assert_eq!(check(&Value::Null), false);
    }
}
