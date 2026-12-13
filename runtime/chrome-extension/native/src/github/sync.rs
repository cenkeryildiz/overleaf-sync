// SPDX-License-Identifier: AGPL-3.0-only
//! GH-02: manual Push and verified restore of one project snapshot, as ordinary Git files (the tree mirrors the project, plus
//! `.latex-local/project.json` and `.latex-local/snapshot.json`), through the Git Data API. Only repositories bound in the journal are
//! reachable. A push is built on the head this computer last pushed, ends in a non-forced ref update, and is verified by reading the
//! ref and tree back and comparing every file's Git blob id with the one computed here from the bytes the browser sent.
//! GH-06: a push that meets a newer head keeps its snapshot on a conflict branch (`preserve`) instead; a resolution names the head it was
//! built on and the conflict commits it closes, which become the parents of its commit.
use super::*;
use latex_core::{github::{is_sha256, HISTORY, PDF, REVIEW, SNAPSHOT}, sha256_hex};
use std::collections::BTreeMap;

const MAX_FILES: usize = 1004; // 1000 project files, history, PDF and review log; the manifest is one more and the marker is added here
const MAX_FILE: usize = 100 * 1024 * 1024; // GitHub's limit for an ordinary Git file
const MAX_TOTAL: usize = latex_core::github::MAX_TOTAL as usize;
const CHANGED: &str = "This project changed on GitHub since this computer last saved it. Nothing was overwritten";
const MOVED: &str = "The project changed on GitHub again while the conflict was being resolved. Nothing was overwritten; review it again";
/// GH-06: a version that could not be saved over a newer one is kept on its own branch under this prefix, named by its digest, until someone resolves it.
pub(super) const CONFLICTS: &str = "latex-local-conflict/";
const MAX_CONFLICTS: usize = 20;
const MAX_MERGE: usize = 8;

/// Streaming SHA-1, only to name Git objects (never for trust): it lets the push compare its bytes with what GitHub stored.
struct Sha1 { h: [u32; 5], block: [u8; 64], filled: usize, len: u64 }
impl Sha1 {
    fn new() -> Self { Sha1 { h: [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0], block: [0; 64], filled: 0, len: 0 } }
    fn compress(h: &mut [u32; 5], b: &[u8; 64]) {
        let mut w = [0u32; 80];
        for i in 0..16 { w[i] = u32::from_be_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]]); }
        for i in 16..80 { w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1); }
        let [mut a, mut b, mut c, mut d, mut e] = *h;
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i { 0..=19 => ((b & c) | (!b & d), 0x5A827999), 20..=39 => (b ^ c ^ d, 0x6ED9EBA1), 40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC), _ => (b ^ c ^ d, 0xCA62C1D6) };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*word);
            e = d; d = c; c = b.rotate_left(30); b = a; a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) { *x = x.wrapping_add(y); }
    }
    fn update(&mut self, mut data: &[u8]) {
        self.len += data.len() as u64;
        while !data.is_empty() {
            let n = (64 - self.filled).min(data.len());
            self.block[self.filled..self.filled + n].copy_from_slice(&data[..n]); self.filled += n; data = &data[n..];
            if self.filled == 64 { Self::compress(&mut self.h, &self.block); self.filled = 0; }
        }
    }
    fn finish(mut self) -> String {
        let bits = self.len * 8; self.update(&[0x80]);
        while self.filled != 56 { self.update(&[0]); }
        self.update(&bits.to_be_bytes());
        self.h.iter().map(|x| format!("{x:08x}")).collect()
    }
}
/// True when the tree holds exactly the desired files.
fn same(tree: &BTreeMap<String, (String, u64)>, desired: &BTreeMap<&str, (String, &[u8])>) -> bool { tree.len() == desired.len() && desired.iter().all(|(p, (id, _))| tree.get(*p).is_some_and(|(r, _)| r == id)) }
/// The id Git gives a file: SHA-1 of "blob <size>\0" and the bytes.
pub(super) fn blob_id(bytes: &[u8]) -> String { let mut s = Sha1::new(); s.update(format!("blob {}\0", bytes.len()).as_bytes()); s.update(bytes); s.finish() }

fn is_sha(value: &str) -> bool { value.len() == 40 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) }
pub(super) fn branch_ok(value: &str) -> bool { !value.is_empty() && value.len() <= 100 && !value.contains("..") && !value.starts_with(['/', '.', '-']) && !value.ends_with(['/', '.']) && value.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c)) }
/// A path GitHub will store and the helper will handle: the compile path rules, no `.git` component (Git refuses it) and nothing
/// under `.github/workflows` (a snapshot commit must never start a GitHub Actions run).
fn path_ok(path: &str) -> Result<(), String> {
    if !crate::safe_path(path) { return Err(format!("{path}: this file name cannot be stored on GitHub")); }
    let lower = path.to_ascii_lowercase();
    if lower.split('/').any(|part| part == ".git") || lower.starts_with(".github/workflows/") || lower == ".github/workflows" { return Err(format!("{path}: GitHub storage does not accept this folder")); }
    Ok(())
}
/// Split a bound project's repository name into its two validated parts.
pub(super) fn parts(full: &str) -> Result<(&str, &str), String> { full.split_once('/').filter(|(o, n)| valid_login(o) && valid_name(n)).ok_or_else(|| "Invalid repository".to_string()) }

pub(super) struct File { size: usize, sha256: String, pub(super) bytes: Vec<u8> }
/// One snapshot being uploaded by the browser in chunks; kept in memory (at most 96 MiB), dropped by commit, a new begin or an error.
/// `expect`/`merge` (GH-06): a resolution, built on the head `expect` and closing the listed conflict commits (they become its other parents).
pub struct Staged { pub(super) project: String, pub(super) files: BTreeMap<String, File>, total: usize, expect: Option<String>, merge: Vec<String>, generation: u64 }
/// One snapshot fetched from GitHub, verified, and handed to the browser in chunks.
pub struct Pulled { files: BTreeMap<String, Vec<u8>> }

impl Github {
    /// The journal entry of a project that is bound to its repository; anything else is refused before any request.
    pub(super) fn bound(&self, project: &str) -> Result<Value, String> {
        if !valid_project(project) { return Err("Invalid project".into()); }
        let entry = self.read_journal()[project].clone();
        if entry["state"] != "bound" || !entry["repository_id"].is_u64() { return Err("Create the private repository for this project first".into()); }
        parts(entry["full_name"].as_str().unwrap_or(""))?; Ok(entry)
    }
    /// The bound repository, found by its immutable id (so a rename or transfer is followed, never duplicated) and still private and
    /// writable (readable, for a read-only use), with its default branch. A new name is recorded in the journal; the link stays the id.
    pub(super) fn repository(&self, project: &str, entry: &Value, write: bool) -> Result<(String, String), String> {
        let recorded = entry["full_name"].as_str().unwrap_or("");
        let (full, branch) = self.reach(entry["repository_id"].as_u64().ok_or("Invalid repository")?, recorded, write)?;
        if full != recorded {
            let mut journal = self.read_journal(); let (owner, name) = parts(&full)?;
            journal[project]["full_name"] = json!(full); journal[project]["owner"] = json!(owner); journal[project]["name"] = json!(name);
            let _ = self.write_journal(&journal); // best effort: the next use records it again
        }
        Ok((full, branch))
    }
    pub(super) fn head(&self, full: &str, branch: &str) -> Result<String, String> {
        let (status, r) = self.api("GET", &format!("/repos/{full}/git/ref/heads/{branch}"), None)?;
        r["object"]["sha"].as_str().filter(|s| status == 200 && is_sha(s)).map(String::from).ok_or_else(|| format!("GitHub could not read {full}'s main branch ({status})"))
    }
    /// The tree of a commit: its id and every ordinary file as path -> (blob id, size). Anything else (links, submodules) is listed
    /// with an id no file can have, so it never compares equal.
    fn tree(&self, full: &str, commit: &str) -> Result<(String, BTreeMap<String, (String, u64)>), String> {
        let (status, c) = self.api("GET", &format!("/repos/{full}/git/commits/{commit}"), None)?;
        let tree = c["tree"]["sha"].as_str().filter(|s| status == 200 && is_sha(s)).ok_or("GitHub could not read the latest version")?.to_string();
        let (status, t) = self.api("GET", &format!("/repos/{full}/git/trees/{tree}?recursive=1"), None)?;
        let rows = t["tree"].as_array().filter(|_| status == 200 && t["truncated"] != true).ok_or("The repository is too large to check here")?;
        let mut files = BTreeMap::new();
        for row in rows {
            let (Some(path), Some(kind)) = (row["path"].as_str(), row["type"].as_str()) else { continue };
            if kind == "tree" { continue; }
            let plain = kind == "blob" && row["mode"] == "100644" && row["sha"].as_str().is_some_and(is_sha);
            files.insert(path.to_string(), if plain { (row["sha"].as_str().unwrap().to_string(), row["size"].as_u64().unwrap_or(0)) } else { ("-".into(), 0) });
        }
        Ok((tree, files))
    }

    /// A status GitHub answered that this save cannot work around: lost access, or a size/storage refusal.
    fn refused(&self, status: u16, body: &Value, what: &str) -> String {
        let said = body["message"].as_str().unwrap_or("").to_ascii_lowercase();
        let kind = if matches!(status, 413 | 507) || said.contains("quota") || said.contains("storage") || said.contains("too large") || said.contains("size limit") { Some("quota") } else if matches!(status, 403 | 404) { Some("permission") } else { None };
        match kind { Some(kind) => self.fail(kind, None, &format!("{what} ({status}); nothing was published")), None => format!("{what} ({status}); nothing was published") }
    }
    pub(super) fn check(&self, project: &str) -> Result<Value, String> {
        let entry = self.bound(project)?; let (full, branch) = self.repository(project, &entry, true)?; let head = self.head(&full, &branch)?;
        let ours = entry["head"] == head || entry["pending"]["commit"] == head;
        // a computer that never saved or opened this repository knows no common version: anything beyond the new repository's README is a change (GH-06)
        let changed = !ours && (entry["head"].is_string() || !self.tree(&full, &head)?.1.keys().all(|p| p == "README.md" || p == MARKER));
        Ok(json!({"head": head, "changed": changed}))
    }

    pub(super) fn push_begin(&mut self, value: &Value) -> Result<Value, String> {
        self.push = None;
        let project = field(value, "project")?; self.bound(project)?;
        let entries = value["files"].as_array().filter(|f| !f.is_empty() && f.len() <= MAX_FILES).ok_or_else(|| self.fail("quota", None, "A snapshot holds at most 1000 project files"))?;
        let commit_list = |v: &Value| -> Result<Vec<String>, String> { v.as_array().map_or(Ok(vec![]), |a| a.iter().map(|c| c.as_str().filter(|c| is_sha(c)).map(String::from).ok_or_else(|| "Invalid commit".to_string())).collect()) };
        let expect = match &value["expect"] { Value::Null => None, v => Some(v.as_str().filter(|c| is_sha(c)).ok_or("Invalid commit")?.to_string()) };
        let merge = commit_list(&value["merge"])?;
        if merge.len() > MAX_MERGE || (!merge.is_empty() && expect.is_none()) { return Err("Invalid conflict resolution".into()); }
        let generation = remove::generation(&self.read_journal()[project]); // GH-08: a disconnect or deletion in between makes this save refuse
        let mut staged = Staged { project: project.to_string(), files: BTreeMap::new(), total: 0, expect, merge, generation };
        for entry in entries {
            let path = field(entry, "path")?; path_ok(path)?;
            let size = entry["size"].as_u64().and_then(|s| usize::try_from(s).ok()).ok_or("Invalid file size")?;
            let digest = field(entry, "sha256")?;
            if path == MARKER || !is_sha256(digest) || staged.files.contains_key(path) { return Err(format!("{path}: invalid or duplicate snapshot file")); }
            if size > MAX_FILE { return Err(self.fail("quota", None, &format!("{path} is larger than GitHub's 100 MiB file limit; nothing was uploaded"))); }
            staged.total = staged.total.checked_add(size).filter(|t| *t <= MAX_TOTAL).ok_or_else(|| self.fail("quota", None, "The snapshot is larger than 96 MiB; nothing was uploaded"))?;
            staged.files.insert(path.to_string(), File { size, sha256: digest.to_string(), bytes: Vec::new() });
        }
        if !staged.files.contains_key(SNAPSHOT) { return Err("The snapshot has no manifest".into()); }
        for path in staged.files.keys() { // a file and a folder cannot share a name
            let mut at = 0; while let Some(i) = path[at..].find('/') { at += i; if staged.files.contains_key(&path[..at]) { return Err(format!("{path}: a file and a folder have the same name")); } at += 1; }
        }
        self.push = Some(staged); Ok(json!({"ready": true}))
    }
    pub(super) fn push_chunk(&mut self, value: &Value) -> Result<Value, String> {
        let staged = self.push.as_mut().ok_or("No staged snapshot")?;
        let file = staged.files.get_mut(field(value, "path")?).ok_or("Unknown snapshot file")?;
        let data = field(value, "data")?;
        if data.len() > 360_000 || value["offset"].as_u64() != Some(file.bytes.len() as u64) { return Err("Invalid file chunk".into()); }
        let bytes = STANDARD.decode(data).map_err(|_| "Invalid chunk encoding")?;
        if bytes.len() > file.size - file.bytes.len() { return Err("Unexpected file length".into()); }
        file.bytes.extend_from_slice(&bytes); Ok(json!({"saved": true}))
    }

    /// Everything after the upload: pin the parent, send only the missing files, make the tree and commit, move the ref without force, read it all back.
    pub(super) fn push_commit(&mut self) -> Result<Value, String> {
        let staged = self.push.take().ok_or("No staged snapshot")?; let project = staged.project.as_str();
        for file in staged.files.values() { if file.bytes.len() != file.size || sha256_hex(&file.bytes) != file.sha256 { return Err("Incomplete or mismatched snapshot files; nothing was uploaded".into()); } }
        let digest = serde_json::from_slice::<Value>(&staged.files[SNAPSHOT].bytes).ok().and_then(|m| m["digest"].as_str().filter(|d| is_sha256(d)).map(String::from)).ok_or("Invalid snapshot manifest")?;
        let marker = json!({"format": "latex-local-project", "version": 1, "project": project}).to_string().into_bytes();
        let mut desired: BTreeMap<&str, (String, &[u8])> = staged.files.iter().map(|(p, f)| (p.as_str(), (blob_id(&f.bytes), f.bytes.as_slice()))).collect();
        desired.insert(MARKER, (blob_id(&marker), &marker));

        let entry = self.bound(project)?; let (full, branch) = self.repository(project, &entry, true)?;
        let head = self.head(&full, &branch)?;
        let (_, remote) = self.tree(&full, &head)?;
        let mut journal = self.read_journal();
        self.still_linked(project, &journal, staged.generation)?;
        // a resolution must be built on the head it was reviewed against, and close conflicts that are still open
        if staged.expect.as_ref().is_some_and(|e| *e != head) { return Err(self.fail("conflict", None, MOVED)); }
        let open = if staged.merge.is_empty() { Vec::new() } else { self.conflict_refs(&full)?.0 };
        if staged.merge.iter().any(|m| !open.iter().any(|(_, sha)| sha == m)) { return Err(self.fail("conflict", None, "This conflict was already resolved on GitHub. Nothing was uploaded; look again")); }
        let settle = |gh: &Github, journal: &mut Value, commit: &str| -> Result<(), String> {
            journal[project]["head"] = json!(commit); journal[project]["digest"] = json!(digest); journal[project]["saved"] = json!(now());
            journal[project].as_object_mut().unwrap().remove("pending"); gh.write_journal(journal)
        };
        if staged.merge.is_empty() && same(&remote, &desired) { // nothing to commit (or an earlier attempt already landed); a resolution always commits, so the conflict becomes its parent
            settle(self, &mut journal, &head)?;
            return Ok(json!({"pushed": false, "unchanged": true, "commit": head, "digest": digest}));
        }
        let ours = entry["head"] == head || entry["pending"]["commit"] == head;
        let fresh = entry["head"].is_null() && remote.keys().all(|p| p == "README.md" || p == MARKER); // the repository exactly as creating it left it
        if staged.expect.is_none() && !ours && !fresh { return Err(self.preserve(&full, &entry, &head, &remote, &desired, &digest)); }

        let tree = self.upload(&full, &remote, &desired)?;
        let parents: Vec<&String> = std::iter::once(&head).chain(&staged.merge).collect();
        let message = if staged.merge.is_empty() { format!("LaTeX Local snapshot {}", &digest[..12]) } else { format!("LaTeX Local snapshot {} (resolves {} conflict{})", &digest[..12], staged.merge.len(), if staged.merge.len() == 1 { "" } else { "s" }) };
        let (status, c) = self.api("POST", &format!("/repos/{full}/git/commits"), Some(&json!({"message": message, "tree": tree, "parents": parents})))?;
        let commit = c["sha"].as_str().filter(|s| status == 201 && is_sha(s)).ok_or_else(|| self.refused(status, &c, "GitHub refused the commit"))?.to_string();

        journal = self.read_journal(); self.still_linked(project, &journal, staged.generation)?; // the last look before the ref moves; a disconnect or deletion meanwhile must not be written over
        journal[project]["pending"] = json!({"commit": commit, "parent": head}); self.write_journal(&journal)?; // a lost answer below is recognised on retry
        let moved = self.api("PATCH", &format!("/repos/{full}/git/refs/heads/{branch}"), Some(&json!({"sha": commit, "force": false})))
            .map_err(|e| format!("{e}. The upload may or may not have finished; save again to check"))?;
        match moved.0 {
            200 => {},
            422 => { // not a fast-forward: someone else pushed first
                journal[project].as_object_mut().unwrap().remove("pending"); self.write_journal(&journal)?;
                if staged.expect.is_some() { return Err(self.fail("conflict", None, MOVED)); }
                let head = self.head(&full, &branch)?; let (_, remote) = self.tree(&full, &head)?;
                return Err(self.preserve(&full, &entry, &head, &remote, &desired, &digest));
            },
            403 | 404 => return Err(self.fail("permission", None, "GitHub did not allow updating the repository (a protected branch or lost access); nothing was published")),
            s => return Err(format!("GitHub refused the update ({s}); nothing was published")),
        }
        let unverified = || self.fail("transient", None, "GitHub's copy could not be verified, so this is not marked as saved. Save again to check");
        if self.head(&full, &branch)? != commit { return Err(unverified()); }
        let (read_tree, back) = self.tree(&full, &commit)?;
        if read_tree != tree || !same(&back, &desired) { return Err(unverified()); }
        settle(self, &mut journal, &commit)?;
        // the resolved conflicts are now parents of the head, so their branches only duplicate history; a branch left behind is harmless
        let closed = open.iter().filter(|(_, sha)| staged.merge.contains(sha)).filter(|(name, _)| self.api("DELETE", &format!("/repos/{full}/git/refs/heads/{name}"), None).is_ok_and(|(s, _)| s == 204)).count();
        Ok(json!({"pushed": true, "commit": commit, "digest": digest, "files": desired.len(), "uploaded_bytes": staged.total, "resolved": staged.merge.len(), "closed": closed}))
    }

    /// Send the blobs GitHub does not have yet (compared with `remote`), then make the complete tree. Returns the tree id.
    fn upload(&self, full: &str, remote: &BTreeMap<String, (String, u64)>, desired: &BTreeMap<&str, (String, &[u8])>) -> Result<String, String> {
        for (path, (id, bytes)) in desired {
            if remote.get(*path).is_some_and(|(r, _)| r == id) { continue; }
            let (status, r) = self.api("POST", &format!("/repos/{full}/git/blobs"), Some(&json!({"content": STANDARD.encode(bytes), "encoding": "base64"})))?;
            if status != 201 || r["sha"] != json!(id) { return Err(self.refused(status, &r, &format!("GitHub did not store {path} as sent"))); }
        }
        let rows: Vec<Value> = desired.iter().map(|(p, (id, _))| json!({"path": p, "mode": "100644", "type": "blob", "sha": id})).collect();
        let (status, t) = self.api("POST", &format!("/repos/{full}/git/trees"), Some(&json!({"tree": rows})))?;
        t["sha"].as_str().filter(|s| status == 201 && is_sha(s)).map(String::from).ok_or_else(|| self.refused(status, &t, "GitHub refused the file list"))
    }

    /// GH-06: the snapshot could not be saved over a newer head. Keep it on GitHub as a commit on its own branch (parent: the version this computer
    /// last had in common with GitHub, else the head it met), never on the main branch. The branch is named by the snapshot digest, so a repeated
    /// attempt finds the same branch instead of making another. Always a `conflict` failure; the message says whether GitHub holds the version now.
    fn preserve(&self, full: &str, entry: &Value, head: &str, remote: &BTreeMap<String, (String, u64)>, desired: &BTreeMap<&str, (String, &[u8])>, digest: &str) -> String {
        let name = format!("{CONFLICTS}{}", &digest[..16]);
        let kept = (|| -> Result<(), String> {
            let found = |gh: &Github| -> Result<Option<bool>, String> { // None: no such branch; Some(same content?)
                let (status, r) = gh.api("GET", &format!("/repos/{full}/git/ref/heads/{name}"), None)?;
                if status == 404 { return Ok(None); }
                let sha = r["object"]["sha"].as_str().filter(|s| status == 200 && is_sha(s)).ok_or("GitHub could not read the conflict branch")?;
                Ok(Some(same(&gh.tree(full, sha)?.1, desired)))
            };
            match found(self)? { Some(true) => return Ok(()), Some(false) => return Err("a different version already has its name".into()), None => {} }
            let tree = self.upload(full, remote, desired)?;
            let base = entry["head"].as_str().filter(|h| is_sha(h)).unwrap_or(head);
            let login = self.credentials().map(|c| c["login"].clone()).unwrap_or(Value::Null);
            let record = json!({"format": "latex-local-conflict", "version": 1, "digest": digest, "base": entry["head"].as_str().filter(|h| is_sha(h)), "head": head, "by": login, "at": now()});
            let (status, c) = self.api("POST", &format!("/repos/{full}/git/commits"), Some(&json!({"message": format!("LaTeX Local unresolved conflict {}\n\n{record}", &digest[..12]), "tree": tree, "parents": [base]})))?;
            let commit = c["sha"].as_str().filter(|s| status == 201 && is_sha(s)).ok_or_else(|| self.refused(status, &c, "GitHub refused the conflict copy"))?.to_string();
            let (status, r) = self.api("POST", &format!("/repos/{full}/git/refs"), Some(&json!({"ref": format!("refs/heads/{name}"), "sha": commit})))?;
            if status != 201 && status != 422 { return Err(self.refused(status, &r, "GitHub refused the conflict branch")); } // 422: it exists (an answer lost earlier); read it back below
            if found(self)? == Some(true) { Ok(()) } else { Err("GitHub's copy could not be verified".into()) }
        })();
        match kept {
            Ok(()) => self.fail("conflict", None, &format!("{CHANGED}: this computer's version is kept on GitHub as an unresolved conflict (branch {name}) and here. Resolve it in Settings › GitHub, here or on another computer")),
            Err(e) => self.fail("conflict", None, &format!("{CHANGED}. This computer's version is kept only here for now ({}); it is offered to GitHub again on the next save", e.trim_end_matches('.'))),
        }
    }

    /// The open conflict branches of a repository, by name and commit: (list, truncated).
    fn conflict_refs(&self, full: &str) -> Result<(Vec<(String, String)>, bool), String> {
        let (status, list) = self.api("GET", &format!("/repos/{full}/git/matching-refs/heads/{}", CONFLICTS.trim_end_matches('/')), None)?; // a prefix match; names are filtered below
        if status == 404 { return Ok((Vec::new(), false)); }
        let list = list.as_array().filter(|_| status == 200).ok_or_else(|| format!("GitHub could not list the conflicts ({status})"))?;
        let refs: Vec<(String, String)> = list.iter().filter_map(|r| {
            let name = r["ref"].as_str()?.strip_prefix("refs/heads/")?;
            let sha = r["object"]["sha"].as_str().filter(|s| is_sha(s) && r["object"]["type"] == "commit")?;
            (name.starts_with(CONFLICTS) && branch_ok(name)).then(|| (name.to_string(), sha.to_string()))
        }).collect();
        let truncated = refs.len() > MAX_CONFLICTS;
        Ok((refs.into_iter().take(MAX_CONFLICTS).collect(), truncated))
    }
    /// GH-06: the unresolved conflicts of a bound project, each with what its commit records. A record that cannot be read is listed as such
    /// (its files are still a complete snapshot); nothing in it is trusted beyond its shape.
    pub(super) fn conflicts(&self, project: &str) -> Result<Value, String> {
        let entry = self.bound(project)?; let (full, _) = self.repository(project, &entry, false)?;
        let (refs, truncated) = self.conflict_refs(&full)?;
        let mut out = Vec::new();
        for (name, sha) in refs {
            let (status, c) = self.api("GET", &format!("/repos/{full}/git/commits/{sha}"), None)?;
            if status != 200 { continue; } // gone since it was listed
            let record = c["message"].as_str().filter(|m| m.len() <= 4096).and_then(|m| m.split_once("\n\n")).and_then(|(_, r)| serde_json::from_str::<Value>(r.trim()).ok())
                .filter(|r| r["format"] == "latex-local-conflict" && r["version"] == 1 && r["digest"].as_str().is_some_and(is_sha256));
            let commit = |v: &Value| v.as_str().filter(|s| is_sha(s)).map(String::from);
            out.push(match record {
                Some(r) => json!({"branch": name, "commit": sha, "digest": r["digest"], "base": commit(&r["base"]), "head": commit(&r["head"]),
                    "by": r["by"].as_str().filter(|l| valid_login(l)), "at": r["at"].as_u64(), "valid": true}),
                None => json!({"branch": name, "commit": sha, "valid": false}),
            });
        }
        Ok(json!({"conflicts": out, "truncated": truncated}))
    }

    fn blob(&self, full: &str, id: &str, size: u64) -> Result<Vec<u8>, String> {
        let (status, r) = self.api("GET", &format!("/repos/{full}/git/blobs/{id}"), None)?;
        if status != 200 || r["encoding"] != "base64" { return Err(format!("GitHub could not return a file ({status})")); }
        let bytes = STANDARD.decode(r["content"].as_str().unwrap_or("").replace('\n', "")).map_err(|_| "Invalid GitHub response")?;
        if bytes.len() as u64 != size || blob_id(&bytes) != id { return Err("A file from GitHub did not match its checksum; nothing was opened".into()); }
        Ok(bytes)
    }
    /// Fetch the latest snapshot into memory, verified against its manifest; the browser then reads it in chunks. Nothing local changes.
    /// `{project}` reads the repository bound to that project; `{repository_id}` (GH-04) reads one that is not linked yet, read-only, to open it
    /// as a new copy or to compare it. Either way the marker must be one this version understands, and nothing local or in the journal changes.
    pub(super) fn pull(&mut self, value: &Value) -> Result<Value, String> {
        self.pulled = None;
        let (full, branch, expected) = match (value["project"].as_str(), value["repository_id"].as_u64()) {
            (Some(project), None) => { let entry = self.bound(project)?; let (full, branch) = self.repository(project, &entry, false)?; (full, branch, Some(project)) }
            (None, Some(id)) => { let (full, branch) = self.reach(id, "this repository", false)?; (full, branch, None) }
            _ => return Err("Name a project or a repository".into()),
        };
        // GH-06: `commit` reads an older version (a conflict, or the common base) of the same repository; `manifest_only` stops after the manifest
        let head = match &value["commit"] { Value::Null => self.head(&full, &branch)?, v => v.as_str().filter(|c| is_sha(c)).ok_or("Invalid commit")?.to_string() };
        let (_, remote) = self.tree(&full, &head)?;
        let plain = |p: &str| remote.get(p).filter(|(id, _)| id != "-");
        let (id, size) = plain(MARKER).ok_or("This repository has no LaTeX Local project in it")?;
        let marker: Value = serde_json::from_slice(&self.blob(&full, id, *size)?).map_err(|_| "Invalid project marker")?;
        let (state, found) = latex_core::binding::marker_state(&marker);
        if state == "schema" { return Err("This project was made by a version of LaTeX Local this one does not know; nothing was opened".into()); }
        let project = match expected { Some(project) => if marker["format"] != latex_core::binding::FORMAT || marker["project"] != project { return Err("This repository belongs to a different project".into()); } else { project.to_string() },
            None => found.map(String::from).ok_or("This repository has no valid LaTeX Local project marker")? };
        let (id, size) = plain(SNAPSHOT).ok_or("Nothing was saved to this repository yet")?;
        if *size > 4 * 1024 * 1024 { return Err("The snapshot manifest is too large".into()); }
        let manifest_bytes = self.blob(&full, id, *size)?;
        let manifest: Value = serde_json::from_slice(&manifest_bytes).map_err(|_| "Invalid snapshot manifest")?;
        if value["manifest_only"] == true {
            let listing = json!([{"path": SNAPSHOT, "size": manifest_bytes.len()}]);
            self.pulled = Some(Pulled { files: BTreeMap::from([(SNAPSHOT.to_string(), manifest_bytes)]) });
            return Ok(json!({"commit": head, "digest": manifest["digest"], "files": listing, "ignored": [], "project": project}));
        }
        let mut wanted: Vec<(String, u64, String)> = Vec::new();
        let listed = manifest["files"].as_array().filter(|f| f.len() <= 1000).ok_or("Invalid snapshot manifest")?;
        let named = |item: &Value, fixed: Option<&str>| -> Result<(String, u64, String), String> {
            let path = fixed.or(item["path"].as_str()).ok_or("Invalid snapshot manifest")?;
            let (size, digest) = (item["size"].as_u64().ok_or("Invalid snapshot manifest")?, item["sha256"].as_str().filter(|d| is_sha256(d)).ok_or("Invalid snapshot manifest")?);
            path_ok(path)?; Ok((path.to_string(), size, digest.to_string()))
        };
        // GH-07: `only` reads just these project files of that version (at most 8), none of them larger than `max_bytes`: a file is checked against the manifest before it is fetched.
        // The saved edit history, PDF and review log are never part of such a read (an agent's or a comparison's), only the project's own files.
        let only: Option<Vec<&str>> = match &value["only"] { Value::Null => None, v => Some(v.as_array().filter(|a| (1..=8).contains(&a.len())).and_then(|a| a.iter().map(Value::as_str).collect()).ok_or("Invalid file list")?) };
        for item in listed { wanted.push(named(item, None)?); }
        if only.is_none() {
            if manifest["history"].is_object() { wanted.push(named(&manifest["history"], Some(HISTORY))?); }
            if manifest["pdf"].is_object() { wanted.push(named(&manifest["pdf"], Some(PDF))?); }
            if manifest["review"].is_object() { wanted.push(named(&manifest["review"], Some(REVIEW))?); }
        }
        if let Some(only) = &only {
            if let Some(missing) = only.iter().find(|p| !wanted.iter().any(|w| w.0 == **p)) { return Err(format!("{missing} is not in that version")); }
            wanted.retain(|w| only.contains(&w.0.as_str()));
            let max = value["max_bytes"].as_u64().unwrap_or(u64::MAX);
            if let Some(big) = wanted.iter().find(|w| w.1 > max) { return Err(format!("{} is larger than {} bytes, more than is read here", big.0, max)); }
        }
        let mut total = manifest_bytes.len(); let mut files = BTreeMap::new();
        for (path, size, digest) in &wanted {
            let (id, listed_size) = plain(path).ok_or_else(|| format!("{path} is missing from the repository"))?;
            if listed_size != size || files.contains_key(path) { return Err(format!("{path} does not match the snapshot manifest")); }
            total = total.checked_add(*size as usize).filter(|t| *t <= MAX_TOTAL).ok_or("The snapshot is larger than 96 MiB")?;
            let bytes = self.blob(&full, id, *size)?;
            if sha256_hex(&bytes) != *digest { return Err(format!("{path} does not match the snapshot manifest; nothing was opened")); }
            files.insert(path.clone(), bytes);
        }
        files.insert(SNAPSHOT.into(), manifest_bytes);
        let ignored: Vec<&String> = remote.keys().filter(|p| only.is_none() && !files.contains_key(*p) && p.as_str() != MARKER).take(20).collect();
        let listing: Vec<Value> = files.iter().map(|(p, b)| json!({"path": p, "size": b.len()})).collect();
        self.pulled = Some(Pulled { files });
        Ok(json!({"commit": head, "digest": manifest["digest"], "files": listing, "ignored": ignored, "project": project}))
    }
    /// The project's own files of the fetched snapshot: not the manifest, history, PDF or review log (all under `.latex-local/`).
    pub(crate) fn pulled_files(&self) -> Result<Vec<(&str, &[u8])>, String> {
        Ok(self.pulled.as_ref().ok_or("Nothing was fetched")?.files.iter().filter(|(path, _)| !path.starts_with(".latex-local/")).map(|(path, bytes)| (path.as_str(), bytes.as_slice())).collect())
    }
    pub(super) fn pull_read(&self, value: &Value) -> Result<Value, String> {
        let bytes = self.pulled.as_ref().ok_or("Nothing was fetched")?.files.get(field(value, "path")?).ok_or("Unknown snapshot file")?;
        let at = value["offset"].as_u64().and_then(|o| usize::try_from(o).ok()).filter(|o| *o <= bytes.len()).ok_or("Invalid offset")?;
        let end = (at + 270_000).min(bytes.len());
        Ok(json!({"data": STANDARD.encode(&bytes[at..end]), "eof": end == bytes.len()}))
    }
}
