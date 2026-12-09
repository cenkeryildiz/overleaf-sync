// SPDX-License-Identifier: AGPL-3.0-only
//! GH-01: GitHub sign-in (device flow, public client ID only), credentials in the macOS Keychain, and idempotent creation of one
//! private repository per project. The browser never sees a token: it names an operation and a project, this helper builds the
//! only requests it allows (fixed hosts, repositories it bound itself) and returns results without credentials.
use serde_json::{json, Value};
use std::{cell::Cell, fs::{self, OpenOptions}, io::Write, path::PathBuf, process::{Command, Stdio}, time::{SystemTime, UNIX_EPOCH}};
use std::os::unix::fs::OpenOptionsExt;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
mod sync; // GH-02: snapshots, push and restore
mod bind; // GH-04: discovery of compatible repositories, links by stable ids
mod people; // GH-05: co-owners as write collaborators, invitations
mod remove; // GH-08: disconnect, delete on GitHub, transfer of ownership
mod history; // GH-07: recent saved versions of the bound project

/// The registered GitHub App's public client ID; empty until the app is registered (the helper then reports "not configured").
pub const CLIENT_ID: &str = "Iv23li58OKFtSnV2GFcN"; // the registered GitHub App "LaTeX Local Cenker" (public; device flow needs no secret)
const SERVICE: &str = "com.cenker.latex_local.github";
use latex_core::github::MARKER;

pub trait Http { fn call(&self, method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Result<(u16, Value), String>; }
pub trait Store { fn get(&self) -> Option<String>; fn set(&self, value: &str) -> Result<(), String>; fn delete(&self); }

/// macOS `/usr/bin/curl`; the whole request (URL, headers, token, body) goes on stdin as a curl config, never on the command line.
/// Redirects are not followed, so a token is only ever sent to the allowlisted host it was built for.
pub struct Curl;
/// A request body too large for the config line: a 0600 file in a fresh 0700 folder, removed when the request ends.
struct Spool { dir: PathBuf, path: PathBuf }
impl Spool {
    fn write(text: &str) -> Result<Self, String> {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("latex-local-gh-{}-{}-{}", std::process::id(), now(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(&dir).map_err(|_| "Private upload folder unavailable")?;
        let spool = Spool { path: dir.join("body"), dir }; // dropped (and removed) on every error below
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&spool.path).map_err(|_| "Private upload file unavailable")?;
        file.write_all(text.as_bytes()).map_err(|_| "Upload staging failed")?;
        Ok(spool)
    }
}
impl Drop for Spool { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.dir); } }
fn quote(value: &str) -> Result<String, String> {
    if value.chars().any(|c| c.is_control()) { return Err("Invalid request".into()); }
    Ok(format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"")))
}
impl Http for Curl {
    fn call(&self, method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Result<(u16, Value), String> {
        let text = body.map(Value::to_string).unwrap_or_default();
        // A large body (a project file) goes through a private file, not one huge config line; the time allowed grows with it.
        let spool = if text.len() > 1 << 20 { Some(Spool::write(&text)?) } else { None };
        let mut config = format!("url = {}\nrequest = {}\nsilent\nshow-error\nmax-time = {}\nmax-filesize = 134217728\nwrite-out = \"\\n%header{{retry-after}}\\n%header{{x-ratelimit-remaining}}\\n%header{{x-ratelimit-reset}}\\n%{{http_code}}\"\n", quote(url)?, quote(method)?, 30 + text.len() / 100_000);
        for header in ["Accept: application/json", "X-GitHub-Api-Version: 2022-11-28", "User-Agent: latex-local"] { config += &format!("header = {}\n", quote(header)?); }
        if let Some(token) = token { config += &format!("header = {}\n", quote(&format!("Authorization: Bearer {token}"))?); }
        if body.is_some() { config += &format!("header = \"Content-Type: application/json\"\ndata-binary = {}\n", match &spool { Some(file) => quote(&format!("@{}", file.path.display()))?, None => quote(&text)? }); }
        let mut child = Command::new("/usr/bin/curl").args(["--config", "-"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|_| "GitHub is unreachable: curl is unavailable")?;
        child.stdin.take().ok_or("GitHub request failed")?.write_all(config.as_bytes()).map_err(|_| "GitHub request failed")?;
        let output = child.wait_with_output().map_err(|_| "GitHub request failed")?;
        if !output.status.success() { return Err("GitHub is unreachable from this network".into()); }
        parse_output(&String::from_utf8_lossy(&output.stdout), now())
    }
}
/// curl's output: the body, then the Retry-After, rate-limit-remaining and rate-limit-reset headers and the status, one per line.
/// When GitHub is limiting requests (429, or 403 with a wait), the wait in seconds is added to the answer as `latex_local_retry_after`.
fn parse_output(text: &str, at: u64) -> Result<(u16, Value), String> {
    let mut tail = text.rsplitn(5, '\n');
    let (Some(code), Some(reset), Some(left), Some(retry), Some(body)) = (tail.next(), tail.next(), tail.next(), tail.next(), tail.next()) else { return Err("Invalid GitHub response".into()) };
    let status = code.trim().parse::<u16>().map_err(|_| "Invalid GitHub response")?;
    let mut answer = if body.trim().is_empty() { Value::Null } else { serde_json::from_str(body).map_err(|_| "Invalid GitHub response")? };
    if status == 403 || status == 429 {
        let wait = retry.trim().parse::<u64>().ok().or_else(|| (left.trim() == "0").then(|| reset.trim().parse::<u64>().ok()).flatten().map(|r| r.saturating_sub(at).max(1)));
        if let Some(wait) = wait { if answer.is_null() { answer = json!({}); } if let Some(object) = answer.as_object_mut() { object.insert("latex_local_retry_after".into(), json!(wait.min(86_400))); } }
    }
    Ok((status, answer))
}

/// The login Keychain; the item's access list names this helper, so another program reading it gets the system prompt.
pub struct Keychain;
impl Store for Keychain {
    fn get(&self) -> Option<String> { security_framework::passwords::get_generic_password(SERVICE, "default").ok().and_then(|b| String::from_utf8(b).ok()) }
    fn set(&self, value: &str) -> Result<(), String> { security_framework::passwords::set_generic_password(SERVICE, "default", value.as_bytes()).map_err(|_| "The Keychain refused to store the GitHub sign-in".into()) }
    fn delete(&self) { let _ = security_framework::passwords::delete_generic_password(SERVICE, "default"); }
}

struct Device { code: String, interval: u64 }
pub struct Github { http: Box<dyn Http>, store: Box<dyn Store>, journal: PathBuf, client_id: String, web: String, api: String, device: Option<Device>, push: Option<sync::Staged>, pulled: Option<sync::Pulled>, offers: Vec<(u64, String)>, failure: Cell<Option<(&'static str, Option<u64>)>> }

fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }
/// The workspace's own id: a UUID or the 24-hex form project-store.js uses.
fn valid_project(value: &str) -> bool { (16..=36).contains(&value.len()) && value.chars().all(|c| c.is_ascii_hexdigit() || c == '-') }
/// GitHub's repository-name rule, without the names it reserves.
fn valid_name(value: &str) -> bool { !value.is_empty() && value.len() <= 100 && value != "." && value != ".." && value.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) }
fn valid_login(value: &str) -> bool { !value.is_empty() && value.len() <= 39 && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') }

impl Github {
    pub fn production(journal: PathBuf) -> Self {
        Github { http: Box::new(Curl), store: Box::new(Keychain), journal, client_id: CLIENT_ID.into(), web: "https://github.com".into(), api: "https://api.github.com".into(), device: None, push: None, pulled: None, offers: Vec::new(), failure: Cell::new(None) }
    }
    fn read_journal(&self) -> Value { fs::read(&self.journal).ok().and_then(|b| serde_json::from_slice(&b).ok()).filter(Value::is_object).unwrap_or_else(|| json!({})) }
    fn write_journal(&self, value: &Value) -> Result<(), String> {
        fs::create_dir_all(self.journal.parent().ok_or("Invalid settings path")?).map_err(|_| "Settings directory unavailable")?;
        let temporary = self.journal.with_extension("json.new"); let _ = fs::remove_file(&temporary); // a write cut short earlier
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary).map_err(|_| "Settings write unavailable")?;
        file.write_all(value.to_string().as_bytes()).and_then(|_| file.sync_all()).map_err(|_| "Settings write failed")?;
        fs::rename(temporary, &self.journal).map_err(|_| "Settings update failed".into())
    }
    fn credentials(&self) -> Option<Value> { self.store.get().and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(|c| c["access"].is_string()) }

    /// Why the last failed operation failed, when it is one the browser should treat differently: auth (sign in again), permission
    /// (access lost), rate (wait, with the seconds GitHub asked for), quota (too large or no storage), transient (network, GitHub
    /// outage) or conflict (the project changed on GitHub). None for anything else.
    pub fn failure(&self) -> Option<(&'static str, Option<u64>)> { self.failure.get() }
    fn fail(&self, kind: &'static str, retry: Option<u64>, message: &str) -> String { self.failure.set(Some((kind, retry))); message.into() }
    pub fn handle(&mut self, op: &str, value: &Value) -> Result<Value, String> {
        self.failure.set(None);
        self.run(op, value)
    }
    fn run(&mut self, op: &str, value: &Value) -> Result<Value, String> {
        if self.client_id.is_empty() && op != "github_status" { return Err("GitHub storage is not set up in this version yet".into()); }
        match op {
            "github_status" => {
                let login = if self.client_id.is_empty() { Value::Null } else { self.credentials().map(|c| c["login"].clone()).unwrap_or(Value::Null) }; // unconfigured: no Keychain access at all
                let projects = self.read_journal().as_object().map(|o| o.iter().filter(|(_, e)| e["state"].is_string()).map(|(uuid, e)| json!({"project": uuid, "name": e["name"], "state": e["state"], "repository": e["full_name"], "repository_id": e["repository_id"], "digest": e["digest"], "head": e["head"], "saved": e["saved"], "pending": !e["pending"].is_null()})).collect::<Vec<_>>()).unwrap_or_default();
                Ok(json!({"configured": !self.client_id.is_empty(), "connected": !login.is_null(), "login": login, "projects": projects}))
            },
            "github_connect" => {
                let (status, r) = self.http.call("POST", &format!("{}/login/device/code", self.web), None, Some(&json!({"client_id": self.client_id})))?;
                let (Some(code), Some(user_code), Some(uri)) = (r["device_code"].as_str(), r["user_code"].as_str(), r["verification_uri"].as_str()) else { return Err(format!("GitHub refused the sign-in request ({status})")); };
                if !uri.starts_with("https://github.com/") { return Err("Invalid GitHub response".into()); }
                let interval = r["interval"].as_u64().unwrap_or(5).clamp(1, 60);
                self.device = Some(Device { code: code.into(), interval });
                Ok(json!({"user_code": user_code, "verification_uri": uri, "interval": interval, "expires_in": r["expires_in"]}))
            },
            "github_poll" => self.poll(),
            "github_disconnect" => { self.store.delete(); self.device = None; Ok(json!({"connected": false})) }, // bindings stay: local projects keep their link
            "github_provision" => self.provision(field(value, "project")?, field(value, "name")?),
            "github_check" => self.check(field(value, "project")?),
            "github_push_begin" => self.push_begin(value),
            "github_push_chunk" => self.push_chunk(value),
            "github_push_commit" => self.push_commit(),
            "github_pull" => self.pull(value),
            "github_discover" => self.discover(),
            "github_adopt" => self.adopt(value),
            "github_pull_read" => self.pull_read(value),
            "github_conflicts" => self.conflicts(field(value, "project")?),
            "github_history" => self.history(value),
            "github_people" => self.people(field(value, "project")?),
            "github_invite" => self.invite(value),
            "github_remove" => self.remove(value),
            "github_access_mark" => self.access_mark(value),
            "github_invitations" => self.invitations(),
            "github_accept" => self.accept(value),
            "github_removal" => self.removal(field(value, "project")?),
            "github_unlink" => self.unlink(field(value, "project")?),
            "github_delete" => self.delete(value),
            "github_resume" => self.resume(field(value, "project")?),
            "github_transfer" => self.transfer(value),
            "github_pull_end" => { self.pulled = None; Ok(json!({"released": true})) },
            "github_push_abort" => { self.push = None; Ok(json!({"released": true})) }, // a cancelled save frees what it staged
            _ => Err("Unknown GitHub operation".into()),
        }
    }

    fn save_tokens(&self, r: &Value, login: Option<&str>) -> Result<(), String> {
        let access = r["access_token"].as_str().ok_or("Invalid GitHub response")?;
        let mut creds = json!({"access": access, "refresh": r["refresh_token"], "expires": r["expires_in"].as_u64().map(|s| now() + s), "login": login});
        if creds["refresh"].is_null() { creds["refresh"] = Value::Null; }
        self.store.set(&creds.to_string()) // replaces the old pair in one Keychain update; the old one is gone only once this succeeds
    }
    fn poll(&mut self) -> Result<Value, String> {
        let device = self.device.as_ref().ok_or("Start signing in first")?;
        let (_, r) = self.http.call("POST", &format!("{}/login/oauth/access_token", self.web), None,
            Some(&json!({"client_id": self.client_id, "device_code": device.code, "grant_type": "urn:ietf:params:oauth:grant-type:device_code"})))?;
        match r["error"].as_str() {
            Some("authorization_pending") => return Ok(json!({"pending": true, "interval": device.interval})),
            Some("slow_down") => { let interval = (device.interval + 5).min(60); self.device.as_mut().unwrap().interval = interval; return Ok(json!({"pending": true, "interval": interval})); },
            Some("access_denied") => { self.device = None; return Err("Sign-in was declined on GitHub. Nothing was changed".into()); },
            Some("expired_token") => { self.device = None; return Err("The sign-in code expired. Start again".into()); },
            Some(_) => { self.device = None; return Err("GitHub refused the sign-in".into()); },
            None => {},
        }
        let token = r["access_token"].as_str().ok_or("Invalid GitHub response")?;
        let (status, user) = self.http.call("GET", &format!("{}/user", self.api), Some(token), None)?;
        let login = user["login"].as_str().filter(|l| status == 200 && valid_login(l)).ok_or("GitHub did not confirm the account")?;
        self.save_tokens(&r, Some(login))?; self.device = None;
        Ok(json!({"connected": true, "login": login}))
    }
    fn refresh(&self, creds: &Value) -> Result<Value, String> {
        let again = || { self.store.delete(); self.fail("auth", None, "Sign in to GitHub again") };
        let refresh = creds["refresh"].as_str().ok_or_else(again)?;
        let (_, r) = self.net(self.http.call("POST", &format!("{}/login/oauth/access_token", self.web), None,
            Some(&json!({"client_id": self.client_id, "grant_type": "refresh_token", "refresh_token": refresh}))))?;
        if r["access_token"].as_str().is_none() { return Err(again()); } // bad_refresh_token, revoked app, expired refresh token
        self.save_tokens(&r, creds["login"].as_str())?;
        self.credentials().ok_or_else(again)
    }
    /// A network failure is transient: the same request may succeed later.
    fn net<T>(&self, result: Result<T, String>) -> Result<T, String> { result.inspect_err(|_| self.failure.set(Some(("transient", None)))) }
    /// One API call as the signed-in account: refreshed shortly before expiry, and once more on a 401. Rate limits, outages and a
    /// refused sign-in become classified failures here (see `failure`); every other status is the caller's to judge.
    fn api(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
        let mut creds = self.credentials().ok_or_else(|| self.fail("auth", None, "Sign in to GitHub first"))?;
        if creds["expires"].as_u64().is_some_and(|at| at <= now() + 60) { creds = self.refresh(&creds)?; }
        let url = format!("{}{}", self.api, path);
        let mut result = self.net(self.http.call(method, &url, creds["access"].as_str(), body))?;
        if result.0 == 401 { creds = self.refresh(&creds)?; result = self.net(self.http.call(method, &url, creds["access"].as_str(), body))?; }
        let wait = result.1["latex_local_retry_after"].as_u64();
        match result.0 {
            401 => Err(self.fail("auth", None, "GitHub did not accept the sign-in. Sign in to GitHub again")),
            429 => Err(self.fail("rate", wait, "GitHub is limiting how fast this app may save. It tries again later")),
            403 if wait.is_some() || result.1["message"].as_str().is_some_and(|m| m.to_ascii_lowercase().contains("rate limit")) => Err(self.fail("rate", wait, "GitHub is limiting how fast this app may save. It tries again later")),
            500..=599 => Err(self.fail("transient", None, &format!("GitHub had a problem ({}). It tries again later", result.0))),
            _ => Ok(result),
        }
    }
    /// The same project always gets the same repository: the journal entry is written before the create call, and a retry after
    /// an uncertain answer adopts the repository only when its marker names this project.
    fn provision(&self, project: &str, name: &str) -> Result<Value, String> {
        if !valid_project(project) { return Err("Invalid project".into()); }
        if !valid_name(name) { return Err("Use letters, digits, '.', '-' or '_' for the repository name (at most 100)".into()); }
        let login = self.credentials().and_then(|c| c["login"].as_str().map(String::from)).filter(|l| valid_login(l)).ok_or("Sign in to GitHub first")?;
        let mut journal = self.read_journal();
        if journal[project]["state"] == "bound" { return Ok(journal[project].clone()); }
        if journal[project]["state"] == "deleting" { return Err("This project's repository is being deleted on GitHub. Finish or disconnect that first".into()); }
        if journal[project]["state"].is_string() && journal[project]["name"] != name { return Err(format!("This project is already being created on GitHub as {}; retry with that name", journal[project]["name"].as_str().unwrap_or(""))); }
        if journal[project]["state"].is_null() { journal[project] = remove::keeping(&journal[project], json!({"name": name, "owner": login, "state": "pending"})); self.write_journal(&journal)?; }
        let marker = json!({"format": "latex-local-project", "version": 1, "project": project});
        let mut created = false; // this call, or an earlier one cut short after its create request (state 'creating'), made the repository
        for _ in 0..2 {
            let (status, repo) = self.api("GET", &format!("/repos/{login}/{name}"), None)?;
            if status == 200 {
                let (found, content) = self.api("GET", &format!("/repos/{login}/{name}/contents/{MARKER}"), None)?;
                let ours = found == 200 && content["content"].as_str().and_then(|c| STANDARD.decode(c.replace('\n', "")).ok())
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok()).is_some_and(|m| m["format"] == marker["format"] && m["project"] == project);
                if !ours && !((created || journal[project]["state"] == "creating") && found == 404) { return Err(format!("A repository named {name} already exists in {login}'s account. Choose another name")); }
                if repo["private"] != true { return Err(format!("{login}/{name} is not private; nothing was uploaded")); }
                if !ours {
                    let (put, _) = self.api("PUT", &format!("/repos/{login}/{name}/contents/{MARKER}"), Some(&json!({"message": "Link to LaTeX Local project", "content": STANDARD.encode(marker.to_string())})))?;
                    if put != 201 && put != 200 { return Err(format!("GitHub created {login}/{name} but refused its project marker ({put}); retry")); }
                }
                let id = repo["id"].as_u64().ok_or("Invalid GitHub response")?;
                journal[project] = remove::keeping(&journal[project], json!({"name": name, "owner": login, "state": "bound", "repository_id": id, "full_name": format!("{login}/{name}")}));
                self.write_journal(&journal)?;
                return Ok(journal[project].clone());
            }
            if status != 404 { return Err(format!("GitHub refused to look up {name} ({status})")); }
            journal[project]["state"] = json!("creating"); self.write_journal(&journal)?; // the lookup just said 404: what appears under this name now is ours
            let (made, answer) = self.api("POST", "/user/repos", Some(&json!({"name": name, "private": true, "auto_init": true, "description": "LaTeX Local project"})))?;
            match made { 201 => created = true, 422 => {}, // already exists: an earlier uncertain create, or a name taken meanwhile; the lookup decides
                // GitHub's own reason (its error text carries no credentials), bounded, so a settings problem names itself
                403 => return Err(format!("GitHub did not allow creating a repository: {}. The app needs Administration (read and write) and an installation on all repositories", answer["message"].as_str().unwrap_or("no reason given").chars().filter(|c| !c.is_control()).take(200).collect::<String>())),
                _ => return Err(format!("GitHub refused to create the repository ({made})")) }
        }
        Err("GitHub did not show the new repository yet; retry".into())
    }
}
fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> { value[key].as_str().ok_or_else(|| format!("Missing {key}")) }

#[cfg(test)] mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap, rc::Rc};
    #[derive(Default)] struct Fake { log: RefCell<Vec<String>>, repos: RefCell<HashMap<String, Value>>, files: RefCell<HashMap<String, String>>, tokens: RefCell<Vec<String>>, polls: RefCell<u32>, lose_create: RefCell<bool>,
        git: RefCell<Git>, lose: RefCell<Vec<String>>, force: RefCell<Vec<(String, (u16, Value))>>, race: RefCell<bool>, tamper: RefCell<bool>, people: RefCell<people_tests::People>, removal: RefCell<remove_tests::Removal> }
    struct H(Rc<Fake>); struct S(Rc<RefCell<Option<String>>>);
    impl Store for S { fn get(&self) -> Option<String> { self.0.borrow().clone() } fn set(&self, v: &str) -> Result<(), String> { *self.0.borrow_mut() = Some(v.into()); Ok(()) } fn delete(&self) { *self.0.borrow_mut() = None; } }
    /// The Git Data API of the repository ada/thesis: blobs, trees, commits and one branch, with the faults the tests inject.
    #[derive(Default)] struct Git { blobs: HashMap<String, Vec<u8>>, trees: HashMap<String, Vec<(String, String)>>, commits: HashMap<String, (String, Vec<String>)>, head: String, calls: HashMap<String, u32>, serial: u32,
        messages: HashMap<String, String>, refs: std::collections::BTreeMap<String, String> } // GH-06: commit messages and branches other than main
    impl Fake {
        fn git(&self, method: &str, rest: &str, body: &Value) -> Result<(u16, Value), String> {
            let mut g = self.git.borrow_mut();
            let key = format!("{method} {}", rest.split(['/', '?']).next().unwrap()); *g.calls.entry(key.clone()).or_default() += 1;
            if let Some(answer) = { let mut f = self.force.borrow_mut(); f.iter().position(|(k, _)| *k == key).map(|i| f.remove(i).1) } { return Ok(answer); } // an injected status; nothing happens
            let lost = { let mut l = self.lose.borrow_mut(); l.iter().position(|k| *k == key).map(|i| l.remove(i)).is_some() }; // the call happens, the answer is lost
            let (path, id) = rest.split_once('/').map(|(a, b)| (a, b.split('?').next().unwrap())).unwrap_or((rest, ""));
            let answer = match (method, path) {
                ("GET", "ref") if id == "heads/main" => (200, json!({"object": {"sha": g.head}})),
                ("GET", "ref") => g.refs.get(id.trim_start_matches("heads/")).map(|c| (200, json!({"object": {"sha": c, "type": "commit"}}))).unwrap_or((404, json!({}))),
                ("GET", "matching-refs") => { let prefix = rest.trim_start_matches("matching-refs/heads/");
                    (200, json!(g.refs.iter().filter(|(n, _)| n.starts_with(prefix)).map(|(n, c)| json!({"ref": format!("refs/heads/{n}"), "object": {"sha": c, "type": "commit"}})).collect::<Vec<_>>())) },
                ("POST", "refs") => { let (name, sha) = (body["ref"].as_str().unwrap().trim_start_matches("refs/heads/").to_string(), body["sha"].as_str().unwrap().to_string());
                    if g.refs.contains_key(&name) || !g.commits.contains_key(&sha) { (422, json!({"message": "Reference already exists"})) } else { g.refs.insert(name, sha); (201, json!({})) } },
                ("DELETE", "refs") => if g.refs.remove(rest.trim_start_matches("refs/heads/")).is_some() { (204, Value::Null) } else { (422, json!({})) },
                ("GET", "commits") => g.commits.get(id).map(|(t, p)| (200, json!({"tree": {"sha": t}, "parents": p.iter().map(|p| json!({"sha": p})).collect::<Vec<_>>(), "message": g.messages.get(id)}))).unwrap_or((404, json!({}))),
                ("GET", "trees") => g.trees.get(id).map(|rows| (200, json!({"truncated": false, "tree": rows.iter().map(|(p, s)| json!({"path": p, "type": "blob", "mode": "100644", "sha": s, "size": g.blobs[s].len()})).collect::<Vec<_>>()}))).unwrap_or((404, json!({}))),
                ("GET", "blobs") => g.blobs.get(id).map(|b| { let mut b = b.clone(); if *self.tamper.borrow() { b[0] ^= 1; } (200, json!({"encoding": "base64", "content": STANDARD.encode(b)})) }).unwrap_or((404, json!({}))),
                ("POST", "blobs") => { let b = STANDARD.decode(body["content"].as_str().unwrap()).unwrap(); let id = sync::blob_id(&b); g.blobs.insert(id.clone(), b); (201, json!({"sha": id})) },
                ("POST", "trees") => {
                    assert!(body["base_tree"].is_null(), "the tree is always complete");
                    let rows: Vec<(String, String)> = body["tree"].as_array().unwrap().iter().map(|r| (r["path"].as_str().unwrap().to_string(), r["sha"].as_str().unwrap().to_string())).collect();
                    if rows.iter().any(|(_, s)| !g.blobs.contains_key(s)) { return Ok((422, json!({}))); }
                    let id = sync::blob_id(format!("{rows:?}").as_bytes()); g.trees.insert(id.clone(), rows); (201, json!({"sha": id}))
                },
                ("POST", "commits") => {
                    let (tree, parents): (String, Vec<String>) = (body["tree"].as_str().unwrap().into(), body["parents"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().into()).collect());
                    if !g.trees.contains_key(&tree) { return Ok((422, json!({}))); }
                    if parents.iter().any(|p| !g.commits.contains_key(p)) { return Ok((422, json!({}))); }
                    g.serial += 1; let id = sync::blob_id(format!("{tree}{parents:?}{}", g.serial).as_bytes()); g.commits.insert(id.clone(), (tree, parents));
                    if let Some(m) = body["message"].as_str() { g.messages.insert(id.clone(), m.into()); } (201, json!({"sha": id}))
                },
                ("PATCH", "refs") => {
                    assert_eq!(body["force"], false, "a ref is never moved by force");
                    if std::mem::take(&mut *self.race.borrow_mut()) { // somebody else pushes between our read and our update
                        let blob = sync::blob_id(b"other"); g.blobs.insert(blob.clone(), b"other".to_vec());
                        let tree = sync::blob_id(b"other tree"); g.trees.insert(tree.clone(), vec![("other.tex".into(), blob)]);
                        let parent = g.head.clone(); g.commits.insert("f".repeat(40), (tree, vec![parent])); g.head = "f".repeat(40);
                    }
                    let new = body["sha"].as_str().unwrap().to_string(); let mut at = Some(new.clone()); let mut fast = false;
                    while let Some(c) = at { if c == g.head { fast = true; break; } at = g.commits.get(&c).and_then(|(_, p)| p.first().cloned()); }
                    if fast && g.commits.contains_key(&new) { g.head = new; (200, json!({})) } else { (422, json!({"message": "Update is not a fast forward"})) }
                },
                _ => (404, json!({})),
            };
            if lost { Err("GitHub is unreachable from this network".into()) } else { Ok(answer) }
        }
    }
    fn full_name(key: &str, repo: &Value) -> String { repo["full_name"].as_str().map(String::from).unwrap_or_else(|| if key.contains('/') { key.into() } else { format!("ada/{key}") }) }
    impl Http for H {
        fn call(&self, method: &str, url: &str, token: Option<&str>, body: Option<&Value>) -> Result<(u16, Value), String> {
            let f = &self.0; f.log.borrow_mut().push(format!("{method} {url}"));
            let authed = token.is_some_and(|t| f.tokens.borrow().last().map(String::as_str) == Some(t));
            let body = body.cloned().unwrap_or(Value::Null);
            Ok(match (method, url.strip_prefix("https://fake")) {
                ("POST", Some("/login/device/code")) => (200, json!({"device_code": "DC", "user_code": "ABCD-1234", "verification_uri": "https://github.com/login/device", "interval": 5, "expires_in": 900})),
                ("POST", Some("/login/oauth/access_token")) => {
                    if body["grant_type"] == "refresh_token" { if body["refresh_token"] != "R1" { return Ok((200, json!({"error": "bad_refresh_token"}))); } }
                    else { *f.polls.borrow_mut() += 1; if *f.polls.borrow() < 2 { return Ok((200, json!({"error": "authorization_pending"}))); } }
                    let t = format!("T{}", f.tokens.borrow().len() + 1); f.tokens.borrow_mut().push(t.clone());
                    (200, json!({"access_token": t, "refresh_token": "R1", "expires_in": 28800}))
                },
                _ if !authed => (401, json!({})),
                (m, Some(path)) if path.starts_with("/api/repos/") && (path.contains("/collaborators") || path.contains("/invitations")) || path.starts_with("/api/user/repository_invitations") => return f.people(m, &path["/api".len()..], &body), // GH-05
                (m, Some(path)) if (m == "DELETE" && path.starts_with("/api/repos/") && path.matches('/').count() == 4) || (m == "POST" && path.ends_with("/transfer")) => return f.removal(m, &path["/api".len()..], &body), // GH-08
                ("GET", Some("/api/user")) => (200, json!({"login": "ada"})),
                ("POST", Some("/api/user/repos")) => {
                    let name = body["name"].as_str().unwrap().to_string();
                    if f.repos.borrow().contains_key(&name) { return Ok((422, json!({}))); }
                    assert_eq!(body["private"], true);
                    f.repos.borrow_mut().insert(name.clone(), json!({"id": 77, "private": true}));
                    if std::mem::take(&mut *f.lose_create.borrow_mut()) { return Err("GitHub is unreachable from this network".into()); } // created, answer lost
                    (201, json!({}))
                },
                ("GET", Some(path)) if path.starts_with("/api/user/repos?") => { // GH-04: the repositories this account can see, 100 per page
                    let page: usize = path.split("&page=").nth(1).and_then(|p| p.split('&').next()).and_then(|p| p.parse().ok()).unwrap_or(1);
                    let mut all: Vec<Value> = f.repos.borrow().iter().map(|(k, r)| { let mut r = r.clone(); r["full_name"] = json!(full_name(k, &r)); r }).collect();
                    all.sort_by_key(|r| r["id"].as_u64()); (200, json!(all.into_iter().skip((page - 1) * 100).take(100).collect::<Vec<_>>()))
                },
                ("GET", Some(path)) if path.starts_with("/api/repositories/") => { // by the immutable id: follows renames, 404 once access is gone
                    let id: u64 = path["/api/repositories/".len()..].parse().unwrap_or(0);
                    f.repos.borrow().iter().find(|(_, r)| r["id"] == id).map(|(k, r)| { let mut r = r.clone(); r["full_name"] = json!(full_name(k, &r)); (200, r) }).unwrap_or((404, json!({})))
                },
                ("GET", Some(path)) if path.starts_with("/api/repos/ada/") && path.contains("/commits?") => return Ok(f.commit_list(path.split_once("/commits?").unwrap().1)), // GH-07
                (m, Some(path)) if path.starts_with("/api/repos/ada/") && path.contains("/git/") => {
                    let (name, rest) = path["/api/repos/ada/".len()..].split_once("/git/").unwrap();
                    if !f.repos.borrow().contains_key(name) { return Ok((404, json!({}))); }
                    return f.git(m, rest, &body);
                },
                (m, Some(path)) => {
                    let rest = path.strip_prefix("/api/repos/").unwrap(); let rest = rest.strip_prefix("ada/").unwrap_or(rest); // other owners keep "owner/name" as their key
                    match rest.split_once("/contents/") {
                        None => f.repos.borrow().get(rest).map(|r| (200, r.clone())).unwrap_or((404, json!({}))),
                        Some((repo, file)) if m == "PUT" => { f.files.borrow_mut().insert(format!("{repo}/{file}"), body["content"].as_str().unwrap().into()); (201, json!({})) },
                        Some((repo, file)) => f.files.borrow().get(&format!("{repo}/{file}")).map(|c| (200, json!({"content": c, "size": c.len()}))).unwrap_or((404, json!({}))),
                    }
                },
                _ => (404, json!({})),
            })
        }
    }
    fn setup() -> (Github, Rc<Fake>, Rc<RefCell<Option<String>>>, PathBuf) {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        // Every test folder of this run lives under one parent that is removed when the test program exits (pass or fail); the
        // name differs from the spool's "latex-local-gh-" so the spool test still sees only its own folders.
        let parent = std::env::temp_dir().join(format!("latex-local-ghtest-{}", std::process::id()));
        extern "C" fn remove_parent() { let _ = fs::remove_dir_all(std::env::temp_dir().join(format!("latex-local-ghtest-{}", std::process::id()))); }
        static ONCE: std::sync::Once = std::sync::Once::new(); ONCE.call_once(|| unsafe { libc::atexit(remove_parent); });
        let dir = parent.join(N.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_string());
        let (fake, store) = (Rc::new(Fake::default()), Rc::new(RefCell::new(None)));
        (Github { http: Box::new(H(fake.clone())), store: Box::new(S(store.clone())), journal: dir.join("github.json"), client_id: "Iv1.test".into(),
            web: "https://fake".into(), api: "https://fake/api".into(), device: None, push: None, pulled: None, offers: Vec::new(), failure: Cell::new(None) }, fake, store, dir)
    }
    fn connect(gh: &mut Github) {
        assert_eq!(gh.handle("github_connect", &json!({})).unwrap()["user_code"], "ABCD-1234");
        assert_eq!(gh.handle("github_poll", &json!({})).unwrap()["pending"], true);
        assert_eq!(gh.handle("github_poll", &json!({})).unwrap(), json!({"connected": true, "login": "ada"}));
    }
    const P: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
    mod sync_tests; // github/tests/sync_tests.rs
    mod bind_tests; // github/tests/bind_tests.rs
    mod conflict_tests; // github/tests/conflict_tests.rs
    mod people_tests; // github/tests/people_tests.rs
    mod remove_tests; // github/tests/remove_tests.rs
    mod history_tests; // github/tests/history_tests.rs

    #[test] fn unconfigured_changes_nothing() {
        let (mut gh, fake, _, _) = setup(); gh.client_id.clear();
        assert_eq!(gh.handle("github_status", &json!({})).unwrap()["configured"], false);
        assert!(gh.handle("github_connect", &json!({})).is_err()); assert!(fake.log.borrow().is_empty());
    }
    #[test] fn device_flow_stores_tokens_only_in_the_store_and_status_never_returns_them() {
        let (mut gh, _, store, dir) = setup(); connect(&mut gh);
        let status = gh.handle("github_status", &json!({})).unwrap().to_string();
        assert!(store.borrow().as_deref().unwrap().contains("T1") && !status.contains("T1") && !status.contains("R1"));
        gh.handle("github_disconnect", &json!({})).unwrap(); assert!(store.borrow().is_none());
        assert!(gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap_err().contains("Sign in"));
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn provisioning_is_private_idempotent_and_survives_a_lost_answer() {
        let (mut gh, fake, _, dir) = setup(); connect(&mut gh);
        *fake.lose_create.borrow_mut() = true;
        assert!(gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).is_err()); // created, but the answer was lost
        assert_eq!(gh.read_journal()[P]["state"], "creating");
        assert!(gh.handle("github_provision", &json!({"project": P, "name": "other"})).unwrap_err().contains("already being created"));
        let bound = gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap();
        assert_eq!((bound["state"].as_str(), bound["repository_id"].as_u64(), bound["full_name"].as_str()), (Some("bound"), Some(77), Some("ada/thesis")));
        let creates = || fake.log.borrow().iter().filter(|l| l.ends_with("/user/repos")).count();
        let before = creates(); gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap();
        assert_eq!((creates(), before), (1, 1), "exactly one create; a bound project makes no further calls");
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn an_existing_repository_of_another_project_is_a_collision() {
        let (mut gh, fake, _, dir) = setup(); connect(&mut gh);
        fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 5, "private": true}));
        assert!(gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap_err().contains("already exists"));
        fake.files.borrow_mut().insert(format!("thesis/{MARKER}"), STANDARD.encode(json!({"format": "latex-local-project", "project": "11111111-1111-1111-1111-111111111111"}).to_string()));
        assert!(gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap_err().contains("already exists"));
        assert!(fake.log.borrow().iter().all(|l| !l.contains("PUT")), "nothing written into a repository that is not ours");
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn an_expired_or_rejected_token_is_refreshed_once_and_a_bad_refresh_asks_to_sign_in() {
        let (mut gh, fake, store, dir) = setup(); connect(&mut gh);
        let mut creds: Value = serde_json::from_str(store.borrow().as_deref().unwrap()).unwrap(); creds["expires"] = json!(now()); *store.borrow_mut() = Some(creds.to_string());
        assert_eq!(gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap()["state"], "bound");
        assert!(store.borrow().as_deref().unwrap().contains("\"T2\""), "refreshed before use");
        fake.tokens.borrow_mut().push("T-server-only".into()); // the server invalidated our token: 401 -> refresh -> retry
        assert!(gh.api("GET", "/user", None).unwrap().0 == 200);
        let mut creds: Value = serde_json::from_str(store.borrow().as_deref().unwrap()).unwrap(); creds["refresh"] = json!("revoked"); creds["access"] = json!("stale"); *store.borrow_mut() = Some(creds.to_string());
        assert_eq!(gh.api("GET", "/user", None).unwrap_err(), "Sign in to GitHub again"); assert!(store.borrow().is_none());
        let _ = fs::remove_dir_all(dir);
    }
    #[test] fn names_and_projects_are_validated_before_any_request() {
        let (mut gh, fake, _, dir) = setup(); connect(&mut gh); let calls = fake.log.borrow().len();
        for name in ["", ".", "..", "a/b", "../x", "a b", "a?b", &"x".repeat(101)] { assert!(gh.handle("github_provision", &json!({"project": P, "name": name})).is_err()); }
        assert!(gh.handle("github_provision", &json!({"project": "../../etc", "name": "ok"})).is_err());
        assert_eq!(fake.log.borrow().len(), calls); let _ = fs::remove_dir_all(dir);
    }
    #[test] fn curl_output_carries_the_status_and_the_wait_github_asked_for() {
        let ok = parse_output("{\"a\": 1}\n\n\n\n200", 1000).unwrap(); assert_eq!((ok.0, ok.1["a"].as_u64()), (200, Some(1))); assert!(ok.1["latex_local_retry_after"].is_null());
        assert_eq!(parse_output("{\"message\": \"x\"}\n42\n0\n999\n403", 1000).unwrap().1["latex_local_retry_after"], 42, "Retry-After wins");
        assert_eq!(parse_output("{}\n\n0\n1030\n403", 1000).unwrap().1["latex_local_retry_after"], 30, "an exhausted limit waits until the reset");
        assert_eq!(parse_output("\n7\n\n\n429", 1000).unwrap(), (429, json!({"latex_local_retry_after": 7})), "an empty body still says how long");
        assert!(parse_output("{}\n\n5\n1030\n403", 1000).unwrap().1["latex_local_retry_after"].is_null(), "a plain 403 is not a rate limit");
        assert!(parse_output("{}\n\n0\n1030\n200", 1000).unwrap().1["latex_local_retry_after"].is_null(), "only 403 and 429 are read");
        assert_eq!(parse_output("{}\n99999999\n\n\n429", 1000).unwrap().1["latex_local_retry_after"], 86_400, "bounded to a day");
        assert!(parse_output("not json\n\n\n\n200", 0).is_err() && parse_output("200", 0).is_err());
    }
    #[test] fn curl_config_keeps_the_token_off_the_command_line_and_quotes_safely() {
        assert_eq!(quote("a\"b\\c").unwrap(), "\"a\\\"b\\\\c\""); assert!(quote("a\nurl = evil").is_err());
        // Real curl against a loopback listener: the request arrives with the header, and the status is parsed.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || { use std::io::Read; let (mut s, _) = listener.accept().unwrap(); let mut buf = [0; 4096]; let n = s.read(&mut buf).unwrap();
            s.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"id\": 42}\n").unwrap(); String::from_utf8_lossy(&buf[..n]).to_string() });
        let (status, body) = Curl.call("POST", &format!("http://127.0.0.1:{port}/x"), Some("SECRET-TOKEN"), Some(&json!({"q": "a\"b"}))).unwrap();
        let request = server.join().unwrap();
        assert_eq!((status, body["id"].as_u64()), (201, Some(42))); assert!(request.contains("Authorization: Bearer SECRET-TOKEN") && request.contains(r#"{"q":"a\"b"}"#));
    }
}
