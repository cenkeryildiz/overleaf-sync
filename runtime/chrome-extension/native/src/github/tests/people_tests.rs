// SPDX-License-Identifier: AGPL-3.0-only
// GH-05 against the fake GitHub in the parent test module: co-owners as write collaborators, journaled removal, invitations to this account.
use super::*;
use super::sync_tests::bound;

/// The collaborator and invitation endpoints of the fake, with the faults the tests inject (keys are "METHOD collaborators|invitations|offers").
#[derive(Default)] pub(super) struct People {
    pub(super) collaborators: Vec<(String, bool, bool)>, invitations: Vec<(u64, String)>, offers: Vec<Value>, missing: Vec<String>,
    pub(super) force: Vec<(String, (u16, Value))>, lose: Vec<String>, serial: u64, put_bodies: Vec<Value>, accepted: Vec<u64>,
}
impl Fake {
    pub(super) fn people(&self, method: &str, rest: &str, body: &Value) -> Result<(u16, Value), String> {
        let mut p = self.people.borrow_mut();
        let (kind, tail) = if let Some(t) = rest.strip_prefix("/user/repository_invitations") { ("offers", t) }
            else if let Some((_, t)) = rest.split_once("/collaborators") { ("collaborators", t) } else { ("invitations", rest.split_once("/invitations").unwrap().1) };
        let tail = tail.split('?').next().unwrap().trim_start_matches('/').to_string();
        let key = format!("{method} {kind}");
        if let Some(i) = p.force.iter().position(|(k, _)| *k == key) { return Ok(p.force.remove(i).1); } // an injected answer; nothing happens
        let lost = p.lose.iter().position(|k| *k == key).map(|i| p.lose.remove(i)).is_some(); // the call happens, the answer is lost
        let answer = match (method, kind) {
            ("GET", "collaborators") => (200, json!(p.collaborators.iter().map(|(l, a, w)| json!({"login": l, "permissions": {"admin": a, "push": w, "pull": true}})).collect::<Vec<_>>())),
            ("PUT", "collaborators") => {
                p.put_bodies.push(body.clone());
                if p.missing.contains(&tail) { (404, json!({})) }
                else if p.collaborators.iter().any(|c| c.0 == tail) { (204, Value::Null) }
                else if let Some((id, _)) = p.invitations.iter().find(|i| i.1 == tail) { (201, json!({"id": id})) } // the same invitation again
                else { p.serial += 1; let id = 1000 + p.serial; p.invitations.push((id, tail)); (201, json!({"id": id})) }
            },
            ("DELETE", "collaborators") => match p.collaborators.iter().position(|c| c.0 == tail) { Some(i) => { p.collaborators.remove(i); (204, Value::Null) }, None => (404, json!({})) },
            ("GET", "invitations") => (200, json!(p.invitations.iter().map(|(id, l)| json!({"id": id, "invitee": {"login": l}})).collect::<Vec<_>>())),
            ("DELETE", "invitations") => match p.invitations.iter().position(|i| i.0.to_string() == tail) { Some(i) => { p.invitations.remove(i); (204, Value::Null) }, None => (404, json!({})) },
            ("GET", "offers") => (200, json!(p.offers)),
            ("PATCH", "offers") => { let id: u64 = tail.parse().unwrap_or(0); if p.offers.iter().any(|o| o["id"] == id) { p.accepted.push(id); (204, Value::Null) } else { (404, json!({})) } },
            _ => (404, json!({})),
        };
        if lost { Err("GitHub is unreachable from this network".into()) } else { Ok(answer) }
    }
}

fn invite(gh: &mut Github, login: &str, member: Option<&str>) -> Result<Value, String> {
    let mut v = json!({"project": P, "login": login}); if let Some(m) = member { v["member"] = json!(m); }
    gh.handle("github_invite", &v)
}
fn remove(gh: &mut Github, login: &str, member: Option<&str>) -> Result<Value, String> {
    let mut v = json!({"project": P, "login": login}); if let Some(m) = member { v["member"] = json!(m); }
    gh.handle("github_remove", &v)
}
fn access(gh: &Github) -> Value { gh.read_journal()[P]["access"].clone() }
/// Requests other than reads since `from`.
fn writes(fake: &Fake, from: usize) -> Vec<String> { fake.log.borrow()[from..].iter().filter(|l| !l.starts_with("GET")).cloned().collect() }
/// Signed in as ada, who is only a collaborator on grace's repository (the fake's signed-in account is always ada).
fn coowner() -> (Github, Rc<Fake>, PathBuf) {
    let (gh, fake, dir) = bound();
    gh.write_journal(&json!({P: {"name": "paper", "owner": "grace", "state": "bound", "repository_id": 2, "full_name": "grace/paper"}})).unwrap();
    fake.repos.borrow_mut().insert("grace/paper".into(), json!({"id": 2, "private": true, "default_branch": "main", "permissions": {"push": true, "pull": true}}));
    (gh, fake, dir)
}

#[test] fn the_owner_adds_a_co_owner_as_a_write_collaborator_whether_it_is_invited_or_already_there() {
    let (mut gh, fake, dir) = bound();
    fake.people.borrow_mut().collaborators.push(("linus".into(), false, true));
    let e = invite(&mut gh, "grace", Some("peer_1-A")).unwrap();
    assert_eq!((e["state"].as_str(), e["member"].as_str(), e["invitation"].as_u64()), (Some("invited"), Some("peer_1-A"), Some(1001)));
    assert_eq!(fake.people.borrow().put_bodies, [json!({"permission": "push"})]);
    let e = invite(&mut gh, "linus", None).unwrap(); assert_eq!((e["state"].as_str(), e["member"].is_null(), e["invitation"].is_null()), (Some("collaborator"), true, true));
    assert_eq!(access(&gh)["grace"], json!({"state": "invited", "member": "peer_1-A", "invitation": 1001, "at": access(&gh)["grace"]["at"]}));
    assert_eq!(access(&gh).as_object().unwrap().len(), 2);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn duplicates_yourself_the_owner_bad_names_and_a_full_journal_are_refused_before_any_request() {
    let (mut gh, fake, dir) = bound(); invite(&mut gh, "grace", None).unwrap();
    let before = fake.log.borrow().len();
    for login in ["grace", "GRACE", "ada", "Ada", "", "a b", "x/y", "../x", &"x".repeat(40)] { assert!(invite(&mut gh, login, None).is_err(), "{login}"); }
    for member in [json!(""), json!("a b"), json!("x".repeat(101)), json!(5)] { assert!(gh.handle("github_invite", &json!({"project": P, "login": "linus", "member": member})).is_err()); }
    assert!(gh.handle("github_invite", &json!({"project": "../../etc", "login": "linus"})).is_err());
    let mut journal = gh.read_journal(); for i in 0..19 { journal[P]["access"][format!("user{i}")] = json!({"state": "collaborator"}); } gh.write_journal(&journal).unwrap();
    assert!(invite(&mut gh, "linus", None).unwrap_err().contains("At most 20"));
    assert!(remove(&mut gh, "ada", None).is_err() && remove(&mut gh, "a b", None).is_err());
    assert_eq!(fake.log.borrow().len(), before, "nothing was sent");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_co_owner_cannot_add_or_remove_anyone_and_no_write_request_is_sent() {
    let (mut gh, fake, dir) = coowner(); let before = fake.log.borrow().len();
    let error = invite(&mut gh, "linus", None).unwrap_err();
    assert!(error.contains("Only grace, who owns the repository, can add co-owners"), "{error}"); assert_eq!(gh.failure(), Some(("permission", None)));
    assert!(remove(&mut gh, "linus", None).unwrap_err().contains("can remove co-owners")); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!(writes(&fake, before), Vec::<String>::new()); assert!(access(&gh).is_null(), "no journal entry either");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn lost_access_a_deleted_repository_or_one_made_public_refuses_before_anything_changes() {
    let (mut gh, fake, dir) = bound(); let before = fake.log.borrow().len();
    fake.repos.borrow_mut().get_mut("thesis").unwrap()["private"] = json!(false);
    assert!(invite(&mut gh, "grace", None).unwrap_err().contains("no longer private")); assert_eq!(gh.failure(), Some(("permission", None)));
    fake.repos.borrow_mut().remove("thesis");
    assert!(invite(&mut gh, "grace", None).is_err() && remove(&mut gh, "grace", None).is_err()); assert_eq!(gh.failure(), Some(("permission", None)));
    assert!(gh.handle("github_people", &json!({"project": P})).is_err());
    assert_eq!(writes(&fake, before), Vec::<String>::new()); assert!(access(&gh).is_null());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn the_entry_is_journaled_before_the_request_and_a_lost_answer_converges_on_retry() {
    let (mut gh, fake, dir) = bound();
    fake.people.borrow_mut().lose.push("PUT collaborators".into()); // GitHub made the invitation, the answer never came back
    assert!(invite(&mut gh, "grace", Some("m1")).is_err()); assert_eq!(gh.failure(), Some(("transient", None)));
    assert_eq!(access(&gh)["grace"]["state"], "inviting"); assert_eq!(access(&gh)["grace"]["member"], "m1");
    assert_eq!(fake.people.borrow().invitations.len(), 1);
    let e = invite(&mut gh, "grace", None).unwrap(); // the retry repeats the PUT; the member key kept
    assert_eq!((e["state"].as_str(), e["member"].as_str(), e["invitation"].as_u64()), (Some("invited"), Some("m1"), Some(1001)));
    assert_eq!(fake.people.borrow().invitations.len(), 1, "one invitation, not two");
    fake.people.borrow_mut().force.push(("PUT collaborators".into(), (500, json!({})))); // an outage keeps the entry as well
    assert!(invite(&mut gh, "linus", None).is_err()); assert_eq!(access(&gh)["linus"]["state"], "inviting");
    // an unknown account leaves no entry
    fake.people.borrow_mut().missing.push("ghost".into());
    assert!(invite(&mut gh, "ghost", None).unwrap_err().contains("GitHub has no account ghost")); assert!(access(&gh)["ghost"].is_null());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_removal_that_fails_stays_journaled_as_failed_and_a_retry_finishes_it() {
    let (mut gh, fake, dir) = bound();
    fake.people.borrow_mut().collaborators.push(("linus".into(), false, true));
    fake.people.borrow_mut().force.push(("DELETE collaborators".into(), (403, json!({"message": "Must have admin rights"}))));
    assert!(remove(&mut gh, "linus", None).is_err()); assert_eq!(gh.failure(), Some(("permission", None)));
    assert_eq!((access(&gh)["linus"]["state"].clone(), access(&gh)["linus"]["github"].clone(), access(&gh)["linus"]["p2p"].clone()), (json!("removing"), json!("failed"), json!("none")));
    assert_eq!(fake.people.borrow().collaborators.len(), 1);
    assert_eq!(remove(&mut gh, "linus", None).unwrap(), json!({"removed": true, "login": "linus"}));
    assert!(access(&gh).as_object().unwrap().is_empty() && fake.people.borrow().collaborators.is_empty());
    // a pending invitation is cancelled; a person who is not a collaborator (404) is fine
    invite(&mut gh, "grace", None).unwrap(); let before = fake.log.borrow().len();
    assert_eq!(remove(&mut gh, "grace", None).unwrap()["removed"], true);
    assert!(fake.people.borrow().invitations.is_empty());
    assert_eq!(writes(&fake, before).iter().map(|l| l.split("/repos/").nth(1).unwrap().to_string()).collect::<Vec<_>>(), ["ada/thesis/invitations/1001", "ada/thesis/collaborators/grace"].map(String::from));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn a_removal_with_a_member_key_waits_for_the_live_room_half_before_the_entry_is_dropped() {
    let (mut gh, fake, dir) = bound(); invite(&mut gh, "grace", Some("peer-9")).unwrap();
    fake.people.borrow_mut().collaborators.push(("grace".into(), false, true));
    let e = remove(&mut gh, "grace", None).unwrap(); // the member key comes from the journal
    assert_eq!((e["state"].as_str(), e["github"].as_str(), e["p2p"].as_str(), e["member"].as_str()), (Some("removing"), Some("done"), Some("pending"), Some("peer-9")));
    assert_eq!(access(&gh)["grace"]["p2p"], "pending");
    let before = fake.log.borrow().len();
    for bad in [json!({"project": P, "login": "grace", "p2p": "pending"}), json!({"project": P, "login": "linus", "p2p": "done"}), json!({"project": P, "login": "a b", "p2p": "done"})] { assert!(gh.handle("github_access_mark", &bad).is_err()); }
    assert_eq!(access(&gh)["grace"]["p2p"], "pending");
    assert_eq!(gh.handle("github_access_mark", &json!({"project": P, "login": "grace", "p2p": "done"})).unwrap(), json!({"removed": true, "login": "grace"}));
    assert!(access(&gh).as_object().unwrap().is_empty()); assert_eq!(fake.log.borrow().len(), before, "marking makes no network call");
    // a plain collaborator entry is not a removal: marking it is refused
    invite(&mut gh, "linus", None).unwrap();
    assert!(gh.handle("github_access_mark", &json!({"project": P, "login": "linus", "p2p": "done"})).unwrap_err().contains("No removal"));
    // the live-room half first, then GitHub: the entry goes with the second half; a retry after GitHub failed keeps the finished half
    let mut e = remove(&mut gh, "linus", Some("peer-3")).unwrap(); assert_eq!(e["p2p"], "pending");
    gh.handle("github_access_mark", &json!({"project": P, "login": "linus", "p2p": "done"})).unwrap();
    assert!(access(&gh)["linus"].is_null());
    fake.people.borrow_mut().force.push(("DELETE collaborators".into(), (500, json!({}))));
    fake.people.borrow_mut().collaborators.push(("kay".into(), false, true));
    assert!(remove(&mut gh, "kay", Some("peer-4")).is_err()); assert_eq!(access(&gh)["kay"]["github"], "failed");
    let mut journal = gh.read_journal(); journal[P]["access"]["kay"]["p2p"] = json!("done"); gh.write_journal(&journal).unwrap();
    e = remove(&mut gh, "kay", None).unwrap(); assert_eq!(e, json!({"removed": true, "login": "kay"}));
    let _ = fs::remove_dir_all(dir);
}
#[test] fn invitations_to_this_account_are_listed_and_only_a_listed_one_can_be_accepted() {
    let (mut gh, fake, dir) = bound();
    fake.people.borrow_mut().offers = vec![
        json!({"id": 5, "repository": {"full_name": "grace/paper", "private": true}, "inviter": {"login": "grace"}}),
        json!({"id": 6, "repository": {"full_name": "grace/open", "private": false}, "inviter": {"login": "grace"}}), // public: not offered
        json!({"id": 7, "repository": {"full_name": "../etc/passwd", "private": true}}), json!({"repository": {"full_name": "a/b", "private": true}}), json!("junk"), // malformed
        json!({"id": 8, "repository": {"full_name": "kay/notes", "private": true}, "inviter": {"login": "bad login"}}),
    ];
    let before = fake.log.borrow().len();
    assert!(gh.handle("github_accept", &json!({"id": 5})).unwrap_err().contains("Unknown invitation; list invitations again"), "nothing listed yet");
    assert_eq!(writes(&fake, before), Vec::<String>::new());
    assert_eq!(gh.handle("github_invitations", &json!({})).unwrap(), json!({"invitations": [{"id": 5, "full_name": "grace/paper", "inviter": "grace"}, {"id": 8, "full_name": "kay/notes", "inviter": null}]}));
    for id in [6, 7, 99] { assert!(gh.handle("github_accept", &json!({"id": id})).is_err()); }
    assert!(gh.handle("github_accept", &json!({"id": "5"})).is_err());
    assert_eq!(writes(&fake, before), Vec::<String>::new(), "unlisted ids send nothing");
    assert_eq!(gh.handle("github_accept", &json!({"id": 5})).unwrap(), json!({"accepted": true, "full_name": "grace/paper"}));
    assert_eq!(fake.people.borrow().accepted, [5]);
    assert!(gh.handle("github_accept", &json!({"id": 5})).is_err(), "a second accept needs a new listing");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn people_tolerates_a_hidden_invitation_list_drops_malformed_rows_and_knows_who_owns() {
    let (mut gh, fake, dir) = bound();
    { let mut p = fake.people.borrow_mut(); p.collaborators = vec![("linus".into(), false, true), ("ada".into(), true, true)]; p.invitations.push((9, "grace".into())); }
    let r = gh.handle("github_people", &json!({"project": P})).unwrap();
    assert_eq!((r["owner"].as_str(), r["me"].as_str(), r["is_owner"].as_bool()), (Some("ada"), Some("ada"), Some(true)));
    assert_eq!(r["collaborators"], json!([{"login": "linus", "admin": false, "push": true}, {"login": "ada", "admin": true, "push": true}]));
    assert_eq!(r["invitations"], json!([{"id": 9, "login": "grace"}])); assert_eq!(r["access"], json!({}));
    fake.people.borrow_mut().force.push(("GET invitations".into(), (403, json!({"message": "Must have admin rights"}))));
    assert!(gh.handle("github_people", &json!({"project": P})).unwrap()["invitations"].is_null(), "hidden, not an error");
    fake.people.borrow_mut().force.push(("GET collaborators".into(), (404, json!({}))));
    assert!(gh.handle("github_people", &json!({"project": P})).unwrap()["collaborators"].is_null());
    fake.people.borrow_mut().force.push(("GET collaborators".into(), (200, json!([{"login": "ok", "permissions": {"push": true}}, {"login": "bad login"}, {"permissions": {}}, "junk", {"login": 5}]))));
    fake.people.borrow_mut().force.push(("GET invitations".into(), (200, json!([{"id": "x", "invitee": {"login": "a"}}, {"id": 3}, {"id": 4, "invitee": {"login": "b c"}}, {"id": 5, "invitee": {"login": "fine"}}]))));
    let r = gh.handle("github_people", &json!({"project": P})).unwrap();
    assert_eq!((r["collaborators"].clone(), r["invitations"].clone()), (json!([{"login": "ok", "admin": false, "push": true}]), json!([{"id": 5, "login": "fine"}])));
    let many: Vec<Value> = (0..150).map(|i| json!({"login": format!("u{i}"), "permissions": {"push": true}})).collect();
    fake.people.borrow_mut().force.push(("GET collaborators".into(), (200, json!(many))));
    assert_eq!(gh.handle("github_people", &json!({"project": P})).unwrap()["collaborators"].as_array().unwrap().len(), 100);
    // a co-owner sees the same lists, is not the owner, and the journal entries come along
    let _ = fs::remove_dir_all(dir);
    let (mut gh, _fake, dir) = coowner();
    gh.write_journal(&json!({P: {"name": "paper", "owner": "grace", "state": "bound", "repository_id": 2, "full_name": "grace/paper", "access": {"kay": {"state": "invited"}}}})).unwrap();
    let r = gh.handle("github_people", &json!({"project": P})).unwrap();
    assert_eq!((r["owner"].as_str(), r["me"].as_str(), r["is_owner"].as_bool(), r["access"].clone()), (Some("grace"), Some("ada"), Some(false), json!({"kay": {"state": "invited"}})));
    assert!(gh.handle("github_people", &json!({"project": "11111111-1111-4111-8111-111111111111"})).is_err(), "only a bound project");
    let _ = fs::remove_dir_all(dir);
}
#[test] fn no_answer_or_journal_carries_the_token() {
    let (mut gh, fake, dir) = bound(); fake.people.borrow_mut().offers = vec![json!({"id": 5, "repository": {"full_name": "grace/paper", "private": true}, "inviter": {"login": "grace"}})];
    let mut seen = String::new();
    for r in [invite(&mut gh, "grace", Some("m")), remove(&mut gh, "grace", None), invite(&mut gh, "linus", None), invite(&mut gh, "ada", None),
        gh.handle("github_people", &json!({"project": P})), gh.handle("github_invitations", &json!({})), gh.handle("github_accept", &json!({"id": 5})), gh.handle("github_status", &json!({}))] {
        seen += &match r { Ok(v) => v.to_string(), Err(e) => e };
    }
    seen += &fs::read_to_string(&gh.journal).unwrap(); seen += &fake.log.borrow().join("\n");
    let tokens = fake.tokens.borrow().clone(); assert!(!tokens.is_empty());
    for t in tokens.iter().map(String::as_str).chain(["R1"]) { assert!(!seen.contains(t), "{t}"); }
    let _ = fs::remove_dir_all(dir);
}
