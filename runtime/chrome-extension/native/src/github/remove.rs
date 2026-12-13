// SPDX-License-Identifier: AGPL-3.0-only
//! GH-08: ending a project's GitHub storage and handing it over (decisions of 9 December 2026). `github_unlink` disconnects (no network);
//! `github_delete` deletes the repository on GitHub (owner only, typed name); `github_transfer` hands the repository to a co-owner, who must
//! accept on GitHub; `github_removal` tells the browser what is possible and how a transfer stands. Rules:
//! - the repository is always found by its immutable id (`repository`), and the signed-in account must be the owner GitHub names now;
//! - the journal says "deleting" / "transfer" before the request, and an uncertain answer leaves it there for a retry, never as success;
//! - 404 or lost access is never proof of deletion: the link and this computer's files stay and the answer is "incomplete";
//! - every end of a link bumps the project's save generation (kept in the journal, surviving the link). A save staged earlier carries the
//!   generation it started under and is refused, before it can write anything, when the number changed;
//! - nothing here creates a repository (only `github_provision` does) or touches another participant's copy.
use super::*;
use super::sync::parts;

fn same(a: &str, b: &str) -> bool { a.eq_ignore_ascii_case(b) } // GitHub logins are case-insensitive
/// The save generation of a journal entry; a project that was never unlinked or deleted is at 0.
pub(super) fn generation(entry: &Value) -> u64 { entry["generation"].as_u64().unwrap_or(0) }
/// `fresh` (a new entry that replaces `old`) carrying the generation across, so ending a link and linking again never reuses an old number.
pub(super) fn keeping(old: &Value, mut fresh: Value) -> Value {
    if let Some(g) = old["generation"].as_u64() { fresh["generation"] = json!(g); }
    fresh
}
/// GitHub's own reason for a refusal, bounded and without control characters (its text carries no credentials).
fn reason(answer: &Value) -> String { answer["message"].as_str().unwrap_or("no reason given").chars().filter(|c| !c.is_control()).take(200).collect() }

impl Github {
    /// A save that started under `generation` may go on only while the project is still linked under that same generation.
    pub(super) fn still_linked(&self, project: &str, journal: &Value, generation: u64) -> Result<(), String> {
        if journal[project]["state"] == "bound" && self::generation(&journal[project]) == generation { return Ok(()); }
        Err(self.fail("permission", None, "This project was disconnected from GitHub or deleted there while it was being saved. Nothing was published"))
    }
    /// The journal entry of a project linked to a repository: bound, or being deleted (an unfinished deletion can be retried).
    fn linked(&self, project: &str) -> Result<Value, String> {
        if !valid_project(project) { return Err("Invalid project".into()); }
        let entry = self.read_journal()[project].clone();
        if !matches!(entry["state"].as_str(), Some("bound" | "deleting")) || !entry["repository_id"].is_u64() { return Err("This project is not linked to a GitHub repository".into()); }
        parts(entry["full_name"].as_str().unwrap_or(""))?; Ok(entry)
    }
    /// End the link: the entry shrinks to its bumped generation, then a save staged for this project is dropped.
    fn end_link(&mut self, project: &str, journal: &mut Value) -> Result<(), String> {
        journal[project] = json!({"generation": generation(&journal[project]) + 1});
        self.write_journal(journal)?; self.forget(project);
        if self.push.as_ref().is_some_and(|s| s.project == project) { self.push = None; }
        Ok(())
    }

    /// What the removal dialog and the transfer row need. Network only while the project is linked; an unreachable GitHub is reported
    /// (`reachable: false`, `note`) rather than failing, so that the choices that need no GitHub stay available. A transfer that GitHub now
    /// shows as finished is cleared from the journal and reported once as `transfer: {state: "done"}`.
    pub(super) fn removal(&self, project: &str) -> Result<Value, String> {
        if !valid_project(project) { return Err("Invalid project".into()); }
        let entry = self.read_journal()[project].clone();
        let me = self.credentials().and_then(|c| c["login"].as_str().map(String::from)).filter(|l| valid_login(l));
        let mut out = json!({"state": entry["state"], "linked": entry["state"].is_string(), "repository": entry["full_name"], "me": me, "owner": null, "name": null, "reachable": false, "note": null, "transfer": entry["transfer"]});
        if let Ok(entry) = self.linked(project) {
            match self.repository(project, &entry, false).and_then(|(full, _)| parts(&full).map(|(o, n)| (o.to_string(), n.to_string(), full.clone()))) {
                Ok((owner, name, full)) => {
                    out["reachable"] = json!(true); out["owner"] = json!(owner); out["name"] = json!(name); out["repository"] = json!(full);
                    if entry["transfer"]["to"].as_str().is_some_and(|to| same(to, &owner)) {
                        let mut journal = self.read_journal(); if let Some(map) = journal[project].as_object_mut() { map.remove("transfer"); }
                        self.write_journal(&journal)?; out["transfer"] = json!({"state": "done", "to": owner});
                    }
                },
                Err(error) => out["note"] = json!(error),
            }
        }
        Ok(out)
    }

    /// Disconnect: this computer forgets the repository and stops saving. GitHub and the local project are untouched. No network.
    pub(super) fn unlink(&mut self, project: &str) -> Result<Value, String> {
        if !valid_project(project) { return Err("Invalid project".into()); }
        let mut journal = self.read_journal();
        if !journal[project]["state"].is_string() { return Ok(json!({"unlinked": false})); } // never linked, or already disconnected
        self.end_link(project, &mut journal)?;
        Ok(json!({"unlinked": true}))
    }

    /// Delete the repository on GitHub. Only the account GitHub names as owner (by repository id) may, and only with the repository's current
    /// name typed exactly; otherwise nothing is sent. "deleting" is journaled before the request, and saves are invalidated at once. 204 ends the
    /// link; 404, a lost answer or an outage leave "deleting" for a retry (404 is not proof); a refusal puts the link back as it was.
    pub(super) fn delete(&mut self, value: &Value) -> Result<Value, String> {
        let (project, typed) = (field(value, "project")?, field(value, "confirm")?);
        let me = self.me()?; let entry = self.linked(project)?;
        let (full, _) = self.repository(project, &entry, true)?;
        let (owner, name) = parts(&full)?;
        if !same(owner, &me) { return Err(self.fail("permission", None, &format!("Only {owner}, who owns the repository, can delete it"))); }
        if typed != name { return Err(self.fail("permission", None, &format!("The name typed does not match the repository's name on GitHub ({name}). Nothing was deleted"))); }
        let mut journal = self.read_journal(); let was = journal[project].clone();
        journal[project]["state"] = json!("deleting"); journal[project]["generation"] = json!(generation(&was) + 1); journal[project]["deleting"] = json!({"at": now(), "repository": full});
        self.write_journal(&journal)?;
        if self.push.as_ref().is_some_and(|s| s.project == project) { self.push = None; }
        let (status, answer) = self.api("DELETE", &format!("/repos/{full}"), None)?; // an unreachable GitHub: still "deleting", retry
        match status {
            204 => { self.end_link(project, &mut journal)?; Ok(json!({"deleted": true, "repository": full})) },
            404 => Err(self.fail("permission", None, &format!("GitHub could not confirm the deletion of {full} (404). It may or may not have happened; nothing local was changed. Retry, or disconnect this project"))),
            _ => { // refused (no admin right, or the app may not delete): the repository is as it was, saving can resume (a retry started from "deleting")
                let mut back = was; back["state"] = json!("bound"); if let Some(map) = back.as_object_mut() { map.remove("deleting"); }
                journal[project] = keeping(&journal[project], back); self.write_journal(&journal)?;
                Err(if status == 403 { self.fail("permission", None, &format!("GitHub did not allow deleting {full}: {}. Nothing was deleted", reason(&answer))) } else { format!("GitHub refused to delete {full} ({status}). Nothing was deleted") })
            },
        }
    }

    /// Take back a deletion that has not happened: only while GitHub shows the repository (found by id) and the account still owns it. Saving resumes.
    pub(super) fn resume(&mut self, project: &str) -> Result<Value, String> {
        let me = self.me()?; let entry = self.linked(project)?;
        if entry["state"] != "deleting" { return Ok(json!({"resumed": false})); }
        let (full, _) = self.repository(project, &entry, true)?; // 404 or lost access is an error here: it proves nothing
        if !same(parts(&full)?.0, &me) { return Err(self.fail("permission", None, "This account no longer owns the repository")); }
        let mut journal = self.read_journal(); journal[project]["state"] = json!("bound");
        if let Some(map) = journal[project].as_object_mut() { map.remove("deleting"); }
        self.write_journal(&journal)?; Ok(json!({"resumed": true}))
    }

    /// Hand the repository to a co-owner. Owner only; the new owner must be a direct collaborator with write access on GitHub now. The journal
    /// says "transfer" before the request. GitHub answers 202 and the new owner must accept on GitHub; until `removal` shows the new owner by
    /// repository id the transfer is incomplete and a retry (same person) finishes or repeats it. Nothing is transferred by this answer alone.
    pub(super) fn transfer(&mut self, value: &Value) -> Result<Value, String> {
        let (project, to) = (field(value, "project")?, field(value, "new_owner")?);
        if !valid_login(to) { return Err("Invalid GitHub login".into()); }
        let me = self.me()?; let entry = self.bound(project)?;
        let earlier = entry["transfer"].clone();
        if earlier["to"].as_str().is_some_and(|t| !same(t, to)) { return Err(format!("The transfer to {} is not finished yet. Retry that one first", earlier["to"].as_str().unwrap_or(""))); }
        let (full, _) = self.repository(project, &entry, true)?;
        let (owner, _) = parts(&full)?;
        if same(owner, to) && !earlier.is_object() { return Err("You already own this repository".into()); }
        if same(owner, to) { // GitHub shows the new owner already
            let mut journal = self.read_journal(); if let Some(map) = journal[project].as_object_mut() { map.remove("transfer"); } self.write_journal(&journal)?;
            return Ok(json!({"done": true, "owner": owner}));
        }
        if !same(owner, &me) { return Err(self.fail("permission", None, &format!("Only {owner}, who owns the repository, can transfer it"))); }
        let (status, rows) = self.api("GET", &format!("/repos/{full}/collaborators?affiliation=direct&per_page=100"), None)?;
        let rows = rows.as_array().filter(|_| status == 200).ok_or_else(|| format!("GitHub could not list the co-owners ({status}). Nothing was transferred"))?;
        if !rows.iter().any(|r| r["login"].as_str().is_some_and(|l| same(l, to)) && r["permissions"]["push"] == true) { return Err(format!("{to} is not a co-owner of this project. Add them as a co-owner first")); }
        let set = |gh: &Github, transfer: Option<Value>| -> Result<(), String> {
            let mut journal = gh.read_journal();
            match transfer { Some(t) => journal[project]["transfer"] = t, None => { if let Some(map) = journal[project].as_object_mut() { map.remove("transfer"); } } }
            gh.write_journal(&journal)
        };
        let mut record = json!({"to": to, "state": "sending", "at": earlier["at"].as_u64().unwrap_or_else(now)});
        set(self, Some(record.clone()))?;
        let (status, answer) = self.api("POST", &format!("/repos/{full}/transfer"), Some(&json!({"new_owner": to})))?; // an outage: "sending" stays
        match status {
            202 => { record["state"] = json!("pending"); set(self, Some(record))?; Ok(json!({"pending": true, "to": to})) },
            404 => Err(self.fail("permission", None, &format!("GitHub could not confirm the transfer ({status}). It may or may not have started; retry"))),
            422 if earlier.is_object() && { let r = reason(&answer).to_ascii_lowercase(); r.contains("pending") || r.contains("in progress") } => { record["state"] = json!("pending"); set(self, Some(record))?; Ok(json!({"pending": true, "to": to})) }, // already under way: waiting for the answer on GitHub
            _ => {
                set(self, earlier.is_object().then_some(earlier))?;
                Err(if status == 403 { self.fail("permission", None, &format!("GitHub did not allow the transfer: {}", reason(&answer))) } else { format!("GitHub did not accept the transfer ({status}): {}. Nothing was transferred", reason(&answer)) })
            },
        }
    }
}
