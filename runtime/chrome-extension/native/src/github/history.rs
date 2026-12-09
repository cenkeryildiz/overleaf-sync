// SPDX-License-Identifier: AGPL-3.0-only
//! GH-07: the recent saved versions (commits of the default branch) of the BOUND project's repository, for the History panel and the agent tools.
//! Read access is enough. The repository is found again by its immutable id on every call (`repository`), so a project that lost its access or
//! was never bound is refused before any listing is requested. Everything GitHub says is untrusted text: each field is checked and bounded here,
//! and an entry with a field that is not valid is left out rather than repaired. Reading a version's files is `github_pull` with `commit`.
use super::*;
use latex_core::{github::history::{is_commit, page}, policy::text::is_hidden};

const NAME: usize = 100;
const MESSAGE: usize = 200;

/// A date as Git writes it: `2026-12-09T14:03:22Z` or with an offset, optionally with a fraction of a second.
fn iso(date: &str) -> bool {
    let Some((day, time)) = date.split_once('T').filter(|_| date.is_ascii() && date.len() <= 35) else { return false };
    let shape = |s: &str, p: &str| s.len() == p.len() && s.bytes().zip(p.bytes()).all(|(c, p)| if p == b'9' { c.is_ascii_digit() } else { c == p });
    let num = |s: &str| s.parse::<u32>().unwrap_or(99);
    let (clock, mut zone) = (time.get(..8).unwrap_or(""), time.get(8..).unwrap_or(""));
    if let Some(rest) = zone.strip_prefix('.') { let digits = rest.bytes().take_while(u8::is_ascii_digit).count(); if !(1..=9).contains(&digits) { return false; } zone = &rest[digits..]; }
    shape(day, "9999-99-99") && shape(clock, "99:99:99") && (zone == "Z" || shape(zone, "+99:99") || shape(zone, "-99:99"))
        && (1..=12).contains(&num(&day[5..7])) && (1..=31).contains(&num(&day[8..])) && num(&clock[..2]) < 24 && num(&clock[3..5]) < 60 && num(&clock[6..]) <= 60
}
/// A person's name or login as shown: at most 100 characters, nothing invisible.
fn plain(text: &str) -> bool { !text.is_empty() && text.chars().count() <= NAME && !text.chars().any(is_hidden) }

/// One entry of GitHub's commit list as `{commit, date, by, message}`, or None when a field cannot be trusted.
fn checkpoint(c: &Value) -> Option<Value> {
    let commit = c["sha"].as_str().filter(|s| is_commit(s))?;
    let date = c["commit"]["author"]["date"].as_str().or(c["commit"]["committer"]["date"].as_str()).filter(|d| iso(d))?;
    let by = c["author"]["login"].as_str().filter(|l| valid_login(l)).or(c["commit"]["author"]["name"].as_str().filter(|n| plain(n)));
    let message: String = c["commit"]["message"].as_str().unwrap_or("").lines().next().unwrap_or("").chars().filter(|c| !is_hidden(*c)).take(MESSAGE).collect();
    Some(json!({"commit": commit, "date": date, "by": by, "message": message}))
}

impl Github {
    /// `{project, page?, per_page?}` -> `{checkpoints, more}`: newest first; `more` is true only when a further version exists (one extra, cheap request).
    pub(super) fn history(&self, value: &Value) -> Result<Value, String> {
        let (page, per_page) = page(value)?;
        let project = field(value, "project")?;
        let entry = self.bound(project)?; let (full, branch) = self.repository(project, &entry, false)?;
        let list = self.commits(&full, &branch, per_page, page)?;
        let more = list.len() as u64 == per_page && !self.commits(&full, &branch, 1, page * per_page + 1)?.is_empty(); // the version just after this page
        Ok(json!({"checkpoints": list.iter().filter_map(checkpoint).collect::<Vec<_>>(), "more": more}))
    }
    fn commits(&self, full: &str, branch: &str, per_page: u64, page: u64) -> Result<Vec<Value>, String> {
        let (status, list) = self.api("GET", &format!("/repos/{full}/commits?sha={branch}&per_page={per_page}&page={page}"), None)?;
        match status {
            200 => list.as_array().cloned().ok_or_else(|| "Invalid GitHub response".to_string()),
            404 | 403 => Err(self.fail("permission", None, &format!("GitHub did not show the saved versions of {full} ({status}). Your access may have changed"))),
            409 => Ok(Vec::new()), // an empty repository has no commits
            _ => Err(format!("GitHub could not list the saved versions ({status})")),
        }
    }
}
