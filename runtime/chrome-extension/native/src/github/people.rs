// SPDX-License-Identifier: AGPL-3.0-only
//! GH-05: co-owners of a project on a personal repository. The owner's account holds the repository; a co-owner is a GitHub write collaborator
//! (permission "push"), and only the owner can add or remove one (a collaborator cannot invite). Viewers stay session-only and never touch GitHub.
//! Every change is journaled under journal[project]["access"] before the request, access is re-checked by repository id (`repository`) first,
//! and the answers carry no credentials. The browser's live-room member key is stored opaquely and grants nothing by itself.
use super::*;
use super::sync::parts;

const LIST_MAX: usize = 100;
const ACCESS_MAX: usize = 20; // journal entries per project, including removals still waiting for their other half
const OFFERS_MAX: usize = 50;

fn is_same(a: &str, b: &str) -> bool { a.eq_ignore_ascii_case(b) } // GitHub logins are case-insensitive
fn member_of(value: &Value) -> Result<Option<String>, String> {
    match &value["member"] {
        Value::Null => Ok(None),
        Value::String(m) if (1..=100).contains(&m.len()) && m.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') => Ok(Some(m.clone())),
        _ => Err("Invalid member key".into()),
    }
}
/// What a request names, validated without any network use.
struct Request { project: String, login: String, member: Option<String>, entry: Value, me: String }

impl Github {
    pub(super) fn me(&self) -> Result<String, String> {
        self.credentials().and_then(|c| c["login"].as_str().map(String::from)).filter(|l| valid_login(l)).ok_or_else(|| self.fail("auth", None, "Sign in to GitHub first"))
    }
    fn access(&self, project: &str) -> serde_json::Map<String, Value> { self.read_journal()[project]["access"].as_object().cloned().unwrap_or_default() }
    /// Set (or, with None, drop) one journal entry, rereading the journal so nothing else in it is overwritten.
    fn put_access(&self, project: &str, key: &str, entry: Option<Value>) -> Result<(), String> {
        let mut journal = self.read_journal(); let mut map = journal[project]["access"].as_object().cloned().unwrap_or_default();
        match entry { Some(e) => { map.insert(key.into(), e); }, None => { map.remove(key); } }
        journal[project]["access"] = Value::Object(map); self.write_journal(&journal)
    }
    fn prepare(&self, value: &Value) -> Result<Request, String> {
        let (project, login) = (field(value, "project")?, field(value, "login")?);
        if !valid_login(login) { return Err("Invalid GitHub login".into()); }
        let member = member_of(value)?; let me = self.me()?; let entry = self.bound(project)?;
        if is_same(login, &me) || is_same(login, entry["owner"].as_str().unwrap_or("")) { return Err("The owner's own account cannot be added or removed".into()); }
        Ok(Request { project: project.into(), login: login.into(), member, entry, me })
    }
    /// Access is rechecked by repository id (a lost repository, transfer or loss of write access refuses here), and only the account that owns
    /// the repository may go on. Returns the repository's current full name.
    fn owner_check(&self, r: &Request, verb: &str) -> Result<String, String> {
        let (full, _) = self.repository(&r.project, &r.entry, true)?;
        let owner = parts(&full)?.0;
        if !is_same(owner, &r.me) { return Err(self.fail("permission", None, &format!("Only {owner}, who owns the repository, can {verb} co-owners"))); }
        if is_same(owner, &r.login) { return Err("The owner's own account cannot be added or removed".into()); }
        Ok(full)
    }
    fn denied(&self, status: u16, what: &str) -> String {
        if status == 403 { self.fail("permission", None, &format!("GitHub did not allow {what} (403)")) } else { format!("GitHub refused to {what} ({status}). Try again") }
    }

    /// Who has access now: the repository's direct collaborators and open invitations (null when GitHub does not show a list to this account),
    /// and this computer's journal of changes in progress.
    pub(super) fn people(&self, project: &str) -> Result<Value, String> {
        let me = self.me()?; let entry = self.bound(project)?;
        let (full, _) = self.repository(project, &entry, false)?;
        let owner = parts(&full)?.0.to_string();
        let list = |path: String| -> Result<Option<Vec<Value>>, String> {
            let (status, rows) = self.api("GET", &path, None)?;
            Ok(rows.as_array().filter(|_| status == 200).cloned())
        };
        let collaborators = list(format!("/repos/{full}/collaborators?affiliation=direct&per_page=100"))?.map(|rows| rows.iter().filter_map(|r| {
            let login = r["login"].as_str().filter(|l| valid_login(l))?;
            Some(json!({"login": login, "admin": r["permissions"]["admin"] == true, "push": r["permissions"]["push"] == true}))
        }).take(LIST_MAX).collect::<Vec<_>>());
        let invitations = list(format!("/repos/{full}/invitations?per_page=100"))?.map(|rows| rows.iter().filter_map(|r| {
            Some(json!({"id": r["id"].as_u64()?, "login": r["invitee"]["login"].as_str().filter(|l| valid_login(l))?}))
        }).take(LIST_MAX).collect::<Vec<_>>());
        Ok(json!({"owner": owner, "me": me, "is_owner": is_same(&owner, &me), "collaborators": collaborators, "invitations": invitations, "access": self.access(project)}))
    }

    /// Add a co-owner as a write collaborator. The entry is journaled as "inviting" first; GitHub treats a repeated PUT as the same invitation,
    /// so a retry after a lost answer converges.
    pub(super) fn invite(&self, value: &Value) -> Result<Value, String> {
        let r = self.prepare(value)?;
        let access = self.access(&r.project);
        let key = access.keys().find(|k| is_same(k, &r.login)).cloned().unwrap_or_else(|| r.login.clone());
        let existing = access.get(&key);
        match existing.map(|e| e["state"].as_str().unwrap_or("")) {
            None | Some("inviting") => {},
            Some("removing") => return Err(format!("{} is still being removed; finish that first", r.login)),
            Some(_) => return Err(format!("{} already has access or an open invitation", r.login)),
        }
        if existing.is_none() && access.len() >= ACCESS_MAX { return Err(format!("At most {ACCESS_MAX} people can be added to one project")); }
        let full = self.owner_check(&r, "add")?;
        let member = r.member.clone().or_else(|| existing.and_then(|e| e["member"].as_str().map(String::from)));
        let mut entry = json!({"state": "inviting", "member": member, "at": now()});
        self.put_access(&r.project, &key, Some(entry.clone()))?;
        let (status, answer) = self.api("PUT", &format!("/repos/{full}/collaborators/{}", r.login), Some(&json!({"permission": "push"})))?;
        match status {
            201 => { entry["state"] = json!("invited"); if let Some(id) = answer["id"].as_u64() { entry["invitation"] = json!(id); } },
            204 => entry["state"] = json!("collaborator"),
            404 | 422 => { self.put_access(&r.project, &key, None)?; return Err(format!("GitHub has no account {}, or it cannot be added", r.login)); },
            _ => return Err(self.denied(status, &format!("add {}", r.login))),
        }
        self.put_access(&r.project, &key, Some(entry.clone()))?;
        Ok(entry)
    }

    /// Remove a co-owner from GitHub. The journal says "removing" first; a failed or unfinished half stays there and a retry finishes it. The entry
    /// is dropped only when GitHub is done and the live-room half (reported through `access_mark`) is done or was never needed.
    pub(super) fn remove(&self, value: &Value) -> Result<Value, String> {
        let r = self.prepare(value)?;
        let access = self.access(&r.project);
        let key = access.keys().find(|k| is_same(k, &r.login)).cloned().unwrap_or_else(|| r.login.clone());
        let existing = access.get(&key);
        let full = self.owner_check(&r, "remove")?;
        let member = r.member.clone().or_else(|| existing.and_then(|e| e["member"].as_str().map(String::from)));
        let resumed = existing.is_some_and(|e| e["state"] == "removing" && e["p2p"] == "done");
        let p2p = if resumed { "done" } else if member.is_some() { "pending" } else { "none" };
        let mut entry = json!({"state": "removing", "github": "pending", "p2p": p2p, "member": member, "at": now()});
        self.put_access(&r.project, &key, Some(entry.clone()))?;
        if let Err(error) = self.revoke(&full, &r.login) {
            entry["github"] = json!("failed"); let _ = self.put_access(&r.project, &key, Some(entry)); return Err(error);
        }
        entry["github"] = json!("done");
        self.settle(&r.project, &key, &r.login, entry)
    }
    /// Cancel an open invitation, then remove the collaborator; "not found" on either means it is already gone.
    fn revoke(&self, full: &str, login: &str) -> Result<(), String> {
        let (status, rows) = self.api("GET", &format!("/repos/{full}/invitations?per_page=100"), None)?;
        if status == 200 {
            for row in rows.as_array().into_iter().flatten().filter(|r| r["invitee"]["login"].as_str().is_some_and(|l| is_same(l, login))) {
                let Some(id) = row["id"].as_u64() else { continue };
                let (status, _) = self.api("DELETE", &format!("/repos/{full}/invitations/{id}"), None)?;
                if status != 204 && status != 404 { return Err(self.denied(status, &format!("cancel the invitation of {login}"))); }
            }
        }
        let (status, _) = self.api("DELETE", &format!("/repos/{full}/collaborators/{login}"), None)?;
        if status != 204 && status != 404 { return Err(self.denied(status, &format!("remove {login}"))); }
        Ok(())
    }
    fn settle(&self, project: &str, key: &str, login: &str, entry: Value) -> Result<Value, String> {
        if entry["github"] == "done" && entry["p2p"] != "pending" { self.put_access(project, key, None)?; return Ok(json!({"removed": true, "login": login})); }
        self.put_access(project, key, Some(entry.clone()))?; Ok(entry)
    }
    /// The browser reports that the live-room half of a removal is done. No network use.
    pub(super) fn access_mark(&self, value: &Value) -> Result<Value, String> {
        let (project, login) = (field(value, "project")?, field(value, "login")?);
        if !valid_project(project) || !valid_login(login) || value["p2p"] != "done" { return Err("Invalid request".into()); }
        let access = self.access(project);
        let (key, mut entry) = access.iter().find(|(k, e)| is_same(k, login) && e["state"] == "removing").map(|(k, e)| (k.clone(), e.clone())).ok_or("No removal is waiting for that person")?;
        entry["p2p"] = json!("done");
        self.settle(project, &key, login, entry)
    }

    /// Repository invitations addressed to the signed-in account (private repositories only); only these ids can be accepted.
    pub(super) fn invitations(&mut self) -> Result<Value, String> {
        let (status, rows) = self.api("GET", &format!("/user/repository_invitations?per_page={OFFERS_MAX}"), None)?;
        let rows = rows.as_array().filter(|_| status == 200).ok_or_else(|| format!("GitHub could not list your invitations ({status})"))?;
        let (mut offers, mut shown) = (Vec::new(), Vec::new());
        for row in rows.iter().take(OFFERS_MAX) {
            let (Some(id), Some(full)) = (row["id"].as_u64(), row["repository"]["full_name"].as_str().filter(|f| parts(f).is_ok())) else { continue };
            if row["repository"]["private"] != true { continue; }
            offers.push((id, full.to_string()));
            shown.push(json!({"id": id, "full_name": full, "inviter": row["inviter"]["login"].as_str().filter(|l| valid_login(l))}));
        }
        self.offers = offers;
        Ok(json!({"invitations": shown}))
    }
    /// Accept one listed invitation, on the user's explicit request.
    pub(super) fn accept(&mut self, value: &Value) -> Result<Value, String> {
        let id = value["id"].as_u64().ok_or("Missing invitation")?;
        let full = self.offers.iter().find(|(i, _)| *i == id).map(|(_, f)| f.clone()).ok_or("Unknown invitation; list invitations again")?;
        let (status, _) = self.api("PATCH", &format!("/user/repository_invitations/{id}"), None)?;
        match status {
            204 => { self.offers.retain(|(i, _)| *i != id); Ok(json!({"accepted": true, "full_name": full})) },
            404 => { self.offers.retain(|(i, _)| *i != id); Err("This invitation no longer exists; list invitations again".into()) },
            _ => Err(self.denied(status, "accept the invitation")),
        }
    }
}
