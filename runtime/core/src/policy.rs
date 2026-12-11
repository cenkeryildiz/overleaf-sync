// SPDX-License-Identifier: AGPL-3.0-only
//! RC-06 permissions and agent authorization: one set of decisions for the browser (WebAssembly) and the native helpers (linked).
//! Decisions only. Sockets, storage, keys and signatures stay in their hosts, and every privileged operation checks again where it happens:
//! a modified browser cannot skip the helper's own checks, because the helper links this same code (see agent/ in the extension).
use serde_json::{json, Value};

pub mod agent;
pub mod authorship;
pub mod grants;
pub mod text;

fn string<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> { args[key].as_str().ok_or_else(|| format!("Invalid {key}")) }
fn number(args: &Value, key: &str) -> Result<i64, String> { text::safe_int(&args[key]).ok_or_else(|| format!("Invalid {key}")) }

pub fn call(name: &str, args: &Value, _bytes: &[u8]) -> crate::Output {
    let value = match name {
        "agentTool" => json!(args["tool"].as_str().is_some_and(agent::known)),
        "agentArgs" => { agent::validate(string(args, "tool")?, &args["args"])?; Value::Null }
        "agentName" => json!(text::label(args["name"].as_str().unwrap_or(""), 40, "AI agent")),
        "agentBlocked" => {
            let access = agent::Access { saving_held: args["savingHeld"] == true, joined: args["joined"] == true, connected: args["connected"] == true, grant: args["grant"].as_str(),
                internet: args["internet"] == true, tex_ready: args["texReady"].as_bool() };
            match agent::access(&access) { agent::Verdict::Allowed => json!({"reason": ""}), agent::Verdict::Blocked(reason) => json!({"reason": reason}), agent::Verdict::NeedTex => json!({"reason": "", "needTex": true}) }
        }
        "roomAction" => json!(string(args, "type").ok().and_then(|t| grants::room_action(t, args["k"].as_str()))),
        "roles" => json!(grants::ROLES),
        "hostAction" => json!(grants::host_action(args)),
        "allows" => json!(grants::allows(args["live"] == true, args["grant"].as_str(), args["action"].as_str().unwrap_or(""))),
        "grantKinds" => json!(grants::KINDS),
        "grantLimits" => json!({"request": grants::REQUEST, "window": grants::WINDOW, "ttl": grants::TTL, "skew": grants::SKEW, "seen": grants::SEEN, "permit": 30_000, "wait": 10_000}),
        "grantKey" => json!(grants::key_ok(&args["message"], string(args, "room")?)),
        "grantRequest" => {
            let seen: Vec<(String, i64)> = args["seen"].as_array().map(|a| a.iter().filter_map(|e| Some((e[0].as_str()?.to_owned(), e[1].as_i64()?))).collect()).unwrap_or_default();
            grants::request(&args["message"], string(args, "name")?, number(args, "now")?, &seen, args["grantee"] == true)
        }
        "ticket" => json!(grants::ticket_ok(&args["ticket"], string(args, "room")?, string(args, "name")?, string(args, "kind")?, args["haveKey"] == true, args["locked"] == true, number(args, "now")?)),
        "validSource" => json!(args["value"].as_str().is_some_and(authorship::valid_source)),
        "validKey" => json!(args["value"].as_str().is_some_and(authorship::valid_key)),
        "checkedSpans" => authorship::checked(&args["spans"], &args["length"]),
        _ => return Err(format!("Unknown policy operation: {name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch;

    fn ok(op: &str, args: Value) -> Value { dispatch(&format!("policy.{op}"), &args, &[]).unwrap().0 }
    fn err(op: &str, args: Value) -> String { dispatch(&format!("policy.{op}"), &args, &[]).unwrap_err() }

    #[test]
    fn only_the_listed_tools_are_known() {
        for tool in agent::TOOLS { assert_eq!(ok("agentTool", json!({"tool": tool})), true); }
        for tool in ["approve", "approve_suggestion", "constructor", "__proto__", "", "List_Files", "shell"] { assert_eq!(ok("agentTool", json!({"tool": tool})), false); }
        assert_eq!(ok("agentTool", json!({})), false);
        assert_eq!(err("agentArgs", json!({"tool": "approve", "args": {}})), "Unknown tool");
    }

    #[test]
    fn arguments_are_checked_with_the_messages_the_person_sees() {
        let bad = |tool: &str, args: Value| agent::validate(tool, &args).unwrap_err();
        assert_eq!(bad("list_projects", json!({"x": 1})), "Unknown argument");
        assert_eq!(bad("read_file", json!({"path": "a.tex", "from_line": 0})), "Invalid from_line");
        assert_eq!(bad("read_file", json!({"to_line": null})), "Invalid to_line");
        assert!(agent::validate("read_file", &json!({"path": "a.tex", "from_line": 2.0})).is_ok());
        assert_eq!(bad("search", json!({"query": ""})), "Invalid query");
        assert_eq!(bad("search", json!({"query": "x".repeat(1001)})), "Invalid query");
        assert_eq!(bad("search", json!({"query": "x", "regex": 1})), "Invalid search options");
        assert_eq!(bad("view_pdf", json!({"page": 0})), "Invalid page");
        assert!(agent::validate("read_chat", &json!({})).is_ok() && agent::validate("read_chat", &json!({"since": 3})).is_ok());
        assert_eq!(bad("read_chat", json!({"since": -1})), "Invalid since");
        assert!(agent::validate("send_chat", &json!({"text": "hi"})).is_ok());
        for text in [json!(""), json!("x".repeat(7901)), json!("a\0b"), json!(1)] { assert_eq!(bad("send_chat", json!({"text": text})), "Invalid text"); }
        assert_eq!(bad("send_chat", json!({"text": "hi", "as": "Owner"})), "Unknown argument");
        assert_eq!(bad("locate", json!({})), "Give path and line, or page, x and y");
        assert_eq!(bad("locate", json!({"path": "a", "line": 1, "page": 1})), "Give path and line, or page, x and y");
        assert_eq!(bad("locate", json!({"path": "a"})), "Invalid path or line");
        assert_eq!(bad("locate", json!({"page": 1, "x": 1, "y": "2"})), "Invalid page position");
        assert!(agent::validate("locate", &json!({"page": 1, "x": 1.5, "y": 2})).is_ok());
        assert_eq!(bad("compile", json!([1])), "Invalid arguments");
        for path in ["", "../x", "/abs", "a//b", "a/./b", "a\\b", "a:b", "a\u{1}b", "a\u{7f}b", &"p".repeat(1025)] { assert_eq!(bad("suggest_create", json!({"path": path, "content": "x"})), "Invalid path", "{path:?}"); }
        assert!(agent::validate("suggest_create", &json!({"path": "sections/İstanbul.tex", "content": "ok"})).is_ok());
        for content in ["a\0b", "a\rb"] { assert_eq!(bad("suggest_create", json!({"path": "a", "content": content})), "Invalid content"); }
        assert_eq!(bad("suggest_create", json!({"path": "a", "content": "x".repeat(200_001)})), "Invalid content");
        assert_eq!(bad("suggest_rename", json!({"path": "a", "to": "../b"})), "Invalid path");
        assert_eq!(bad("suggest_delete", json!({"path": "a", "version": "v", "extra": 1})), "Unknown argument");
        let edit = |e: Value| bad("suggest_edit", json!({"path": "a.tex", "version": "v", "edits": [e]}));
        assert_eq!(bad("suggest_edit", json!({"path": "a", "version": "v", "edits": []})), "Invalid edits");
        assert_eq!(bad("suggest_edit", json!({"path": "a", "version": "v", "edits": vec![json!({"old_text": "a", "new_text": "b"}); 101]})), "Invalid edits");
        assert_eq!(edit(json!(null)), "Invalid edits");
        assert_eq!(edit(json!({"old_text": "", "new_text": "b"})), "Invalid old_text");
        assert_eq!(edit(json!({"old_text": "a"})), "Invalid new_text");
        assert_eq!(edit(json!({"old_text": "a", "new_text": "b", "replace_all": "yes"})), "Invalid replace_all");
        assert_eq!(edit(json!({"old_text": "a", "new_text": "a"})), "old_text and new_text are the same");
        assert_eq!(edit(json!({"old_text": "a", "new_text": "b", "x": 1})), "Unknown argument");
        assert!(agent::validate("suggest_edit", &json!({"path": "a.tex", "version": "v", "edits": [{"old_text": "a", "new_text": ""}]})).is_ok());
    }

    #[test]
    fn history_tools_name_one_checkpoint_and_one_path_and_nothing_else() {
        let (c, bad) = ("a".repeat(40), |tool: &str, args: Value| agent::validate(tool, &args).unwrap_err());
        assert!(agent::validate("list_checkpoints", &json!({})).is_ok() && agent::validate("list_checkpoints", &json!({"page": 2, "per_page": 50})).is_ok());
        assert_eq!(bad("list_checkpoints", json!({"per_page": 51})), "Invalid per_page");
        assert_eq!(bad("list_checkpoints", json!({"page": 0})), "Invalid page");
        assert_eq!(bad("list_checkpoints", json!({"project": "other"})), "Unknown argument", "an agent cannot name another project's history");
        assert_eq!(bad("list_checkpoints", json!({"sha": c, "repo": "x/y"})), "Unknown argument");
        assert!(agent::validate("read_checkpoint_file", &json!({"checkpoint": c, "path": "a/b.tex", "from_line": 3})).is_ok());
        for tool in ["read_checkpoint_file", "compare_checkpoint", "suggest_restore"] {
            for sha in [json!("main"), json!("HEAD"), json!("A".repeat(40)), json!("a".repeat(39)), json!(7), Value::Null] { assert_eq!(bad(tool, json!({"checkpoint": sha, "path": "a.tex"})), "Invalid checkpoint", "{tool}"); }
            assert_eq!(bad(tool, json!({"path": "a.tex"})), "Invalid checkpoint");
            assert_eq!(bad(tool, json!({"checkpoint": c, "path": "../a.tex"})), "Invalid path");
            assert_eq!(bad(tool, json!({"checkpoint": c, "path": "a.tex", "repository": "x/y"})), "Unknown argument");
        }
        assert_eq!(bad("read_checkpoint_file", json!({"checkpoint": c})), "Invalid path");
        assert_eq!(bad("read_checkpoint_file", json!({"checkpoint": c, "path": "a", "to_line": 0})), "Invalid to_line");
        for tool in ["compare_checkpoint", "suggest_restore"] { assert!(agent::validate(tool, &json!({"checkpoint": c})).is_ok(), "{tool}: no path means the whole version"); }
        // nothing that pushes, restores by itself or administers is a tool
        for tool in ["restore", "restore_checkpoint", "push", "push_checkpoint", "github_push", "delete_checkpoint", "set_permissions", "transfer", "token", "github"] { assert!(!agent::known(tool), "{tool}"); }
    }

    #[test]
    fn a_project_is_never_guessed_or_shared_between_tabs() {
        let tabs = [Some("p1"), Some("p2")];
        assert_eq!(agent::select_project(Some("p2"), &tabs), Ok(1));
        assert!(agent::select_project(Some("p3"), &tabs).unwrap_err().starts_with("That project is not available."));
        assert!(agent::select_project(None, &tabs).unwrap_err().starts_with("Several projects"));
        assert_eq!(agent::select_project(None, &[Some("p1")]), Ok(0));
        assert_eq!(agent::select_project(Some("p1"), &[None]).unwrap_err(), format!("That project is not available. {}", agent::NONE_OPEN));
        assert!(agent::select_project(None, &[]).unwrap_err().starts_with("No project is available."));
        assert!(agent::select_project(Some("p1"), &[Some("p1"), Some("p1")]).unwrap_err().contains("several tabs"));
    }

    #[test]
    fn agents_need_the_copy_grant_and_a_tex_installation_on_a_lan() {
        let verdict = |v: Value| ok("agentBlocked", v);
        assert_eq!(verdict(json!({}))["reason"], "");
        assert_eq!(verdict(json!({"savingHeld": true}))["reason"], "Saving is held. Export your work, then reload");
        assert_eq!(verdict(json!({"joined": true}))["reason"], "The shared session is not connected");
        assert!(verdict(json!({"joined": true, "connected": true, "grant": "online"}))["reason"].as_str().unwrap().starts_with("An agent sends what it reads"));
        assert!(verdict(json!({"joined": true, "connected": true}))["reason"].as_str().unwrap().starts_with("An agent sends"));   // a forged or missing grant is no grant
        assert_eq!(verdict(json!({"joined": true, "connected": true, "grant": "copy", "internet": true}))["reason"], "");
        assert_eq!(verdict(json!({"joined": true, "connected": true, "grant": "copy"}))["needTex"], true);
        assert!(verdict(json!({"joined": true, "connected": true, "grant": "copy", "texReady": false}))["reason"].as_str().unwrap().contains("TeX installation"));
        assert_eq!(verdict(json!({"joined": true, "connected": true, "grant": "copy", "texReady": true}))["reason"], "");
    }

    #[test]
    fn roles_and_actions_follow_the_owners_grant_only() {
        assert_eq!(ok("roomAction", json!({"type": "update"})), "edit");
        assert_eq!(ok("roomAction", json!({"type": "update", "k": "op"})), "edit");
        assert_eq!(ok("roomAction", json!({"type": "update", "k": "join"})), "view");
        assert_eq!(ok("roomAction", json!({"type": "export"})), "copy");
        assert_eq!(ok("roomAction", json!({"type": "work"})), "copy");
        for kind in ["admin", "grant", "owner", "ticket", "__proto__", ""] { assert!(ok("roomAction", json!({"type": kind})).is_null(), "{kind}"); }
        assert_eq!(ok("hostAction", json!({"t": "review", "item": {"k": "track"}})), "edit");
        assert_eq!(ok("hostAction", json!({"t": "review", "item": {"k": "say"}})), "view");
        assert!(ok("hostAction", json!({"t": "copy"})).is_null());
        assert!(ok("hostAction", json!({"t": "role", "role": "owner"})).is_null());   // a claimed role is not an action
        let allows = |live: bool, grant: Value, action: &str| ok("allows", json!({"live": live, "grant": grant, "action": action}));
        assert_eq!(allows(true, json!("online"), "edit"), true);
        assert_eq!(allows(true, json!("view"), "edit"), false);
        assert_eq!(allows(true, json!("view"), "view"), true);
        assert_eq!(allows(true, json!("forged"), "edit"), false);
        assert_eq!(allows(true, json!(null), "edit"), false);
        assert_eq!(allows(true, json!("online"), "copy"), false);
        assert_eq!(allows(true, json!("copy"), "copy"), true);
        assert_eq!(allows(false, json!("copy"), "view"), false);
        assert_eq!(allows(true, json!("copy"), "admin"), false);
        assert_eq!(allows(true, json!("owner"), "copy"), false);
    }

    const REF: &str = "abcdefghijklmnop";
    fn request(v: Value, seen: Value, grantee: bool) -> Value { ok("grantRequest", json!({"message": v, "name": "ada", "now": 1_000_000, "seen": seen, "grantee": grantee})) }

    #[test]
    fn copy_requests_are_denied_unless_fresh_unique_and_from_a_grantee() {
        let m = json!({"t": "export", "ref": REF, "ts": 1_000_000});
        let r = request(m.clone(), json!([]), true);
        assert!(r["deny"].is_null()); assert_eq!(r["kind"], "export"); assert_eq!(r["record"], format!("ada|{REF}"));
        assert_eq!(request(m.clone(), json!([]), false)["deny"], "not allowed");
        assert_eq!(request(m.clone(), json!([[format!("ada|{REF}"), 999_000]]), true)["deny"], "replayed");
        assert!(request(m.clone(), json!([[format!("ada|{REF}"), 800_000]]), true)["deny"].is_null());   // the old record had expired
        assert_eq!(request(json!({"t": "export", "ref": REF, "ts": 1_000_000 - 120_001}), json!([]), true)["deny"], "stale");
        assert_eq!(request(json!({"t": "copy", "kind": "persist", "ref": REF, "ts": 1_000_000}), json!([]), true)["kind"], "persist");
        for bad in [json!({"t": "copy", "kind": "admin", "ref": REF, "ts": 1_000_000}), json!({"t": "export", "ref": "short", "ts": 1_000_000}), json!({"t": "export", "ref": REF}), json!({"t": "export", "ref": REF, "ts": -1}), json!({"t": "work", "ref": REF, "ts": 1_000_000})] {
            assert_eq!(request(bad, json!([]), true)["deny"], "malformed");
        }
        assert_eq!(request(json!({"t": "export", "ref": REF, "ts": 1_000_000, "pad": "x".repeat(600)}), json!([]), true)["deny"], "oversized");
        let full: Vec<Value> = (0..256).map(|i| json!([format!("x|{i}"), 999_000])).collect();
        assert_eq!(request(m, Value::Array(full), true)["deny"], "busy");
    }

    #[test]
    fn a_ticket_must_name_this_room_participant_and_kind_and_be_current() {
        let t = |v: Value| json!({"room": "R", "sub": "ada", "kind": "copy", "epoch": 3, "iat": 1000, "exp": 2000, "sig": "abc_-"}).as_object().map(|o| { let mut o = o.clone(); o.extend(v.as_object().unwrap().clone()); Value::Object(o) }).unwrap();
        let check = |ticket: &Value, key: bool, locked: bool, now: i64| ok("ticket", json!({"ticket": ticket, "room": "R", "name": "ada", "kind": "copy", "haveKey": key, "locked": locked, "now": now}));
        assert_eq!(check(&t(json!({})), true, false, 1500), true);
        assert_eq!(check(&t(json!({})), false, false, 1500), false);   // no pinned key
        assert_eq!(check(&t(json!({})), true, true, 1500), false);     // downgraded: locked
        assert_eq!(check(&t(json!({})), true, false, 2000 + 60_001), false);   // expired
        assert_eq!(check(&t(json!({})), true, false, 1000 - 60_001), false);   // from the future
        for forged in [json!({"room": "other"}), json!({"sub": "bob"}), json!({"kind": "export"}), json!({"sig": ""}), json!({"sig": "a b"}), json!({"epoch": -1}), json!({"exp": 1000 + 120_001})] { assert_eq!(check(&t(forged), true, false, 1500), false); }
        assert_eq!(check(&json!([1]), true, false, 1500), false);
        assert_eq!(ok("grantKey", json!({"message": {"room": "R", "key": "k".repeat(87)}, "room": "R"})), true);
        assert_eq!(ok("grantKey", json!({"message": {"room": "S", "key": "k".repeat(87)}, "room": "R"})), false);
        assert_eq!(ok("grantKey", json!({"message": {"room": "R", "key": "k".repeat(86)}, "room": "R"})), false);
    }

    #[test]
    fn authorship_accepts_only_known_sources_and_fitting_spans() {
        let source = |v: &str| ok("validSource", json!({"value": v}));
        assert_eq!(source("d"), true); assert_eq!(source("a:Claude Code"), true);
        for bad in ["b", "u", "a:", "x", "a:\u{200b}x", "a:x\ny", &format!("a:{}", "x".repeat(81)), "D", "d "] { assert_eq!(source(bad), false, "{bad:?}"); }
        assert_eq!(ok("validSource", json!({"value": 5})), false);
        assert_eq!(ok("validKey", json!({"value": "b"})), true);
        assert_eq!(ok("checkedSpans", json!({"spans": [[3, "d"], [2, "a:Codex"]], "length": 5})), json!([[3, "d"], [2, "a:Codex"]]));
        for bad in [json!({"spans": [[3, "d"]], "length": 4}), json!({"spans": [[0, "d"]], "length": 0}), json!({"spans": [[1, "x"]], "length": 1}), json!({"spans": "no", "length": 0}), json!({"spans": [[1.5, "d"]], "length": 1.5}), json!({"spans": vec![json!([1, "d"]); 2001], "length": 2001})] {
            assert!(ok("checkedSpans", bad).is_null());
        }
    }

    #[test]
    fn names_lose_hidden_characters_and_are_bounded() {
        assert_eq!(ok("agentName", json!({"name": "  Cla\u{200b}ude\u{7} Code "})), "Claude Code");
        assert_eq!(ok("agentName", json!({"name": "\u{202e}\n"})), "AI agent");
        assert_eq!(ok("agentName", json!({"name": "x".repeat(60)})), "x".repeat(40));
        assert_eq!(ok("grantLimits", json!(null))["ttl"], 120_000);
        assert!(err("nope", json!({})).contains("Unknown policy operation"));
    }
}
