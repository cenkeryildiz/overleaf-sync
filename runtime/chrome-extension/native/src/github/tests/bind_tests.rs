// SPDX-License-Identifier: AGPL-3.0-only
// GH-04 against the fake GitHub in the parent test module: discovery, links by repository id, renames, revoked access, unknown schemas.
use super::*;
use super::sync::blob_id;
use super::sync_tests::{bound, push, BASE};

const Q: &str = "11111111-1111-4111-8111-111111111111";
fn marker(project: &str, version: u64) -> String { STANDARD.encode(json!({"format": "latex-local-project", "version": version, "project": project}).to_string()) }
fn names(r: &Value) -> Vec<(String, String)> { r["repositories"].as_array().unwrap().iter().map(|x| (x["full_name"].as_str().unwrap().into(), x["marker"].as_str().unwrap().into())).collect() }
/// The creator's computer saved the project; this is a second computer: same account, empty journal.
fn second_computer() -> (Github, Rc<Fake>, PathBuf) {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    fake.files.borrow_mut().insert(format!("thesis/{MARKER}"), marker(P, 1)); // what the contents API serves for the repository's marker
    gh.write_journal(&json!({})).unwrap(); (gh, fake, dir)
}

#[test] fn discovery_lists_compatible_repositories_of_the_account_and_collaborations_and_changes_nothing() {
    let (gh, fake, dir) = bound();
    { let mut repos = fake.repos.borrow_mut(); let mut files = fake.files.borrow_mut();
      repos.insert("plain".into(), json!({"id": 1, "private": true})); // no marker: not a LaTeX Local repository
      repos.insert("grace/paper".into(), json!({"id": 2, "private": true, "permissions": {"push": true, "pull": true}})); files.insert(format!("grace/paper/{MARKER}"), marker(Q, 1));
      repos.insert("grace/new".into(), json!({"id": 3, "private": true})); files.insert(format!("grace/new/{MARKER}"), marker(Q, 2)); // a newer schema
      repos.insert("grace/odd".into(), json!({"id": 4, "private": true})); files.insert(format!("grace/odd/{MARKER}"), STANDARD.encode(json!({"format": "latex-local-project", "version": 1}).to_string())); // ours by name, no project
      repos.insert("grace/junk".into(), json!({"id": 7, "private": true})); files.insert(format!("grace/junk/{MARKER}"), STANDARD.encode("not json")); // not recognisably ours: left out
      repos.insert("grace/open".into(), json!({"id": 5, "private": false})); files.insert(format!("grace/open/{MARKER}"), marker(Q, 1));
      repos.insert("ada/mine".into(), json!({"id": 6, "private": true})); files.insert(format!("mine/{MARKER}"), marker(Q, 1));
      files.insert(format!("thesis/{MARKER}"), marker(P, 1)); }
    let journal = gh.read_journal(); let before = fake.log.borrow().len();
    let r = gh.discover().unwrap();
    let mut got = names(&r); got.sort();
    assert_eq!(got, [("ada/mine".into(), "compatible".into()), ("ada/thesis".into(), "compatible".into()), ("grace/new".into(), "schema".into()), ("grace/odd".into(), "invalid".into()), ("grace/open".into(), "compatible".into()), ("grace/paper".into(), "compatible".into())]);
    let paper = r["repositories"].as_array().unwrap().iter().find(|x| x["full_name"] == "grace/paper").unwrap();
    assert_eq!((paper["repository_id"].as_u64(), paper["project"].as_str(), paper["private"].as_bool(), paper["push"].as_bool()), (Some(2), Some(Q), Some(true), Some(true)));
    assert!(r["repositories"].as_array().unwrap().iter().find(|x| x["full_name"] == "grace/new").unwrap()["project"].is_null(), "an unknown schema names no project");
    assert!(fake.log.borrow()[before..].iter().all(|l| l.starts_with("GET")), "discovery only reads");
    assert_eq!(*fake.batches.borrow(), [8], "the eight repositories' markers are asked for in one overlapping batch, not one by one");
    assert_eq!(gh.read_journal(), journal, "and links nothing");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_new_computer_opens_a_repository_it_has_no_link_to_and_links_it_by_id() {
    let (mut gh, fake, dir) = second_computer();
    let r = gh.handle("github_pull", &json!({"repository_id": 77})).unwrap();
    assert_eq!((r["project"].as_str(), r["digest"].as_str().is_some()), (Some(P), true));
    assert_eq!(gh.read_journal(), json!({}), "reading an unlinked repository writes no link");
    let commit = r["commit"].as_str().unwrap().to_string(); let digest = r["digest"].as_str().unwrap().to_string();
    let entry = gh.handle("github_adopt", &json!({"project": P, "repository_id": 77, "commit": commit, "digest": digest})).unwrap();
    assert_eq!((entry["state"].as_str(), entry["full_name"].as_str(), entry["head"].as_str()), (Some("bound"), Some("ada/thesis"), Some(commit.as_str())));
    assert_eq!(gh.read_journal()[P]["repository_id"], 77);
    assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], false);
    let again = push(&mut gh, &BASE, 1).unwrap(); assert_eq!(again["unchanged"], true, "saving builds on the opened version");
    assert_eq!(gh.handle("github_adopt", &json!({"project": P, "repository_id": 77})).unwrap()["head"], json!(again["commit"]), "linking again changes nothing");
    assert_eq!(gh.read_journal().as_object().unwrap().len(), 1, "one link, no duplicate");
    let _ = (fake, fs::remove_dir_all(dir));
}
#[test] fn a_rename_or_transfer_is_followed_by_id_and_never_creates_a_second_link() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    // renamed (the fake routes Git paths for ada/*, so the new owner is the same account; the id is what the link follows)
    let repo = fake.repos.borrow_mut().remove("thesis").unwrap(); fake.repos.borrow_mut().insert("renamed".into(), repo);
    fake.repos.borrow_mut().get_mut("renamed").unwrap()["full_name"] = json!("ada/renamed");
    assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], false);
    let journal = gh.read_journal();
    assert_eq!((journal[P]["full_name"].as_str(), journal[P]["repository_id"].as_u64(), journal.as_object().unwrap().len()), (Some("ada/renamed"), Some(77), 1));
    assert_eq!(push(&mut gh, &BASE, 1).unwrap()["unchanged"], true, "saving still reaches the same repository");
    assert!(gh.handle("github_adopt", &json!({"project": P, "repository_id": 78})).unwrap_err().contains("already linked to a different repository"));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_link_is_never_changed_and_a_repository_never_serves_two_projects() {
    let (mut gh, fake, dir) = second_computer(); let _ = &fake;
    gh.handle("github_adopt", &json!({"project": P, "repository_id": 77})).unwrap();
    fake.repos.borrow_mut().insert("copy".into(), json!({"id": 78, "private": true, "default_branch": "main"})); fake.files.borrow_mut().insert(format!("copy/{MARKER}"), marker(P, 1));
    assert!(gh.handle("github_adopt", &json!({"project": P, "repository_id": 78})).unwrap_err().contains("already linked to a different repository"), "same project, other repository: refused");
    assert!(gh.handle("github_adopt", &json!({"project": Q, "repository_id": 77})).unwrap_err().contains("already linked to a different project"), "same repository, other project: refused");
    assert_eq!(gh.read_journal()[P]["repository_id"], 77); assert_eq!(gh.read_journal().as_object().unwrap().len(), 1);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn the_marker_must_name_the_project_and_a_known_schema_before_anything_is_linked_or_read() {
    let (mut gh, fake, dir) = second_computer();
    assert!(gh.handle("github_adopt", &json!({"project": Q, "repository_id": 77})).unwrap_err().contains("different project"), "the marker names another project");
    fake.files.borrow_mut().insert(format!("thesis/{MARKER}"), marker(P, 2)); // a newer schema of the marker file (the fake serves it by name)
    assert!(gh.handle("github_adopt", &json!({"project": P, "repository_id": 77})).unwrap_err().contains("does not know"));
    assert_eq!(gh.read_journal(), json!({}));
    // a newer schema inside the repository's own tree is refused by the reader, with nothing opened
    let newer = json!({"format": "latex-local-project", "version": 2, "project": P}).to_string().into_bytes();
    { let mut g = fake.git.borrow_mut(); let id = blob_id(&newer); g.blobs.insert(id.clone(), newer); let head = g.head.clone(); let tree = g.commits[&head].0.clone();
      let rows: Vec<(String, String)> = g.trees[&tree].iter().map(|(p, s)| (p.clone(), if p == MARKER { id.clone() } else { s.clone() })).collect(); g.trees.insert("4".repeat(40), rows); g.commits.insert("d".repeat(40), ("4".repeat(40), vec![head])); g.head = "d".repeat(40); }
    assert!(gh.handle("github_pull", &json!({"repository_id": 77})).unwrap_err().contains("does not know")); assert!(gh.pulled.is_none());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn revoked_or_changed_access_refuses_before_anything_is_read_or_linked() {
    let (mut gh, fake, dir) = second_computer();
    gh.handle("github_adopt", &json!({"project": P, "repository_id": 77})).unwrap();
    let kind = |gh: &Github| gh.failure();
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["permissions"] = json!({"pull": false, "push": false});
    assert!(gh.handle("github_pull", &json!({"project": P})).unwrap_err().contains("no longer read")); assert_eq!(kind(&gh), Some(("permission", None)));
    assert!(gh.handle("github_pull", &json!({"repository_id": 77})).is_err());
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["permissions"] = json!({"pull": true, "push": false}); // read-only: opening works, saving does not
    assert!(gh.handle("github_pull", &json!({"project": P})).is_ok()); assert!(gh.handle("github_check", &json!({"project": P})).unwrap_err().contains("write access"));
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["private"] = json!(false);
    assert!(gh.handle("github_pull", &json!({"repository_id": 77})).unwrap_err().contains("no longer private"));
    fake.repos.borrow_mut().remove("thesis"); // removed from this account's view
    assert!(gh.handle("github_pull", &json!({"repository_id": 77})).unwrap_err().contains("cannot find or open")); assert_eq!(kind(&gh), Some(("permission", None)));
    assert!(gh.handle("github_adopt", &json!({"project": Q, "repository_id": 77})).is_err());
    assert!(gh.handle("github_pull", &json!({})).is_err() && gh.handle("github_adopt", &json!({"project": "../x", "repository_id": 77})).is_err());
    assert_eq!(gh.read_journal()[P]["repository_id"], 77, "the link stays: access can come back");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn without_the_opened_version_a_link_does_not_allow_overwriting_what_is_on_github() {
    let (mut gh, _fake, dir) = second_computer();
    gh.handle("github_adopt", &json!({"project": P, "repository_id": 77})).unwrap(); // linked, but no verified common version
    assert!(gh.read_journal()[P]["head"].is_null());
    assert!(push(&mut gh, &BASE, 2).unwrap_err().contains("changed on GitHub"), "the first save stays blocked until the projects are reconciled");
    assert_eq!(gh.failure(), Some(("conflict", None)));
    let stale = json!({"project": Q, "repository_id": 77, "commit": "a".repeat(40), "digest": "0".repeat(64)});
    assert!(gh.handle("github_adopt", &stale).is_err()); // not the marker's project
    let (mut gh2, _f2, dir2) = second_computer();
    assert!(gh2.handle("github_adopt", &json!({"project": P, "repository_id": 77, "commit": "a".repeat(40), "digest": "0".repeat(64)})).unwrap_err().contains("changed while"));
    assert_eq!(gh2.read_journal(), json!({}), "a head that is not the current one links nothing");
    let _ = (fs::remove_dir_all(dir), fs::remove_dir_all(dir2));
}
