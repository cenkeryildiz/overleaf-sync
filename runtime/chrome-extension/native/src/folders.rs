// SPDX-License-Identifier: AGPL-3.0-only
//! Helper-backed project folders: the user picks a folder in the helper's own macOS dialog and gets an opaque grant token; every later
//! operation names that token plus a relative path and can never reach outside the granted folder. Writes are staged in a temp file in the
//! target's directory and renamed over it only if the target still has the hash the browser last saw (no lost updates, no partial files).
use super::{settings_path, text};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::{self, File, OpenOptions, Permissions}, io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt}, path::{Path, PathBuf}};

const CHUNK: usize = 256 * 1024;
const FILE_MAX: u64 = 64 * 1024 * 1024;
const GRANTS_MAX: usize = 256;
const STAGED_MAX: usize = 16;
const LIST_MAX: usize = 800_000; // a reply must stay under one frame (main.rs send: 900 kB)
const SNAPSHOT_MAX: usize = 700_000; // one snapshot reply: listing plus inlined bytes; leaves headroom below the 900 kB frame
const SMALL_WRITE: usize = 512 * 1024; // folder_write: a whole file in one message (main.rs accepts frames up to 1 MB; base64 is 4/3 larger)
const PROJECT_FILES: usize = 1000; // the project limits of local-disk-core.mjs scan()
const PROJECT_BYTES: u64 = 64 * 1024 * 1024;
type Fail = (&'static str, String); // (kind, message); kind is one of not_found | conflict | denied | invalid | io
type Res<T> = Result<T, Fail>;
fn fail<T>(kind: &'static str, message: &str) -> Res<T> { Err((kind, message.into())) }
fn io_err(error: io::Error) -> Fail {
    if error.kind() == io::ErrorKind::NotFound { ("not_found", "Not found".into()) } else { ("io", "Folder operation failed".into()) }
}
fn arg<'a>(value: &'a Value, key: &str) -> Res<&'a str> { text(value, key).map_err(|message| ("invalid", message)) }
fn is_hex64(value: &str) -> bool { value.len() == 64 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) }
fn random_hex() -> Res<String> {
    let mut random = [0u8; 16];
    File::open("/dev/urandom").and_then(|mut file| file.read_exact(&mut random)).map_err(|_| ("io", "Random source unavailable".to_string()))?;
    Ok(format!("{:032x}", u128::from_ne_bytes(random)))
}
/// Same rules as local-disk-core.mjs parts(): no empty, dot-leading or backslash/NUL parts, at most 1024 characters and 16 levels.
fn parts(path: &str) -> Res<Vec<&str>> {
    let names: Vec<&str> = path.split('/').collect();
    if path.len() > 1024 || path.contains(['\\', '\0']) || names.len() > 16 || names.iter().any(|name| name.is_empty() || name.starts_with('.')) { return fail("invalid", "Invalid project path"); }
    Ok(names)
}
/// The directory chain below `root`; each component must exist, be a real directory and not a link.
fn dir(root: &Path, names: &[&str]) -> Res<PathBuf> {
    let mut current = root.to_path_buf();
    for name in names {
        current.push(name);
        let meta = fs::symlink_metadata(&current).map_err(io_err)?;
        if meta.file_type().is_symlink() { return fail("denied", "Symbolic links are not allowed"); }
        if !meta.is_dir() { return fail("invalid", "Not a folder"); }
    }
    Ok(current)
}
fn split<'a>(root: &Path, path: &'a str) -> Res<(PathBuf, &'a str)> {
    let mut names = parts(path)?; let name = names.pop().unwrap_or_default();
    Ok((dir(root, &names)?, name))
}
/// An existing entry (file or directory, never a link); "" is the root itself when `root_ok`.
fn entry(root: &Path, path: &str, root_ok: bool) -> Res<(PathBuf, fs::Metadata)> {
    let found = if root_ok && path.is_empty() { root.to_path_buf() } else { let (parent, name) = split(root, path)?; parent.join(name) };
    let meta = fs::symlink_metadata(&found).map_err(io_err)?;
    if meta.file_type().is_symlink() { return fail("denied", "Symbolic links are not allowed"); }
    Ok((found, meta))
}
/// A macOS file or folder dialog, brought to the front so Esc and the keyboard reach it. AppKit's activation takes about 0.1 s where
/// AppleScript's `activate` took 2 s (measured 13 Dec 2026). Returns the chosen POSIX path, or None when it was cancelled.
pub(crate) fn dialog(choose: &str, prompt: &str, types: &[&str]) -> Option<String> {
    let options = serde_json::json!({"withPrompt": prompt, "ofType": types}); let options = if types.is_empty() { serde_json::json!({"withPrompt": prompt}) } else { options };
    let script = format!("ObjC.import('AppKit'); $.NSApplication.sharedApplication.activateIgnoringOtherApps(true); const app = Application.currentApplication(); app.includeStandardAdditions = true; app.{choose}({options}).toString()");
    let out = std::process::Command::new("/usr/bin/osascript").args(["-l", "JavaScript", "-e", &script]).output().ok()?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && path.starts_with('/')).then_some(path)
}
fn open(path: &Path, write: bool) -> io::Result<File> {
    let mut options = OpenOptions::new(); options.read(!write).custom_flags(libc::O_NOFOLLOW);
    if write { options.write(true).create_new(true).mode(0o600); }
    options.open(path)
}
fn sha_file(path: &Path) -> Res<String> {
    let mut file = open(path, false).map_err(io_err)?; let mut hash = Sha256::new(); let mut buffer = vec![0; 64 * 1024];
    loop { match file.read(&mut buffer).map_err(io_err)? { 0 => break, n => hash.update(&buffer[..n]) } }
    Ok(format!("{:x}", hash.finalize()))
}
fn mtime_ms(meta: &fs::Metadata) -> i64 { meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000 }
/// The files and folders of a directory (never links or special files, never our staging files) with their `folder_list` records.
fn listing(path: &Path) -> Res<Vec<(String, fs::Metadata, Value)>> {
    let (mut entries, mut bytes) = (Vec::new(), 0);
    for item in fs::read_dir(path).map_err(io_err)?.flatten() {
        let (Some(name), Ok(meta)) = (item.file_name().to_str().map(String::from), fs::symlink_metadata(item.path())) else { continue };
        if name.starts_with(".latex-local-") && name.ends_with(".tmp") || !(meta.is_file() || meta.is_dir()) { continue; } // our staging files, links, special files
        let record = json!({"name": name, "kind": if meta.is_dir() { "directory" } else { "file" }, "size": if meta.is_dir() { 0 } else { meta.len() }, "mtime_ms": mtime_ms(&meta)});
        bytes += record.to_string().len() + 1;
        if bytes > LIST_MAX { return fail("invalid", "This folder has too many entries"); }
        entries.push((name, meta, record));
    }
    Ok(entries)
}
/// The file types and names a project folder contributes: the same rules as `supported` and the credentials filter in local-disk-core.mjs scan().
fn project_file(name: &str) -> bool {
    let lower = name.to_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    ["tex", "ltx", "sty", "cls", "bib", "bst", "bbl", "bbx", "cbx", "lbx", "def", "cfg", "clo", "fd", "map", "png", "jpg", "jpeg", "pdf", "svg", "eps", "ps", "csv", "tsv", "dat", "txt"].contains(&ext)
        && !["credentials", "secrets", "passwords"].iter().any(|word| lower == *word || lower.starts_with(&format!("{word}.")))
}
struct Found { rel: String, path: PathBuf, size: u64, mtime: i64 }
/// scan()'s walk: skips dot names and node_modules/target/__pycache__/build/dist, at most 16 levels, 1000 files and 64 MB (same error texts).
fn collect(dir: &Path, prefix: &str, depth: usize, found: &mut Vec<Found>, total: &mut u64) -> Res<()> {
    if depth > 16 { return fail("invalid", "Project folder nesting is too deep"); }
    for (name, meta, _) in listing(dir)? {
        if name.starts_with('.') || ["node_modules", "target", "__pycache__", "build", "dist"].contains(&name.to_lowercase().as_str()) { continue; }
        if meta.is_dir() { let rel = format!("{prefix}{name}"); parts(&rel)?; collect(&dir.join(&name), &format!("{rel}/"), depth + 1, found, total)?; continue; }
        if !project_file(&name) { continue; }
        let rel = format!("{prefix}{name}"); parts(&rel)?;
        *total += meta.len();
        if found.len() >= PROJECT_FILES || *total > PROJECT_BYTES { return fail("invalid", "Project exceeds 1,000 files or 64 MB; choose its own project folder"); }
        found.push(Found { rel, path: dir.join(&name), size: meta.len(), mtime: mtime_ms(&meta) });
    }
    Ok(())
}

struct Stage { root: String, rel: String, file: File, temp: PathBuf, size: u64, written: u64, hash: Sha256 }
pub struct Folders { store: PathBuf, home: PathBuf, cache: PathBuf, staged: HashMap<String, Stage>, kind: Option<&'static str> }
impl Drop for Folders { fn drop(&mut self) { for stage in self.staged.values() { let _ = fs::remove_file(&stage.temp); } } }
impl Folders {
    pub fn production() -> Self { Self::new(settings_path().with_file_name("folders.json"), PathBuf::from(std::env::var_os("HOME").unwrap_or_default())) }
    fn new(store: PathBuf, home: PathBuf) -> Self {
        let home = fs::canonicalize(&home).unwrap_or(home); // an empty HOME matches nothing: only /Volumes can then be granted
        let cache = home.join("Library/Caches/LaTeX Local/projects"); // temporary copies of GitHub projects (user, 13 Dec 2026)
        Folders { store, home, cache, staged: HashMap::new(), kind: None }
    }
    /// A temporary copy: one folder directly in the cache, named by the project id.
    fn is_temp(&self, path: &Path) -> bool { path.strip_prefix(&self.cache).is_ok_and(|rel| rel.components().count() == 1) }
    /// Write `files` into a fresh temporary folder for `project` (an older copy there is replaced) and grant it.
    pub fn temp(&mut self, project: &str, files: &[(&str, &[u8])]) -> Result<Value, String> {
        self.kind = None;
        self.make_temp(project, files).map_err(|(kind, message)| { self.kind = Some(kind); message })
    }
    fn make_temp(&mut self, project: &str, files: &[(&str, &[u8])]) -> Res<Value> {
        if project.len() != 36 || !project.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { return fail("invalid", "Invalid project"); }
        let root = self.cache.join(project);
        if fs::symlink_metadata(&root).is_ok() { fs::remove_dir_all(&root).map_err(io_err)?; }
        fs::create_dir_all(&root).map_err(io_err)?;
        for (path, bytes) in files {
            let mut names = parts(path)?; let name = names.pop().unwrap_or_default();
            let parent = names.iter().fold(root.clone(), |at, n| at.join(n));
            fs::create_dir_all(&parent).map_err(io_err)?;
            let mut file = open(&parent.join(name), true).map_err(io_err)?; file.write_all(bytes).map_err(io_err)?;
        }
        self.grant(&root)
    }
    /// The error kind of the last failed operation, for the reply frame.
    pub fn failure(&self) -> Option<&'static str> { self.kind }
    pub fn handle(&mut self, op: &str, value: &Value) -> Result<Value, String> {
        self.kind = None;
        self.run(op, value).map_err(|(kind, message)| { self.kind = Some(kind); message })
    }
    /// Under $HOME (not $HOME itself, ~/Library or ~/.*) or under /Volumes/<x>/; Downloads, Desktop and Documents themselves are allowed.
    fn allowed(&self, path: &Path) -> bool {
        if self.is_temp(path) { return true; }
        if let Ok(rel) = path.strip_prefix(&self.home) {
            return !self.home.as_os_str().is_empty() && rel.components().next().is_some_and(|first| { let name = first.as_os_str().to_string_lossy(); !name.starts_with('.') && name != "Library" });
        }
        path.strip_prefix("/Volumes").is_ok_and(|rel| rel.components().count() >= 2)
    }
    /// Where an imported file is worked on. A .tex in its own folder: that folder, in place (`main` names the file). A .tex lying loose in
    /// Downloads, Desktop, Documents or the home folder (whole folders too big to be a project): a new folder named after it beside it, holding a
    /// copy; the original is not touched. A ZIP: a new empty folder named after it beside it, to unpack into; `source` grants the ZIP's folder for reading.
    fn place(&mut self, file: &Path) -> Res<Value> {
        let file = fs::canonicalize(file).map_err(|_| ("not_found", "File unavailable".to_string()))?;
        let (Some(parent), Some(name)) = (file.parent(), file.file_name().and_then(|n| n.to_str())) else { return fail("invalid", "Unsupported file") };
        if !fs::symlink_metadata(&file).map_err(io_err)?.is_file() { return fail("invalid", "Choose a file"); }
        let ext = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "tex" && ext != "zip" { return fail("invalid", "Choose a .tex file or a ZIP project"); }
        let general = parent == self.home || (parent.parent() == Some(self.home.as_path()) && ["Downloads", "Desktop", "Documents"].iter().any(|n| parent.ends_with(n)));
        if ext == "tex" && !general {
            let mut out = self.grant(parent)?; out["main"] = json!(file.to_str()); out["mode"] = json!("in_place"); return Ok(out);
        }
        let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).filter(|s| !s.is_empty() && !s.starts_with('.')).unwrap_or("project");
        let target = (1..=50).map(|n| parent.join(if n == 1 { stem.to_string() } else { format!("{stem} {n}") })).find(|p| fs::symlink_metadata(p).is_err())
            .ok_or(("invalid", "Too many folders with this name next to the file".to_string()))?;
        if !self.allowed(&target) { return fail("denied", "This file's folder cannot hold a project folder"); }
        fs::create_dir(&target).map_err(io_err)?;
        if ext == "tex" {
            fs::copy(&file, target.join(name)).map_err(io_err)?;
            let mut out = self.grant(&target)?; out["main"] = json!(target.join(name).to_str()); out["mode"] = json!("copy"); return Ok(out);
        }
        let source = self.grant(parent)?;
        let mut out = self.grant(&target)?; out["mode"] = json!("zip"); out["source"] = source["root"].clone(); out["file"] = json!(name); Ok(out)
    }
    fn grants(&self) -> Map<String, Value> {
        fs::read(&self.store).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }
    fn save(&self, grants: &Map<String, Value>) -> Res<()> {
        let write = || -> io::Result<()> {
            fs::create_dir_all(self.store.parent().unwrap_or(Path::new(".")))?;
            let temporary = self.store.with_extension("json.new"); let _ = fs::remove_file(&temporary);
            let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
            file.write_all(Value::Object(grants.clone()).to_string().as_bytes())?; file.sync_all()?;
            fs::rename(temporary, &self.store)
        };
        write().map_err(|_| ("io", "Folder list unavailable".to_string()))
    }
    /// The granted folder for a token, re-checked on every call: still the same canonical path, still an allowed place.
    fn root(&self, token: &str) -> Res<PathBuf> {
        let stored = if token.len() == 32 { self.grants().get(token).and_then(Value::as_str).map(PathBuf::from) } else { None };
        match stored {
            Some(path) if fs::canonicalize(&path).ok().as_deref() == Some(path.as_path()) && path.is_dir() && self.allowed(&path) => Ok(path),
            _ => fail("denied", "This folder is no longer available; choose it again"),
        }
    }
    fn grant(&mut self, selected: &Path) -> Res<Value> {
        let path = fs::canonicalize(selected).map_err(|_| ("not_found", "Folder unavailable".to_string()))?;
        let text = path.to_str().ok_or(("invalid", "Unsupported folder name".to_string()))?;
        if !path.is_dir() || !self.allowed(&path) { return fail("denied", "This folder cannot be used as a project folder"); }
        let mut grants = self.grants();
        let token = match grants.iter().find(|(_, stored)| stored.as_str() == Some(text)) {
            Some((token, _)) => token.clone(),
            None => {
                if grants.len() >= GRANTS_MAX { return fail("invalid", "Too many project folders; forget one first"); }
                let token = random_hex()?; grants.insert(token.clone(), json!(text)); self.save(&grants)?; token
            }
        };
        Ok(json!({"root": token, "name": path.file_name().and_then(|name| name.to_str()).unwrap_or(""), "path": text}))
    }
    fn run(&mut self, op: &str, value: &Value) -> Res<Value> {
        match op {
            // Import from the Mac (user, 13 Dec 2026: work where the file is): the helper's own file dialog, then `place`
            "folder_choose_file" => {
                let Some(picked) = dialog("chooseFile", "Choose a .tex file or a ZIP project", &["tex", "zip"]) else { return fail("denied", "File selection canceled") };
                self.place(Path::new(&picked))
            },
            "folder_choose" => {
                let Some(picked) = dialog("chooseFolder", "Choose your LaTeX project folder", &[]) else { return fail("denied", "Folder selection canceled") };
                self.grant(Path::new(&picked))
            },
            "folder_check" => Ok(match self.root(arg(value, "root")?) {
                Ok(path) => json!({"granted": true, "name": path.file_name().and_then(|name| name.to_str()), "path": path.to_str()}),
                Err(_) => json!({"granted": false, "name": null, "path": null}),
            }),
            "folder_forget" => {
                let token = arg(value, "root")?; let mut grants = self.grants();
                if grants.remove(token).is_some() { self.save(&grants)?; }
                self.abort_where(|stage| stage.root == token); Ok(json!({"forgotten": true}))
            },
            "folder_temp" => self.make_temp(arg(value, "project")?, &[]), // an empty temporary folder: a new GitHub project's files are written by the page
            "folder_temp_remove" => { // only a temporary copy is ever deleted whole
                let token = arg(value, "root")?; let path = self.root(token)?;
                if !self.is_temp(&path) { return fail("denied", "Only a temporary copy can be deleted"); }
                self.abort_where(|stage| stage.root == token);
                fs::remove_dir_all(&path).map_err(io_err)?;
                let mut grants = self.grants(); grants.remove(token); self.save(&grants)?; Ok(json!({"removed": true}))
            },
            "folder_write_chunk" => self.chunk(value),
            "folder_write_commit" => self.commit(value),
            "folder_write_abort" => { if let Some(stage) = self.staged.remove(arg(value, "token")?) { let _ = fs::remove_file(stage.temp); } Ok(json!({"aborted": true})) },
            _ => { let root = self.root(arg(value, "root")?)?; self.on_root(op, &root, value) },
        }
    }
    fn abort_where(&mut self, selected: impl Fn(&Stage) -> bool) {
        self.staged.retain(|_, stage| { if selected(stage) { let _ = fs::remove_file(&stage.temp); false } else { true } });
    }
    fn on_root(&mut self, op: &str, root: &Path, value: &Value) -> Res<Value> {
        match op {
            "folder_list" => {
                let (path, meta) = entry(root, arg(value, "dir")?, true)?;
                if !meta.is_dir() { return fail("invalid", "Not a folder"); }
                let entries: Vec<Value> = listing(&path)?.into_iter().map(|(_, _, record)| record).collect();
                Ok(json!({"entries": entries}))
            },
            "folder_snapshot" => self.snapshot(arg(value, "dir")?, root),
            "folder_write" => {
                let data = arg(value, "data")?;
                if data.len() > SMALL_WRITE * 4 / 3 + 4 { return fail("invalid", "File too large for one message"); }
                let bytes = STANDARD.decode(data).map_err(|_| ("invalid", "Invalid file encoding".to_string()))?;
                if bytes.len() > SMALL_WRITE { return fail("invalid", "File too large for one message"); }
                let mut stage = self.stage(root, arg(value, "root")?, arg(value, "path")?, bytes.len() as u64)?;
                if let Err(error) = stage.file.write_all(&bytes) { let _ = fs::remove_file(&stage.temp); return Err(io_err(error)); }
                stage.hash.update(&bytes); stage.written = stage.size;
                self.complete(&stage, value)
            },
            "folder_stat" => {
                let (_, meta) = entry(root, arg(value, "path")?, true)?;
                if !(meta.is_file() || meta.is_dir()) { return fail("invalid", "Unsupported file type"); }
                Ok(json!({"kind": if meta.is_dir() { "directory" } else { "file" }, "size": if meta.is_dir() { 0 } else { meta.len() }, "mtime_ms": mtime_ms(&meta), "id": format!("{}:{}", meta.dev(), meta.ino())}))
            },
            "folder_read" => {
                let (path, meta) = entry(root, arg(value, "path")?, false)?;
                let (Some(offset), Some(length)) = (value["offset"].as_u64(), value["length"].as_u64().filter(|length| *length <= CHUNK as u64)) else { return fail("invalid", "Invalid range") };
                if !meta.is_file() { return fail("invalid", "Not a file"); }
                let file = open(&path, false).map_err(io_err)?; let mut data = vec![0; length as usize]; let mut have = 0;
                while have < data.len() { match file.read_at(&mut data[have..], offset + have as u64).map_err(io_err)? { 0 => break, n => have += n } }
                data.truncate(have);
                Ok(json!({"data": STANDARD.encode(&data), "size": meta.len(), "mtime_ms": mtime_ms(&meta), "eof": offset + have as u64 >= meta.len()})) // mtime: the page needs no separate stat
            },
            // A new project goes into its own folder, named after it, inside the folder the person chose (user, 13 Dec 2026: choosing Downloads
            // did nothing, because the project's files clashed with what Downloads holds); a taken name is refused, never renamed to "… 2"
            "folder_make" => {
                let name: String = arg(value, "name")?.trim().chars().filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':')).take(100).collect();
                let name = name.trim_start_matches('.').trim(); let name = if name.is_empty() { "LaTeX project" } else { name };
                let target = root.join(name);
                match fs::create_dir(&target) { // also refuses a file or link of that name
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return fail("exists", &format!("A folder named “{name}” already exists in the folder you chose. Choose another project name.")),
                    result => result.map_err(io_err)?,
                }
                self.grant(&target).inspect_err(|_| { let _ = fs::remove_dir(&target); }) // a refused grant leaves no empty folder to clash with the retry
            },
            "folder_mkdir" => {
                let (mut current, mut created) = (root.to_path_buf(), false);
                for name in parts(arg(value, "path")?)? {
                    current.push(name);
                    match fs::symlink_metadata(&current) {
                        Ok(meta) if meta.file_type().is_symlink() => return fail("denied", "Symbolic links are not allowed"),
                        Ok(meta) if !meta.is_dir() => return fail("invalid", "A file is in the way"),
                        Ok(_) => created = false,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => { fs::DirBuilder::new().mode(0o755).create(&current).map_err(io_err)?; created = true; },
                        Err(error) => return Err(io_err(error)),
                    }
                }
                Ok(json!({"created": created}))
            },
            "folder_write_begin" => {
                let size = value["size"].as_u64().filter(|size| *size <= FILE_MAX).ok_or(("invalid", "File exceeds 64 MB".to_string()))?;
                if self.staged.len() >= STAGED_MAX { return fail("invalid", "Too many writes in progress"); }
                let handle = random_hex()?; let stage = self.stage(root, arg(value, "root")?, arg(value, "path")?, size)?;
                self.staged.insert(handle.clone(), stage);
                Ok(json!({"token": handle}))
            },
            "folder_remove" => {
                let before = arg(value, "before")?;
                let (path, meta) = entry(root, arg(value, "path")?, false)?;
                if !meta.is_file() { return fail("invalid", "Not a file"); }
                if !is_hex64(before) || sha_file(&path)? != before { return fail("conflict", "File changed on disk"); }
                fs::remove_file(path).map_err(io_err)?; Ok(json!({"removed": true}))
            },
            _ => fail("invalid", "Unknown folder operation"),
        }
    }
    fn chunk(&mut self, value: &Value) -> Res<Value> {
        let stage = self.staged.get_mut(arg(value, "token")?).ok_or(("invalid", "Unknown write".to_string()))?;
        let data = arg(value, "data")?;
        if data.len() > CHUNK * 4 / 3 + 4 || value["offset"].as_u64() != Some(stage.written) { return fail("invalid", "Invalid write chunk"); }
        let bytes = STANDARD.decode(data).map_err(|_| ("invalid", "Invalid chunk encoding".to_string()))?;
        if bytes.len() > CHUNK || bytes.len() as u64 > stage.size - stage.written { return fail("invalid", "Write exceeds the declared size"); }
        stage.file.write_all(&bytes).map_err(io_err)?;
        stage.hash.update(&bytes); stage.written += bytes.len() as u64; Ok(json!({"saved": true}))
    }
    fn commit(&mut self, value: &Value) -> Res<Value> {
        let stage = self.staged.remove(arg(value, "token")?).ok_or(("invalid", "Unknown write".to_string()))?;
        self.complete(&stage, value)
    }
    /// `finish`, and a failed one removes its temp file (after a rename the temp name no longer exists).
    fn complete(&self, stage: &Stage, value: &Value) -> Res<Value> {
        let result = self.finish(stage, value);
        if result.is_err() { let _ = fs::remove_file(&stage.temp); }
        result
    }
    /// The start of every write, staged or one-message: refuses links and non-files at the target, then opens the temp file beside it.
    fn stage(&self, root: &Path, token: &str, rel: &str, size: u64) -> Res<Stage> {
        let (parent, name) = split(root, rel)?;
        match fs::symlink_metadata(parent.join(name)) {
            Ok(meta) if meta.file_type().is_symlink() => return fail("denied", "Symbolic links are not allowed"),
            Ok(meta) if !meta.is_file() => return fail("invalid", "Not a file"),
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(io_err(error)),
            _ => (),
        }
        let temp = parent.join(format!(".latex-local-{}.tmp", random_hex()?));
        let file = open(&temp, true).map_err(io_err)?;
        Ok(Stage { root: token.into(), rel: rel.into(), file, temp, size, written: 0, hash: Sha256::new() })
    }
    /// Every project file below `dir` in one reply: size, mtime, sha256 of the bytes, and the bytes (base64) of as many small files as fit under
    /// SNAPSHOT_MAX, smallest first; the rest are listed without bytes and read with folder_read. Paths are relative to `dir`.
    fn snapshot(&self, dir: &str, root: &Path) -> Res<Value> {
        let (base, meta) = entry(root, dir, true)?;
        if !meta.is_dir() { return fail("invalid", "Not a folder"); }
        let (mut found, mut total) = (Vec::new(), 0); collect(&base, "", 0, &mut found, &mut total)?;
        let record = |file: &Found, sha: &str| json!({"path": file.rel, "size": file.size, "mtime_ms": file.mtime, "sha256": sha});
        let listed: usize = found.iter().map(|file| record(file, &"0".repeat(64)).to_string().len() + 1).sum();
        if listed > SNAPSHOT_MAX { return fail("invalid", "Listing too large for one reply"); }
        let (mut room, mut inline, mut order) = (SNAPSHOT_MAX - listed, std::collections::HashSet::new(), (0..found.len()).collect::<Vec<_>>());
        order.sort_by_key(|at| found[*at].size);
        for at in order { let cost = (found[at].size as usize).div_ceil(3) * 4 + 10; if cost > room { break; } room -= cost; inline.insert(at); }
        let mut files = Vec::with_capacity(found.len());
        for (at, file) in found.iter().enumerate() {
            let out = if inline.contains(&at) {
                let mut bytes = Vec::new(); open(&file.path, false).map_err(io_err)?.take(file.size + 1).read_to_end(&mut bytes).map_err(io_err)?;
                if bytes.len() as u64 != file.size { return fail("io", "File changed while reading"); }
                let mut out = record(file, &format!("{:x}", Sha256::digest(&bytes))); out["data"] = json!(STANDARD.encode(&bytes)); out
            } else { record(file, &sha_file(&file.path)?) };
            files.push(out);
        }
        Ok(json!({"files": files}))
    }
    fn finish(&self, stage: &Stage, value: &Value) -> Res<Value> {
        let hash = arg(value, "hash")?;
        let before = match &value["before"] { Value::Null => None, Value::String(text) if is_hex64(text) => Some(text.as_str()), _ => return fail("invalid", "Invalid expected hash") };
        if !is_hex64(hash) || stage.written != stage.size || format!("{:x}", stage.hash.clone().finalize()) != hash { return fail("invalid", "Incomplete or mismatched write"); }
        let root = self.root(&stage.root)?; let (parent, name) = split(&root, &stage.rel)?; let target = parent.join(name);
        let (current, mode) = match fs::symlink_metadata(&target) { // re-hashed here, immediately before the rename
            Ok(meta) if meta.file_type().is_symlink() => return fail("denied", "Symbolic links are not allowed"),
            Ok(meta) if !meta.is_file() => return fail("invalid", "Not a file"),
            Ok(meta) => (Some((sha_file(&target)?, meta.len())), meta.mode() & 0o7777),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (None, 0o644),
            Err(error) => return Err(io_err(error)),
        };
        if !match (before, &current) { (None, None) | (None, Some((_, 0))) => true, (Some(expected), Some((now, _))) => expected == now, _ => false } { return fail("conflict", "File changed on disk"); }
        stage.file.set_permissions(Permissions::from_mode(mode)).and_then(|_| stage.file.sync_all()).map_err(io_err)?;
        fs::rename(&stage.temp, &target).map_err(io_err)?;
        File::open(&parent).and_then(|directory| directory.sync_all()).map_err(io_err)?;
        if sha_file(&target)? != hash { return fail("io", "Written file failed verification"); }
        Ok(json!({"hash": hash}))
    }
}

#[cfg(test)] mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    struct Rig { folders: Folders, token: String, root: PathBuf, base: PathBuf }
    impl Drop for Rig { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.base); } }
    fn rig(name: &str) -> Rig {
        let base = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("latex-local-folders-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base); let root = base.join("home/Downloads"); fs::create_dir_all(&root).unwrap(); fs::create_dir_all(base.join("outside")).unwrap();
        let mut folders = Folders::new(base.join("store/folders.json"), base.join("home"));
        let token = folders.grant(&root).unwrap()["root"].as_str().unwrap().to_string();
        Rig { folders, token, root, base }
    }
    impl Rig {
        fn call(&mut self, op: &str, mut args: Value) -> Result<Value, String> { args["root"] = json!(self.token); self.folders.handle(op, &args) }
        fn kind(&self) -> Option<&'static str> { self.folders.failure() }
        /// Whole-file write through the protocol; returns the commit result.
        fn put(&mut self, path: &str, bytes: &[u8], before: Value) -> Result<Value, String> {
            let token = self.call("folder_write_begin", json!({"path": path, "size": bytes.len()}))?["token"].as_str().unwrap().to_string();
            for (n, part) in bytes.chunks(4).enumerate() { self.call("folder_write_chunk", json!({"token": token, "offset": n * 4, "data": STANDARD.encode(part)}))?; }
            self.call("folder_write_commit", json!({"token": token, "before": before, "hash": format!("{:x}", Sha256::digest(bytes))}))
        }
        fn temps(&self) -> usize { fs::read_dir(&self.root).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with(".latex-local-")).count() }
    }
    #[test]
    fn a_new_project_gets_its_own_folder_inside_the_chosen_one() {
        let mut rig = rig("make"); fs::write(rig.root.join("main.tex"), "theirs").unwrap(); // rig.root is home/Downloads
        let made = rig.call("folder_make", json!({"name": "My Thesis"})).unwrap(); assert_eq!(made["path"], json!(rig.root.join("My Thesis").to_str()));
        assert!(rig.root.join("My Thesis").is_dir() && made["root"].is_string());
        let taken = rig.call("folder_make", json!({"name": "My Thesis"})).unwrap_err(); assert_eq!(rig.kind(), Some("exists"), "a taken name is refused");
        assert!(taken.contains("My Thesis") && !rig.root.join("My Thesis 2").exists());
        assert_eq!(rig.call("folder_make", json!({"name": "../.x/y"})).unwrap()["name"], "x y".replace(' ', ""), "no path tricks: separators dropped, no leading dot");
        assert_eq!(fs::read_to_string(rig.root.join("main.tex")).unwrap(), "theirs", "nothing in the chosen folder is touched");
        let mut grants = rig.folders.grants(); for n in 0.. { if grants.len() >= GRANTS_MAX { break; } grants.insert(format!("{n:032x}"), json!(format!("/x/{n}"))); } rig.folders.save(&grants).unwrap();
        assert!(rig.call("folder_make", json!({"name": "Full"})).is_err() && !rig.root.join("Full").exists(), "a refused grant leaves nothing behind");
    }
    #[test]
    fn an_imported_file_is_worked_on_where_it_is() {
        let mut rig = rig("place"); let home = rig.base.join("home");
        let own = home.join("Papers/thesis"); fs::create_dir_all(&own).unwrap(); fs::write(own.join("main.tex"), "x").unwrap();
        let r = rig.folders.place(&own.join("main.tex")).unwrap(); assert_eq!((r["mode"].as_str(), r["path"].as_str()), (Some("in_place"), own.to_str()));
        fs::write(rig.root.join("main.tex"), "loose").unwrap(); // rig.root is home/Downloads
        let r = rig.folders.place(&rig.root.join("main.tex")).unwrap(); assert_eq!(r["mode"], "copy");
        assert_eq!(fs::read_to_string(rig.root.join("main/main.tex")).unwrap(), "loose"); assert!(rig.root.join("main.tex").exists(), "the original stays");
        assert_eq!(rig.folders.place(&rig.root.join("main.tex")).unwrap()["path"], json!(rig.root.join("main 2").to_str()), "a taken name gets 2");
        fs::write(rig.root.join("paper.zip"), "PK").unwrap();
        let z = rig.folders.place(&rig.root.join("paper.zip")).unwrap(); assert_eq!((z["mode"].as_str(), z["file"].as_str()), (Some("zip"), Some("paper.zip")));
        assert!(rig.root.join("paper").is_dir() && z["source"].is_string());
        fs::write(rig.root.join("notes.txt"), "n").unwrap(); assert!(rig.folders.place(&rig.root.join("notes.txt")).is_err());
    }
    #[test]
    fn temporary_copy_is_written_granted_replaced_and_removed_only_whole() {
        let mut rig = rig("temp"); let id = "11111111-2222-4333-8444-555555555555";
        assert!(rig.folders.temp("../x", &[]).is_err());
        assert!(rig.folders.temp(id, &[("../a.tex", b"x")]).is_err(), "a bad path is refused");
        let made = rig.folders.temp(id, &[("main.tex", b"A"), ("figs/a.png", &[0, 1])]).unwrap();
        let dir = PathBuf::from(made["path"].as_str().unwrap());
        assert_eq!(fs::read(dir.join("figs/a.png")).unwrap(), vec![0, 1]);
        let again = rig.folders.temp(id, &[("main.tex", b"B")]).unwrap();
        assert_eq!(again["root"], made["root"], "same folder, same grant"); assert!(!dir.join("figs").exists(), "an older copy is replaced");
        let token = made["root"].as_str().unwrap();
        assert!(rig.folders.handle("folder_temp_remove", &json!({"root": rig.token})).is_err(), "a chosen folder is never deleted whole");
        assert!(rig.root.exists());
        rig.folders.handle("folder_temp_remove", &json!({"root": token})).unwrap();
        assert!(!dir.exists()); assert!(rig.folders.handle("folder_check", &json!({"root": token})).unwrap()["granted"] != true);
        let empty = rig.folders.handle("folder_temp", &json!({"project": id})).unwrap();
        assert_eq!(fs::read_dir(empty["path"].as_str().unwrap()).unwrap().count(), 0, "a new GitHub project starts from an empty folder");
    }
    fn sha(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }

    #[test] fn paths_cannot_escape_the_granted_folder() {
        let mut rig = rig("escape");
        fs::write(rig.base.join("outside/secret.txt"), "secret").unwrap(); fs::create_dir_all(rig.base.join("outside/dir")).unwrap();
        symlink(rig.base.join("outside/secret.txt"), rig.root.join("link.txt")).unwrap(); symlink(rig.base.join("outside/dir"), rig.root.join("linkdir")).unwrap();
        fs::write(rig.root.join(".hidden"), "x").unwrap(); fs::write(rig.root.join("ok.tex"), "ok").unwrap();
        for path in ["../outside/secret.txt", "a/../../outside", "/etc/passwd", "a//b", ".hidden", "a/.hidden", "a\\b", "a\0b", ".", "..", ""] {
            assert!(rig.call("folder_read", json!({"path": path, "offset": 0, "length": 10})).is_err(), "{path:?}"); assert_eq!(rig.kind(), Some("invalid"), "{path:?}");
        }
        assert!(rig.call("folder_stat", json!({"path": "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q"})).is_err()); assert_eq!(rig.kind(), Some("invalid")); // 17 levels
        assert!(rig.call("folder_stat", json!({"path": "x".repeat(1025)})).is_err());
        for (op, args) in [("folder_read", json!({"path": "link.txt", "offset": 0, "length": 10})), ("folder_stat", json!({"path": "link.txt"})), ("folder_list", json!({"dir": "linkdir"})),
            ("folder_stat", json!({"path": "linkdir/x"})), ("folder_mkdir", json!({"path": "linkdir/new"})), ("folder_write_begin", json!({"path": "link.txt", "size": 1})),
            ("folder_write_begin", json!({"path": "linkdir/f.tex", "size": 1})), ("folder_remove", json!({"path": "link.txt", "before": sha(b"secret")}))] {
            assert!(rig.call(op, args).is_err(), "{op}"); assert_eq!(rig.kind(), Some("denied"), "{op}");
        }
        assert_eq!(fs::read_to_string(rig.base.join("outside/secret.txt")).unwrap(), "secret"); assert!(!rig.base.join("outside/dir/new").exists());
        let listed = rig.call("folder_list", json!({"dir": ""})).unwrap(); let names: Vec<&str> = listed["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"ok.tex") && !names.contains(&"link.txt") && !names.contains(&"linkdir"), "{names:?}");
    }
    #[test] fn list_stat_read_mkdir_remove() {
        let mut rig = rig("basic");
        assert_eq!(rig.call("folder_mkdir", json!({"path": "a/b"})).unwrap()["created"], true); assert_eq!(rig.call("folder_mkdir", json!({"path": "a/b"})).unwrap()["created"], false);
        fs::write(rig.root.join("a/f.tex"), "hello world").unwrap();
        let stat = rig.call("folder_stat", json!({"path": "a/f.tex"})).unwrap(); assert_eq!((stat["kind"].as_str(), stat["size"].as_u64()), (Some("file"), Some(11))); assert!(stat["id"].as_str().unwrap().contains(':'));
        assert_eq!(rig.call("folder_stat", json!({"path": "a"})).unwrap()["kind"], "directory");
        assert!(rig.call("folder_stat", json!({"path": "a/missing"})).is_err()); assert_eq!(rig.kind(), Some("not_found"));
        let read = rig.call("folder_read", json!({"path": "a/f.tex", "offset": 6, "length": 100})).unwrap(); assert_eq!((read["data"].as_str(), read["eof"].as_bool()), (Some(STANDARD.encode("world").as_str()), Some(true)));
        assert_eq!(rig.call("folder_read", json!({"path": "a/f.tex", "offset": 0, "length": 5})).unwrap()["eof"], false);
        assert!(rig.call("folder_read", json!({"path": "a/f.tex", "offset": 0, "length": CHUNK + 1})).is_err());
        assert!(rig.call("folder_remove", json!({"path": "a/f.tex", "before": sha(b"other")})).is_err()); assert_eq!(rig.kind(), Some("conflict")); assert!(rig.root.join("a/f.tex").exists());
        rig.call("folder_remove", json!({"path": "a/f.tex", "before": sha(b"hello world")})).unwrap(); assert!(!rig.root.join("a/f.tex").exists());
        assert!(rig.call("folder_remove", json!({"path": "a", "before": sha(b"")})).is_err()); assert_eq!(rig.kind(), Some("invalid")); // files only
    }
    #[test] fn commit_is_atomic_and_conflict_checked() {
        let mut rig = rig("commit");
        fs::write(rig.root.join("keep.tex"), "keep").unwrap();
        assert_eq!(rig.put("new.tex", b"abcdefghij", Value::Null).unwrap()["hash"], sha(b"abcdefghij")); // two chunks of 4 plus a short one
        assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"abcdefghij"); assert_eq!(rig.temps(), 0); assert_eq!(fs::metadata(rig.root.join("new.tex")).unwrap().mode() & 0o777, 0o644);
        rig.put("new.tex", b"second", json!(sha(b"abcdefghij"))).unwrap(); assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"second");
        fs::set_permissions(rig.root.join("new.tex"), Permissions::from_mode(0o600)).unwrap(); rig.put("new.tex", b"third", json!(sha(b"second"))).unwrap();
        assert_eq!(fs::metadata(rig.root.join("new.tex")).unwrap().mode() & 0o777, 0o600, "the target's mode survives a rewrite");
        // changed outside after the browser read it: refused, the outside edit and no temp file remain
        assert!(rig.put("new.tex", b"mine", json!(sha(b"second"))).is_err()); assert_eq!(rig.kind(), Some("conflict")); assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"third"); assert_eq!(rig.temps(), 0);
        // absent-or-empty rule for before = null
        assert!(rig.put("keep.tex", b"x", Value::Null).is_err()); assert_eq!(rig.kind(), Some("conflict")); assert_eq!(fs::read(rig.root.join("keep.tex")).unwrap(), b"keep");
        fs::write(rig.root.join("empty.tex"), "").unwrap(); rig.put("empty.tex", b"filled", Value::Null).unwrap(); assert_eq!(fs::read(rig.root.join("empty.tex")).unwrap(), b"filled");
        assert!(rig.put("gone.tex", b"x", json!(sha(b"x"))).is_err()); assert_eq!(rig.kind(), Some("conflict")); assert!(!rig.root.join("gone.tex").exists());
        // staged bytes must match the declared hash; a missing parent is not created
        let token = rig.call("folder_write_begin", json!({"path": "bad.tex", "size": 2})).unwrap()["token"].as_str().unwrap().to_string();
        rig.call("folder_write_chunk", json!({"token": token, "offset": 0, "data": STANDARD.encode("ab")})).unwrap();
        assert!(rig.call("folder_write_commit", json!({"token": token, "before": null, "hash": sha(b"zz")})).is_err()); assert_eq!(rig.temps(), 0); assert!(!rig.root.join("bad.tex").exists());
        assert!(rig.call("folder_write_begin", json!({"path": "nodir/f.tex", "size": 1})).is_err()); assert_eq!(rig.kind(), Some("not_found"));
    }
    #[test] fn writes_are_bounded_sequential_and_cleaned_up() {
        let mut rig = rig("chunks");
        let begin = |rig: &mut Rig, size: u64| rig.call("folder_write_begin", json!({"path": "f.tex", "size": size})).map(|v| v["token"].as_str().unwrap().to_string());
        assert!(begin(&mut rig, FILE_MAX + 1).is_err());
        let token = begin(&mut rig, 4).unwrap(); assert_eq!(rig.temps(), 1);
        assert!(rig.call("folder_write_chunk", json!({"token": token, "offset": 0, "data": STANDARD.encode("12345")})).is_err(), "overrun");
        assert!(rig.call("folder_write_chunk", json!({"token": token, "offset": 2, "data": STANDARD.encode("12")})).is_err(), "gap");
        rig.call("folder_write_chunk", json!({"token": token, "offset": 0, "data": STANDARD.encode("12")})).unwrap();
        assert!(rig.call("folder_write_chunk", json!({"token": token, "offset": 0, "data": STANDARD.encode("12")})).is_err(), "rewind");
        assert!(rig.call("folder_write_commit", json!({"token": token, "before": null, "hash": sha(b"12")})).is_err(), "incomplete"); assert_eq!(rig.temps(), 0); // a failed commit removes the temp file
        assert!(rig.call("folder_write_chunk", json!({"token": token, "offset": 2, "data": STANDARD.encode("34")})).is_err(), "token is spent");
        let token = begin(&mut rig, 4).unwrap(); assert_eq!(rig.temps(), 1);
        assert!(rig.call("folder_write_chunk", json!({"token": token, "offset": 0, "data": "x".repeat(CHUNK * 2)})).is_err());
        rig.call("folder_write_abort", json!({"token": token})).unwrap(); assert_eq!(rig.temps(), 0);
        let _ = begin(&mut rig, 4).unwrap(); assert_eq!(rig.temps(), 1); // an unfinished write ends with the connection
        let Rig { folders, root, base, .. } = &mut rig; let taken = std::mem::replace(folders, Folders::new(base.join("x.json"), base.clone())); drop(taken);
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }
    #[test] fn grants_are_checked_on_every_call() {
        let mut rig = rig("grants");
        assert_eq!(rig.call("folder_check", json!({})).unwrap()["granted"], true);
        assert_eq!(rig.folders.grant(&rig.root.clone()).unwrap()["root"], json!(rig.token), "the same folder keeps its grant");
        assert_eq!(fs::metadata(&rig.folders.store).unwrap().mode() & 0o777, 0o600);
        let mut other = Folders::new(rig.folders.store.clone(), rig.base.join("home")); // a later connection reads the same grants
        assert_eq!(other.handle("folder_check", &json!({"root": rig.token})).unwrap()["granted"], true);
        for token in ["", "zz", &"0".repeat(32), "../../etc"] {
            assert_eq!(rig.folders.handle("folder_check", &json!({"root": token})).unwrap()["granted"], false);
            assert!(rig.folders.handle("folder_list", &json!({"root": token, "dir": ""})).is_err()); assert_eq!(rig.kind(), Some("denied"));
        }
        fs::remove_dir_all(&rig.root).unwrap(); // the folder vanished
        assert_eq!(rig.call("folder_check", json!({})).unwrap()["granted"], false);
        assert!(rig.call("folder_list", json!({"dir": ""})).is_err()); assert_eq!(rig.kind(), Some("denied"));
        fs::create_dir_all(&rig.root).unwrap(); rig.call("folder_forget", json!({})).unwrap();
        assert_eq!(rig.call("folder_check", json!({})).unwrap()["granted"], false); assert!(rig.call("folder_list", json!({"dir": ""})).is_err());
    }
    #[test] fn only_user_areas_can_be_granted() {
        let mut rig = rig("areas"); let home = rig.base.join("home");
        for place in ["Library/x", ".ssh", ".config/y", ""] { fs::create_dir_all(home.join(place)).unwrap(); assert!(rig.folders.grant(&home.join(place)).is_err(), "{place:?}"); }
        for place in ["/", "/usr", "/etc", "/System", "/private/tmp", "/Volumes", "/nonexistent-dir"] { assert!(rig.folders.grant(Path::new(place)).is_err(), "{place}"); }
        assert!(rig.folders.grant(&rig.base.join("outside")).is_err(), "outside the home folder");
        symlink(rig.base.join("outside"), home.join("viaLink")).unwrap(); assert!(rig.folders.grant(&home.join("viaLink")).is_err(), "a link to outside is judged by its target");
        assert!(rig.folders.grant(&rig.root.join("missing")).is_err());
        assert!(rig.folders.allowed(Path::new("/Volumes/Disk/proj")) && !rig.folders.allowed(Path::new("/Volumes/Disk")));
        for place in ["Desktop", "Documents", "Downloads/proj"] { fs::create_dir_all(home.join(place)).unwrap(); assert!(rig.folders.grant(&home.join(place)).is_ok(), "{place}"); }
        assert!(rig.folders.grant(&rig.root.join("a/b/c")).is_err()); // not a folder yet
        fs::write(home.join("file.tex"), "x").unwrap(); assert!(rig.folders.grant(&home.join("file.tex")).is_err());
        let mut tight = Folders::new(rig.base.join("s.json"), PathBuf::new()); assert!(tight.grant(&home.join("Desktop")).is_err(), "no HOME: nothing under it is granted");
        let mut grants = Map::new(); for n in 0..GRANTS_MAX { grants.insert(format!("{n:032x}"), json!(format!("/x/{n}"))); } rig.folders.save(&grants).unwrap();
        assert!(rig.folders.grant(&home.join("Desktop")).is_err(), "grant limit");
    }
    fn paths_of(reply: &Value) -> Vec<String> { reply["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect() }
    #[test] fn snapshot_lists_a_project_like_the_page_walk() {
        let mut rig = rig("snap"); let root = rig.root.clone();
        for dir in ["chapters", "figs", "node_modules", "build", ".git", "deep/er"] { fs::create_dir_all(root.join(dir)).unwrap(); }
        for (path, text) in [("main.tex", "hello"), ("chapters/one.TEX", "one"), ("figs/a.png", "png"), ("deep/er/x.bib", "bib"), ("empty.txt", ""), ("node_modules/x.tex", "n"), ("build/y.tex", "b"),
            (".git/z.tex", "g"), (".hidden.tex", "h"), ("main.aux", "aux"), ("Credentials.txt", "k"), ("secrets.tex", "k"), ("credentials-old.txt", "keep"), ("notes.md", "md")] { fs::write(root.join(path), text).unwrap(); }
        symlink(rig.base.join("outside"), root.join("linkdir")).unwrap(); fs::write(rig.base.join("outside/leak.tex"), "leak").unwrap();
        symlink(rig.base.join("outside/leak.tex"), root.join("link.tex")).unwrap();
        fs::write(root.join(".latex-local-abc.tmp"), "staged").unwrap();
        let reply = rig.call("folder_snapshot", json!({"dir": ""})).unwrap();
        let mut names = paths_of(&reply); names.sort();
        assert_eq!(names, ["chapters/one.TEX", "credentials-old.txt", "deep/er/x.bib", "empty.txt", "figs/a.png", "main.tex"]);
        for file in reply["files"].as_array().unwrap() {
            let path = file["path"].as_str().unwrap(); let bytes = fs::read(root.join(path)).unwrap();
            assert_eq!(file["size"].as_u64(), Some(bytes.len() as u64)); assert_eq!(file["sha256"], sha(&bytes));
            assert_eq!(file["mtime_ms"].as_i64(), Some(mtime_ms(&fs::metadata(root.join(path)).unwrap())));
            assert_eq!(file["data"], STANDARD.encode(&bytes), "small files come with their bytes: {path}");
        }
        let inner = rig.call("folder_snapshot", json!({"dir": "deep"})).unwrap(); assert_eq!(paths_of(&inner), ["er/x.bib"], "paths are relative to dir");
        assert!(rig.call("folder_snapshot", json!({"dir": "main.tex"})).is_err()); assert_eq!(rig.kind(), Some("invalid"));
    }
    #[test] fn snapshot_refuses_links_and_obeys_the_project_limits() {
        let mut rig = rig("snaplimits"); let root = rig.root.clone();
        symlink(rig.base.join("outside"), root.join("linkdir")).unwrap();
        assert!(rig.call("folder_snapshot", json!({"dir": "linkdir"})).is_err()); assert_eq!(rig.kind(), Some("denied"));
        assert!(rig.call("folder_snapshot", json!({"dir": "../outside"})).is_err()); assert_eq!(rig.kind(), Some("invalid"));
        assert!(rig.call("folder_snapshot", json!({"dir": "missing"})).is_err()); assert_eq!(rig.kind(), Some("not_found"));
        let mut deep = root.clone(); for n in 0..17 { deep.push(format!("d{n}")); } fs::create_dir_all(&deep).unwrap(); fs::write(deep.join("x.tex"), "x").unwrap();
        assert!(rig.call("folder_snapshot", json!({"dir": ""})).is_err()); assert_eq!(rig.kind(), Some("invalid")); fs::remove_dir_all(root.join("d0")).unwrap();
        for n in 0..1000 { fs::write(root.join(format!("f{n}.tex")), "x").unwrap(); }
        assert_eq!(rig.call("folder_snapshot", json!({"dir": ""})).unwrap()["files"].as_array().unwrap().len(), 1000);
        fs::write(root.join("one-more.tex"), "x").unwrap(); fs::write(root.join("skipped.aux"), "x").unwrap();
        assert_eq!(rig.call("folder_snapshot", json!({"dir": ""})).unwrap_err(), "Project exceeds 1,000 files or 64 MB; choose its own project folder"); assert_eq!(rig.kind(), Some("invalid"));
        let _ = fs::remove_dir_all(&root); fs::create_dir_all(&root).unwrap(); // the byte limit alone, in a fresh folder
        File::create(root.join("a.pdf")).unwrap().set_len(PROJECT_BYTES).unwrap(); // sparse: nothing is read before the limit decides
        assert!(rig.call("folder_snapshot", json!({"dir": ""})).is_ok());
        File::create(root.join("b.pdf")).unwrap().set_len(1).unwrap();
        assert_eq!(rig.call("folder_snapshot", json!({"dir": ""})).unwrap_err(), "Project exceeds 1,000 files or 64 MB; choose its own project folder");
    }
    #[test] fn snapshot_fills_the_reply_with_the_smallest_files_and_stays_under_one_frame() {
        let mut rig = rig("snapbudget"); let root = rig.root.clone();
        for n in 0..10 { fs::write(root.join(format!("small{n}.tex")), vec![b'a' + n as u8; 1000]).unwrap(); }
        for n in 0..3 { fs::write(root.join(format!("big{n}.png")), vec![n as u8; 400_000]).unwrap(); }
        fs::write(root.join("huge.pdf"), vec![9u8; 3_000_000]).unwrap();
        let reply = rig.call("folder_snapshot", json!({"dir": ""})).unwrap(); let files = reply["files"].as_array().unwrap();
        assert!(reply.to_string().len() < 900_000, "{}", reply.to_string().len());
        let inlined: Vec<&str> = files.iter().filter(|f| f["data"].is_string()).map(|f| f["path"].as_str().unwrap()).collect();
        assert_eq!(inlined.iter().filter(|p| p.starts_with("small")).count(), 10, "the smallest always fit");
        assert_eq!(inlined.iter().filter(|p| p.starts_with("big")).count(), 1, "one 400 kB file fills the rest");
        assert!(!inlined.contains(&"huge.pdf"));
        for file in files { // a file without bytes still has its hash, to be checked against what folder_read returns
            let bytes = fs::read(root.join(file["path"].as_str().unwrap())).unwrap(); assert_eq!(file["sha256"], sha(&bytes)); assert_eq!(file["size"].as_u64(), Some(bytes.len() as u64));
        }
    }
    #[test] fn one_message_write_has_the_staged_writes_safety() {
        let mut rig = rig("onewrite"); let put = |rig: &mut Rig, path: &str, bytes: &[u8], before: Value| rig.call("folder_write", json!({"path": path, "data": STANDARD.encode(bytes), "before": before, "hash": sha(bytes)}));
        assert_eq!(put(&mut rig, "new.tex", b"first", Value::Null).unwrap()["hash"], sha(b"first")); // a new file
        assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"first"); assert_eq!(rig.temps(), 0); assert_eq!(fs::metadata(rig.root.join("new.tex")).unwrap().mode() & 0o777, 0o644);
        fs::set_permissions(rig.root.join("new.tex"), Permissions::from_mode(0o600)).unwrap();
        put(&mut rig, "new.tex", b"second", json!(sha(b"first"))).unwrap(); // a replacement
        assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"second"); assert_eq!(fs::metadata(rig.root.join("new.tex")).unwrap().mode() & 0o777, 0o600);
        assert!(put(&mut rig, "new.tex", b"mine", json!(sha(b"first"))).is_err()); assert_eq!(rig.kind(), Some("conflict")); // changed since the browser read it
        assert_eq!(fs::read(rig.root.join("new.tex")).unwrap(), b"second"); assert_eq!(rig.temps(), 0);
        assert!(put(&mut rig, "new.tex", b"mine", Value::Null).is_err()); assert_eq!(rig.kind(), Some("conflict")); // the browser saw nothing, the file is not empty
        assert!(put(&mut rig, "gone.tex", b"x", json!(sha(b"x"))).is_err()); assert_eq!(rig.kind(), Some("conflict")); assert!(!rig.root.join("gone.tex").exists());
        fs::write(rig.root.join("empty.tex"), "").unwrap(); put(&mut rig, "empty.tex", b"filled", Value::Null).unwrap();
        symlink(rig.base.join("outside"), rig.root.join("linkdir")).unwrap(); fs::write(rig.base.join("outside/secret.txt"), "secret").unwrap();
        symlink(rig.base.join("outside/secret.txt"), rig.root.join("link.txt")).unwrap();
        for path in ["link.txt", "linkdir/f.tex"] { assert!(put(&mut rig, path, b"x", Value::Null).is_err(), "{path}"); assert_eq!(rig.kind(), Some("denied"), "{path}"); }
        assert_eq!(fs::read_to_string(rig.base.join("outside/secret.txt")).unwrap(), "secret"); assert!(!rig.base.join("outside/f.tex").exists());
        for path in ["../x.tex", ".hidden", "a//b", "nodir/f.tex"] { assert!(put(&mut rig, path, b"x", Value::Null).is_err(), "{path}"); }
        assert_eq!(rig.kind(), Some("not_found")); // the last: a missing parent is not created
        // the declared hash must match the bytes; oversize and bad encodings are refused before a temp file exists
        assert!(rig.call("folder_write", json!({"path": "bad.tex", "data": STANDARD.encode("ab"), "before": null, "hash": sha(b"zz")})).is_err()); assert!(!rig.root.join("bad.tex").exists());
        assert!(put(&mut rig, "big.tex", &vec![0u8; SMALL_WRITE + 1], Value::Null).is_err()); assert_eq!(rig.kind(), Some("invalid"));
        assert!(rig.call("folder_write", json!({"path": "bad.tex", "data": "***", "before": null, "hash": sha(b"")})).is_err());
        assert!(put(&mut rig, "limit.tex", &vec![7u8; SMALL_WRITE], Value::Null).is_ok());
        assert_eq!(rig.temps(), 0); assert!(rig.folders.staged.is_empty(), "nothing is left staged");
    }
}
