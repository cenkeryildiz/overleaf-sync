// SPDX-License-Identifier: AGPL-3.0-only
// GH-08 against the fake GitHub in the parent test module: disconnect, deletion on GitHub, transfer of ownership, and the save generation.
use super::*;
use super::sync_tests::{bound, stage_with};
fn stage(gh: &mut Github, project: &str, files: &[(&str, &[u8])], n: u32) -> Result<(), String> { stage_with(gh, project, files, n, json!({})) }

/// DELETE of a repository and POST of a transfer, with the faults the tests inject (keys are "DELETE repo" and "POST transfer"):
/// `force` answers with a status and does nothing; `lose` does it and loses the answer; `drop` does nothing and loses the answer.
#[derive(Default)] pub(super) struct Removal { force: Vec<(String, (u16, Value))>, lose: Vec<String>, drop: Vec<String>, transfers: Vec<Value> }
impl Fake {
    pub(super) fn removal(&self, method: &str, rest: &str, body: &Value) -> Result<(u16, Value), String> {
        let mut r = self.removal.borrow_mut();
        let key = format!("{method} {}", if rest.ends_with("/transfer") { "transfer" } else { "repo" });
        if let Some(i) = r.drop.iter().position(|k| *k == key) { r.drop.remove(i); return Err("GitHub is unreachable from this network".into()); }
        if let Some(i) = r.force.iter().position(|(k, _)| *k == key) { return Ok(r.force.remove(i).1); }
        let lost = r.lose.iter().position(|k| *k == key).map(|i| r.lose.remove(i)).is_some();
        let name = rest.trim_start_matches("/repos/").trim_end_matches("/transfer");
        let found = self.repos.borrow().iter().find(|(k, repo)| full_name(k, repo) == name).map(|(k, _)| k.clone());
        let answer = match (key.as_str(), found) {
            ("DELETE repo", Some(k)) => { self.repos.borrow_mut().remove(&k); (204, Value::Null) },
            ("POST transfer", Some(_)) => { r.transfers.push(body.clone()); (202, json!({})) },
            _ => (404, json!({})),
        };
        if lost { Err("GitHub is unreachable from this network".into()) } else { Ok(answer) }
    }
}

fn entry(gh: &Github) -> Value { gh.read_journal()[P].clone() }
/// Requests other than reads since `from`.
fn sent(fake: &Fake, from: usize) -> Vec<String> { fake.log.borrow()[from..].iter().filter(|l| !l.starts_with("GET")).cloned().collect() }
fn delete(gh: &mut Github, typed: &str) -> Result<Value, String> { gh.handle("github_delete", &json!({"project": P, "confirm": typed})) }
fn transfer(gh: &mut Github, to: &str) -> Result<Value, String> { gh.handle("github_transfer", &json!({"project": P, "new_owner": to})) }
fn deletes(fake: &Fake) -> usize { fake.log.borrow().iter().filter(|l| l.starts_with("DELETE") && !l.contains("/git/")).count() }
/// Signed in as ada, who is only a collaborator on grace's repository (the fake's signed-in account is always ada).
fn coowner() -> (Github, Rc<Fake>, PathBuf) {
    let (gh, fake, dir) = bound();
    gh.write_journal(&json!({P: {"name": "paper", "owner": "grace", "state": "bound", "repository_id": 2, "full_name": "grace/paper"}})).unwrap();
    fake.repos.borrow_mut().insert("grace/paper".into(), json!({"id": 2, "private": true, "default_branch": "main", "permissions": {"push": true, "pull": true, "admin": false}}));
    (gh, fake, dir)
}

#[test] fn the_owner_deletes_with_the_exact_name_and_the_link_ends_with_a_new_save_generation() {
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().collaborators.push(("grace".into(), false, true));
    let r = delete(&mut gh, "thesis").unwrap(); assert_eq!((r["deleted"].as_bool(), r["repository"].as_str()), (Some(true), Some("ada/thesis")));
    assert!(fake.repos.borrow().is_empty() && deletes(&fake) == 1);
    assert_eq!(entry(&gh), json!({"generation": 2}), "no binding, no name: only the number survives");
    assert!(gh.handle("github_status", &json!({})).unwrap()["projects"].as_array().unwrap().is_empty(), "a disconnected project is not listed");
    assert_eq!(gh.handle("github_removal", &json!({"project": P})).unwrap()["linked"], false);
    assert!(gh.handle("github_check", &json!({"project": P})).is_err() && gh.handle("github_people", &json!({"project": P})).is_err(), "nothing works on a deleted link");
    assert_eq!(deletes(&fake), 1, "and nothing was asked of GitHub again");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_wrong_name_or_a_co_owner_sends_nothing_and_the_name_must_be_the_one_github_reports_now() {
    let (mut gh, fake, dir) = bound(); let before = fake.log.borrow().len();
    for typed in ["", "Thesis", "ada/thesis", " thesis", "thesis ", "thes", "thesis\n"] {
        let error = delete(&mut gh, typed).unwrap_err(); assert!(error.contains("does not match") && error.contains("Nothing was deleted"), "{typed:?}: {error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    }
    assert!(gh.handle("github_delete", &json!({"project": P})).is_err() && gh.handle("github_delete", &json!({"project": "../x", "confirm": "x"})).is_err());
    assert_eq!((sent(&fake, before), entry(&gh)["state"].clone(), generation_of(&gh)), (Vec::<String>::new(), json!("bound"), 0), "no request, the link and generation are as they were");
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["full_name"] = json!("ada/thesis-2"); // GitHub renamed it meanwhile
    assert!(delete(&mut gh, "thesis").unwrap_err().contains("(thesis-2)"));
    assert_eq!(delete(&mut gh, "thesis-2").unwrap()["repository"], "ada/thesis-2");
    let _ = fs::remove_dir_all(dir);
    let (mut gh, fake, dir) = coowner(); let before = fake.log.borrow().len();
    let error = delete(&mut gh, "paper").unwrap_err(); assert!(error.contains("Only grace, who owns the repository, can delete it"), "{error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!(sent(&fake, before), Vec::<String>::new()); assert_eq!(entry(&gh)["state"], "bound");
    let _ = fs::remove_dir_all(dir);
}
fn generation_of(gh: &Github) -> u64 { remove::generation(&entry(gh)) }
#[test] fn a_404_is_not_proof_of_deletion_and_a_lost_answer_converges_only_through_what_github_shows() {
    // lost access before anything is sent: refused, binding untouched, no DELETE
    let (mut gh, fake, dir) = bound(); fake.repos.borrow_mut().remove("thesis");
    let error = delete(&mut gh, "thesis").unwrap_err(); assert!(error.contains("Nothing local was changed"), "{error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!((entry(&gh)["state"].clone(), entry(&gh)["repository_id"].clone(), deletes(&fake)), (json!("bound"), json!(77), 0));
    let _ = fs::remove_dir_all(dir);
    // GitHub answers 404 to the DELETE itself: "deleting" stays, nothing is declared done
    let (mut gh, fake, dir) = bound(); fake.removal.borrow_mut().force.push(("DELETE repo".into(), (404, json!({}))));
    let error = delete(&mut gh, "thesis").unwrap_err(); assert!(error.contains("could not confirm"), "{error}");
    assert_eq!((entry(&gh)["state"].clone(), entry(&gh)["repository_id"].clone(), generation_of(&gh)), (json!("deleting"), json!(77), 1));
    assert_eq!(gh.handle("github_status", &json!({})).unwrap()["projects"][0]["state"], "deleting", "visible as unfinished");
    assert_eq!(delete(&mut gh, "thesis").unwrap()["deleted"], true, "a retry finishes it once GitHub answers");
    assert_eq!(entry(&gh), json!({"generation": 3}));
    let _ = fs::remove_dir_all(dir);
    // the request never arrived: retry sends it and converges
    let (mut gh, fake, dir) = bound(); fake.removal.borrow_mut().drop.push("DELETE repo".into());
    assert!(delete(&mut gh, "thesis").is_err()); assert_eq!(gh.failure(), Some(("transient", None))); assert_eq!(entry(&gh)["state"], "deleting"); assert_eq!(fake.repos.borrow().len(), 1);
    assert_eq!(delete(&mut gh, "thesis").unwrap()["deleted"], true); assert!(fake.repos.borrow().is_empty());
    let _ = fs::remove_dir_all(dir);
    // the request landed but the answer was lost: the repository is gone, GitHub now says 404, and that alone does not end the link
    let (mut gh, fake, dir) = bound(); fake.removal.borrow_mut().lose.push("DELETE repo".into());
    assert!(delete(&mut gh, "thesis").is_err()); assert!(fake.repos.borrow().is_empty() && entry(&gh)["state"] == "deleting");
    let before = fake.log.borrow().len(); let error = delete(&mut gh, "thesis").unwrap_err();
    assert!(error.contains("Nothing local was changed"), "{error}"); assert_eq!((entry(&gh)["state"].clone(), sent(&fake, before)), (json!("deleting"), Vec::<String>::new()));
    let state = gh.handle("github_removal", &json!({"project": P})).unwrap(); assert_eq!((state["linked"].clone(), state["reachable"].clone(), state["state"].clone()), (json!(true), json!(false), json!("deleting")));
    assert_eq!(gh.handle("github_unlink", &json!({"project": P})).unwrap()["unlinked"], true, "only the person's explicit disconnect ends it");
    assert_eq!(entry(&gh), json!({"generation": 2}));
    let _ = fs::remove_dir_all(dir);
    // a refusal (no admin right, the app may not delete): the repository is as it was and saving may resume
    let (mut gh, fake, dir) = bound(); fake.removal.borrow_mut().force.push(("DELETE repo".into(), (403, json!({"message": "Must have admin rights to Repository."}))));
    let error = delete(&mut gh, "thesis").unwrap_err(); assert!(error.contains("did not allow deleting ada/thesis: Must have admin rights"), "{error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!((entry(&gh)["state"].clone(), entry(&gh)["repository_id"].clone(), generation_of(&gh)), (json!("bound"), json!(77), 1));
    assert_eq!(fake.repos.borrow().len(), 1);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_save_staged_before_a_disconnect_or_deletion_can_never_publish() {
    // this helper: unlinking drops what was staged
    let (mut gh, fake, dir) = bound(); stage(&mut gh, P, &[("main.tex", b"one")], 1).unwrap();
    assert_eq!(gh.handle("github_unlink", &json!({"project": P})).unwrap()["unlinked"], true);
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("No staged snapshot"));
    // another helper process disconnects (the journal changes under a save that is already staged): the generation refuses it before any write
    let (mut gh, fake2, dir2) = bound(); stage(&mut gh, P, &[("main.tex", b"one")], 1).unwrap(); let before = fake2.log.borrow().len();
    let mut journal = gh.read_journal(); journal[P] = json!({"generation": 1}); gh.write_journal(&journal).unwrap();
    assert!(gh.handle("github_push_commit", &json!({})).is_err());
    assert_eq!(sent(&fake2, before), Vec::<String>::new(), "no blob, tree, commit or ref was sent"); assert_eq!(entry(&gh), json!({"generation": 1}), "and the journal was not written back");
    // disconnected and linked again under the same project: a save from before still refuses; a new one works
    let mut journal = gh.read_journal(); journal[P] = json!({"name": "thesis", "owner": "ada", "state": "bound", "repository_id": 77, "full_name": "ada/thesis", "generation": 1}); gh.write_journal(&journal).unwrap();
    stage(&mut gh, P, &[("main.tex", b"one")], 1).unwrap(); // staged under generation 1
    let mut journal = gh.read_journal(); journal[P]["generation"] = json!(2); gh.write_journal(&journal).unwrap();
    assert!(gh.handle("github_push_commit", &json!({})).unwrap_err().contains("disconnected from GitHub or deleted"));
    assert_eq!(gh.failure(), Some(("permission", None)));
    stage(&mut gh, P, &[("main.tex", b"one")], 1).unwrap(); assert_eq!(gh.handle("github_push_commit", &json!({})).unwrap()["pushed"], true);
    // the same for a deletion; GitHub is not asked for anything after it
    let (mut gh3, fake3, dir3) = bound(); stage(&mut gh3, P, &[("main.tex", b"one")], 1).unwrap();
    delete(&mut gh3, "thesis").unwrap(); let before = fake3.log.borrow().len();
    assert!(gh3.handle("github_push_commit", &json!({})).is_err() && gh3.handle("github_push_begin", &json!({"project": P, "files": []})).is_err());
    assert_eq!(fake3.log.borrow().len(), before, "a deleted repository is never written to, recreated or even asked");
    assert!(fake3.repos.borrow().is_empty() && fake.repos.borrow().len() == 1);
    for d in [dir, dir2, dir3] { let _ = fs::remove_dir_all(d); }
}
#[test] fn provisioning_again_is_an_explicit_act_and_continues_the_generation() {
    let (mut gh, fake, dir) = bound(); delete(&mut gh, "thesis").unwrap(); let creates = || fake.log.borrow().iter().filter(|l| l.ends_with("/user/repos")).count();
    assert_eq!(creates(), 0, "deleting recreates nothing");
    let bound_again = gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap();
    assert_eq!((bound_again["state"].as_str(), creates(), bound_again["generation"].as_u64()), (Some("bound"), 1, Some(2)));
    // a deletion that is still unfinished blocks it
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["default_branch"] = json!("main");
    fake.removal.borrow_mut().force.push(("DELETE repo".into(), (404, json!({})))); assert!(delete(&mut gh, "thesis").is_err());
    let error = gh.handle("github_provision", &json!({"project": P, "name": "thesis"})).unwrap_err(); assert!(error.contains("being deleted"), "{error}"); assert_eq!(creates(), 1);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn unlinking_makes_no_request_keeps_unrelated_projects_and_is_safe_to_repeat() {
    let (mut gh, fake, dir) = bound(); let other = "11111111-1111-4111-8111-111111111111";
    let mut journal = gh.read_journal(); journal[other] = json!({"name": "notes", "owner": "ada", "state": "bound", "repository_id": 5, "full_name": "ada/notes"}); gh.write_journal(&journal).unwrap();
    let before = fake.log.borrow().len();
    assert_eq!(gh.handle("github_unlink", &json!({"project": P})).unwrap()["unlinked"], true);
    assert_eq!(gh.handle("github_unlink", &json!({"project": P})).unwrap()["unlinked"], false, "already disconnected");
    assert_eq!(gh.handle("github_unlink", &json!({"project": "22222222-2222-4222-8222-222222222222"})).unwrap()["unlinked"], false);
    assert!(gh.handle("github_unlink", &json!({"project": "../x"})).is_err());
    assert_eq!(fake.log.borrow().len(), before, "no network at all");
    assert_eq!((entry(&gh), gh.read_journal()[other]["state"].clone(), gh.read_journal().as_object().unwrap().len()), (json!({"generation": 1}), json!("bound"), 2), "another project's link is untouched, and no entry appears for an unknown one");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn ownership_moves_only_when_github_shows_the_new_owner_and_stays_incomplete_until_then() {
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().collaborators.push(("grace".into(), false, true));
    let r = transfer(&mut gh, "grace").unwrap(); assert_eq!((r["pending"].as_bool(), r["to"].as_str()), (Some(true), Some("grace")));
    assert_eq!(fake.removal.borrow().transfers, [json!({"new_owner": "grace"})]);
    assert_eq!((entry(&gh)["transfer"]["to"].clone(), entry(&gh)["transfer"]["state"].clone()), (json!("grace"), json!("pending")));
    let s = gh.handle("github_removal", &json!({"project": P})).unwrap();
    assert_eq!((s["owner"].clone(), s["transfer"]["state"].clone(), s["reachable"].clone()), (json!("ada"), json!("pending"), json!(true)), "GitHub still shows ada: waiting for grace");
    assert!(entry(&gh)["transfer"].is_object());
    // grace accepts on GitHub: the repository, found by its id, is now grace's
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["full_name"] = json!("grace/thesis");
    let s = gh.handle("github_removal", &json!({"project": P})).unwrap();
    assert_eq!((s["owner"].clone(), s["name"].clone(), s["transfer"].clone()), (json!("grace"), json!("thesis"), json!({"state": "done", "to": "grace"})));
    assert!(entry(&gh)["transfer"].is_null() && entry(&gh)["full_name"] == "grace/thesis" && entry(&gh)["repository_id"] == 77, "still the same repository id, followed to its new name");
    assert!(gh.handle("github_removal", &json!({"project": P})).unwrap()["transfer"].is_null(), "reported once");
    assert!(delete(&mut gh, "thesis").unwrap_err().contains("Only grace"), "ada is no longer the owner");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_transfer_needs_the_owner_a_current_collaborator_and_a_valid_name_before_anything_is_sent() {
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().collaborators.extend([("grace".into(), false, true), ("readonly".into(), false, false)]);
    let before = fake.log.borrow().len();
    for who in ["linus", "readonly", "ada", "Ada"] { assert!(transfer(&mut gh, who).is_err(), "{who}"); }
    for bad in ["", "a b", "../x", &"x".repeat(40)] { assert!(transfer(&mut gh, bad).is_err(), "{bad}"); }
    assert!(gh.handle("github_transfer", &json!({"project": P})).is_err());
    assert_eq!((sent(&fake, before), entry(&gh)["transfer"].clone()), (Vec::<String>::new(), Value::Null));
    fake.people.borrow_mut().force.push(("GET collaborators".into(), (404, json!({}))));
    assert!(transfer(&mut gh, "grace").unwrap_err().contains("could not list")); assert!(fake.removal.borrow().transfers.is_empty());
    assert_eq!(transfer(&mut gh, "GRACE").unwrap()["pending"], true, "logins are case-insensitive");
    let _ = fs::remove_dir_all(dir);
    let (mut gh, fake, dir) = coowner(); fake.people.borrow_mut().collaborators.push(("ada".into(), false, true)); let before = fake.log.borrow().len();
    let error = transfer(&mut gh, "ada").unwrap_err(); assert!(error.contains("Only grace, who owns the repository, can transfer it"), "{error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!((sent(&fake, before), entry(&gh)["transfer"].clone()), (Vec::<String>::new(), Value::Null));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn an_interrupted_transfer_is_journaled_first_and_a_retry_converges_or_reports_what_github_said() {
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().collaborators.push(("grace".into(), false, true)); fake.people.borrow_mut().collaborators.push(("linus".into(), false, true));
    fake.removal.borrow_mut().lose.push("POST transfer".into()); // GitHub started the transfer, the answer was lost
    assert!(transfer(&mut gh, "grace").is_err()); assert_eq!(gh.failure(), Some(("transient", None)));
    assert_eq!((entry(&gh)["transfer"]["to"].clone(), entry(&gh)["transfer"]["state"].clone()), (json!("grace"), json!("sending")));
    assert_eq!(fake.removal.borrow().transfers.len(), 1);
    assert!(transfer(&mut gh, "linus").unwrap_err().contains("transfer to grace is not finished"), "one transfer at a time");
    fake.removal.borrow_mut().force.push(("POST transfer".into(), (422, json!({"message": "Repository transfer already in progress"}))));
    let r = transfer(&mut gh, "grace").unwrap(); assert_eq!((r["pending"].clone(), entry(&gh)["transfer"]["state"].clone()), (json!(true), json!("pending")), "an earlier request is waiting for the answer");
    // a refusal with nothing sent before leaves no record; a 404 stays incomplete
    let _ = fs::remove_dir_all(dir);
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().collaborators.push(("grace".into(), false, true));
    fake.removal.borrow_mut().force.push(("POST transfer".into(), (422, json!({"message": "Validation Failed: grace already has a repository named thesis"}))));
    let error = transfer(&mut gh, "grace").unwrap_err(); assert!(error.contains("did not accept the transfer (422)") && error.contains("already has a repository"), "{error}"); assert!(entry(&gh)["transfer"].is_null());
    fake.removal.borrow_mut().force.push(("POST transfer".into(), (403, json!({"message": "Must have admin rights"})))); assert!(transfer(&mut gh, "grace").is_err()); assert_eq!(gh.failure(), Some(("permission", None))); assert!(entry(&gh)["transfer"].is_null());
    fake.removal.borrow_mut().force.push(("POST transfer".into(), (404, json!({})))); assert!(transfer(&mut gh, "grace").unwrap_err().contains("may or may not have started"));
    assert_eq!(entry(&gh)["transfer"]["state"], "sending");
    assert_eq!(transfer(&mut gh, "grace").unwrap()["pending"], true, "repeating sends it again");
    // the new owner accepted meanwhile (the retry's answer was never seen): the retry reports done without a new request
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["full_name"] = json!("grace/thesis"); let before = fake.log.borrow().len();
    assert_eq!(transfer(&mut gh, "grace").unwrap(), json!({"done": true, "owner": "grace"})); assert_eq!(sent(&fake, before), Vec::<String>::new()); assert!(entry(&gh)["transfer"].is_null());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn removal_state_reports_an_unreachable_github_without_failing_and_never_the_token() {
    let (mut gh, fake, dir) = bound();
    let s = gh.handle("github_removal", &json!({"project": P})).unwrap();
    assert_eq!((s["linked"].clone(), s["reachable"].clone(), s["owner"].clone(), s["name"].clone(), s["me"].clone()), (json!(true), json!(true), json!("ada"), json!("thesis"), json!("ada")));
    fake.repos.borrow_mut().remove("thesis");
    let s = gh.handle("github_removal", &json!({"project": P})).unwrap();
    assert_eq!((s["linked"].clone(), s["reachable"].clone(), s["owner"].clone(), s["repository"].clone()), (json!(true), json!(false), Value::Null, json!("ada/thesis")));
    assert!(s["note"].as_str().unwrap().contains("Nothing local was changed"));
    assert_eq!(gh.handle("github_removal", &json!({"project": "11111111-1111-4111-8111-111111111111"})).unwrap()["linked"], false);
    assert!(gh.handle("github_removal", &json!({"project": "../x"})).is_err());
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "full_name": "ada/thesis"}));
    fake.people.borrow_mut().collaborators.push(("grace".into(), false, true)); fake.removal.borrow_mut().lose.push("DELETE repo".into());
    let mut seen = String::new();
    for r in [transfer(&mut gh, "grace"), delete(&mut gh, "nope"), delete(&mut gh, "thesis"), gh.handle("github_removal", &json!({"project": P})), gh.handle("github_unlink", &json!({"project": P})), gh.handle("github_status", &json!({}))] { seen += &match r { Ok(v) => v.to_string(), Err(e) => e }; }
    seen += &fs::read_to_string(&gh.journal).unwrap(); seen += &fake.log.borrow().join("\n");
    let tokens = fake.tokens.borrow().clone(); assert!(!tokens.is_empty());
    for t in tokens.iter().map(String::as_str).chain(["R1"]) { assert!(!seen.contains(t), "{t}"); }
    let _ = fs::remove_dir_all(dir);
}
