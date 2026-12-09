// SPDX-License-Identifier: AGPL-3.0-only
// GH-06 against the fake Git Data API: a version that meets a newer head is kept on its own branch, found again, read back and resolved.
use super::*;
use super::sync_tests::{bound, push, stage_with, calls_of, BASE};

const EDITED: [(&str, &[u8]); 2] = [("main.tex", b"changed here\n"), BASE[1]];
fn branches(fake: &Fake) -> Vec<(String, String)> { fake.git.borrow().refs.iter().map(|(n, c)| (n.clone(), c.clone())).collect() }
fn conflicts(gh: &mut Github) -> Vec<Value> { gh.handle("github_conflicts", &json!({"project": P})).unwrap()["conflicts"].as_array().unwrap().clone() }

#[test] fn a_version_that_meets_a_newer_head_is_kept_on_its_own_branch_once_and_main_is_never_forced() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap(); let base = fake.git.borrow().head.clone();
    *fake.race.borrow_mut() = true; // another account pushes between our read and our update
    let error = push(&mut gh, &EDITED, 2).unwrap_err();
    assert!(error.contains("kept on GitHub as an unresolved conflict"), "{error}"); assert_eq!(gh.failure(), Some(("conflict", None)));
    assert_eq!(fake.git.borrow().head, "f".repeat(40), "their version stays the head");
    let kept = branches(&fake); assert_eq!(kept.len(), 1); assert!(kept[0].0.starts_with("latex-local-conflict/"));
    { let g = fake.git.borrow(); let (tree, parents) = &g.commits[&kept[0].1];
      assert_eq!(parents, &vec![base.clone()], "the conflict commit hangs on the version both sides had in common");
      let rows: Vec<&str> = g.trees[tree].iter().map(|(p, _)| p.as_str()).collect(); assert_eq!(rows, [".latex-local/project.json", ".latex-local/snapshot.json", "figs/a.png", "main.tex"], "a complete snapshot"); }
    let list = conflicts(&mut gh); assert_eq!(list.len(), 1);
    assert_eq!((list[0]["valid"].clone(), list[0]["base"].clone(), list[0]["head"].clone(), list[0]["by"].clone(), list[0]["digest"].clone()), (json!(true), json!(base), json!("f".repeat(40)), json!("ada"), json!(format!("{:016x}{:048x}", 2, 2))));
    assert_eq!(gh.read_journal()[P]["head"], json!(base), "this computer still knows only the common version");
    // saving again (the queue retries) finds the same branch: no second commit, no second branch
    let commits = calls_of(&fake, "POST commits");
    assert!(push(&mut gh, &EDITED, 2).unwrap_err().contains("unresolved conflict")); assert_eq!((calls_of(&fake, "POST commits"), branches(&fake)), (commits, kept));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_crash_before_or_after_publishing_the_conflict_is_recovered_on_the_next_save() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    *fake.race.borrow_mut() = true; fake.force.borrow_mut().push(("POST commits".into(), (500, json!({})))); // before: the conflict commit fails
    // the race fires on the main ref update, which never happens here: the first commit already fails, so this save is an ordinary transient failure
    assert!(push(&mut gh, &EDITED, 2).is_err()); assert!(branches(&fake).is_empty());
    *fake.race.borrow_mut() = true; push(&mut gh, &[("main.tex", b"x\n"), BASE[1]], 3).unwrap_err(); // now the head moves under a save
    let first = branches(&fake); assert_eq!(first.len(), 1);
    // after: the branch was made but the answer was lost; the next save reads it back instead of making another
    fake.lose.borrow_mut().push("POST refs".into());
    let error = push(&mut gh, &EDITED, 2).unwrap_err(); assert!(error.contains("kept only here"), "{error}");
    assert_eq!(branches(&fake).len(), 2, "the branch exists on GitHub although its answer was lost");
    let commits = calls_of(&fake, "POST commits");
    assert!(push(&mut gh, &EDITED, 2).unwrap_err().contains("kept on GitHub")); assert_eq!((branches(&fake).len(), calls_of(&fake, "POST commits")), (2, commits));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn another_computer_reads_the_conflict_and_resolves_it_with_a_commit_that_keeps_both_versions_reachable() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap();
    *fake.race.borrow_mut() = true; push(&mut gh, &EDITED, 2).unwrap_err();
    let conflict = conflicts(&mut gh)[0].clone(); let (name, commit) = (conflict["branch"].as_str().unwrap().to_string(), conflict["commit"].as_str().unwrap().to_string());
    // the conflict's own snapshot and the manifest of its base can be read like any version
    let pulled = gh.handle("github_pull", &json!({"project": P, "commit": commit})).unwrap(); assert_eq!(pulled["commit"], json!(commit));
    let main = gh.handle("github_pull_read", &json!({"path": "main.tex", "offset": 0})).unwrap(); assert_eq!(STANDARD.decode(main["data"].as_str().unwrap()).unwrap(), b"changed here\n");
    let manifest = gh.handle("github_pull", &json!({"project": P, "commit": conflict["base"], "manifest_only": true})).unwrap();
    assert_eq!(manifest["files"].as_array().unwrap().len(), 1); assert!(gh.handle("github_pull_read", &json!({"path": "main.tex", "offset": 0})).is_err(), "only the manifest was fetched");
    assert!(gh.handle("github_pull", &json!({"project": P, "commit": "not a commit"})).is_err());
    // a resolution built on an older head, or closing something that is not an open conflict, is refused before anything is uploaded
    let merged: [(&str, &[u8]); 3] = [("main.tex", b"changed here\n"), ("main (from GitHub).tex", b"other\n"), BASE[1]];
    stage_with(&mut gh, P, &merged, 3, json!({"expect": "a".repeat(40), "merge": [commit]})).unwrap();
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("changed on GitHub again")); assert_eq!(gh.failure(), Some(("conflict", None)));
    stage_with(&mut gh, P, &merged, 3, json!({"expect": "f".repeat(40), "merge": ["b".repeat(40)]})).unwrap();
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("already resolved"));
    assert!(stage_with(&mut gh, P, &merged, 3, json!({"merge": [commit]})).is_err(), "closing a conflict needs the head it was built on");
    assert_eq!((fake.git.borrow().head.clone(), branches(&fake).len()), ("f".repeat(40), 1));
    // the real resolution: a fast-forward of main whose second parent is the conflict, then the conflict branch is closed
    stage_with(&mut gh, P, &merged, 3, json!({"expect": "f".repeat(40), "merge": [commit]})).unwrap();
    let r = gh.handle("github_push_commit", &json!({})).unwrap(); assert_eq!((r["resolved"].as_u64(), r["closed"].as_u64()), (Some(1), Some(1)));
    let g = fake.git.borrow(); assert_eq!(g.commits[&g.head].1, vec!["f".repeat(40), commit.clone()], "both versions stay reachable from main"); assert!(g.refs.is_empty()); drop(g);
    assert!(!fake.git.borrow().refs.contains_key(&name)); assert!(conflicts(&mut gh).is_empty());
    assert_eq!(gh.read_journal()[P]["head"], json!(r["commit"])); assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], false);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn conflict_records_are_untrusted_and_a_computer_without_a_common_version_sees_github_as_changed() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap(); let head = fake.git.borrow().head.clone();
    { let mut g = fake.git.borrow_mut(); let tree = g.commits[&head].0.clone();
      for (n, message) in [("1", "LaTeX Local unresolved conflict\n\nnot json"), ("2", "x\n\n{\"format\":\"latex-local-conflict\",\"version\":1,\"digest\":\"short\"}"), ("3", "no record at all")] {
          let id = n.repeat(40); g.commits.insert(id.clone(), (tree.clone(), vec![head.clone()])); g.messages.insert(id.clone(), message.into()); g.refs.insert(format!("latex-local-conflict/{n}"), id);
      }
      g.refs.insert("someone-else/branch".into(), head.clone()); }
    let list = conflicts(&mut gh); assert_eq!(list.len(), 3, "only the conflict prefix is listed");
    assert!(list.iter().all(|c| c["valid"] == false && c["base"].is_null()), "nothing of a malformed record is used");
    // a link without the version it was opened at: whatever is on GitHub counts as a change, so it is brought in or kept as a conflict, never overwritten
    let mut journal = gh.read_journal(); for key in ["head", "digest"] { journal[P].as_object_mut().unwrap().remove(key); } gh.write_journal(&journal).unwrap();
    assert_eq!(gh.handle("github_check", &json!({"project": P})).unwrap()["changed"], true);
    assert!(push(&mut gh, &EDITED, 2).unwrap_err().contains("unresolved conflict"));
    let mine = conflicts(&mut gh).into_iter().find(|c| c["valid"] == true).unwrap();
    assert!(mine["base"].is_null(), "no common version is claimed"); assert_eq!(fake.git.borrow().commits[mine["commit"].as_str().unwrap()].1, vec![head]);
    let _ = fs::remove_dir_all(dir);
}
