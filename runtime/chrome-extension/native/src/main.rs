// SPDX-License-Identifier: AGPL-3.0-only
mod agent;
mod folders;
mod github;
mod lan;
mod research;
mod route;
mod tex;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::{self, File, OpenOptions}, io::{self, Read, Write}, path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}, mpsc}, thread};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
pub(crate) const ORIGIN: &str = "chrome-extension://oekjjadnainlmdbgbdjokegaikafafke/";
const HOST: &str = "com.cenker.latex_local";
const MAX: usize = 64 * 1024 * 1024;
/// TEX-PKG-03: the browser package store's installed files for this compile, a TDS tree used as TEXMFHOME (tex.rs) and
/// removed with the job; never written into the TeX installation. Bounded apart from the project.
pub const PACKAGES: &str = ".latex-local-texmf/";
const PACKAGE_MAX: usize = 128 * 1024 * 1024;
const PACKAGE_FILES: usize = 4000;
type Output = Arc<Mutex<Box<dyn Write + Send>>>;
struct Running { cancel: Arc<AtomicBool>, thread: Option<thread::JoinHandle<()>> }
impl Drop for Running {
    fn drop(&mut self) { self.cancel.store(true, Ordering::Relaxed); if let Some(thread) = self.thread.take() { let _ = thread.join(); } }
}

/// GitHub operations (each may wait on the network for up to 30 s) run one at a time, in the order they arrived, on their own thread, and reply by id
/// through the same output as compile jobs, so folder and compile messages are answered while one is under way. The thread owns the GitHub state
/// (sign-in, staged saves, the fetched snapshot); a temporary project folder is written from it through the one shared `Folders`.
struct GithubQueue { jobs: Option<mpsc::Sender<(u64, Value)>>, thread: Option<thread::JoinHandle<()>> }
impl GithubQueue {
    fn start(output: Output, folders: Arc<Mutex<folders::Folders>>, make: impl FnOnce() -> github::Github + Send + 'static) -> Self {
        let (jobs, queue) = mpsc::channel::<(u64, Value)>();
        let thread = thread::spawn(move || {
            let mut github = make(); // made here: the GitHub state belongs to this thread alone
            for (id, value) in queue {
                let op = value["op"].as_str().unwrap_or("");
                // the fetched, verified snapshot written straight into a temporary project folder, so the page never sends the files back
                let result = if op == "github_pull_save" { github.pulled_files().and_then(|files| folders.lock().map_err(|_| "Folders unavailable".to_string())?.temp(value["project"].as_str().unwrap_or(""), &files)) } else { github.handle(op, &value) };
                let frame = match result {
                    Ok(result) => json!({"id": id, "result": result}),
                    Err(error) => { // a GitHub failure also says which kind it is, and how long GitHub asked to wait (github.rs `failure`)
                        let mut frame = json!({"id": id, "error": error});
                        if let Some((kind, wait)) = github.failure().filter(|_| op != "github_pull_save") { frame["kind"] = json!(kind); if let Some(wait) = wait { frame["retry_after"] = json!(wait); } }
                        frame
                    },
                };
                if send(&output, frame).is_err() { return; }
            }
        });
        GithubQueue { jobs: Some(jobs), thread: Some(thread) }
    }
    fn submit(&self, id: u64, value: Value) -> Result<(), String> { self.jobs.as_ref().ok_or("GitHub queue closed")?.send((id, value)).map_err(|_| "GitHub worker stopped".into()) }
}
impl Drop for GithubQueue { // the operation under way (and any queued before the port closed) finishes, as it did when it ran on the message loop
    fn drop(&mut self) { drop(self.jobs.take()); if let Some(thread) = self.thread.take() { let _ = thread.join(); } }
}

fn send(output: &Output, value: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&value)?;
    if bytes.len() > 900_000 { return Err(io::Error::other("Output frame too large")); }
    let mut out = output.lock().map_err(|_| io::Error::other("Output closed"))?;
    out.write_all(&(bytes.len() as u32).to_ne_bytes())?; out.write_all(&bytes)?; out.flush()
}
fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> { value[key].as_str().ok_or_else(|| format!("Missing {key}")) }
fn safe_path(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(|c| c.is_control() || "\\:\"`$;&|<>".contains(c)) &&
        value.split('/').all(|part| !part.is_empty() && part != "." && part != "..") &&
        Path::new(value).components().all(|part| matches!(part, Component::Normal(_)))
}
fn settings_path() -> PathBuf {
    std::env::var_os("LATEX_LOCAL_SETTINGS").map(PathBuf::from).unwrap_or_else(||
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Library/Application Support/LaTeX Local/settings.json"))
}
fn save_directory(directory: &Path) -> Result<Value, String> {
    let bin = tex::validate_bin(directory)?;
    let path = settings_path(); fs::create_dir_all(path.parent().ok_or("Invalid settings path")?).map_err(|_| "Settings directory unavailable")?;
    let temporary = path.with_extension("json.new"); let _ = fs::remove_file(&temporary); // a write cut short earlier
    let mut record = fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    record["version"] = json!(record["version"].as_u64().unwrap_or(0).max(SETTINGS_VERSION)); record["tex_directory"] = json!(bin); // other keys, and a newer version, stay as they were
    let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary).map_err(|_| "Settings write unavailable")?;
    file.write_all(record.to_string().as_bytes()).map_err(|_| "Settings write failed")?;
    file.sync_all().map_err(|_| "Settings sync failed")?; fs::rename(temporary, path).map_err(|_| "Settings update failed")?;
    Ok(json!({"directory": bin}))
}
/// GH-09: the version of this helper's device-local settings records, one number for the folder: settings.json (the TeX choice) carries it;
/// research.json keeps its own `version` and github.json is a journal keyed by project, both read exactly as before.
const SETTINGS_VERSION: u64 = 1;
/// Brings settings.json to SETTINGS_VERSION without losing a value: the new record is written beside the old one, read back and compared, and only
/// then renamed over it (one atomic switch). A missing, damaged, newer or interrupted record leaves the old file as it was. Nothing here grants
/// anything: only `tex_directory` is ever interpreted afterwards and unknown keys are carried through, never read. Returns {state, version} for the status.
fn migrate_settings() -> Value {
    let path = settings_path();
    let report = |state: &str, version: Value| json!({"state": state, "version": version});
    let old = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) { Ok(Value::Object(old)) => old, _ => return report("kept", Value::Null) },
        Err(error) if error.kind() == io::ErrorKind::NotFound => return report("none", json!(SETTINGS_VERSION)),
        Err(_) => return report("kept", Value::Null),
    };
    match old.get("version") {
        None => (),
        Some(version) => return match version.as_u64() {
            Some(SETTINGS_VERSION) => report("current", json!(SETTINGS_VERSION)),
            Some(newer) if newer > SETTINGS_VERSION => report("newer", json!(newer)),
            _ => report("kept", Value::Null),
        },
    }
    let mut next = old; next.insert("version".into(), json!(SETTINGS_VERSION));
    let expected = Value::Object(next);
    let temporary = path.with_extension("json.new"); let _ = fs::remove_file(&temporary); // a migration cut short earlier
    let written = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)
        .and_then(|mut file| file.write_all(expected.to_string().as_bytes()).and_then(|_| file.sync_all()));
    let intact = written.is_ok() && fs::read(&temporary).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()).as_ref() == Some(&expected);
    if intact && fs::rename(&temporary, &path).is_ok() { return report("migrated", json!(SETTINGS_VERSION)); }
    let _ = fs::remove_file(&temporary); report("kept", Value::Null)
}
/// The installation the participant chose explicitly (never a guess); None until they choose one.
fn configured() -> Option<PathBuf> {
    fs::read(settings_path()).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value["tex_directory"].as_str().map(PathBuf::from)).and_then(|path| tex::validate_bin(&path).ok())
}
/// Installations found in the usual places, offered for an explicit choice; nothing is selected or installed here.
fn detected() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![PathBuf::from("/Library/TeX/texbin"), PathBuf::from("/usr/texbin")];
    if let Some(paths) = std::env::var_os("PATH") { candidates.extend(std::env::split_paths(&paths)); }
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    candidates.push(home.join("Library/TinyTeX/bin/universal-darwin"));
    let mut roots = vec![PathBuf::from("/usr/local/texlive")];
    if let Ok(entries) = fs::read_dir(&home) {
        roots.extend(entries.flatten().filter(|entry| entry.file_name().to_str().is_some_and(|name| name.starts_with("texlive")))
            .map(|entry| entry.path()));
    }
    for root in roots {
        candidates.push(root.join("bin/universal-darwin"));
        if let Ok(entries) = fs::read_dir(root) {
            for entry in entries.flatten().filter(|entry| entry.file_name().to_str().is_some_and(|name| name.chars().all(|c| c.is_ascii_digit()))) {
                candidates.push(entry.path().join("bin/universal-darwin"));
            }
        }
    }
    let mut found: Vec<PathBuf> = Vec::new();
    for bin in candidates.into_iter().filter_map(|path| tex::validate_bin(&path).ok()) { if !found.contains(&bin) { found.push(bin); } }
    found
}
fn engines(bin: &Path) -> Vec<&'static str> { ["pdflatex", "xelatex", "lualatex"].into_iter().filter(|name| bin.join(name).is_file()).collect() }
struct InputFile { file: File, expected: usize, written: usize, hash: Sha256, digest: String }
pub struct Job { pub root: PathBuf, files: HashMap<String, InputFile>, total: usize, packages: usize }
impl Drop for Job { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.root); } }
impl Job {
    fn create(value: &Value) -> Result<Self, String> {
        let entries = value["files"].as_array().filter(|files| !files.is_empty() && files.len() <= 1000 + PACKAGE_FILES).ok_or("Invalid file count")?;
        let installed = entries.iter().filter(|entry| entry["path"].as_str().is_some_and(|path| path.starts_with(PACKAGES))).count();
        if installed > PACKAGE_FILES || entries.len() - installed > 1000 { return Err("Too many project or package files".into()); }
        let mut random = [0u8; 16]; File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut random)).map_err(|_| "Random source unavailable")?;
        let root = std::env::temp_dir().join(format!("latex-local-{:x}", u128::from_ne_bytes(random)));
        fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| "Private project directory unavailable")?;
        let root = fs::canonicalize(root).map_err(|_| "Private directory unavailable")?;
        let mut job = Self { root, files: HashMap::new(), total: 0, packages: 0 };
        for entry in entries {
            let path = text(entry, "path")?;
            let size = entry["size"].as_u64().and_then(|size| usize::try_from(size).ok()).ok_or("Invalid file size")?;
            let digest = text(entry, "digest")?;
            if !safe_path(path) || job.files.contains_key(path) || digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) { return Err("Invalid project file".into()); }
            if path.starts_with(PACKAGES) { job.packages = job.packages.checked_add(size).filter(|size| *size <= PACKAGE_MAX).ok_or("Installed packages exceed 128 MB for one compile")?; }
            else { job.total = job.total.checked_add(size).filter(|size| *size <= MAX).ok_or("Project exceeds 64 MB")?; }
            let target = job.root.join(path);
            fs::create_dir_all(target.parent().ok_or("Invalid project path")?).map_err(|_| "Conflicting project paths")?;
            let file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(target).map_err(|_| "Duplicate or invalid project path")?;
            job.files.insert(path.to_string(), InputFile { file, expected: size, written: 0, hash: Sha256::new(), digest: digest.to_string() });
        }
        Ok(job)
    }
    fn chunk(&mut self, value: &Value) -> Result<(), String> {
        let file = self.files.get_mut(text(value, "path")?).ok_or("Unknown project file")?;
        let data = text(value, "data")?;
        if data.len() > 360_000 || value["offset"].as_u64() != Some(file.written as u64) { return Err("Invalid file chunk".into()); }
        let bytes = STANDARD.decode(data).map_err(|_| "Invalid chunk encoding")?;
        if bytes.len() > file.expected - file.written { return Err("Unexpected file length".into()); }
        file.file.write_all(&bytes).map_err(|_| "Project staging write failed")?;
        file.hash.update(&bytes); file.written += bytes.len(); Ok(())
    }
    fn seal(&mut self) -> Result<(), String> {
        for file in self.files.values_mut() {
            if file.written != file.expected || format!("{:x}", file.hash.clone().finalize()) != file.digest { return Err("Incomplete or mismatched project files".into()); }
            file.file.flush().map_err(|_| "Project staging failed")?;
        }
        Ok(())
    }
}
fn install(args: &[String]) -> Result<(), String> {
    let directory = if args.get(1).map(String::as_str) == Some("--profile") {
        PathBuf::from(args.get(2).ok_or("Missing test profile")?).join("NativeMessagingHosts")
    } else { PathBuf::from(std::env::var_os("HOME").ok_or("Home unavailable")?).join("Library/Application Support/Google/Chrome/NativeMessagingHosts") };
    fs::create_dir_all(&directory).map_err(|_| "Chrome helper directory unavailable")?;
    let destination = directory.join(format!("{HOST}.json"));
    let manifest = json!({"name": HOST, "description": "Local TeX compiler for LaTeX Local", "path": std::env::current_exe().map_err(|_| "Helper path unavailable")?, "type": "stdio", "allowed_origins": [ORIGIN]});
    if destination.exists() {
        if fs::read(&destination).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()).as_ref() == Some(&manifest) { println!("Local TeX helper is already registered."); return Ok(()); }
        return Err("A different helper registration already exists; preserve it before updating".into());
    }
    let mut file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(destination).map_err(|_| "Helper registration failed")?;
    file.write_all(manifest.to_string().as_bytes()).map_err(|_| "Helper registration failed")?;
    println!("Local TeX helper registered. Return to the extension and check TeX setup."); Ok(())
}
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("--install") => { if install(&args).is_err() { eprintln!("Helper registration failed; existing files were preserved"); std::process::exit(1); } return; },
        Some(ORIGIN) => { route::connection(); return; },
        Some("mcp") if args.len() == 1 => agent::serve_mcp(),                                                         // started by an AI agent
        Some("remove-vscode") if args.len() == 2 => agent::remove_entry(Path::new(&args[1])),                          // uninstall
        Some("research-run") if args.len() == 1 => { research::run_once(); return; },                                  // one confined script
        _ => { eprintln!("Unrecognized extension origin"); std::process::exit(1); }
    };
    if let Err(error) = result { eprintln!("LaTeX Local helper: {error}"); std::process::exit(1); }
}
/// The TeX and GitHub operations. `input`: Chrome's stdin, led by the frame that chose this module (route.rs).
pub fn serve(mut input: impl Read) -> Result<(), String> {
    let output: Output = Arc::new(Mutex::new(Box::new(io::stdout())));
    let mut stage: Option<Job> = None;
    let mut running: Option<Running> = None;
    let folders = Arc::new(Mutex::new(folders::Folders::production()));
    let github = GithubQueue::start(Arc::clone(&output), Arc::clone(&folders), || github::Github::production(settings_path().with_file_name("github.json")));
    let settings = migrate_settings(); // once per connection; a current record is only read
    loop {
        let mut header = [0; 4];
        match input.read_exact(&mut header) { Ok(()) => (), Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => break, Err(_) => return Err("Input closed".into()) }
        let length = u32::from_ne_bytes(header) as usize;
        if length == 0 || length > 1_000_000 { return Err("Invalid frame length".into()); }
        let mut bytes = vec![0; length]; input.read_exact(&mut bytes).map_err(|_| "Incomplete frame")?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid message")?;
        let id = value["id"].as_u64().ok_or("Invalid request ID")?;
        // Checked after the frame arrives: a compile that ended while this loop waited must not block the next one.
        if running.as_ref().is_some_and(|job| job.thread.as_ref().is_some_and(|thread| thread.is_finished())) { running = None; }
        let result: Result<Value, String> = (|| {
            match text(&value, "op")? {
                "status" => { let directory = configured(); Ok(json!({"directory": directory, "engines": directory.as_deref().map(engines).unwrap_or_default(),
                    "detected": detected(), "sandbox": Path::new("/usr/bin/sandbox-exec").exists(), "settings": settings})) },
                "select" => { // an explicit choice from the detected list or a typed folder
                    if running.is_some() { return Err("Stop compilation before choosing TeX".into()); }
                    let path = Path::new(text(&value, "path")?);
                    if !path.is_absolute() { return Err("Choose a full folder path".into()); }
                    save_directory(path)
                },
                "choose" => {
                    if running.is_some() { return Err("Stop compilation before choosing TeX".into()); }
                    let Some(selected) = folders::dialog("chooseFolder", "Choose your TeX installation or its bin folder", &[]) else { return Err("TeX selection canceled".into()) };
                    save_directory(Path::new(&selected))
                },
                "begin" => { if running.is_some() { return Err("Compilation already running".into()); } stage = Some(Job::create(&value)?); Ok(json!({"ready": true})) },
                "chunk" => { stage.as_mut().ok_or("No staged project")?.chunk(&value)?; Ok(json!({"saved": true})) },
                "cancel" => { if let Some(job) = &running { job.cancel.store(true, Ordering::Relaxed); } stage = None; Ok(json!({"canceled": true})) },
                "compile" => {
                    if running.is_some() { return Err("Compilation already running".into()); }
                    let bin = configured().ok_or("Choose a TeX installation under Settings > Compiler first")?;
                    let mut job = stage.take().ok_or("No staged project")?; job.seal()?;
                    let main = text(&value, "main")?.to_string();
                    if !safe_path(&main) || main.starts_with(PACKAGES) || !job.files.contains_key(&main) { return Err("Invalid main source".into()); }
                    let compiler = text(&value, "compiler")?.to_string();
                    if !engines(&bin).contains(&compiler.as_str()) { return Err(format!("The chosen TeX installation has no {compiler}")); }
                    let cancel = Arc::new(AtomicBool::new(false)); let flag = Arc::clone(&cancel); let out = Arc::clone(&output);
                    running = Some(Running { cancel, thread: Some(thread::spawn(move || {
                        match tex::compile(&job.root, &bin, &main, &compiler, &flag) {
                            Ok((pdf, synctex, log)) => {
                                for (kind, bytes) in [("pdf", pdf), ("synctex", synctex)] {
                                    for (part, bytes) in bytes.chunks(256 * 1024).enumerate() { if send(&out, json!({"id": id, "part": kind, "offset": part * 256 * 1024, "data": STANDARD.encode(bytes)})).is_err() { return; } }
                                }
                                let _ = send(&out, json!({"id": id, "done": true, "log": log}));
                            },
                            Err(error) => { let _ = send(&out, json!({"id": id, "error": error, "log": tex::failure_log(&job.root)})); }
                        }
                    })) });
                    return Ok(Value::Null);
                },
                op if op.starts_with("github_") => { github.submit(id, value.clone())?; return Ok(Value::Null); }, // answered by the GitHub thread
                op if op.starts_with("folder_") => { let mut folders = folders.lock().map_err(|_| "Folders unavailable")?; folders.handle(op, &value) }, // helper-backed project folders (folders.rs)
                _ => Err("Unknown local TeX operation".into()),
            }
        })();
        match result {
            Ok(value) if !value.is_null() => { send(&output, json!({"id": id, "result": value})).map_err(|_| "Output closed")?; },
            Err(error) => {
                let mut frame = json!({"id": id, "error": error});
                if let Some(kind) = folders.lock().ok().and_then(|f| f.failure()).filter(|_| value["op"].as_str().is_some_and(|op| op.starts_with("folder_"))) { frame["kind"] = json!(kind); }
                send(&output, frame).map_err(|_| "Output closed")?;
            }, _ => (),
        }
    }
    drop(github); drop(running);
    Ok(())
}

#[cfg(test)] mod tests {
    use super::*;
    #[test] fn a_github_call_under_way_does_not_hold_up_folder_messages_and_replies_by_id_in_order() {
        struct Slow(u64); impl github::Http for Slow { fn call(&self, _: &str, _: &str, _: Option<&str>, _: Option<&Value>) -> Result<(u16, Value), String> {
            thread::sleep(std::time::Duration::from_millis(self.0)); Ok((200, json!({"device_code": "d", "user_code": "ABCD", "verification_uri": "https://github.com/login/device"}))) } }
        struct Nothing; impl github::Store for Nothing { fn get(&self) -> Option<String> { None } fn set(&self, _: &str) -> Result<(), String> { Ok(()) } fn delete(&self) {} }
        struct Shared(Arc<Mutex<Vec<u8>>>); impl Write for Shared { fn write(&mut self, b: &[u8]) -> io::Result<usize> { self.0.lock().unwrap().extend_from_slice(b); Ok(b.len()) } fn flush(&mut self) -> io::Result<()> { Ok(()) } }
        let sink = Arc::new(Mutex::new(Vec::new())); let output: Output = Arc::new(Mutex::new(Box::new(Shared(sink.clone()))));
        let folders = Arc::new(Mutex::new(folders::Folders::production()));
        let journal = std::env::temp_dir().join(format!("latex-local-queue-{}", std::process::id())).join("github.json");
        let queue = GithubQueue::start(Arc::clone(&output), Arc::clone(&folders), { let journal = journal.clone(); move || github::Github::with(Box::new(Slow(300)), Box::new(Nothing), journal) });
        queue.submit(1, json!({"op": "github_connect"})).unwrap(); queue.submit(2, json!({"op": "github_unknown"})).unwrap();
        let started = std::time::Instant::now();
        let answer = folders.lock().unwrap().handle("folder_check", &json!({"op": "folder_check", "root": "none"})).unwrap(); // a folder message, while the first call waits 300 ms
        assert_eq!(answer["granted"], false); assert!(started.elapsed() < std::time::Duration::from_millis(150), "not held up: {:?}", started.elapsed());
        assert!(sink.lock().unwrap().is_empty(), "the GitHub call has not answered yet");
        drop(queue); // waits for the queued calls; the replies come in the order asked
        let bytes = sink.lock().unwrap().clone(); let mut frames = Vec::new(); let mut at = 0;
        while at < bytes.len() { let n = u32::from_ne_bytes(bytes[at..at + 4].try_into().unwrap()) as usize; frames.push(serde_json::from_slice::<Value>(&bytes[at + 4..at + 4 + n]).unwrap()); at += 4 + n; }
        assert_eq!(frames.len(), 2); assert_eq!((frames[0]["id"].as_u64(), frames[0]["result"]["user_code"].as_str()), (Some(1), Some("ABCD")));
        assert_eq!(frames[1]["id"], 2); assert!(frames[1]["error"].is_string()); assert!(frames[1].get("kind").is_none() || frames[1]["kind"].is_string());
        let _ = fs::remove_dir_all(journal.parent().unwrap());
    }
    #[test] fn paths_cannot_escape_the_private_copy() {
        for path in ["/secret", "../secret", "a/../b", "a\\b", "a//b", "a:b", "a\0b", ".", "$(command).tex", "`command`.tex", "a\".tex", "a;b.tex"] { assert!(!safe_path(path)); }
        assert!(safe_path("chapters/Türkçe notes.tex"));
    }
    #[test] fn only_an_explicit_valid_choice_is_used() {
        let dir = std::env::temp_dir().join(format!("latex-local-settings-{}", std::process::id())); fs::create_dir_all(&dir).unwrap();
        std::env::set_var("LATEX_LOCAL_SETTINGS", dir.join("settings.json"));
        assert!(configured().is_none(), "nothing is chosen until the participant chooses");
        assert!(save_directory(&dir).is_err(), "a folder without pdflatex/latexmk/texmf-dist is refused");
        if let Some(bin) = detected().into_iter().next() {
            assert_eq!(save_directory(&bin).unwrap()["directory"], json!(bin)); assert_eq!(configured(), Some(bin.clone()));
            assert!(engines(&bin).contains(&"pdflatex"));
        }
        fs::remove_dir_all(dir).unwrap();
    }
    #[test] fn staged_source_requires_exact_lengths_and_hashes() {
        let digest = format!("{:x}", Sha256::digest(b"source"));
        let mut job = Job::create(&json!({"files": [{"path":"main.tex","size":6,"digest":digest}]})).unwrap();
        assert!(job.seal().is_err());
        assert!(job.chunk(&json!({"path":"main.tex","offset":1,"data":STANDARD.encode(b"source")})).is_err());
        job.chunk(&json!({"path":"main.tex","offset":0,"data":STANDARD.encode(b"source")})).unwrap();
        assert!(job.seal().is_ok());
    }
    #[test] fn package_tree_is_bounded_confined_and_removed() {
        let file = |path: &str, size: usize| json!({"path": path, "size": size, "digest": "0".repeat(64)});
        for path in [".latex-local-texmf/../main.tex", ".latex-local-texmf//x.sty", ".latex-local-texmf/a/./x.sty", "/.latex-local-texmf/x.sty"] {
            assert!(Job::create(&json!({"files": [file("main.tex", 0), file(path, 1)]})).is_err(), "{path}");
        }
        let half = PACKAGE_MAX / 2 + 1;   // packages over their own bound; the project bound is separate
        assert!(Job::create(&json!({"files": [file("main.tex", 0), file(".latex-local-texmf/a.sty", half), file(".latex-local-texmf/b.sty", half)]})).err().unwrap().contains("128 MB"));
        assert!(Job::create(&json!({"files": [file("main.tex", MAX), file(".latex-local-texmf/a.sty", PACKAGE_MAX)]})).is_ok());
        let many: Vec<Value> = (0..=PACKAGE_FILES).map(|i| file(&format!(".latex-local-texmf/{i}.sty"), 0)).chain([file("main.tex", 0)]).collect();
        assert!(Job::create(&json!({"files": many})).is_err());
        let job = Job::create(&json!({"files": [file("main.tex", 0), file(".latex-local-texmf/tex/latex/x/x.sty", 0)]})).unwrap();
        let root = job.root.clone(); assert!(root.join(".latex-local-texmf/tex/latex/x/x.sty").is_file()); drop(job); assert!(!root.exists());
    }
}
