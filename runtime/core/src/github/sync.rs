// SPDX-License-Identifier: AGPL-3.0-only
//! GH-03 automatic saving: the pure decisions of the durable save queue. The browser keeps the clock, the timers, the helper calls and the
//! storage (one small record on the project, key `github`); it asks these functions what to do and what the record becomes. Nothing here
//! ever discards a pending revision: the record says "unsaved since T" and only a result that the remote holds the project clears it.
//! A revision is the project's state, which stays on this computer; a newer state supersedes an older one and the edit history travels
//! inside every snapshot, so a crash costs at most a repeated save, never a lost edit.
use serde_json::{json, Value};

/// Automatic saving intervals offered to the person, in minutes; the first is the default.
pub const MINUTES: (u64, u64) = (1, 1440); // the person's interval: whole minutes, at least one (user, 13 Dec 2026: under a minute is too often), at most a day
const DEFAULT_MINUTES: u64 = 5;
const COMPILE_GAP: u64 = 60_000; // "after every compile" saves at most once a minute: automatic compiles can run every few seconds
const MODES: [&str; 3] = ["auto", "compile", "manual"];
const BASE: u64 = 5_000; // first retry after a transient failure
const CAP: u64 = 15 * 60_000; // longest backoff
const MAX_ATTEMPTS: u64 = 8; // consecutive failures in one burst, then the next burst waits a whole interval
const DAY: u64 = 86_400_000;
const FUTURE: u64 = 7 * DAY; // a stored time further ahead than this is a wrong clock or a damaged record
const MESSAGE: usize = 300;
const BLOCKING: [&str; 5] = ["auth", "permission", "quota", "conflict", "local"]; // retrying cannot help until the person (or another part) acts

fn num(v: &Value) -> Option<u64> { v.as_u64().or_else(|| v.as_f64().filter(|f| f.is_finite() && *f >= 0.0 && *f < 9e15).map(|f| f as u64)) }
fn text(v: &Value) -> String { v.as_str().unwrap_or("").chars().filter(|c| !c.is_control()).take(MESSAGE).collect() }
fn minutes(v: &Value) -> u64 { num(v).filter(|m| (MINUTES.0..=MINUTES.1).contains(m)).unwrap_or(DEFAULT_MINUTES) }
fn interval(r: &Value) -> u64 { minutes(&r["minutes"]) * 60_000 }

/// A stored record made safe to use: unknown fields dropped, numbers bounded, text cut. `reopen` also clears a block and the failure count, because the person may
/// have signed in again or fixed the project since; a block that still holds is found again by the first attempt.
pub fn normal(record: &Value, now: u64, reopen: bool) -> Value {
    let at = |k: &str| num(&record[k]).filter(|t| *t <= now + FUTURE);
    let (b, s, l) = (&record["blocked"], &record["saved"], &record["last"]); // Value indexing answers Null for a missing key
    let blocked = b["kind"].as_str().filter(|k| BLOCKING.contains(k) && !reopen).map(|k| json!({"kind": k, "message": text(&b["message"]), "at": num(&b["at"]).filter(|t| *t <= now + FUTURE).unwrap_or(now)}));
    let saved = s["digest"].as_str().filter(|d| super::is_sha256(d)).map(|d| json!({"digest": d, "at": num(&s["at"]).unwrap_or(0), "commit": text(&s["commit"])}));
    let last = l.is_object().then(|| json!({"ok": l["ok"] == true, "at": num(&l["at"]).unwrap_or(0), "message": text(&l["message"])}));
    // GH-06: a resolution applied here but not saved yet: the next save builds on `head` and closes these conflict commits
    let commit = |v: &Value| v.as_str().filter(|c| c.len() == 40 && c.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).map(str::to_owned);
    let merge = commit(&record["merge"]["head"]).and_then(|head| {
        let commits: Vec<String> = record["merge"]["commits"].as_array()?.iter().filter_map(commit).take(8).collect();
        (!commits.is_empty()).then(|| json!({"head": head, "commits": commits}))
    });
    // a reopened project starts a fresh burst of retries; `next` (a rate limit) still holds
    json!({"v": 1, "mode": record["mode"].as_str().filter(|m| MODES.contains(m)).unwrap_or("auto"), "minutes": minutes(&record["minutes"]), "since": at("since"), "due": at("due"),
        "attempts": if reopen { 0 } else { num(&record["attempts"]).unwrap_or(0).min(MAX_ATTEMPTS) }, "next": at("next").map(|n| n.min(now + DAY)), "blocked": blocked, "saved": saved, "last": last, "merge": merge})
}

/// The person's choice: `auto` or `manual`, and one of the offered intervals.
pub fn set(record: &Value, mode: &str, minutes_in: &Value) -> Result<Value, String> {
    if !MODES.contains(&mode) { return Err("Choose when to save to GitHub".into()); }
    let m = num(minutes_in).filter(|m| (MINUTES.0..=MINUTES.1).contains(m)).ok_or("Choose a whole number of minutes, from 1 to 1440")?;
    let mut r = record.clone(); r["mode"] = json!(mode); r["minutes"] = json!(m); r["next"] = Value::Null; r["due"] = Value::Null; // a new interval applies from the first unsaved change
    Ok(r)
}

/// A compile succeeded: in `compile` mode an unsaved project is due now, or one minute after the last save if that is later.
pub fn compiled(record: &Value, now: u64) -> Value {
    let mut r = record.clone();
    if r["mode"] == "compile" && !r["since"].is_null() { r["due"] = json!(num(&r["saved"]["at"]).map_or(now, |at| now.max(at + COMPILE_GAP))); } // never saved: due now
    r
}

/// The project changed: it is unsaved from now on (the earliest change keeps counting).
pub fn touch(record: &Value, now: u64) -> Value { let mut r = record.clone(); if r["since"].is_null() { r["since"] = json!(now); } r }

/// What to do now. `publisher`: this computer may save for the project (see `publisher`); `manual`: the person pressed Save.
/// action: `idle` (nothing unsaved, or manual mode), `hold` (another computer saves), `blocked`, `wait` (until `at`) or `save`.
pub fn next(record: &Value, now: u64, publisher: bool, manual: bool) -> Value {
    if manual { return json!({"action": if publisher { "save" } else { "hold" }}); }
    if !publisher { return json!({"action": "hold", "why": "another"}); } // whatever is queued here waits for this computer's turn, or for the person to open it alone
    if !record["blocked"].is_null() { return json!({"action": "blocked", "why": record["blocked"]["kind"]}); }
    if record["since"].is_null() { return json!({"action": "idle", "why": "saved"}); }
    if record["mode"] == "manual" { return json!({"action": "idle", "why": "manual"}); }
    let planned = if record["mode"] == "compile" { match num(&record["due"]) { Some(due) => due, None => return json!({"action": "idle", "why": "compile"}) } }
        else { num(&record["since"]).unwrap_or(now) + interval(record) };
    let due = planned.max(num(&record["next"]).unwrap_or(0));
    if now >= due { json!({"action": "save"}) } else { json!({"action": "wait", "at": due}) }
}

/// The record after one attempt. `started`: when it began; `touched`: the latest edit this page saw (0 if none); `jitter` in [0, 1) spreads
/// retries of many computers. outcome: `{ok: true, digest, commit}` or `{ok: false, kind, retryAfter, message}`; kinds are those of the helper
/// (auth, permission, rate, quota, transient, conflict) plus `cancelled` and `local` (the project cannot be stored). Returns `{record, retryAt}`.
pub fn result(record: &Value, now: u64, started: u64, touched: u64, jitter: f64, outcome: &Value) -> Value {
    let mut r = record.clone();
    let message = text(&outcome["message"]);
    if outcome["ok"] == true {
        let digest = outcome["digest"].as_str().filter(|d| super::is_sha256(d)).map(str::to_owned);
        r["saved"] = digest.map(|d| json!({"digest": d, "at": now, "commit": text(&outcome["commit"])})).unwrap_or(r["saved"].clone());
        r["since"] = if touched > started { json!(touched) } else { Value::Null }; // edits made while it saved stay unsaved
        r["attempts"] = json!(0); r["next"] = Value::Null; r["blocked"] = Value::Null; r["last"] = json!({"ok": true, "at": now, "message": ""}); r["merge"] = Value::Null; r["due"] = Value::Null; // the next compile asks again
        return json!({"record": r, "retryAt": null});
    }
    let kind = outcome["kind"].as_str().unwrap_or("transient");
    if kind == "conflict" { r["merge"] = Value::Null; } // GitHub moved again: the resolution must be reviewed against the new head
    r["last"] = json!({"ok": false, "at": now, "message": message});
    let attempts = num(&r["attempts"]).unwrap_or(0);
    let delay = if kind == "cancelled" { interval(&r) }
    else if BLOCKING.contains(&kind) {
        r["blocked"] = json!({"kind": kind, "message": message, "at": now}); r["next"] = Value::Null;
        return json!({"record": r, "retryAt": null});
    } else {
        let backoff = (BASE << attempts.min(20)).min(CAP) as f64 * (0.75 + 0.5 * jitter.clamp(0.0, 1.0));
        let wait = if kind == "rate" { (num(&outcome["retryAfter"]).unwrap_or(0).min(DAY / 1000) * 1000).max(backoff as u64) } else { backoff as u64 };
        if kind != "rate" && attempts + 1 >= MAX_ATTEMPTS { r["attempts"] = json!(0); interval(&r).max(CAP) } else { r["attempts"] = json!(attempts + 1); wait }
    };
    let retry = now + delay; r["next"] = json!(retry);
    json!({"record": r, "retryAt": retry})
}

/// Who saves for a shared project: the first of the coordinator, then the members in take-over order, that holds the copy permission (the
/// owner is one; guests who only work online never save). `roles`: member key -> `copy` | `online`. Everyone computes this from the same
/// signed member list and the coordinator's succession announcement, so normally exactly one computer saves; if views differ for a moment
/// the helper still refuses an overwrite. Outside a shared session this computer saves.
pub fn publisher(a: &Value) -> Value {
    if a["shared"] != true { return json!({"publisher": true, "holder": a["me"]}); }
    let role = |k: &Value| a["roles"][k.as_str().unwrap_or("")].as_str();
    let order = std::iter::once(a["coordinator"].clone()).chain(a["succession"].as_array().into_iter().flatten().cloned());
    let mut seen = Vec::new();
    let holder = order.filter(|k| k.is_string() && !seen.contains(k) && { seen.push(k.clone()); true }).find(|k| role(k) == Some("copy"));
    json!({"publisher": holder.as_ref() == Some(&a["me"]), "holder": holder})
}

/// May this person save by hand now? In a shared session only the computer that saves for it, so two never push at once.
pub fn may_save(a: &Value) -> Value {
    let deny = |why: &str| json!({"allowed": false, "why": why});
    if a["bound"] != true { return deny("This project is not linked to a GitHub repository"); }
    if a["connected"] != true { return deny("Sign in to GitHub first"); }
    if a["shared"] == true && a["publisher"] != true { return deny("Another computer in this session saves this project to GitHub"); }
    json!({"allowed": true})
}

pub fn call(name: &str, a: &Value) -> crate::Output {
    let (now, record) = (num(&a["now"]).unwrap_or(0), &a["record"]);
    let value = match name {
        "normal" => normal(record, now, a["reopen"] == true),
        "set" => set(&normal(record, now, false), a["mode"].as_str().unwrap_or(""), &a["minutes"])?,
        "touch" => touch(record, now),
        "compiled" => compiled(record, now),
        "next" => next(record, now, a["publisher"] == true, a["manual"] == true),
        "result" => result(record, now, num(&a["started"]).unwrap_or(0), num(&a["touched"]).unwrap_or(0), a["jitter"].as_f64().unwrap_or(0.5), &a["outcome"]),
        "unblock" => { let mut r = record.clone(); r["blocked"] = Value::Null; r["attempts"] = json!(0); r["next"] = Value::Null; r }
        "publisher" => publisher(a),
        "may_save" => may_save(a),
        "constants" => json!({"minutes": [MINUTES.0, MINUTES.1], "default": DEFAULT_MINUTES}),
        _ => return Err(format!("Unknown github operation: sync_{name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    const D: &str = "3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56";
    fn fresh() -> Value { normal(&json!({}), 0, false) }
    fn fail(r: &Value, now: u64, kind: &str, retry: Value) -> Value { result(r, now, now - 1, 0, 0.5, &json!({"ok": false, "kind": kind, "retryAfter": retry, "message": "x"})) }

    #[test]
    fn defaults_and_damaged_records() {
        let r = fresh(); assert_eq!((r["mode"].as_str(), r["minutes"].as_u64(), r["since"].is_null()), (Some("auto"), Some(5), true));
        let one = normal(&json!({"mode": "sometimes", "minutes": 3, "since": "x", "blocked": {"kind": "auth"}, "attempts": 400, "saved": {"digest": 5}}), 1000, false); assert_eq!(one["attempts"], MAX_ATTEMPTS);
        let bad = normal(&json!({"mode": 7, "minutes": 0, "since": 1e300, "attempts": 99, "blocked": {"kind": "auth", "message": "a\u{0}b"}, "saved": {"digest": "no"}, "junk": 1}), 1000, false);
        assert_eq!((bad["minutes"].as_u64(), bad["since"].is_null(), bad["attempts"].as_u64(), bad["saved"].is_null(), bad.get("junk").is_none()), (Some(5), true, Some(MAX_ATTEMPTS), true, true));
        assert_eq!(bad["blocked"]["message"], "ab");
        assert!(normal(&bad, 1000, true)["blocked"].is_null(), "a reopened project tries again");
        assert!(set(&r, "auto", &json!(0)).is_err() && set(&r, "auto", &json!(1441)).is_err() && set(&r, "sometimes", &json!(5)).is_err() && set(&r, "manual", &json!(60)).unwrap()["minutes"] == 60);
        assert_eq!(set(&r, "auto", &json!(7)).unwrap()["minutes"], 7, "any whole number of minutes from 1 to 1440");
    }
    #[test]
    fn five_minutes_from_the_first_unsaved_change() {
        let r = touch(&fresh(), 1_000); assert_eq!(next(&r, 1_000, true, false)["at"], 301_000);
        assert_eq!(next(&r, 300_999, true, false)["action"], "wait"); assert_eq!(next(&r, 301_000, true, false)["action"], "save");
        assert_eq!(touch(&r, 9_000)["since"], 1_000, "the earliest change keeps counting");
        assert_eq!(next(&fresh(), 5, true, false)["action"], "idle"); assert_eq!(next(&fresh(), 5, false, false)["action"], "hold");
        let manual = set(&r, "manual", &json!(5)).unwrap(); assert_eq!(next(&manual, 9e9 as u64, true, false)["action"], "idle"); assert_eq!(next(&manual, 0, true, true)["action"], "save");
        assert_eq!(next(&r, 301_000, false, false)["action"], "hold"); assert_eq!(next(&r, 0, false, true)["action"], "hold");
    }
    #[test]
    fn custom_interval_and_after_every_compile() {
        let one = set(&touch(&fresh(), 1_000), "auto", &json!(1)).unwrap(); assert_eq!(next(&one, 1_000, true, false)["at"], 61_000);
        let c = set(&fresh(), "compile", &json!(5)).unwrap();
        assert_eq!(compiled(&c, 50)["due"], Value::Null, "nothing unsaved: a compile asks for nothing");
        let edited = touch(&c, 1_000); assert_eq!(next(&edited, 9e9 as u64, true, false)["action"], "idle", "no timer in compile mode");
        let asked = compiled(&edited, 2_000); assert_eq!(next(&asked, 2_000, true, false)["action"], "save");
        let saved = result(&asked, 3_000, 2_000, 0, 0.5, &json!({"ok": true, "digest": D, "commit": "c1"}))["record"].clone();
        assert!(saved["due"].is_null() && saved["since"].is_null());
        let again = compiled(&touch(&saved, 4_000), 5_000); assert_eq!(again["due"], 63_000, "at most once a minute after the last save");
        assert_eq!(next(&again, 5_000, true, false)["action"], "wait"); assert_eq!(normal(&again, 5_000, false)["due"], 63_000, "kept when reopened");
        assert!(set(&again, "auto", &json!(5)).unwrap()["due"].is_null(), "changing the choice drops it");
    }
    #[test]
    fn success_clears_only_what_was_saved() {
        let r = touch(&fresh(), 10);
        let ok = |touched| result(&r, 500, 400, touched, 0.5, &json!({"ok": true, "digest": D, "commit": "c1"}));
        assert!(ok(0)["record"]["since"].is_null()); assert_eq!(ok(450)["record"]["since"], 450, "an edit during the save stays unsaved");
        assert_eq!(ok(0)["record"]["saved"]["digest"], D);
    }
    #[test]
    fn transient_failures_back_off_and_never_drop_the_revision() {
        let mut r = touch(&fresh(), 0); let mut waits = vec![];
        for i in 0..MAX_ATTEMPTS { let o = fail(&r, 1_000_000 * (i + 1), "transient", Value::Null); waits.push(o["retryAt"].as_u64().unwrap() - 1_000_000 * (i + 1)); r = o["record"].clone(); }
        assert_eq!(&waits[..7], &[5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000], "doubling, jitter 0.5 is neutral");
        assert_eq!((waits[7], r["attempts"].as_u64()), (CAP, Some(0)), "after a burst the next one waits a whole interval and starts again");
        assert!(!r["since"].is_null(), "still unsaved");
        let low = result(&touch(&fresh(), 0), 0, 0, 0, 0.0, &json!({"ok": false, "kind": "transient"})); assert_eq!(low["retryAt"], 3_750);
        let capped = (0..30).fold(json!({"record": fresh()}), |o, _| { let mut r = o["record"].clone(); r["attempts"] = json!(5); result(&r, 0, 0, 0, 1.0, &json!({"ok": false, "kind": "transient"})) }); assert!(capped["retryAt"].as_u64().unwrap() <= CAP * 5 / 4 + 1);
    }
    #[test]
    fn rate_limits_are_honoured_and_blocks_wait_for_the_person() {
        let r = touch(&fresh(), 0);
        assert_eq!(fail(&r, 1_000, "rate", json!(600))["retryAt"], 601_000);
        assert_eq!(fail(&r, 1_000, "rate", json!(1))["retryAt"], 1_000 + 5_000, "never sooner than the backoff");
        let stored = fail(&r, 1_000, "rate", json!(600))["record"].clone(); assert_eq!(next(&stored, 100_000, true, false)["action"], "wait");
        for kind in ["auth", "permission", "quota", "conflict", "local"] {
            let o = fail(&r, 5, kind, Value::Null); assert!(o["retryAt"].is_null()); assert_eq!(next(&o["record"], 9e9 as u64, true, false)["action"], "blocked"); assert!(!o["record"]["since"].is_null());
            assert_eq!(next(&call("unblock", &json!({"record": o["record"]})).unwrap().0, 9e9 as u64, true, false)["action"], "save");
        }
        let c = fail(&r, 1_000, "cancelled", Value::Null); assert_eq!(c["retryAt"], 1_000 + 300_000); assert_eq!(c["record"]["attempts"], 0);
        assert_eq!(fail(&r, 1_000, "weird", Value::Null)["retryAt"], 6_000, "an unknown kind is treated as transient");
    }
    #[test]
    fn one_computer_saves_for_a_shared_project() {
        let p = |me: &str, coordinator: &str, succession: Value, roles: Value| publisher(&json!({"shared": true, "me": me, "coordinator": coordinator, "succession": succession, "roles": roles}));
        let roles = json!({"own": "copy", "co": "copy", "guest": "online"});
        assert_eq!(p("own", "own", json!(["co", "guest"]), roles.clone())["publisher"], true);
        assert_eq!(p("co", "own", json!(["co", "guest"]), roles.clone())["publisher"], false);
        assert_eq!(p("co", "co", json!(["guest"]), roles.clone())["publisher"], true, "after a hand-over the new coordinator saves");
        assert_eq!(p("co", "guest", json!(["own", "co"]), roles.clone())["holder"], "own", "a guest coordinating never saves; the next copy member does");
        assert_eq!(p("guest", "guest", json!(["own"]), roles.clone())["publisher"], false);
        assert_eq!(p("x", "x", json!([]), json!({}))["holder"], Value::Null, "nobody eligible");
        assert_eq!(publisher(&json!({"shared": false, "me": "own"}))["publisher"], true);
        let ok = json!({"bound": true, "connected": true, "shared": true, "publisher": true});
        assert_eq!(may_save(&ok)["allowed"], true);
        for (k, v) in [("bound", false), ("connected", false), ("publisher", false)] { let mut a = ok.clone(); a[k] = json!(v); assert_eq!(may_save(&a)["allowed"], false, "{k}"); }
        let mut solo = ok.clone(); solo["shared"] = json!(false); solo["publisher"] = json!(false); assert_eq!(may_save(&solo)["allowed"], true);
    }
    #[test]
    fn a_pending_resolution_survives_reopening_and_ends_with_a_save_or_a_new_conflict() {
        let (h, c) = ("a".repeat(40), "b".repeat(40));
        let r = normal(&json!({"merge": {"head": h, "commits": [c, "nope", 5]}, "since": 10}), 1000, true);
        assert_eq!(r["merge"], json!({"head": h, "commits": [c]}), "only well-formed commits are kept");
        assert!(normal(&json!({"merge": {"head": "x", "commits": [c]}}), 1000, false)["merge"].is_null() && normal(&json!({"merge": {"head": h, "commits": []}}), 1000, false)["merge"].is_null());
        assert!(result(&r, 2000, 1999, 0, 0.5, &json!({"ok": true, "digest": D, "commit": "c"}))["record"]["merge"].is_null(), "saved: the conflicts are closed");
        assert!(fail(&r, 2000, "conflict", Value::Null)["record"]["merge"].is_null(), "GitHub moved again: review again");
        assert_eq!(fail(&r, 2000, "transient", Value::Null)["record"]["merge"], r["merge"], "a network failure keeps it for the retry");
    }
}
