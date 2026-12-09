// SPDX-License-Identifier: AGPL-3.0-only
//! GH-05: who has access to a project's personal repository, and what this person may do about it (decision of 9 December 2026:
//! the owner's account holds the repository, co-owners are GitHub write collaborators, only the owner adds or removes them, viewers stay
//! session-only). Everything here comes from GitHub's own answers and this computer's removal journal (native/src/github/people.rs), plus
//! the live room's signed member list; nothing in a project snapshot or manifest can add a person or change a role.
use serde_json::{json, Value};

const MAX: usize = 100;
pub fn valid_login(v: &str) -> bool { !v.is_empty() && v.len() <= 39 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') }
fn login(v: &Value) -> Option<&str> { v.as_str().filter(|l| valid_login(l)) }
fn same(a: &str, b: &str) -> bool { a.eq_ignore_ascii_case(b) } // GitHub logins are case-insensitive

/// The row of each person and what this computer may do. args: {owner, me, is_owner, collaborators: [{login}] | null,
/// invitations: [{id, login}] | null, access: {login: journal entry}, members: [{key, role}] | null (the room's signed list)}.
/// Returns {rows: [{login, kind, label, action}], can_invite, why, revoke: [{login, member}]}. `action`: remove, retry_remove,
/// retry_invite or null. `revoke`: co-owners linked to a room member who was removed from the room or may no longer keep a copy:
/// they lose GitHub access too (copy-restricted guests never have repository access).
pub fn plan(a: &Value) -> Result<Value, String> {
    let owner = login(&a["owner"]).ok_or("Invalid repository owner")?;
    let me = login(&a["me"]);
    let is_owner = me.is_some_and(|m| same(m, owner)) && a["is_owner"] == true;
    let list = |k: &str| a[k].as_array().map(|v| v.iter().take(MAX).collect::<Vec<_>>());
    let access = a["access"].as_object().cloned().unwrap_or_default();
    let mut rows = vec![json!({"login": owner, "kind": "owner", "label": if is_owner { format!("{owner} — owner (you)") } else { format!("{owner} — owner") }, "action": null})];
    let mut seen: Vec<String> = vec![owner.to_ascii_lowercase()];
    let mut add = |rows: &mut Vec<Value>, l: &str, kind: &str, label: String, action: Option<&str>| {
        if seen.contains(&l.to_ascii_lowercase()) { return; }
        seen.push(l.to_ascii_lowercase()); rows.push(json!({"login": l, "kind": kind, "label": label, "action": action}));
    };
    // a removal still in progress comes first: until both halves are done it is shown as incomplete, whatever GitHub lists
    for (l, e) in access.iter().filter(|(l, e)| valid_login(l) && e["state"] == "removing") {
        let github = if e["github"] == "done" { "removed from GitHub" } else { "still on GitHub" };
        let room = match e["p2p"].as_str() { Some("pending") => ", still in the live room", Some("done") => ", removed from the live room", _ => "" };
        add(&mut rows, l, "removing", format!("{l} — removal incomplete: {github}{room}"), is_owner.then_some("retry_remove"));
    }
    for c in list("collaborators").into_iter().flatten() {
        if let Some(l) = login(&c["login"]) { add(&mut rows, l, "coowner", format!("{l} — co-owner"), is_owner.then_some("remove")); }
    }
    for i in list("invitations").into_iter().flatten() {
        if let Some(l) = login(&i["login"]) { add(&mut rows, l, "invited", format!("{l} — co-owner, invitation not accepted"), is_owner.then_some("remove")); }
    }
    for (l, e) in access.iter().filter(|(l, _)| valid_login(l)) {
        match e["state"].as_str() {
            Some("inviting") => add(&mut rows, l, "inviting", format!("{l} — invitation not confirmed by GitHub"), is_owner.then_some("retry_invite")),
            Some("invited") if a["invitations"].is_null() => add(&mut rows, l, "invited", format!("{l} — co-owner, invitation not accepted"), is_owner.then_some("remove")),
            _ => {}
        }
    }
    // linked room members who lost their place or their copy permission lose repository access as well
    let members = a["members"].as_array();
    let revoke: Vec<Value> = match members {
        None => vec![],
        Some(m) => access.iter().filter(|(l, e)| valid_login(l) && e["state"] != "removing").filter_map(|(l, e)| {
            let key = e["member"].as_str()?;
            let role = m.iter().find(|x| x["key"] == key).map(|x| x["role"].as_str().unwrap_or(""));
            (role != Some("copy")).then(|| json!({"login": l, "member": key}))
        }).collect(),
    };
    let why = (!is_owner).then(|| format!("Only {owner}, who owns the repository, can add or remove co-owners."));
    Ok(json!({"rows": rows, "can_invite": is_owner, "why": why, "revoke": revoke}))
}

/// May this owner invite `login` (optionally linked to room member `member`)? A copy-restricted guest never gets repository access.
pub fn invite_check(a: &Value) -> Result<Value, String> {
    let l = a["login"].as_str().unwrap_or("");
    if !valid_login(l) { return Err("Enter a GitHub username (letters, digits and dashes)".into()); }
    if a["is_owner"] != true { return Err(format!("Only {}, who owns the repository, can add co-owners", a["owner"].as_str().unwrap_or("the owner"))); }
    if a["owner"].as_str().is_some_and(|o| same(o, l)) || a["me"].as_str().is_some_and(|m| same(m, l)) { return Err("You already own this repository".into()); }
    if let Some(key) = a["member"].as_str() {
        let role = a["members"].as_array().and_then(|m| m.iter().find(|x| x["key"] == key)).map(|x| x["role"].as_str().unwrap_or(""));
        if role != Some("copy") { return Err("This person may only work in live sessions here, so they cannot get access to the repository".into()); }
    }
    Ok(json!({"allowed": true}))
}

pub fn call(name: &str, a: &Value) -> crate::Output {
    let value = match name { "plan" => plan(a)?, "invite_check" => invite_check(a)?, _ => return Err(format!("Unknown github operation: people_{name}")) };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn base() -> Value { json!({"owner": "ada", "me": "ada", "is_owner": true, "collaborators": [{"login": "ada"}, {"login": "grace"}], "invitations": [{"id": 5, "login": "linus"}], "access": {}, "members": null}) }
    fn labels(v: &Value) -> Vec<(String, Value)> { v["rows"].as_array().unwrap().iter().map(|r| (r["label"].as_str().unwrap().to_string(), r["action"].clone())).collect() }

    #[test]
    fn the_owner_sees_everyone_and_may_remove_co_owners() {
        let p = plan(&base()).unwrap();
        assert_eq!(labels(&p), [("ada — owner (you)".into(), Value::Null), ("grace — co-owner".into(), json!("remove")), ("linus — co-owner, invitation not accepted".into(), json!("remove"))]);
        assert_eq!((p["can_invite"].clone(), p["why"].clone()), (json!(true), Value::Null));
    }
    #[test]
    fn a_co_owner_sees_the_list_but_cannot_change_it_and_the_caller_cannot_claim_ownership() {
        let mut a = base(); a["me"] = json!("grace"); a["is_owner"] = json!(false); a["invitations"] = Value::Null;
        let p = plan(&a).unwrap(); assert!(p["rows"].as_array().unwrap().iter().all(|r| r["action"].is_null())); assert_eq!(p["can_invite"], false);
        assert_eq!(p["why"], "Only ada, who owns the repository, can add or remove co-owners.");
        a["is_owner"] = json!(true); assert_eq!(plan(&a).unwrap()["can_invite"], false, "is_owner alone is not enough: the signed-in login must be the owner");
        assert!(invite_check(&json!({"login": "bob", "owner": "ada", "me": "grace", "is_owner": false})).unwrap_err().contains("Only ada"));
    }
    #[test]
    fn incomplete_removals_and_unconfirmed_invitations_are_shown_with_a_retry() {
        let mut a = base();
        a["access"] = json!({"grace": {"state": "removing", "github": "failed", "p2p": "done"}, "bob": {"state": "removing", "github": "done", "p2p": "pending"}, "eve": {"state": "inviting"}, "<x>": {"state": "inviting"}});
        let got = labels(&plan(&a).unwrap());
        assert!(got.contains(&("grace — removal incomplete: still on GitHub, removed from the live room".into(), json!("retry_remove"))), "{got:?}");
        assert!(got.contains(&("bob — removal incomplete: removed from GitHub, still in the live room".into(), json!("retry_remove"))));
        assert!(got.contains(&("eve — invitation not confirmed by GitHub".into(), json!("retry_invite"))));
        assert!(!got.iter().any(|(l, _)| l.contains("grace — co-owner")), "a person being removed is not shown as a co-owner");
        assert!(!got.iter().any(|(l, _)| l.contains("<x>")), "invalid logins are dropped");
    }
    #[test]
    fn guests_without_copy_permission_never_get_access_and_lose_it_when_downgraded_or_removed() {
        let members = json!([{"key": "K1", "role": "copy"}, {"key": "K2", "role": "online"}]);
        let ok = json!({"login": "grace", "owner": "ada", "me": "ada", "is_owner": true, "member": "K1", "members": members});
        assert_eq!(invite_check(&ok).unwrap()["allowed"], true);
        let mut guest = ok.clone(); guest["member"] = json!("K2"); assert!(invite_check(&guest).unwrap_err().contains("only work in live sessions"));
        let mut gone = ok.clone(); gone["member"] = json!("K9"); assert!(invite_check(&gone).is_err(), "not a member of the room");
        for bad in ["", "a b", "ada", "ADA", &"x".repeat(40)] { let mut v = ok.clone(); v["login"] = json!(bad); assert!(invite_check(&v).is_err(), "{bad}"); }
        let mut a = base(); a["members"] = members;
        a["access"] = json!({"grace": {"state": "collaborator", "member": "K1"}, "linus": {"state": "invited", "member": "K2"}, "bob": {"state": "collaborator", "member": "K7"}, "eve": {"state": "collaborator"}});
        assert_eq!(plan(&a).unwrap()["revoke"], json!([{"login": "bob", "member": "K7"}, {"login": "linus", "member": "K2"}]));
        a["members"] = Value::Null; assert_eq!(plan(&a).unwrap()["revoke"], json!([]), "outside a room nobody is revoked by absence");
    }
}
