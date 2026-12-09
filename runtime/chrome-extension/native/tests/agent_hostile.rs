// SPDX-License-Identifier: AGPL-3.0-only
//! AG-05 hostile input against the real binary, as Chrome and as an agent would run it, in a throwaway home.
//! A hostile client may be any process of this user: whatever it sends must stop at the helper or at the tab's own checks.
use serde_json::{json, Value};
use std::{fs, io::{BufRead, BufReader, Read, Write}, os::unix::{fs::{symlink, PermissionsExt}, net::{UnixListener, UnixStream}},
    path::PathBuf, process::{Child, ChildStdin, Command, Stdio}, sync::{atomic::{AtomicUsize, Ordering}, mpsc::{self, Receiver}}, thread, time::{Duration, Instant}};

const BIN: &str = env!("CARGO_BIN_EXE_latex-local-host");
const ORIGIN: &str = "chrome-extension://oekjjadnainlmdbgbdjokegaikafafke/";
const CLIENT: &str = "0123456789abcdef0123456789abcdef";

/// A short path (/tmp/h<pid>-<n>): a socket path has at most 103 bytes on macOS.
struct Home(PathBuf);
impl Home {
    fn new(_tag: &str) -> Home {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = PathBuf::from(format!("/tmp/h{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&path); fs::create_dir_all(&path).unwrap(); Home(path)
    }
    fn agents(&self) -> PathBuf { self.0.join("Library/Application Support/LaTeX Local/agent") }
    fn sockets(&self) -> Vec<PathBuf> {
        fs::read_dir(self.agents()).map(|dir| dir.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "sock")).collect()).unwrap_or_default()
    }
}
impl Drop for Home { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

/// The native-messaging host as Chrome runs it: framed JSON on stdin and stdout.
struct Tab { child: Child, stdin: Option<ChildStdin>, frames: Receiver<Value> }
impl Tab {
    fn start(home: &Home, origin: &str) -> Tab { Tab::start_with(home, origin, &json!({"op": "agent_serve"})) }
    /// `first` chooses the part of the one helper this connection is for.
    fn start_with(home: &Home, origin: &str, first: &Value) -> Tab {
        let mut child = Command::new(BIN).arg(origin).env("HOME", &home.0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let (stdin, mut out, (send, frames)) = (child.stdin.take(), child.stdout.take().unwrap(), mpsc::channel());
        thread::spawn(move || loop {
            let mut header = [0u8; 4];
            if out.read_exact(&mut header).is_err() { return; }
            let mut bytes = vec![0; u32::from_ne_bytes(header) as usize];
            if out.read_exact(&mut bytes).is_err() { return; }
            if send.send(serde_json::from_slice(&bytes).unwrap()).is_err() { return; }
        });
        let mut tab = Tab { child, stdin, frames };
        tab.send(first);
        tab
    }
    fn next(&self, ms: u64) -> Option<Value> { self.frames.recv_timeout(Duration::from_millis(ms)).ok() }
    fn ready(home: &Home) -> Tab { let tab = Tab::start(home, ORIGIN); assert_eq!(tab.next(5000).unwrap()["ev"], "ready"); tab }
    fn send(&mut self, value: &Value) { let bytes = value.to_string().into_bytes(); let stdin = self.stdin.as_mut().unwrap(); stdin.write_all(&(bytes.len() as u32).to_ne_bytes()).unwrap(); stdin.write_all(&bytes).unwrap(); stdin.flush().unwrap(); }
    fn exited(&mut self, ms: u64) -> Option<i32> { let end = Instant::now() + Duration::from_millis(ms); while Instant::now() < end { if let Some(status) = self.child.try_wait().unwrap() { return status.code(); } thread::sleep(Duration::from_millis(20)); } None }
}
impl Drop for Tab { fn drop(&mut self) { let _ = self.child.kill(); let _ = self.child.wait(); } }

/// One reply line, or what is left of the connection.
fn reply(stream: &mut UnixStream, ms: u64) -> String {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(ms))); // macOS refuses this once the other side has finished; what it sent can still be read
    let mut line = String::new(); let _ = BufReader::new(stream).read_line(&mut line); line
}
fn ask(home: &Home, bytes: &[u8], ms: u64) -> String {
    let mut stream = UnixStream::connect(&home.sockets()[0]).unwrap();
    let _ = stream.write_all(bytes); reply(&mut stream, ms)
}
fn request(extra: Value) -> Vec<u8> { let mut base = json!({"client": CLIENT, "agent": "Claude Code", "tool": "read_file", "args": {"path": "main.tex"}}); for (k, v) in extra.as_object().unwrap() { base[k] = v.clone(); } format!("{base}\n").into_bytes() }

#[test]
fn another_extension_origin_or_stray_arguments_start_nothing() {
    let home = Home::new("origin");
    for args in [vec!["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"], vec![], vec!["http://evil.example/"], vec![&ORIGIN[..ORIGIN.len() - 1]], vec!["mcp", "extra"]] {
        let mut child = Command::new(BIN).args(&args).env("HOME", &home.0).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let mut out = vec![]; child.stdout.take().unwrap().read_to_end(&mut out).unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(1), "{args:?}");
        assert!(out.is_empty(), "{args:?}: nothing is said to a caller that is not ours");
    }
    assert!(!home.agents().exists(), "no socket folder was made");
}

#[test]
fn malformed_forged_or_oversized_requests_never_reach_the_tab() {
    let home = Home::new("bad"); let tab = Tab::ready(&home);
    let big = format!("{}\n", "x".repeat(900_000)).into_bytes();
    let cases: Vec<(Vec<u8>, &str)> = vec![
        (b"not json\n".to_vec(), "Invalid request"), (b"\n".to_vec(), "Invalid request"), (b"[]\n".to_vec(), "Invalid request"), (b"{\"client\":1}\n".to_vec(), "Invalid request"),
        (request(json!({"client": "short"})), "Invalid request"), (request(json!({"client": "zz23456789abcdef0123456789abcdef"})), "Invalid request"),
        (request(json!({"agent": "ev\u{7}il"})), "Invalid request"), (request(json!({"agent": "esc\u{1b}[31m"})), "Invalid request"), (request(json!({"agent": ""})), "Invalid request"), (request(json!({"agent": "n".repeat(81)})), "Invalid request"),
        (request(json!({"tool": "shell_exec"})), "Unknown tool"), (request(json!({"tool": "approve_suggestion"})), "Unknown tool"), (request(json!({"tool": "read_file\n"})), "Unknown tool"), (request(json!({"tool": "../../bin/sh"})), "Unknown tool"),
        (request(json!({"args": []})), "Invalid request"), (request(json!({"args": "x"})), "Invalid request"), (request(json!({"args": null})), "Invalid request"),
        (big, "Message too large"),
        // latex-core's policy, applied by this process even though the tab would refuse them too
        (request(json!({"args": {"path": "main.tex", "extra": 1}})), "Unknown argument"), (request(json!({"args": {"path": "main.tex", "from_line": 0}})), "Invalid from_line"),
        (request(json!({"tool": "suggest_create", "args": {"path": "../escape.tex", "content": "x"}})), "Invalid path"),
        (request(json!({"tool": "suggest_edit", "args": {"path": "a.tex", "version": "v", "edits": []}})), "Invalid edits"),
        (request(json!({"tool": "search", "args": {"query": ""}})), "Invalid query"),
    ];
    for (bytes, expected) in cases {
        let line = ask(&home, &bytes, 3000); assert!(line.contains(expected), "{} -> {line}", String::from_utf8_lossy(&bytes[..bytes.len().min(80)]));
    }
    assert!(tab.next(300).is_none(), "no refused request was forwarded to the tab");
}

#[test]
fn a_slow_or_idle_sender_is_cut_off_and_the_flood_is_capped() {
    let home = Home::new("slow"); let tab = Tab::ready(&home);
    let mut slow = UnixStream::connect(&home.sockets()[0]).unwrap(); slow.write_all(b"{\"client\":\"").unwrap(); // never finishes the line
    let started = Instant::now(); let line = reply(&mut slow, 9000);
    assert!(line.contains("took too long") && started.elapsed() < Duration::from_secs(8), "{line} after {:?}", started.elapsed());
    let idle: Vec<UnixStream> = (0..12).map(|_| UnixStream::connect(&home.sockets()[0]).unwrap()).collect(); // eight are served (and wait), the rest are turned away at once
    let started = Instant::now(); let refused = idle.into_iter().filter_map(|mut stream| { let line = reply(&mut stream, 1500); line.contains("Too many requests").then_some(()) }).count();
    assert!(refused >= 3 && started.elapsed() < Duration::from_secs(10), "{refused} refused");
    thread::sleep(Duration::from_secs(6)); let mut one = UnixStream::connect(&home.sockets()[0]).unwrap(); // the idle ones have expired: a normal request still works
    one.write_all(&request(json!({}))).unwrap(); assert_eq!(tab.next(3000).unwrap()["tool"], "read_file");
}

#[test]
fn only_the_tabs_own_answer_reaches_the_agent_and_late_ones_are_dropped() {
    let home = Home::new("answer"); let mut tab = Tab::ready(&home);
    let mut client = UnixStream::connect(&home.sockets()[0]).unwrap();
    client.write_all(&request(json!({"agent": "Évé 日本", "args": {"path": "../../etc/passwd"}}))).unwrap();
    let call = tab.next(3000).unwrap(); let id = call["id"].as_u64().unwrap();
    assert_eq!((call["ev"].as_str(), call["tool"].as_str(), call["agent"].as_str(), call["client"].as_str()), (Some("call"), Some("read_file"), Some("Évé 日本"), Some(CLIENT)));
    assert_eq!(call["args"]["path"], "../../etc/passwd", "the helper forwards arguments untouched; the tab refuses such paths");
    tab.send(&json!({"id": id + 100, "result": "for somebody else"})); // an answer to a call nobody made
    tab.send(&json!({"id": id, "result": "mine"}));
    assert_eq!(reply(&mut client, 3000).trim(), r#"{"result":"mine"}"#);
    tab.send(&json!({"id": id, "result": "late"})); // after the call ended
    let mut next = UnixStream::connect(&home.sockets()[0]).unwrap(); next.write_all(&request(json!({}))).unwrap(); assert!(tab.next(3000).is_some(), "the host is still serving");
}

#[test]
fn a_broken_frame_from_the_tab_ends_the_host_and_removes_its_socket() {
    for (tag, frame) in [("zero", 0u32.to_ne_bytes().to_vec()), ("huge", u32::MAX.to_ne_bytes().to_vec()), ("json", { let mut bytes = 4u32.to_ne_bytes().to_vec(); bytes.extend(b"nope"); bytes })] {
        let home = Home::new(tag); let mut tab = Tab::ready(&home); assert_eq!(home.sockets().len(), 1);
        let stdin = tab.stdin.as_mut().unwrap(); stdin.write_all(&frame).unwrap(); stdin.flush().unwrap();
        assert_eq!(tab.exited(3000), Some(1), "{tag}"); assert!(home.sockets().is_empty(), "{tag}: socket left behind");
    }
    let home = Home::new("closed"); let mut tab = Tab::ready(&home); tab.stdin = None; // the tab went away
    assert_eq!(tab.exited(3000), Some(0)); assert!(home.sockets().is_empty());
}

#[test]
fn the_socket_folder_must_be_private_to_this_user() {
    let home = Home::new("dir"); let elsewhere = home.0.join("elsewhere"); fs::create_dir_all(&elsewhere).unwrap();
    let parent = home.agents().parent().unwrap().to_path_buf(); fs::create_dir_all(&parent).unwrap();
    symlink(&elsewhere, home.agents()).unwrap(); // a link where our folder should be
    let mut tab = Tab::start(&home, ORIGIN); let first = tab.next(5000).unwrap();
    assert_eq!(first["ev"], "error", "{first}"); assert_eq!(tab.exited(3000), Some(1)); assert!(fs::read_dir(&elsewhere).unwrap().next().is_none(), "nothing was created behind the link");
    fs::remove_file(home.agents()).unwrap(); fs::create_dir(home.agents()).unwrap(); fs::set_permissions(home.agents(), fs::Permissions::from_mode(0o755)).unwrap(); // open to other users
    let mut tab = Tab::start(&home, ORIGIN); assert_eq!(tab.next(5000).unwrap()["ev"], "error"); assert_eq!(tab.exited(3000), Some(1)); assert!(home.sockets().is_empty());
}

fn mcp(home: &Home, lines: &[&str]) -> Vec<Value> {
    let mut child = Command::new(BIN).arg("mcp").env("HOME", &home.0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap(); for line in lines { writeln!(stdin, "{line}").unwrap(); }
    let out = BufReader::new(child.stdout.take().unwrap()); let (send, got) = mpsc::channel();
    thread::spawn(move || for line in out.lines().map_while(Result::ok) { let _ = send.send(serde_json::from_str::<Value>(&line).expect("only protocol messages on stdout")); });
    let mut answers = vec![]; while answers.len() < lines.len() { match got.recv_timeout(Duration::from_secs(10)) { Ok(value) => answers.push(value), Err(_) => break } }
    drop(stdin); let _ = child.kill(); let _ = child.wait(); answers
}
const LIST: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}"#;

#[test]
fn forged_entries_in_the_folder_are_ignored_and_left_alone() {
    let home = Home::new("forged"); fs::create_dir_all(home.agents()).unwrap(); fs::set_permissions(home.agents(), fs::Permissions::from_mode(0o700)).unwrap();
    let real = UnixListener::bind(home.agents().join("ffffffffffffffffffffffffffffffff.sock")).unwrap(); // a live socket that hangs up on whoever asks; below, the forged entries
    let names = ["00000000000000000000000000000001.sock", "00000000000000000000000000000002.sock", "00000000000000000000000000000003.sock"];
    fs::write(home.agents().join(names[0]), "PLANTED").unwrap(); // a plain file
    symlink(home.agents().join("ffffffffffffffffffffffffffffffff.sock"), home.agents().join(names[1])).unwrap(); // a link to a live socket
    fs::create_dir(home.agents().join(names[2])).unwrap(); // a folder
    fs::write(home.agents().join("not-a-socket.txt"), "x").unwrap();
    thread::spawn(move || for stream in real.incoming().flatten() { drop(stream); }); // a listener that hangs up on whoever asks
    let answers = mcp(&home, &[LIST]);
    let text = answers[0]["result"]["content"][0]["text"].as_str().unwrap().to_string(); assert!(text.contains("No project is available") || text.contains("\"projects\":[]"), "{text}");
    assert_eq!(fs::read_to_string(home.agents().join(names[0])).unwrap(), "PLANTED"); assert!(home.agents().join(names[1]).is_symlink() && home.agents().join(names[2]).is_dir() && home.agents().join("not-a-socket.txt").exists(), "forged entries were not touched");
}

#[test]
fn the_agent_side_refuses_a_folder_that_is_not_ours_and_says_so_without_hanging() {
    let home = Home::new("mcpdir"); let elsewhere = home.0.join("elsewhere"); fs::create_dir_all(&elsewhere).unwrap(); fs::create_dir_all(home.agents().parent().unwrap()).unwrap();
    symlink(&elsewhere, home.agents()).unwrap();
    let answers = mcp(&home, &[LIST]); let result = &answers[0]["result"];
    assert_eq!(result["isError"], true, "{result}"); assert!(result["content"][0]["text"].as_str().unwrap().contains("not private"), "{result}");
}

#[test]
fn a_connection_for_another_part_neither_binds_the_agent_socket_nor_serves_agents() {
    let home = Home::new("route"); let mut tab = Tab::start_with(&home, ORIGIN, &json!({"id": 1, "op": "addresses"}));
    assert!(tab.next(5000).unwrap()["result"]["addresses"].is_array(), "the first frame chose the LAN part");
    assert!(!home.agents().exists(), "no agent socket folder was made");
    tab.send(&json!({"op": "agent_serve"})); // a part cannot be changed afterwards
    assert!(tab.next(1000).is_none() || tab.next(1000).is_some_and(|frame| frame["ev"] != "ready"));
    assert!(!home.agents().exists());
}
