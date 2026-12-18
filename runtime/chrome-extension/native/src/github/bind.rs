// SPDX-License-Identifier: AGPL-3.0-only
//! GH-04: finding the LaTeX Local projects an account can open, and linking a local project to one by stable ids (the project UUID and GitHub's
//! numeric repository id). The rules (marker schema, what may be linked) are latex-core's `binding`; this file makes the requests. Access is
//! checked again by id on every use (`reach`), so a rename or transfer is followed and revoked access refuses before anything is read or written.
use super::*;
use latex_core::{binding::{bind_check, marker_state, project_id_ok}, github::is_sha256};
use super::sync::{branch_ok, parts};
use std::collections::HashSet;

const PAGES: u32 = 2; // 200 repositories, most recently updated first; more is reported as `truncated`
const MARKER_MAX: u64 = 4096;

impl Github {
    /// The repository with this numeric id as the signed-in account sees it now: must still exist, be private and readable (writable when `write`).
    /// Returns its current full name and default branch. `recorded` is only used in messages.
    pub(super) fn reach(&self, id: u64, recorded: &str, write: bool) -> Result<(String, String), String> {
        let (status, repo) = self.api("GET", &format!("/repositories/{id}"), None)?;
        if status != 200 { return Err(self.fail("permission", None, &format!("GitHub cannot find or open {recorded} ({status}). It may have been deleted, or your access changed. Nothing local was changed"))); }
        if repo["id"] != id { return Err(self.fail("permission", None, &format!("{recorded} is no longer the repository this project was linked to. Nothing was changed"))); }
        let full = repo["full_name"].as_str().filter(|f| parts(f).is_ok()).ok_or("Invalid GitHub response")?;
        if repo["private"] != true { return Err(self.fail("permission", None, &format!("{full} is no longer private; nothing was opened or uploaded"))); }
        if repo["permissions"]["pull"] == false { return Err(self.fail("permission", None, &format!("You can no longer read {full}"))); }
        if write && repo["permissions"]["push"] == false { return Err(self.fail("permission", None, &format!("You no longer have write access to {full}"))); }
        let branch = repo["default_branch"].as_str().filter(|b| branch_ok(b)).ok_or("GitHub did not name the repository's main branch")?;
        Ok((full.to_string(), branch.to_string()))
    }
    /// The marker a repository's contents answer carries: None when there is none (not a LaTeX Local repository) or it cannot be read.
    fn marker_in(status: u16, content: &Value) -> Option<Value> {
        if status != 200 || content["size"].as_u64().is_none_or(|n| n > MARKER_MAX) { return None; }
        content["content"].as_str().and_then(|c| STANDARD.decode(c.replace('\n', "")).ok()).and_then(|b| serde_json::from_slice(&b).ok())
    }
    /// The marker of a repository's default branch (see `marker_in`).
    fn marker_of(&self, full: &str) -> Result<Option<Value>, String> {
        let (status, content) = self.api("GET", &format!("/repos/{full}/contents/{MARKER}"), None)?;
        Ok(Self::marker_in(status, &content))
    }

    /// Repositories of the account and those it collaborates on that carry a LaTeX Local marker, with what the marker says. Nothing is opened or linked.
    pub(super) fn discover(&self) -> Result<Value, String> {
        let (mut seen, mut found, mut listed, mut truncated) = (HashSet::new(), Vec::new(), 0u32, false);
        for page in 1..=PAGES {
            let (status, list) = self.api("GET", &format!("/user/repos?affiliation=owner,collaborator&sort=pushed&per_page=100&page={page}"), None)?;
            let list = list.as_array().filter(|_| status == 200).ok_or_else(|| format!("GitHub could not list your repositories ({status})"))?;
            let mut repos = Vec::new();
            for repo in list {
                let (Some(id), Some(full)) = (repo["id"].as_u64(), repo["full_name"].as_str().filter(|f| parts(f).is_ok())) else { continue };
                listed += 1; if seen.insert(id) { repos.push((id, full, repo)); }
            }
            // the page's marker requests overlap (api_many: bounded, answers in the listing's order), so 200 repositories take seconds, not minutes
            let paths: Vec<String> = repos.iter().map(|(_, full, _)| format!("/repos/{full}/contents/{MARKER}")).collect();
            for ((id, full, repo), (status, content)) in repos.into_iter().zip(self.api_many(&paths)?) {
                let Some(marker) = Self::marker_in(status, &content) else { continue };
                let (state, project) = marker_state(&marker);
                if state == "none" { continue; }
                found.push(json!({"repository_id": id, "full_name": full, "private": repo["private"] == true, "pull": repo["permissions"]["pull"] != false, "push": repo["permissions"]["push"] != false, "marker": state, "project": project}));
            }
            truncated = page == PAGES && list.len() == 100;
            if list.len() < 100 { break; }
        }
        Ok(json!({"repositories": found, "examined": listed, "truncated": truncated}))
    }

    /// Link a project to a repository by id. A link is never changed or doubled (`bind_check`); the repository's marker must name this project and be
    /// a version this one knows. With `commit`/`digest` (the verified snapshot the page just opened or compared), that commit becomes the base of later
    /// saves, but only while it is still the repository's head; without them the first save stays blocked until the project is reconciled (GH-06).
    pub(super) fn adopt(&mut self, value: &Value) -> Result<Value, String> {
        let project = field(value, "project")?;
        let id = value["repository_id"].as_u64().ok_or("Missing repository")?;
        if !valid_project(project) || !project_id_ok(project) { return Err("Invalid project".into()); }
        let mut journal = self.read_journal();
        if journal[project]["state"].is_string() && journal[project]["state"] != "bound" { return Err("This project is still being created on GitHub".into()); }
        let links: Vec<(String, u64)> = journal.as_object().into_iter().flatten().filter(|(_, e)| e["state"] == "bound").filter_map(|(p, e)| Some((p.clone(), e["repository_id"].as_u64()?))).collect();
        bind_check(&links, project, id)?;
        let (full, branch) = self.reach(id, "this repository", false)?;
        let marker = self.marker_of(&full)?.ok_or("This repository has no LaTeX Local project marker")?;
        let (state, found) = marker_state(&marker);
        if state != "compatible" || found != Some(project) { return Err("This repository belongs to a different project, or to a version of LaTeX Local this one does not know. Nothing was linked".into()); }
        let (owner, name) = parts(&full)?;
        let mut entry = if journal[project]["state"] == "bound" { journal[project].clone() } else { super::remove::keeping(&journal[project], json!({"state": "bound", "repository_id": id})) };
        entry["name"] = json!(name); entry["owner"] = json!(owner); entry["full_name"] = json!(full);
        if let Some(commit) = value["commit"].as_str() {
            let digest = value["digest"].as_str().filter(|d| is_sha256(d)).ok_or("Invalid snapshot digest")?;
            if self.head(&full, &branch)? != commit { return Err(self.fail("conflict", None, "The repository changed while it was being opened. Nothing was linked; open it again")); }
            entry["head"] = json!(commit); entry["digest"] = json!(digest);
        }
        journal[project] = entry.clone(); self.write_journal(&journal)?;
        Ok(entry)
    }
}
