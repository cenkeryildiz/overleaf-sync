// SPDX-License-Identifier: AGPL-3.0-only
// GH-02 against the fake Git Data API in the parent test module: pushes, faults, concurrent heads, pulls.
use super::*;
use super::sync::blob_id;

const HISTORY: &str = ".latex-local/history.json";
const PDF: &str = ".latex-local/output.pdf";
const REVIEW: &str = ".latex-local/review.json";
fn hash(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
fn digest(n: u32) -> String { format!("{n:016x}{n:048x}") } // distinct in the first 16 digits too, like real digests (conflict branches are named by them)
/// A bound project whose repository was just created: README and marker only, as provisioning leaves it.
pub(super) fn bound() -> (Github, Rc<Fake>, PathBuf) {
    let (mut gh, fake, _, dir) = setup(); connect(&mut gh);
    gh.write_journal(&json!({P: {"name": "thesis", "owner": "ada", "state": "bound", "repository_id": 77, "full_name": "ada/thesis"}})).unwrap();
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "full_name": "ada/thesis"}));
    let mut g = fake.git.borrow_mut();
    let rows: Vec<(String, Vec<u8>)> = vec![("README.md".into(), b"# thesis\n".to_vec()), (MARKER.into(), json!({"format": "latex-local-project", "version": 1, "project": P}).to_string().into_bytes())];
    for (_, b) in &rows { g.blobs.insert(blob_id(b), b.clone()); }
    g.trees.insert("1".repeat(40), rows.iter().map(|(p, b)| (p.clone(), blob_id(b))).collect());
    g.commits.insert("a".repeat(40), ("1".repeat(40), vec![])); g.head = "a".repeat(40);
    drop(g); (gh, fake, dir)
}
/// What the browser does: a manifest listing every file, then the bytes in small chunks.
fn stage(gh: &mut Github, project: &str, files: &[(&str, &[u8])], n: u32) -> Result<(), String> { stage_with(gh, project, files, n, json!({})) }
/// `extra` joins the push_begin arguments (GH-06: `expect` and `merge` of a resolution).
pub(super) fn stage_with(gh: &mut Github, project: &str, files: &[(&str, &[u8])], n: u32, extra: Value) -> Result<(), String> {
    let listed = |f: &(&str, &[u8])| json!({"path": f.0, "size": f.1.len(), "sha256": hash(f.1)});
    let own: Vec<_> = files.iter().filter(|f| f.0 != HISTORY && f.0 != PDF && f.0 != REVIEW).map(listed).collect();
    let find = |p: &str| files.iter().find(|f| f.0 == p).map(|f| { let mut v = listed(f); v.as_object_mut().unwrap().remove("path"); v }).unwrap_or(Value::Null);
    let manifest = json!({"digest": digest(n), "files": own, "history": find(HISTORY), "pdf": find(PDF), "review": find(REVIEW)}).to_string().into_bytes();
    let mut all: Vec<(&str, &[u8])> = files.to_vec(); all.push((".latex-local/snapshot.json", &manifest));
    let mut begin = json!({"project": project, "files": all.iter().map(listed).collect::<Vec<_>>()});
    for (k, v) in extra.as_object().unwrap() { begin[k] = v.clone(); }
    gh.handle("github_push_begin", &begin)?;
    for (path, bytes) in &all { for (i, chunk) in bytes.chunks(7).enumerate() { gh.handle("github_push_chunk", &json!({"path": path, "offset": i * 7, "data": STANDARD.encode(chunk)}))?; } }
    Ok(())
}
pub(super) fn push(gh: &mut Github, files: &[(&str, &[u8])], n: u32) -> Result<Value, String> { stage(gh, P, files, n)?; gh.handle("github_push_commit", &json!({})) }
fn calls(fake: &Fake, key: &str) -> u32 { fake.git.borrow().calls.get(key).copied().unwrap_or(0) }
pub(super) fn calls_of(fake: &Fake, key: &str) -> u32 { calls(fake, key) }
pub(super) const BASE: [(&str, &[u8]); 2] = [("main.tex", b"\\documentclass{article}\n"), ("figs/a.png", &[0, 1, 2, 255, 254])];

#[test] fn git_blob_ids_match_git() {
    assert_eq!(blob_id(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    assert_eq!(blob_id(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
    assert_eq!(blob_id(&vec![b'a'; 1_000_003]), "d25cf38e0b4bba6401b5c6beb380789126fc90f6"); // many blocks and an unaligned tail (git hash-object)
    assert_eq!(blob_id(b"The quick brown fox jumps over the lazy dog, 64+ bytes so the padding spills into a second block."), "118f9b6448f3f5df6d2f7aaf22969e5c524e2f6e");
}
#[test] fn the_first_push_mirrors_the_project_and_an_unchanged_push_makes_no_commit() {
    let (mut gh, fake, dir) = bound();
    let r = push(&mut gh, &BASE, 1).unwrap(); assert_eq!((r["pushed"].as_bool(), r["files"].as_u64()), (Some(true), Some(4))); // two files, manifest, marker
    let g = fake.git.borrow(); let head = g.head.clone(); let rows: Vec<String> = g.trees[&g.commits[&head].0].iter().map(|(p, _)| p.clone()).collect(); drop(g);
    assert_eq!(rows, [".latex-local/project.json", ".latex-local/snapshot.json", "figs/a.png", "main.tex"], "the tree is the project: the README of the new repository is gone");
    assert_eq!(gh.read_journal()[P]["head"], json!(head)); assert_eq!(gh.read_journal()[P]["digest"], json!(digest(1))); assert!(gh.read_journal()[P]["pending"].is_null());
    let again = push(&mut gh, &BASE, 1).unwrap(); assert_eq!((again["pushed"].as_bool(), again["unchanged"].as_bool()), (Some(false), Some(true)));
    assert_eq!((calls(&fake, "POST commits"), fake.git.borrow().head.clone()), (1, head), "no second commit");
    assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], false);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_later_push_builds_on_the_known_head_and_uploads_only_what_changed() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    let first = fake.git.borrow().head.clone(); let blobs = calls(&fake, "POST blobs");
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"\\documentclass{book}\n"), BASE[1]];
    push(&mut gh, &edited, 2).unwrap();
    assert_eq!(calls(&fake, "POST blobs") - blobs, 2, "the edited file and the new manifest only");
    let g = fake.git.borrow(); assert_eq!(g.commits[&g.head].1, vec![first], "parent pinned to the head this computer knew");
    let _ = fs::remove_dir_all(dir);
}
/// What the browser does now: the manifest, then only the bytes `push_begin` asks for. Returns the paths whose bytes were sent.
fn stage_needed(gh: &mut Github, files: &[(&str, &[u8])], n: u32) -> Result<Vec<String>, String> {
    let listed = |f: &(&str, &[u8])| json!({"path": f.0, "size": f.1.len(), "sha256": hash(f.1)});
    let manifest = json!({"digest": digest(n), "files": files.iter().map(listed).collect::<Vec<_>>(), "history": null, "pdf": null, "review": null}).to_string().into_bytes();
    let mut all: Vec<(&str, &[u8])> = files.to_vec(); all.push((".latex-local/snapshot.json", &manifest));
    let begun = gh.handle("github_push_begin", &json!({"project": P, "files": all.iter().map(listed).collect::<Vec<_>>()}))?;
    let need: Vec<String> = begun["need"].as_array().expect("the helper says which files it needs").iter().map(|p| p.as_str().unwrap().to_string()).collect();
    for (path, bytes) in &all { if need.iter().any(|n| n == path) { for (i, chunk) in bytes.chunks(7).enumerate() { gh.handle("github_push_chunk", &json!({"path": path, "offset": i * 7, "data": STANDARD.encode(chunk)}))?; } } }
    Ok(need)
}
#[test] fn a_second_save_sends_and_uploads_only_the_changed_file() {
    let (mut gh, fake, dir) = bound();
    assert_eq!(stage_needed(&mut gh, &BASE, 1).unwrap().len(), 3, "the first save needs every file (and the manifest)"); gh.handle("github_push_commit", &json!({})).unwrap();
    let blobs = calls(&fake, "POST blobs");
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"\\documentclass{book}\n"), BASE[1]];
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap(), [".latex-local/snapshot.json", "main.tex"], "figs/a.png is exactly what was saved: its bytes do not cross");
    let r = gh.handle("github_push_commit", &json!({})).unwrap(); assert_eq!(r["pushed"], true);
    assert_eq!(r["uploaded_bytes"], json!(edited[0].1.len() + gh_manifest_len(&edited, 2)), "only the sent bytes count");
    assert_eq!(calls(&fake, "POST blobs") - blobs, 2, "the edited file and the new manifest are uploaded");
    { let g = fake.git.borrow(); let tree = &g.trees[&g.commits[&g.head].0]; let id = |p: &str| tree.iter().find(|(q, _)| q == p).unwrap().1.clone();
      assert_eq!((id("figs/a.png"), id("main.tex")), (blob_id(BASE[1].1), blob_id(edited[0].1)), "the unchanged file keeps its blob in the new tree"); }
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap(), Vec::<String>::new(), "nothing changed: no bytes at all");
    assert_eq!(gh.handle("github_push_commit", &json!({})).unwrap()["unchanged"], true);
    let more: [(&str, &[u8]); 3] = [("main.tex", edited[0].1), ("new.tex", b"new\n"), BASE[1]];
    assert_eq!(stage_needed(&mut gh, &more, 3).unwrap(), [".latex-local/snapshot.json", "new.tex"], "a new file is sent, the others are not"); gh.handle("github_push_commit", &json!({})).unwrap();
    gh.handle("github_pull", &json!({"project": P})).unwrap(); // the saved snapshot opens again, every file verified against the manifest
    for (path, bytes) in more { let c = gh.handle("github_pull_read", &json!({"path": path, "offset": 0})).unwrap(); assert_eq!(STANDARD.decode(c["data"].as_str().unwrap()).unwrap(), bytes, "{path}"); }
    let _ = fs::remove_dir_all(dir);
}
fn gh_manifest_len(files: &[(&str, &[u8])], n: u32) -> usize {
    json!({"digest": digest(n), "files": files.iter().map(|f| json!({"path": f.0, "size": f.1.len(), "sha256": hash(f.1)})).collect::<Vec<_>>(), "history": null, "pdf": null, "review": null}).to_string().len()
}
#[test] fn without_a_matching_record_every_file_is_asked_for_and_a_page_that_sends_everything_still_works() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    let all = || -> usize { 3 }; // main.tex, figs/a.png, the manifest
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"x\n"), BASE[1]];
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap().len(), 2, "record in force"); gh.handle("github_push_abort", &json!({})).unwrap();
    let mut journal = gh.read_journal(); let head = journal[P]["head"].clone(); journal[P]["head"] = json!("d".repeat(40)); gh.write_journal(&journal).unwrap();
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap().len(), all(), "a head this computer did not record: the record does not apply"); gh.handle("github_push_abort", &json!({})).unwrap();
    journal[P]["head"] = head; gh.write_journal(&journal).unwrap();
    fs::remove_file(gh.cache_path(P).unwrap()).unwrap();
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap().len(), all(), "no record: everything"); gh.handle("github_push_commit", &json!({})).unwrap();
    assert!(gh.cache_path(P).unwrap().is_file(), "the save writes the record again");
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap(), Vec::<String>::new()); gh.handle("github_push_abort", &json!({})).unwrap();
    gh.handle("github_unlink", &json!({"project": P})).unwrap(); assert!(!gh.cache_path(P).unwrap().exists(), "ending the link forgets the record");
    let _ = (fake, fs::remove_dir_all(dir));
}
#[test] fn files_that_were_not_sent_must_still_be_known_at_commit_and_on_github() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"x\n"), BASE[1]];
    stage_needed(&mut gh, &edited, 2).unwrap(); fs::remove_file(gh.cache_path(P).unwrap()).unwrap(); // the record vanished between the manifest and the commit
    let before = calls(&fake, "POST blobs");
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("record of the last save changed")); assert_eq!(calls(&fake, "POST blobs"), before, "nothing uploaded");
    push(&mut gh, &BASE, 1).unwrap(); // (the full path rebuilds the record)
    stage_needed(&mut gh, &edited, 2).unwrap(); // a partly sent file is still incomplete
    gh.push.as_mut().unwrap().files.get_mut("figs/a.png").unwrap().bytes.push(1);
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("Incomplete"));
    // a blob the record names is gone from GitHub: the save fails closed, forgets the record, and the next save sends everything
    stage_needed(&mut gh, &edited, 2).unwrap(); fake.force.borrow_mut().push(("POST trees".into(), (422, json!({})))); // GitHub does not know a blob the record names
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("sends every file")); assert!(!gh.cache_path(P).unwrap().exists());
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap().len(), 3); assert_eq!(gh.handle("github_push_commit", &json!({})).unwrap()["pushed"], true);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn pull_fetches_many_files_in_batches_and_verifies_every_one() {
    let (mut gh, fake, dir) = bound();
    let files: Vec<(String, Vec<u8>)> = (0..200).map(|i| (format!("dir{}/f{i}.tex", i % 7), format!("file {i}\n").repeat(1 + i % 5).into_bytes())).collect();
    let borrowed: Vec<(&str, &[u8])> = files.iter().map(|(p, b)| (p.as_str(), b.as_slice())).collect();
    push(&mut gh, &borrowed, 1).unwrap(); let before = calls(&fake, "GET blobs");
    let r = gh.handle("github_pull", &json!({"project": P})).unwrap(); assert_eq!(r["files"].as_array().unwrap().len(), 201); // + manifest
    assert_eq!(calls(&fake, "GET blobs") - before, 202, "marker, manifest and each file once");
    for (path, bytes) in &files { let c = gh.handle("github_pull_read", &json!({"path": path, "offset": 0})).unwrap(); assert_eq!(STANDARD.decode(c["data"].as_str().unwrap()).unwrap(), *bytes, "{path}"); }
    // all or nothing: one altered blob in the middle of a batch fails the whole pull and keeps nothing
    let victim = blob_id(&files[100].1); fake.git.borrow_mut().blobs.get_mut(&victim).unwrap()[0] ^= 1;
    assert!(gh.handle("github_pull", &json!({"project": P})).unwrap_err().contains("did not match")); assert!(gh.pulled.is_none());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_head_moved_by_someone_else_refuses_without_force_and_keeps_local_state() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap(); let mine = fake.git.borrow().head.clone();
    *fake.race.borrow_mut() = true; // the other push lands between our read and our ref update
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"changed\n"), BASE[1]];
    assert!(push(&mut gh, &edited, 2).unwrap_err().contains("changed on GitHub"));
    assert_eq!(fake.git.borrow().head, "f".repeat(40), "their commit stays the head; ours was not forced over it");
    assert_eq!(gh.read_journal()[P]["head"], json!(mine)); assert!(gh.read_journal()[P]["pending"].is_null());
    let commits = calls(&fake, "POST commits");
    assert!(push(&mut gh, &edited, 2).unwrap_err().contains("changed on GitHub"), "still refused: pull first");
    assert_eq!(calls(&fake, "POST commits"), commits, "refused before anything was uploaded");
    assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], true);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_lost_answer_on_the_ref_update_is_recognised_on_retry_without_a_second_commit() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"changed\n"), BASE[1]];
    fake.lose.borrow_mut().push("PATCH refs".into());
    assert!(push(&mut gh, &edited, 2).unwrap_err().contains("may or may not"));
    let landed = fake.git.borrow().head.clone(); assert_eq!(gh.read_journal()[P]["pending"]["commit"], json!(landed), "the journal knew the commit before the update was sent");
    let r = push(&mut gh, &edited, 2).unwrap(); assert_eq!(r["unchanged"], true);
    assert_eq!((calls(&fake, "POST commits"), gh.read_journal()[P]["head"].clone()), (2, json!(landed)));
    // an edit made in between builds on the landed commit, not on the older head
    fake.lose.borrow_mut().push("PATCH refs".into()); let third: [(&str, &[u8]); 2] = [("main.tex", b"third\n"), BASE[1]];
    assert!(push(&mut gh, &third, 3).is_err()); let landed3 = fake.git.borrow().head.clone();
    let fourth: [(&str, &[u8]); 2] = [("main.tex", b"fourth\n"), BASE[1]]; push(&mut gh, &fourth, 4).unwrap();
    let g = fake.git.borrow(); assert_eq!(g.commits[&g.head].1, vec![landed3]);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn answers_lost_before_the_ref_update_publish_nothing_and_a_retry_completes() {
    for lost in ["POST blobs", "POST trees", "POST commits"] {
        let (mut gh, fake, dir) = bound(); fake.lose.borrow_mut().push(lost.into());
        assert!(push(&mut gh, &BASE, 1).is_err(), "{lost}"); assert_eq!(fake.git.borrow().head, "a".repeat(40), "{lost}: the branch did not move");
        push(&mut gh, &BASE, 1).unwrap(); assert_eq!(calls(&fake, "PATCH refs"), 1, "{lost}: one ref update in total");
        let g = fake.git.borrow(); assert_eq!(g.commits[&g.head].1, vec!["a".repeat(40)], "{lost}");
        let _ = fs::remove_dir_all(dir);
    }
}
#[test] fn unsafe_oversized_or_unbound_snapshots_are_refused_before_any_request() {
    let (mut gh, fake, dir) = bound(); let before = fake.log.borrow().len();
    for path in [".git/config", "a/.GIT/x", ".github/workflows/ci.yml", ".GitHub/Workflows/ci.yml", MARKER, "../x", "a:b", "a//b"] {
        assert!(stage(&mut gh, P, &[("main.tex", b"x"), (path, b"y")], 1).is_err(), "{path}");
    }
    assert!(stage(&mut gh, P, &[("a", b"x"), ("a/b", b"y")], 1).unwrap_err().contains("same name"));
    let big = json!({"project": P, "files": [{"path": "big.bin", "size": 101 * 1024 * 1024, "sha256": digest(0)}, {"path": ".latex-local/snapshot.json", "size": 1, "sha256": digest(0)}]});
    assert!(gh.handle("github_push_begin", &big).unwrap_err().contains("100 MiB"));
    let total = json!({"project": P, "files": [{"path": "a.bin", "size": 60 * 1024 * 1024, "sha256": digest(0)}, {"path": "b.bin", "size": 60 * 1024 * 1024, "sha256": digest(0)}, {"path": ".latex-local/snapshot.json", "size": 1, "sha256": digest(0)}]});
    assert!(gh.handle("github_push_begin", &total).unwrap_err().contains("96 MiB"));
    assert!(stage(&mut gh, "11111111-1111-1111-1111-111111111111", &BASE, 1).unwrap_err().contains("Create the private repository"));
    assert!(gh.handle("github_push_begin", &json!({"project": P, "files": [{"path": "main.tex", "size": 1, "sha256": digest(0)}]})).unwrap_err().contains("manifest"));
    assert_eq!(fake.log.borrow().len(), before, "nothing reached GitHub");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn an_incomplete_or_altered_upload_is_refused_at_commit() {
    let (mut gh, fake, dir) = bound(); stage(&mut gh, P, &BASE, 1).unwrap();
    gh.push.as_mut().unwrap().files.get_mut("main.tex").unwrap().bytes.pop();
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("Incomplete"));
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("No staged"), "a failed attempt leaves nothing staged");
    stage(&mut gh, P, &BASE, 1).unwrap();
    gh.push.as_mut().unwrap().files.get_mut("main.tex").unwrap().bytes[0] ^= 1; // same length, other bytes
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("mismatched"));
    assert!(gh.handle("github_push_chunk", &json!({"path": "main.tex", "offset": 0, "data": ""})).is_err());
    assert_eq!(calls(&fake, "POST blobs"), 0); let _ = fs::remove_dir_all(dir);
}
#[test] fn a_repository_that_is_not_the_bound_one_is_never_written() {
    let (mut gh, fake, dir) = bound();
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 99, "private": true, "default_branch": "main"})); // deleted and re-created: another id under the old name
    assert!(push(&mut gh, &BASE, 1).unwrap_err().contains("cannot find or open"));
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": false, "default_branch": "main"}));
    assert!(push(&mut gh, &BASE, 1).unwrap_err().contains("no longer private"));
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "permissions": {"push": false}}));
    assert!(push(&mut gh, &BASE, 1).unwrap_err().contains("write access"));
    assert_eq!(calls(&fake, "POST blobs") + calls(&fake, "PATCH refs"), 0); let _ = fs::remove_dir_all(dir);
}
#[test] fn a_repository_with_other_content_is_not_overwritten_by_the_first_push() {
    let (mut gh, fake, dir) = bound();
    { let mut g = fake.git.borrow_mut(); let b = blob_id(b"x"); g.blobs.insert(b.clone(), b"x".to_vec()); g.trees.insert("2".repeat(40), vec![("notes.txt".into(), b)]); g.commits.insert("b".repeat(40), ("2".repeat(40), vec!["a".repeat(40)])); g.head = "b".repeat(40); }
    assert!(push(&mut gh, &BASE, 1).unwrap_err().contains("changed on GitHub")); assert_eq!(calls(&fake, "PATCH refs"), 0); let _ = fs::remove_dir_all(dir);
}
#[test] fn pull_returns_verified_bytes_in_chunks_and_never_changes_the_journal() {
    let (mut gh, fake, dir) = bound();
    let binary: Vec<u8> = (0..=255u8).cycle().take(700_000).collect();
    let files: [(&str, &[u8]); 4] = [("main.tex", b"text\n"), ("img/big.bin", &binary), (HISTORY, b"{\"entries\":[]}"), (PDF, b"%PDF-1.5 x")];
    push(&mut gh, &files, 1).unwrap(); fake.git.borrow_mut().blobs.insert("c".repeat(40), b"stray".to_vec());
    let journal = gh.read_journal();
    let r = gh.handle("github_pull", &json!({"project": P})).unwrap();
    assert_eq!(r["digest"], json!(digest(1))); let listed: Vec<String> = r["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().into()).collect();
    assert_eq!(listed, [".latex-local/history.json", ".latex-local/output.pdf", ".latex-local/snapshot.json", "img/big.bin", "main.tex"]);
    for (path, bytes) in files {
        let mut got = Vec::new();
        loop { let c = gh.handle("github_pull_read", &json!({"path": path, "offset": got.len()})).unwrap(); got.extend(STANDARD.decode(c["data"].as_str().unwrap()).unwrap()); if c["eof"] == true { break; } }
        assert_eq!(got, bytes, "{path}");
    }
    assert!(gh.handle("github_pull_read", &json!({"path": "nope", "offset": 0})).is_err());
    gh.handle("github_pull_end", &json!({})).unwrap(); assert!(gh.handle("github_pull_read", &json!({"path": "main.tex", "offset": 0})).is_err());
    assert_eq!(gh.read_journal(), journal, "opening a copy does not make this project synchronized with anything");
    *fake.tamper.borrow_mut() = true; assert!(gh.handle("github_pull", &json!({"project": P})).unwrap_err().contains("did not match"));
    assert!(gh.pulled.is_none()); let _ = fs::remove_dir_all(dir);
}
#[test] fn pull_refuses_a_repository_of_another_project_or_without_a_snapshot() {
    let (mut gh, fake, dir) = bound();
    assert!(gh.handle("github_pull", &json!({"project": P})).unwrap_err().contains("Nothing was saved"));
    push(&mut gh, &BASE, 1).unwrap();
    let other = json!({"format": "latex-local-project", "version": 1, "project": "11111111-1111-1111-1111-111111111111"}).to_string().into_bytes();
    { let mut g = fake.git.borrow_mut(); let id = blob_id(&other); g.blobs.insert(id.clone(), other); let head = g.head.clone(); let tree = g.commits[&head].0.clone();
      let rows: Vec<(String, String)> = g.trees[&tree].iter().map(|(p, s)| (p.clone(), if p == MARKER { id.clone() } else { s.clone() })).collect(); g.trees.insert("3".repeat(40), rows); g.commits.insert("c".repeat(40), ("3".repeat(40), vec![head])); g.head = "c".repeat(40); }
    assert!(gh.handle("github_pull", &json!({"project": P})).unwrap_err().contains("different project")); let _ = fs::remove_dir_all(dir);
}
#[test] fn a_large_request_body_arrives_intact_with_the_token_in_the_header_only() {
    let body = "x".repeat(2 * 1024 * 1024); let want = body.len();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || { use std::io::Read; let (mut s, _) = listener.accept().unwrap(); let mut got = Vec::new(); let mut buf = [0u8; 65536];
        loop { let n = s.read(&mut buf).unwrap(); got.extend_from_slice(&buf[..n]); let text = String::from_utf8_lossy(&got).to_string();
            if let Some((head, rest)) = text.split_once("\r\n\r\n") { if rest.len() >= want + 2 { s.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap(); return (head.to_string(), rest.len()); } } } });
    let (status, _) = Ureq::new().call("POST", &format!("http://127.0.0.1:{port}/b?x=1"), Some("SECRET-TOKEN"), Some(&json!(body))).unwrap();
    let (head, len) = server.join().unwrap(); assert_eq!(status, 201); assert!(head.contains("authorization: Bearer SECRET-TOKEN") || head.contains("Authorization: Bearer SECRET-TOKEN")); assert!(len == want + 2); // the JSON string adds two quotes
    assert!(!head.lines().next().unwrap().contains("SECRET"), "the token is not in the request line");
}
#[test] fn the_public_review_log_travels_as_one_snapshot_member_and_comes_back_verified() {
    let (mut gh, _fake, dir) = bound();
    let files: [(&str, &[u8]); 2] = [("main.tex", b"text\n"), (REVIEW, b"{\"format\":\"latex-local-review\",\"version\":1,\"entries\":[]}")];
    assert_eq!(push(&mut gh, &files, 1).unwrap()["pushed"], true);
    let r = gh.handle("github_pull", &json!({"project": P})).unwrap();
    assert!(r["files"].as_array().unwrap().iter().any(|f| f["path"] == REVIEW), "listed for the browser to read"); assert!(r["ignored"].as_array().unwrap().is_empty());
    let c = gh.handle("github_pull_read", &json!({"path": REVIEW, "offset": 0})).unwrap(); assert_eq!(STANDARD.decode(c["data"].as_str().unwrap()).unwrap(), files[1].1);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_maximal_project_with_history_pdf_and_review_log_fits_the_file_limit() {
    let (mut gh, _fake, dir) = bound();
    let mut files: Vec<(String, Vec<u8>)> = (0..1000).map(|i| (format!("f{i}.tex"), b"x".to_vec())).collect();
    for p in [HISTORY, PDF, REVIEW] { files.push((p.to_string(), b"{}".to_vec())); }
    let refs: Vec<(&str, &[u8])> = files.iter().map(|(p, b)| (p.as_str(), b.as_slice())).collect();
    stage(&mut gh, P, &refs, 1).unwrap(); let _ = fs::remove_dir_all(dir);
}
/// A failure the browser can act on carries its kind (and the wait GitHub asked for); the message is unchanged.
fn kind(gh: &Github) -> Option<(&'static str, Option<u64>)> { gh.failure() }
#[test] fn failures_are_classified_so_the_browser_can_wait_stop_or_ask_to_sign_in() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"changed\n"), BASE[1]];
    // rate limits and outages: seen centrally, whatever call hits them
    fake.force.borrow_mut().push(("POST blobs".into(), (429, json!({"latex_local_retry_after": 90}))));
    assert!(push(&mut gh, &edited, 2).unwrap_err().contains("limiting")); assert_eq!(kind(&gh), Some(("rate", Some(90))));
    fake.force.borrow_mut().push(("POST blobs".into(), (403, json!({"message": "You have exceeded a secondary rate limit"}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("rate", None)));
    fake.force.borrow_mut().push(("POST trees".into(), (503, json!({}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("transient", None)));
    fake.lose.borrow_mut().push("POST commits".into());
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("transient", None)), "no answer at all");
    // too large or no storage; lost access
    fake.force.borrow_mut().push(("POST blobs".into(), (413, json!({}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("quota", None)));
    fake.force.borrow_mut().push(("POST blobs".into(), (403, json!({"message": "Repository storage quota exceeded"}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("quota", None)));
    fake.force.borrow_mut().push(("POST blobs".into(), (403, json!({"message": "Resource not accessible by integration"}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("permission", None)));
    fake.force.borrow_mut().push(("PATCH refs".into(), (403, json!({}))));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("permission", None)));
    let big = json!({"project": P, "files": [{"path": "big.bin", "size": 101 * 1024 * 1024, "sha256": digest(0)}, {"path": ".latex-local/snapshot.json", "size": 1, "sha256": digest(0)}]});
    assert!(gh.handle("github_push_begin", &big).is_err()); assert_eq!(kind(&gh), Some(("quota", None)));
    // the project changed on GitHub: a conflict, never retried by itself
    *fake.race.borrow_mut() = true; assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("conflict", None)));
    assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("conflict", None)));
    // the repository is gone or no longer ours
    fake.repos.borrow_mut().remove("thesis"); assert!(push(&mut gh, &edited, 2).is_err()); assert_eq!(kind(&gh), Some(("permission", None)));
    // a later success clears the previous failure; an unclassified error carries no kind
    assert!(gh.handle("github_nope", &json!({})).is_err()); assert_eq!(kind(&gh), None);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_rejected_sign_in_asks_to_sign_in_again_and_a_cancelled_upload_frees_its_memory() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    fake.tokens.borrow_mut().push("T-other".into()); // our token is no longer the one the server knows, and the refresh token is gone
    let _ = fake.tokens.borrow(); gh.store.set(&json!({"access": "stale", "login": "ada"}).to_string()).unwrap();
    assert!(gh.handle("github_check", &json!({"project": P})).unwrap_err().contains("Sign in to GitHub again")); assert_eq!(kind(&gh), Some(("auth", None)));
    let (mut gh, _fake, dir2) = bound(); stage(&mut gh, P, &BASE, 1).unwrap(); assert!(gh.push.is_some());
    gh.handle("github_push_abort", &json!({})).unwrap(); assert!(gh.push.is_none()); assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("No staged"));
    let _ = fs::remove_dir_all(dir); let _ = fs::remove_dir_all(dir2);
}
#[test] fn a_pull_of_the_latest_version_seeds_the_record_so_the_first_save_after_opening_sends_only_what_changed() {
    let (mut gh, _fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    fs::remove_file(gh.cache_path(P).unwrap()).unwrap(); // as on a computer that has only opened the project
    gh.handle("github_pull", &json!({"project": P})).unwrap(); gh.handle("github_pull_end", &json!({})).unwrap();
    let edited: [(&str, &[u8]); 2] = [("main.tex", b"\\documentclass{book}\n"), BASE[1]];
    assert_eq!(stage_needed(&mut gh, &edited, 2).unwrap(), [".latex-local/snapshot.json", "main.tex"], "the pulled, verified files are known: figs/a.png does not cross");
    gh.handle("github_push_commit", &json!({})).unwrap();
    let _ = fs::remove_dir_all(dir);
}
