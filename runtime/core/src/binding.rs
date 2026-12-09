// SPDX-License-Identifier: AGPL-3.0-only
//! GH-04 project binding: the pure rules for finding a LaTeX Local project in a repository and for linking it to a local project. A link is
//! made of two stable ids, the project UUID (the local project id, also written in the repository's `.latex-local/project.json`) and GitHub's
//! numeric repository id, never a repository name, so a rename or transfer neither breaks nor duplicates it. Reading the marker, calling GitHub,
//! the local store and the journal are I/O and stay in the helper and the page; they ask these functions what is allowed.
//! Rule that every function keeps: nothing here may lead to local work being replaced. The most it allows is a new local copy or a link.
use serde_json::{json, Value};

pub const FORMAT: &str = "latex-local-project";
pub const VERSION: u64 = 1;

/// A project UUID as `crypto.randomUUID()` writes it: lowercase, so two spellings never name two projects.
pub fn project_id_ok(v: &str) -> bool {
    v.len() == 36 && v.bytes().enumerate().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == b'-' } else { c.is_ascii_digit() || (b'a'..=b'f').contains(&c) })
}

/// What a repository's marker file says: "none" (not a LaTeX Local project), "compatible" (this version can open it), "schema" (a format
/// version this version does not know: inspect only) or "invalid" (ours by name, but unusable). The project id comes back only when compatible.
pub fn marker_state(m: &Value) -> (&'static str, Option<&str>) {
    if m["format"] != FORMAT { return ("none", None); }
    let project = m["project"].as_str().filter(|p| project_id_ok(p));
    match m["version"].as_u64() { Some(VERSION) if project.is_some() => ("compatible", project), Some(v) if v != VERSION => ("schema", None), _ => ("invalid", None) }
}

/// May `project` be linked to `repository` given the links this computer already has (project, repository id)? Ok(true): this very link exists.
/// Ok(false): both are free. A link is never changed or doubled: a second repository for one project, or a second project for one repository, is refused.
pub fn bind_check(bindings: &[(String, u64)], project: &str, repository: u64) -> Result<bool, String> {
    if bindings.iter().any(|(p, r)| p == project && *r == repository) { return Ok(true); }
    if bindings.iter().any(|(p, _)| p == project) { return Err("This project is already linked to a different repository on this computer. A link never changes".into()); }
    if bindings.iter().any(|(_, r)| *r == repository) { return Err("This repository is already linked to a different project on this computer".into()); }
    Ok(false)
}

/// What to offer for one discovered repository. entry: { repository_id, private, pull, marker ("none"/"compatible"/"schema"/"invalid"), project, claims }
/// (`claims`: other discovered repositories that carry the same project id). bindings: [{project, repository_id}]. local: ids of the projects stored here.
/// same: whether the local project with this id has the same files as the repository (null until it was compared).
/// Actions: open_existing (go to the linked local project), open_copy (a new local copy with this id, then linked), compare (a local project with this
/// id exists but is not linked: compare before linking), link_existing (identical content: link, change nothing), separate_copy (it differs: the
/// repository's version opens as an unlinked, separate copy), inspect (listed with the reason; nothing can be opened or linked).
pub fn plan(entry: &Value, bindings: &[(String, u64)], local: &[&str], same: Option<bool>) -> (&'static str, String) {
    let no = |why: &str| ("inspect", why.to_string());
    match entry["marker"].as_str() {
        Some("compatible") => {}
        Some("schema") => return no("Made by a version of LaTeX Local this one does not know. Nothing was opened or changed"),
        _ => return no("The project marker in this repository is not valid. Nothing was opened or changed"),
    }
    if entry["private"] != true { return no("This repository is not private, so it is not opened"); }
    if entry["pull"] != true { return no("You cannot read this repository (your access may have been removed)"); }
    let (Some(project), Some(repository)) = (entry["project"].as_str().filter(|p| project_id_ok(p)), entry["repository_id"].as_u64()) else { return no("The project marker in this repository is not valid. Nothing was opened or changed") };
    let here = local.contains(&project);
    match bind_check(bindings, project, repository) {
        Err(why) => no(&why),
        Ok(true) => (if here { "open_existing" } else { "open_copy" }, String::new()),
        Ok(false) if entry["claims"].as_u64().unwrap_or(0) > 0 => no("Another repository carries the same project id, so neither is linked automatically"),
        Ok(false) if !here => ("open_copy", String::new()),
        Ok(false) => match same {
            Some(true) => ("link_existing", String::new()),
            Some(false) => ("separate_copy", "The project here differs from the one on GitHub. It was not linked and nothing was changed here; the GitHub version can open as a separate copy".into()),
            None => ("compare", String::new()),
        },
    }
}

fn pairs(v: &Value) -> Result<Vec<(String, u64)>, String> {
    v.as_array().ok_or("Invalid links")?.iter().map(|b| Ok((b["project"].as_str().ok_or("Invalid links")?.to_string(), b["repository_id"].as_u64().ok_or("Invalid links")?))).collect()
}

pub fn call(name: &str, args: &Value, _bytes: &[u8]) -> crate::Output {
    let value = match name {
        "marker" => { let (state, project) = marker_state(&args["marker"]); json!({"state": state, "project": project}) }
        "bind_check" => json!({"existing": bind_check(&pairs(&args["bindings"])?, args["project"].as_str().ok_or("Invalid project")?, args["repository_id"].as_u64().ok_or("Invalid repository")?)?}),
        "plan" => {
            let local: Vec<&str> = args["local"].as_array().ok_or("Invalid project list")?.iter().filter_map(Value::as_str).collect();
            let (action, reason) = plan(&args["entry"], &pairs(&args["bindings"])?, &local, args["same"].as_bool());
            json!({"action": action, "reason": reason})
        }
        _ => return Err(format!("Unknown binding operation: {name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "12345678-1234-4234-8234-123456789abc";
    const B: &str = "22345678-1234-4234-8234-123456789abc";
    fn entry(over: Value) -> Value {
        let mut e = json!({"repository_id": 7, "private": true, "pull": true, "marker": "compatible", "project": A, "claims": 0});
        for (k, v) in over.as_object().unwrap() { e[k] = v.clone(); }
        e
    }
    #[test]
    fn markers_are_classified() {
        assert_eq!(marker_state(&json!({"format": FORMAT, "version": 1, "project": A})), ("compatible", Some(A)));
        assert_eq!(marker_state(&json!({"format": FORMAT, "version": 2, "project": A})), ("schema", None));
        assert_eq!(marker_state(&json!({"format": FORMAT, "version": 0})), ("schema", None));
        for bad in [json!({"format": FORMAT, "version": 1, "project": "ABCDEFAB-1234-4234-8234-123456789abc"}), json!({"format": FORMAT, "version": "1", "project": A}), json!({"format": FORMAT, "version": 1}), json!({"format": FORMAT, "version": 1.5, "project": A})] {
            assert_eq!(marker_state(&bad), ("invalid", None), "{bad}");
        }
        for other in [json!(null), json!("x"), json!({"format": "other"}), json!([1])] { assert_eq!(marker_state(&other), ("none", None)); }
    }
    #[test]
    fn a_link_is_never_changed_or_doubled() {
        let links = vec![(A.to_string(), 7u64)];
        assert_eq!(bind_check(&links, A, 7), Ok(true));
        assert_eq!(bind_check(&links, B, 8), Ok(false));
        assert!(bind_check(&links, A, 8).unwrap_err().contains("already linked to a different repository"));
        assert!(bind_check(&links, B, 7).unwrap_err().contains("already linked to a different project"));
        assert_eq!(bind_check(&[], A, 7), Ok(false));
    }
    #[test]
    fn what_is_offered_never_replaces_local_work() {
        let links = vec![(A.to_string(), 7u64)];
        let p = |e: Value, l: &[(String, u64)], local: &[&str], same: Option<bool>| plan(&e, l, local, same).0;
        assert_eq!(p(entry(json!({})), &[], &[], None), "open_copy"); // a new computer: nothing here yet
        assert_eq!(p(entry(json!({})), &links, &[A], None), "open_existing"); // renamed or transferred: same ids, same local project
        assert_eq!(p(entry(json!({})), &links, &[], None), "open_copy"); // linked earlier, local copy gone
        assert_eq!(p(entry(json!({})), &[], &[A], None), "compare"); // same id here, not linked: never overwritten, compared first
        assert_eq!(p(entry(json!({})), &[], &[A], Some(true)), "link_existing");
        assert_eq!(p(entry(json!({})), &[], &[A], Some(false)), "separate_copy");
        assert_eq!(p(entry(json!({"repository_id": 9})), &links, &[A], None), "inspect"); // the project is linked to another repository
        assert_eq!(p(entry(json!({"project": B})), &links, &[], None), "inspect"); // the repository is linked to another project
        assert_eq!(p(entry(json!({"claims": 1})), &[], &[A], None), "inspect"); // two repositories claim one id
        assert_eq!(p(entry(json!({"marker": "schema"})), &[], &[], None), "inspect");
        assert_eq!(p(entry(json!({"marker": "invalid"})), &[], &[], None), "inspect");
        assert_eq!(p(entry(json!({"private": false})), &[], &[], None), "inspect");
        assert_eq!(p(entry(json!({"pull": false})), &links, &[A], None), "inspect"); // revoked access never opens anything
        assert_eq!(p(entry(json!({"project": "not-a-uuid"})), &[], &[], None), "inspect");
        assert!(plan(&entry(json!({"marker": "schema"})), &[], &[], None).1.contains("does not know"));
        let (action, reason) = plan(&entry(json!({})), &[], &[A], Some(false)); assert_eq!(action, "separate_copy"); assert!(reason.contains("not linked"));
    }
    #[test]
    fn the_dispatch_routes_and_refuses_bad_arguments() {
        let r = call("plan", &json!({"entry": entry(json!({})), "bindings": [{"project": A, "repository_id": 7}], "local": [A]}), &[]).unwrap().0;
        assert_eq!(r["action"], "open_existing");
        assert!(call("plan", &json!({"entry": entry(json!({})), "bindings": [{"project": A}], "local": []}), &[]).is_err());
        assert_eq!(call("marker", &json!({"marker": {"format": FORMAT, "version": 1, "project": A}}), &[]).unwrap().0["state"], "compatible");
        assert!(call("bind_check", &json!({"bindings": [{"project": A, "repository_id": 7}], "project": A, "repository_id": 8}), &[]).is_err());
        assert!(call("nope", &Value::Null, &[]).is_err());
    }
}
