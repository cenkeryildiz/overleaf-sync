// SPDX-License-Identifier: AGPL-3.0-only
// GH-07 against the fake GitHub in the parent test module: the recent saved versions of the bound project, and reading one version's files.
use super::*;
use super::sync_tests::{bound, push, calls_of, BASE};

impl Fake {
    /// GET /repos/ada/<name>/commits?...: the first-parent chain from the head, newest first, as GitHub lists it (login "ada"; each commit a second later).
    /// An injected answer is `force`d under "GET commit-list".
    pub(super) fn commit_list(&self, query: &str) -> (u16, Value) {
        let forced = self.force.borrow().iter().position(|(k, _)| k == "GET commit-list");
        if let Some(i) = forced { return self.force.borrow_mut().remove(i).1; }
        let arg = |key: &str| query.split('&').find_map(|p| p.strip_prefix(key).and_then(|v| v.strip_prefix('='))).unwrap_or("");
        let (per, page): (usize, usize) = (arg("per_page").parse().unwrap(), arg("page").parse().unwrap());
        assert_eq!(arg("sha"), "main", "the default branch is named, never a commit or another branch");
        let g = self.git.borrow(); let mut chain = vec![]; let mut at = Some(g.head.clone());
        while let Some(id) = at { at = g.commits.get(&id).and_then(|(_, p)| p.first().cloned()); chain.push(id); }
        let total = chain.len();
        (200, json!(chain.iter().enumerate().skip((page - 1) * per).take(per).map(|(i, id)| json!({"sha": id, "author": {"login": "ada"},
            "commit": {"author": {"name": "Ada Lovelace", "date": format!("2026-12-09T10:00:{:02}Z", total - 1 - i)}, "message": g.messages.get(id).cloned().unwrap_or_else(|| "Initial commit".into())}})).collect::<Vec<_>>()))
    }
}
fn history(gh: &mut Github, extra: Value) -> Result<Value, String> { let mut args = json!({"project": P}); for (k, v) in extra.as_object().unwrap() { args[k] = v.clone(); } gh.handle("github_history", &args) }
fn commits_asked(fake: &Fake) -> usize { fake.log.borrow().iter().filter(|l| l.contains("/commits?")).count() }

#[test] fn the_recent_versions_come_newest_first_in_pages_and_more_is_true_only_when_one_exists() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap(); push(&mut gh, &[("main.tex", b"two\n"), BASE[1]], 2).unwrap(); push(&mut gh, &[("main.tex", b"three\n"), BASE[1]], 3).unwrap();
    let head = fake.git.borrow().head.clone();
    let all = history(&mut gh, json!({})).unwrap(); let list = all["checkpoints"].as_array().unwrap();
    assert_eq!((list.len(), all["more"].clone()), (4, json!(false)), "three saves and the first commit; the default page holds twenty");
    assert_eq!((list[0]["commit"].clone(), list[0]["by"].clone(), list[0]["date"].clone()), (json!(head), json!("ada"), json!("2026-12-09T10:00:03Z")));
    assert!(list[0]["message"].as_str().unwrap().starts_with("LaTeX Local snapshot "));
    let first = history(&mut gh, json!({"per_page": 3})).unwrap(); assert_eq!((first["checkpoints"].as_array().unwrap().len(), first["more"].clone()), (3, json!(true)));
    let last = history(&mut gh, json!({"per_page": 3, "page": 2})).unwrap(); assert_eq!((last["checkpoints"].as_array().unwrap().len(), last["more"].clone()), (1, json!(false)));
    assert_eq!(last["checkpoints"][0]["message"], "Initial commit");
    let exact = history(&mut gh, json!({"per_page": 2, "page": 2})).unwrap(); assert_eq!((exact["checkpoints"].as_array().unwrap().len(), exact["more"].clone()), (2, json!(false)), "a full last page is not 'more'");
    assert_eq!(history(&mut gh, json!({"per_page": 50, "page": 9})).unwrap(), json!({"checkpoints": [], "more": false}));
    for bad in [json!({"per_page": 0}), json!({"per_page": 51}), json!({"page": 0}), json!({"page": 1001}), json!({"per_page": "x"})] { assert!(history(&mut gh, bad).is_err()); }
    let _ = fs::remove_dir_all(dir);
}
#[test] fn every_field_from_github_is_checked_and_an_entry_with_a_bad_field_is_left_out() {
    let (mut gh, fake, dir) = bound(); let sha = "b".repeat(40);
    let entry = |sha: &str, login: Value, name: &str, date: &str, message: &str| json!({"sha": sha, "author": {"login": login}, "commit": {"author": {"name": name, "date": date}, "message": message}});
    let long = "x".repeat(101);
    fake.force.borrow_mut().push(("GET commit-list".into(), (200, json!([
        entry(&sha, json!("ada"), "Ada", "2026-12-09T10:00:00Z", "LaTeX Local snapshot 123\n\nbody line"),
        entry("B".repeat(40).as_str(), json!("ada"), "Ada", "2026-12-09T10:00:00Z", "upper-case sha"),
        entry(&sha, json!("ada"), "Ada", "yesterday", "bad date"), entry(&sha, json!("ada"), "Ada", "2026-13-09T10:00:00Z", "bad month"), entry(&sha, json!("ada"), "Ada", "2026-12-09T25:00:00Z", "bad hour"),
        entry(&sha, json!("ada"), "Ada", "2026-12-09T10:00:00+01:00", "offset ok"), entry(&sha, json!("ada"), "Ada", "2026-12-09T10:00:00.123456Z", "fraction ok"), entry(&sha, json!("ada"), "Ada", "2026-12-09T10:00:00.Z", "empty fraction"),
        entry(&sha, json!(null), "Grace\u{202e}Hopper", "2026-12-09T10:00:00Z", "name with an override"), entry(&sha, json!(null), &long, "2026-12-09T10:00:00Z", "name too long"),
        entry(&sha, json!(null), "Grace Hopper", "2026-12-09T10:00:00Z", "name used when there is no login"), entry(&sha, json!("not a login!"), "Linus", "2026-12-09T10:00:00Z", "bad login falls back to the name"),
        entry(&sha, json!("ada"), "Ada", "2026-12-09T10:00:00Z", &format!("a\u{7}b\u{200b}c {}", "m".repeat(300))), json!("not an object"), json!({"sha": sha}),
    ])))); // one page of fifteen; the page size is 20, so no second request
    let got = history(&mut gh, json!({})).unwrap(); let list = got["checkpoints"].as_array().unwrap();
    let said: Vec<&str> = list.iter().map(|c| c["message"].as_str().unwrap()).collect();
    assert_eq!(said[..7], ["LaTeX Local snapshot 123", "offset ok", "fraction ok", "name with an override", "name too long", "name used when there is no login", "bad login falls back to the name"], "{said:?}");
    assert_eq!(list[0]["by"], "ada"); assert_eq!((list[3]["by"].clone(), list[4]["by"].clone()), (Value::Null, Value::Null), "an invisible character or a name over 100 characters is not shown");
    assert_eq!((list[5]["by"].clone(), list[6]["by"].clone()), (json!("Grace Hopper"), json!("Linus")));
    let last = list.last().unwrap()["message"].as_str().unwrap(); assert!(last.starts_with("abc m") && last.chars().count() == 200, "control and invisible characters removed, cut at 200: {last}");
    assert_eq!(list.len(), 8);
    let _ = fs::remove_dir_all(dir);
}
#[test] fn only_the_bound_project_and_only_with_access_is_listed() {
    let (mut gh, fake, dir) = bound();
    let before = commits_asked(&fake);
    for project in ["11111111-1111-1111-1111-111111111111", "../../etc", ""] { assert!(history(&mut gh, json!({"project": project})).is_err()); }
    assert!(gh.handle("github_history", &json!({})).is_err()); assert_eq!(commits_asked(&fake), before, "an unbound or malformed project asks GitHub for nothing");
    // read access is enough: a collaborator without write rights still sees the versions
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "full_name": "ada/thesis", "permissions": {"pull": true, "push": false}}));
    assert_eq!(history(&mut gh, json!({})).unwrap()["checkpoints"].as_array().unwrap().len(), 1);
    // access revoked: the repository cannot be reached by its id (or is no longer readable); nothing is listed and the failure says so
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "full_name": "ada/thesis", "permissions": {"pull": false, "push": false}}));
    let asked = commits_asked(&fake); assert!(history(&mut gh, json!({})).unwrap_err().contains("can no longer read")); assert_eq!((gh.failure(), commits_asked(&fake)), (Some(("permission", None)), asked));
    fake.repos.borrow_mut().remove("thesis"); assert!(history(&mut gh, json!({})).is_err()); assert_eq!(commits_asked(&fake), asked);
    // GitHub refusing the list itself, and an empty repository
    fake.repos.borrow_mut().insert("thesis".into(), json!({"id": 77, "private": true, "default_branch": "main", "full_name": "ada/thesis"}));
    fake.force.borrow_mut().push(("GET commit-list".into(), (404, json!({})))); assert!(history(&mut gh, json!({})).unwrap_err().contains("access may have changed")); assert_eq!(gh.failure(), Some(("permission", None)));
    fake.force.borrow_mut().push(("GET commit-list".into(), (409, json!({})))); assert_eq!(history(&mut gh, json!({})).unwrap(), json!({"checkpoints": [], "more": false}));
    fake.force.borrow_mut().push(("GET commit-list".into(), (200, json!({"not": "a list"})))); assert!(history(&mut gh, json!({})).is_err());
    let _ = fs::remove_dir_all(dir);
}
#[test] fn one_file_of_an_older_version_is_read_without_fetching_the_rest_and_never_over_the_limit() {
    let (mut gh, fake, dir) = bound(); push(&mut gh, &BASE, 1).unwrap(); let old = fake.git.borrow().head.clone();
    push(&mut gh, &[("main.tex", b"newer text\n"), BASE[1]], 2).unwrap();
    let blobs = || calls_of(&fake, "GET blobs");
    let before = blobs(); let listing = gh.handle("github_pull", &json!({"project": P, "commit": old, "only": ["main.tex"]})).unwrap();
    assert_eq!(blobs() - before, 3, "the marker, the manifest and the one file: not the picture");
    let mut names: Vec<&str> = listing["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect(); names.sort(); assert_eq!(names, [".latex-local/snapshot.json", "main.tex"]); assert_eq!(listing["ignored"], json!([]));
    assert_eq!(STANDARD.decode(gh.handle("github_pull_read", &json!({"path": "main.tex", "offset": 0})).unwrap()["data"].as_str().unwrap()).unwrap(), BASE[0].1, "that version's text, not the head's");
    assert!(gh.handle("github_pull_read", &json!({"path": "figs/a.png", "offset": 0})).is_err());
    assert!(gh.handle("github_pull", &json!({"project": P, "commit": old, "only": ["nope.tex"]})).unwrap_err().contains("is not in that version"));
    assert!(gh.handle("github_pull", &json!({"project": P, "commit": old, "only": ["figs/a.png"], "max_bytes": 4})).unwrap_err().contains("larger than 4 bytes"));
    assert!(gh.handle("github_pull", &json!({"project": P, "commit": old, "only": ["figs/a.png"], "max_bytes": 5})).is_ok());
    for bad in [json!([]), json!("main.tex"), json!([1]), json!((0..9).map(|i| format!("{i}.tex")).collect::<Vec<_>>())] { assert!(gh.handle("github_pull", &json!({"project": P, "commit": old, "only": bad})).is_err()); }
    assert!(gh.handle("github_pull", &json!({"project": P, "commit": "main", "only": ["main.tex"]})).is_err(), "only a commit id names a version");
    let _ = fs::remove_dir_all(dir);
}
