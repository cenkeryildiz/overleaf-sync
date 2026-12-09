// SPDX-License-Identifier: AGPL-3.0-only
//! GH-08: which ways of removing a project, and which handover, this account may use (decisions of 9 December 2026). Only the owner GitHub names
//! may delete the repository or hand it over; a co-owner may stop saving and remove their own copy. What GitHub itself answers decides the
//! owner, never anything stored in a project; the helper (native/src/github/remove.rs) repeats every check against GitHub by repository id.
//! A project is never removed here because GitHub could not be asked: unreachable or missing is "cannot confirm", not "deleted".
use serde_json::{json, Value};

use super::people::valid_login;
fn same(a: &str, b: &str) -> bool { a.eq_ignore_ascii_case(b) } // GitHub logins are case-insensitive
fn owner_is_me(a: &Value) -> bool { matches!((a["owner"].as_str(), a["me"].as_str()), (Some(o), Some(m)) if valid_login(o) && valid_login(m) && same(o, m)) }

/// The four removal choices. args: {state: "bound"|"deleting"|null, owner, me, reachable, name}. Returns {choices: [{id, label, allowed, why}],
/// owner, deleting, name}: ids `computer`, `stop`, `github_keep`, `github_delete`. Removing from this computer is always allowed (the caller ends a
/// link first); the two GitHub deletions need the link, GitHub's current answer, and the signed-in account to be the owner.
pub fn plan(a: &Value) -> Result<Value, String> {
    let state = a["state"].as_str();
    let linked = matches!(state, Some("bound" | "deleting")); let deleting = state == Some("deleting");
    let owner = a["owner"].as_str().filter(|o| valid_login(o)); let name = a["name"].as_str().unwrap_or("");
    let why_not_github = if !linked { Some("This project is not saved on GitHub.".to_string()) }
        else if a["reachable"] != true || owner.is_none() { Some("GitHub could not be asked just now, so nothing can be confirmed. A missing answer does not mean the repository is gone. Try again later.".into()) }
        else if !owner_is_me(a) { Some(format!("Only {}, who owns the repository, can delete it on GitHub.", owner.unwrap_or(""))) }
        else { None };
    let github = |id: &str, label: &str| json!({"id": id, "label": label, "allowed": why_not_github.is_none(), "why": why_not_github});
    let choices = vec![
        json!({"id": "computer", "label": "Remove from this computer only", "allowed": true, "why": null}),
        json!({"id": "stop", "label": "Stop saving to GitHub and keep it here", "allowed": linked, "why": (!linked).then_some("This project is not saved on GitHub.")}),
        github("github_keep", "Delete on GitHub and keep it here"),
        github("github_delete", "Delete on GitHub and here"),
    ];
    Ok(json!({"choices": choices, "owner": owner, "deleting": deleting, "name": name}))
}

/// Deleting on GitHub needs the repository's exact current name typed. args: {typed, name}.
pub fn confirm(a: &Value) -> Result<Value, String> {
    let (typed, name) = (a["typed"].as_str().unwrap_or(""), a["name"].as_str().unwrap_or(""));
    if name.is_empty() || typed != name { return Err(format!("Type the name {name} exactly to confirm. Nothing was deleted")); }
    Ok(json!({"confirmed": true}))
}

/// The handover row. args: {owner, me, reachable, collaborators: [{login}] | null, transfer: {to, state: "sending"|"pending"} | null}.
/// Returns {can, why, targets: [login], incomplete: {to, label} | null}. Only the owner may hand over, and only to a direct co-owner; an
/// unfinished handover keeps its row (Retry for the same person, when GitHub can be asked) until GitHub shows the new owner.
pub fn transfer_plan(a: &Value) -> Result<Value, String> {
    let owner = a["owner"].as_str().filter(|o| valid_login(o)).ok_or("Invalid repository owner")?;
    let is_owner = owner_is_me(a) && a["reachable"] == true;
    let incomplete = a["transfer"]["to"].as_str().filter(|t| valid_login(t)).map(|to| {
        let label = if a["transfer"]["state"] == "pending" { format!("Transfer to {to} is not finished: waiting for {to} to accept it on GitHub.") } else { format!("Transfer to {to} is not finished: GitHub has not confirmed the request.") };
        json!({"to": to, "label": label})
    });
    let targets: Vec<String> = match &incomplete {
        Some(i) => vec![i["to"].as_str().unwrap_or("").to_string()],
        None => a["collaborators"].as_array().into_iter().flatten().filter_map(|c| c["login"].as_str().filter(|l| valid_login(l) && !same(l, owner)).map(String::from)).take(100).collect(),
    };
    let why = if is_owner { None } else if a["reachable"] != true { Some("GitHub could not be asked just now.".to_string()) } else { Some(format!("Only {owner}, who owns the repository, can transfer it.")) };
    Ok(json!({"can": is_owner && !targets.is_empty(), "why": why, "targets": if is_owner { targets } else { vec![] }, "incomplete": incomplete}))
}

pub fn call(name: &str, a: &Value) -> crate::Output {
    let value = match name { "plan" => plan(a)?, "confirm" => confirm(a)?, "transfer_plan" => transfer_plan(a)?, _ => return Err(format!("Unknown github operation: remove_{name}")) };
    Ok((value, Vec::new()))
}
