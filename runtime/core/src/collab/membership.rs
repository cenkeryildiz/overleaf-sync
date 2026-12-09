// SPDX-License-Identifier: AGPL-3.0-only
//! The owner-signed member list (p2p-membership.mjs): the shape of a document and the rule each kind of document must satisfy against
//! the one before it. Signatures and SHA-256 digests are checked by the caller (crypto.subtle); this module says WHICH signatures a
//! document needs. Ownership comes only from this chain: coordinating a room, winning an election or serving a list never confers it.
use super::{b64url, hex, key, nat, ok, Res};
use serde_json::{json, Value};

pub const MAX_MEMBERS: u64 = 64;
pub const MAX_CHAIN: u64 = 1000;
const VERSION: &str = "latex-p2p-members-v1";
const OPS: [&str; 4] = ["create", "update", "transfer", "claim"];
const BAD: &str = "Malformed member list";

/// Well-formed on its own: types, bounds, sorted unique keys, unique names, owner and backup are members.
/// `grants` are the roles a member may hold and `nameOk[i]` says member i's name is a valid, normalized user name (both from the caller).
fn body(a: &Value) -> Res<()> {
    let b = a["body"].as_array().filter(|b| b.len() == 8 && b[0] == VERSION).ok_or(BAD)?;
    let (room, seq, prev, op, owner, backup, members) = (&b[1], &b[2], &b[3], &b[4], &b[5], &b[6], &b[7]);
    let seq = nat(seq).ok_or(BAD)?;
    if !room.as_str().is_some_and(|r| b64url(r, 22)) { return Err(BAD.into()); }
    let prev = prev.as_str().ok_or(BAD)?;
    if !(if seq == 0 { prev.is_empty() } else { hex(prev, 64) }) { return Err(BAD.into()); }
    let op = op.as_str().filter(|o| OPS.contains(o)).ok_or(BAD)?;
    if (op == "create") != (seq == 0) || !key(owner) || (!backup.is_null() && (!key(backup) || backup == owner)) { return Err(BAD.into()); }
    let members = members.as_array().filter(|m| !m.is_empty() && m.len() as u64 <= MAX_MEMBERS).ok_or(BAD)?;
    let (mut names, mut last) = (Vec::new(), String::new());
    for (i, m) in members.iter().enumerate() {
        let ok = m.as_array().is_some_and(|m| m.len() == 3 && key(&m[0]) && m[0].as_str().unwrap() > last.as_str()
            && a["nameOk"][i] == true && m[2].as_str().is_some_and(|r| a["grants"].as_array().is_some_and(|g| g.iter().any(|x| x == r))));
        if !ok { return Err("Malformed member".into()); }
        let folded = m[1].as_str().unwrap_or("").to_lowercase();
        if names.contains(&folded) { return Err("Duplicate member name".into()); }
        names.push(folded); last = m[0].as_str().unwrap().to_owned();
    }
    let role = |k: &Value| members.iter().find(|m| m[0] == *k).map(|m| &m[2]);
    if role(owner) != Some(&json!("copy")) || (!backup.is_null() && role(backup).is_none()) { return Err("Owner or backup is not a member".into()); }
    Ok(())
}

pub fn call(op: &str, a: &Value) -> crate::Output {
    match op {
        "body" => { body(a)?; ok(json!(true)) }
        // Which signatures does `next` need against `prev` (null for the first document)? null: the document is not a valid successor.
        // signer signs the body; accept (a transfer) is the new owner's separate acceptance.
        "step" => {
            let (prev, next) = (&a["prev"], &a["next"]);
            if prev.is_null() { return ok(if next["op"] == "create" { json!({"signer": next["owner"], "accept": null}) } else { Value::Null }); }
            if next["prev"] != a["prevDigest"] || nat(&next["seq"]).zip(nat(&prev["seq"])).is_none_or(|(n, p)| n != p + 1) { return ok(Value::Null); }
            let (owner, was) = (&next["owner"], &prev["owner"]);
            ok(match next["op"].as_str() {
                Some("update") if owner == was => json!({"signer": was, "accept": null}),
                Some("transfer") if owner != was && prev["members"].as_array().is_some_and(|m| m.iter().any(|x| x[0] == *owner)) => json!({"signer": was, "accept": owner}),
                Some("claim") if !prev["backup"].is_null() && *owner == prev["backup"] && next["backup"].is_null() => json!({"signer": prev["backup"], "accept": null}),
                _ => Value::Null,
            })
        }
        // A received document numbered `seq` while `held` are held: gap (ask for the missing part) | compare (a number already held: same
        // digest = known, otherwise a competing valid list freezes permission changes, anything else is forged) | conflict (frozen) | extend.
        "plan" => {
            let (seq, held) = (nat(&a["seq"]).unwrap_or(0), nat(&a["held"]).unwrap_or(0));
            ok(json!(if seq > held { "gap" } else if seq < held { "compare" } else if a["frozen"] == true { "conflict" } else { "extend" }))
        }
        // May `me` make this change? Err is the message for the person. The owner keeps the copy permission and cannot leave before a
        // transfer; only the backup claims; a transfer offer must be addressed to the one who accepts it.
        "allow" => {
            let (me, owner) = (&a["me"], &a["owner"]);
            let owner_only = || -> Res<()> {
                if me != owner { return Err("Only the owner can change members".into()); }
                if a["frozen"] == true { return Err("Permission changes are frozen: two different member lists exist".into()); }
                Ok(())
            };
            match a["action"].as_str().unwrap_or("") {
                "set_member" => { owner_only()?; if a["key"] == *owner && a["role"] != "copy" { return Err("The owner keeps the copy permission".into()); } }
                "remove" => { owner_only()?; if a["key"] == *owner { return Err("Transfer ownership before leaving".into()); } }
                "owner" => owner_only()?,
                "claim" => if me != &a["backup"] { return Err("Only the backup owner can claim ownership".into()); },
                "accept_transfer" => if a["offerOwner"] != *me || a["offerOp"] != "transfer" { return Err("This transfer is not addressed to you".into()); },
                _ => return Err("Unknown member action".into()),
            }
            ok(json!(true))
        }
        _ => Err(format!("Unknown collab operation: membership_{op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::t;
    use serde_json::{json, Value};
    fn k(c: char) -> String { c.to_string().repeat(87) }
    fn doc(extra: Value) -> Value {
        let mut b = json!(["latex-p2p-members-v1", "A".repeat(22), 0, "", "create", k('a'), null, [[k('a'), "Ann", "copy"], [k('b'), "Bob", "online"]]]);
        for (i, x) in extra.as_object().unwrap() { b[i.parse::<usize>().unwrap()] = x.clone(); }
        b
    }
    fn check(b: Value) -> Result<Value, String> { t("membership_body", json!({"body": b, "grants": ["online", "copy"], "nameOk": [true, true, true]})) }
    #[test]
    fn body_shape() {
        assert!(check(doc(json!({}))).is_ok());
        for (bad, why) in [(doc(json!({"0": "v0"})), "Malformed member list"), (doc(json!({"2": 1})), "Malformed member list"), (doc(json!({"3": "x"})), "Malformed member list"),
            (doc(json!({"4": "update"})), "Malformed member list"), (doc(json!({"4": "grab"})), "Malformed member list"), (doc(json!({"5": "short"})), "Malformed member list"),
            (doc(json!({"6": k('a')})), "Malformed member list"), (doc(json!({"7": []})), "Malformed member list"),
            (doc(json!({"7": [[k('a'), "Ann", "copy"], [k('b'), "Ann", "online"]]})), "Duplicate member name"),
            (doc(json!({"7": [[k('a'), "Ann", "copy"], [k('b'), "ANN", "online"]]})), "Duplicate member name"),
            (doc(json!({"7": [[k('b'), "Bob", "online"], [k('a'), "Ann", "copy"]]})), "Malformed member"),
            (doc(json!({"7": [[k('a'), "Ann", "root"]]})), "Malformed member"),
            (doc(json!({"7": [[k('a'), "Ann", "online"]]})), "Owner or backup is not a member"),
            (doc(json!({"6": k('c')})), "Owner or backup is not a member")] { assert_eq!(check(bad).unwrap_err(), why); }
        assert_eq!(t("membership_body", json!({"body": doc(json!({})), "grants": ["online", "copy"], "nameOk": [true, false]})).unwrap_err(), "Malformed member");
        assert!(check(doc(json!({"6": k('b')}))).is_ok());
        assert!(check(doc(json!({"2": 1, "3": "f".repeat(64), "4": "update"}))).is_ok());
        assert!(check(doc(json!({"2": 1, "3": "F".repeat(64), "4": "update"}))).is_err());
    }
    #[test]
    fn each_kind_of_document_names_its_signers() {
        let f = |op: &str, seq: u64, owner: char, backup: Option<char>| json!({"op": op, "seq": seq, "prev": "d0", "owner": k(owner), "backup": backup.map(k), "members": [[k('a'), "Ann", "copy"], [k('b'), "Bob", "copy"]]});
        let step = |prev: Value, next: Value| t("membership_step", json!({"prev": prev, "next": next, "prevDigest": "d0"})).unwrap();
        let first = json!({"op": "create", "seq": 0, "prev": "", "owner": k('a'), "backup": null, "members": [[k('a'), "Ann", "copy"]]});
        assert_eq!(step(Value::Null, first.clone()), json!({"signer": k('a'), "accept": null}));
        assert!(step(Value::Null, f("update", 1, 'a', None)).is_null()); // only a create starts a chain
        let prev = f("update", 3, 'a', Some('b'));
        assert_eq!(step(prev.clone(), f("update", 4, 'a', None)), json!({"signer": k('a'), "accept": null}));
        assert!(step(prev.clone(), f("update", 4, 'b', None)).is_null()); // an update cannot change the owner
        assert!(step(prev.clone(), f("update", 5, 'a', None)).is_null()); // sequence skipped
        let mut wrong_digest = f("update", 4, 'a', None); wrong_digest["prev"] = json!("other");
        assert!(step(prev.clone(), wrong_digest).is_null());
        assert_eq!(step(prev.clone(), f("transfer", 4, 'b', None)), json!({"signer": k('a'), "accept": k('b')}));
        assert!(step(prev.clone(), f("transfer", 4, 'c', None)).is_null()); // the recipient must already be a member
        assert!(step(prev.clone(), f("transfer", 4, 'a', None)).is_null());
        assert_eq!(step(prev.clone(), f("claim", 4, 'b', None)), json!({"signer": k('b'), "accept": null})); // the backup claims
        assert!(step(prev.clone(), f("claim", 4, 'b', Some('a'))).is_null()); // and the backup slot is cleared
        assert!(step(prev.clone(), f("claim", 4, 'c', None)).is_null());
        assert!(step(f("update", 3, 'a', None), f("claim", 4, 'a', None)).is_null()); // no backup: permissions freeze, nobody claims
        assert!(step(prev, f("create", 4, 'a', None)).is_null());
    }
    #[test]
    fn plans_and_guards() {
        let p = |seq: u64, held: u64, frozen: bool| t("membership_plan", json!({"seq": seq, "held": held, "frozen": frozen})).unwrap();
        assert_eq!((p(5, 3, false), p(1, 3, false), p(3, 3, true), p(3, 3, false)), (json!("gap"), json!("compare"), json!("conflict"), json!("extend")));
        let allow = |v: Value| t("membership_allow", v);
        let (a, b) = (k('a'), k('b'));
        assert!(allow(json!({"action": "set_member", "me": a, "owner": a, "key": b, "role": "online"})).is_ok());
        assert_eq!(allow(json!({"action": "set_member", "me": b, "owner": a, "key": b, "role": "copy"})).unwrap_err(), "Only the owner can change members");
        assert_eq!(allow(json!({"action": "set_member", "me": a, "owner": a, "key": a, "role": "online"})).unwrap_err(), "The owner keeps the copy permission");
        assert_eq!(allow(json!({"action": "set_member", "me": a, "owner": a, "key": b, "role": "copy", "frozen": true})).unwrap_err(), "Permission changes are frozen: two different member lists exist");
        assert_eq!(allow(json!({"action": "remove", "me": a, "owner": a, "key": a})).unwrap_err(), "Transfer ownership before leaving");
        assert_eq!(allow(json!({"action": "claim", "me": b, "backup": null})).unwrap_err(), "Only the backup owner can claim ownership");
        assert!(allow(json!({"action": "claim", "me": b, "backup": b})).is_ok());
        assert_eq!(allow(json!({"action": "accept_transfer", "me": b, "offerOwner": a, "offerOp": "transfer"})).unwrap_err(), "This transfer is not addressed to you");
        assert_eq!(allow(json!({"action": "accept_transfer", "me": b, "offerOwner": b, "offerOp": "update"})).unwrap_err(), "This transfer is not addressed to you");
        assert!(allow(json!({"action": "elect", "me": a, "owner": a})).is_err()); // there is no election action: coordinating confers nothing
    }
}
