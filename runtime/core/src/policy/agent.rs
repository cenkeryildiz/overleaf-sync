// SPDX-License-Identifier: AGPL-3.0-only
//! Who may use agents and what an agent may ask: the tool allow-list, bounded argument checks, project scoping and the access rule.
//! The tab (agent.mjs, through WebAssembly) and the native helper (agent/, linked) call these same functions; the helper applies them
//! itself, so a modified browser cannot make it forward an unknown tool or a malformed or oversized request.
use super::text::{is_hidden, safe_int, units};
use serde_json::{Map, Value};

/// The complete tool list (plan 6A.3); anything else is refused. There is deliberately no tool that approves.
pub const TOOLS: [&str; 20] = ["list_projects", "list_files", "read_file", "search", "get_cursor", "suggest_edit", "suggest_create", "suggest_rename", "suggest_delete",
    "list_suggestions", "withdraw_suggestion", "compile", "view_pdf", "locate",
    "list_checkpoints", "read_checkpoint_file", "compare_checkpoint", "suggest_restore", // GH-07: this project's own saved versions on GitHub; reading, and a suggestion to restore
    "read_chat", "send_chat"]; // TEMPORARY (two-Mac tests only, never merged): the shared room's chat
pub fn known(tool: &str) -> bool { TOOLS.contains(&tool) }

const MAX_EDITS: usize = 100;
const MAX_TEXT: usize = 200_000;
const MAX_QUERY: usize = 1000;
const MAX_CHAT: usize = 7900; // the room log takes 8000; the agent's name is put in front
type Check = Result<(), String>;
fn refuse(message: &str) -> Check { Err(message.into()) }

fn only(args: &Map<String, Value>, names: &[&str]) -> Check { if args.keys().all(|k| names.contains(&k.as_str())) { Ok(()) } else { refuse("Unknown argument") } }
fn line(args: &Map<String, Value>, name: &str) -> Check { match args.get(name) { None => Ok(()), Some(v) if safe_int(v).is_some_and(|n| n >= 1) => Ok(()), _ => Err(format!("Invalid {name}")) } }
fn flag(value: Option<&Value>) -> bool { matches!(value, None | Some(Value::Bool(_))) }
/// Project text going into a suggestion: well-formed (JSON strings always are) and without NUL or CR.
fn text(value: Option<&Value>, name: &str, least: usize) -> Check {
    match value { Some(Value::String(s)) if (least..=MAX_TEXT).contains(&units(s)) && !s.contains(['\0', '\r']) => Ok(()), _ => Err(format!("Invalid {name}")) }
}
/// GH-07: a checkpoint is named by the 40-hex commit id that `list_checkpoints` gave.
fn checkpoint(args: &Map<String, Value>) -> Check { match args.get("checkpoint") { Some(Value::String(c)) if crate::github::history::is_commit(c) => Ok(()), _ => refuse("Invalid checkpoint") } }
/// A project-relative path: no backslash, colon or control character, no empty, `.` or `..` part, at most 1024 units.
pub fn file_path(value: Option<&Value>) -> Check {
    match value {
        Some(Value::String(s)) if (1..=1024).contains(&units(s)) && !s.chars().any(|c| c == '\\' || c == ':' || c == '\x7f' || c < ' ') && s.split('/').all(|p| !p.is_empty() && p != "." && p != "..") => Ok(()),
        _ => refuse("Invalid path"),
    }
}

/// Checks one call's arguments (the project selector is already removed). The messages are the ones the person sees.
pub fn validate(tool: &str, args: &Value) -> Check {
    if !known(tool) { return refuse("Unknown tool"); }
    let args = args.as_object().ok_or("Invalid arguments")?;
    match tool {
        "list_projects" | "list_files" | "get_cursor" | "list_suggestions" | "compile" => only(args, &[]),
        "read_file" => { only(args, &["path", "from_line", "to_line"])?; line(args, "from_line")?; line(args, "to_line") }
        "search" => {
            only(args, &["query", "regex", "ignore_case", "path"])?;
            if !matches!(args.get("query"), Some(Value::String(q)) if (1..=MAX_QUERY).contains(&units(q))) { return refuse("Invalid query"); }
            if !flag(args.get("regex")) || !flag(args.get("ignore_case")) || !matches!(args.get("path"), None | Some(Value::String(_))) { return refuse("Invalid search options"); }
            Ok(())
        }
        "suggest_edit" => {
            only(args, &["path", "version", "edits"])?;
            let edits = args.get("edits").and_then(Value::as_array).filter(|e| !e.is_empty() && e.len() <= MAX_EDITS).ok_or("Invalid edits")?;
            file_path(args.get("path"))?;
            for edit in edits {
                let edit = edit.as_object().ok_or("Invalid edits")?;
                only(edit, &["old_text", "new_text", "replace_all"])?; text(edit.get("old_text"), "old_text", 1)?; text(edit.get("new_text"), "new_text", 0)?;
                if !flag(edit.get("replace_all")) { return refuse("Invalid replace_all"); }
                if edit["old_text"] == edit["new_text"] { return refuse("old_text and new_text are the same"); }
            }
            Ok(())
        }
        "suggest_create" => { only(args, &["path", "content"])?; file_path(args.get("path"))?; text(args.get("content"), "content", 0) }
        "suggest_rename" => { only(args, &["path", "to"])?; file_path(args.get("to"))?; file_path(args.get("path")) }
        "suggest_delete" => { only(args, &["path", "version"])?; file_path(args.get("path")) }
        "withdraw_suggestion" => only(args, &["suggestion"]),
        "list_checkpoints" => { only(args, &["page", "per_page"])?; crate::github::history::page(&Value::Object(args.clone())).map(|_| ()) }
        "read_checkpoint_file" => { only(args, &["checkpoint", "path", "from_line", "to_line"])?; checkpoint(args)?; file_path(args.get("path"))?; line(args, "from_line")?; line(args, "to_line") }
        "compare_checkpoint" | "suggest_restore" => { only(args, &["checkpoint", "path"])?; checkpoint(args)?; if args.contains_key("path") { file_path(args.get("path"))?; } Ok(()) }
        "read_chat" => { only(args, &["since"])?; match args.get("since") { None => Ok(()), Some(v) if safe_int(v).is_some_and(|n| n >= 0) => Ok(()), _ => refuse("Invalid since") } }
        "send_chat" => { only(args, &["text"])?; match args.get("text") { Some(Value::String(s)) if (1..=MAX_CHAT).contains(&units(s)) && !s.contains('\0') => Ok(()), _ => refuse("Invalid text") } }
        "view_pdf" => {
            only(args, &["page"])?;
            match args.get("page") { None | Some(Value::Null) => Ok(()), Some(v) if safe_int(v).is_some_and(|n| n >= 1) => Ok(()), _ => refuse("Invalid page") }
        }
        "locate" => {
            only(args, &["path", "line", "page", "x", "y"])?;
            let has = |names: &[&str]| names.iter().any(|n| args.contains_key(*n));
            let (source, place) = (has(&["path", "line"]), has(&["page", "x", "y"]));
            if source == place { return refuse("Give path and line, or page, x and y"); }
            let whole = |name: &str| args.get(name).and_then(safe_int).is_some_and(|n| n >= 1);
            if source && (!matches!(args.get("path"), Some(Value::String(_))) || !whole("line")) { return refuse("Invalid path or line"); }
            if place && (!whole("page") || !matches!(args.get("x"), Some(Value::Number(_))) || !matches!(args.get("y"), Some(Value::Number(_)))) { return refuse("Invalid page position"); }
            Ok(())
        }
        _ => refuse("Unknown tool"),
    }
}

/// An agent's name as it may travel in the shared log (see `text::label`).
pub fn caller_name(raw: &str) -> String { super::text::label(raw, 40, "AI agent") }

pub const NONE_OPEN: &str = "No project is available. Open a project in LaTeX Local in Chrome and turn on agent access (Settings > This computer).";

/// Which tab answers a call: `wanted` is the project id the agent named; `tabs` are the ids that the tabs which answered reported (None: no id).
/// Returns the index of the one tab, or the message for the person. A project is never guessed and never served by two tabs.
pub fn select_project(wanted: Option<&str>, tabs: &[Option<&str>]) -> Result<usize, String> {
    let found: Vec<usize> = tabs.iter().enumerate().filter(|(_, id)| wanted.is_none() || **id == wanted).map(|(i, _)| i).collect();
    match (found.len(), wanted) {
        (1, _) => Ok(found[0]),
        (0, None) => Err(NONE_OPEN.into()),
        (0, Some(_)) => Err(format!("That project is not available. {NONE_OPEN}")),
        (_, None) => Err("Several projects are available; name one by its id from list_projects.".into()),
        _ => Err("That project has agent access on in several tabs; turn it off in all but one.".into()),
    }
}

/// What the tab knows when it decides whether agents may use this project now.
#[derive(Default)]
pub struct Access<'a> { pub saving_held: bool, pub joined: bool, pub connected: bool, pub grant: Option<&'a str>, pub internet: bool, pub tex_ready: Option<bool> }
pub enum Verdict { Allowed, Blocked(&'static str), NeedTex }

/// The owner and an internet participant may use agents; a LAN participant only with a TeX installation on this computer; every participant
/// only with the copy grant, because an agent sends what it reads to its own provider. `tex_ready: None` asks the caller to find out.
pub fn access(a: &Access) -> Verdict {
    if a.saving_held { return Verdict::Blocked("Saving is held. Export your work, then reload"); }
    if !a.joined { return Verdict::Allowed; }
    if !a.connected { return Verdict::Blocked("The shared session is not connected"); }
    if a.grant != Some("copy") { return Verdict::Blocked("An agent sends what it reads to its provider, so the owner must allow copies of this project first"); }
    if a.internet { return Verdict::Allowed; }
    match a.tex_ready { None => Verdict::NeedTex, Some(true) => Verdict::Allowed, Some(false) => Verdict::Blocked("On this network, agents need a TeX installation on this computer. Choose one above, under TeX installation") }
}
/// An agent's visible name is also checked by the host for hidden characters.
pub fn plain(name: &str, limit: usize) -> bool { !name.is_empty() && name.chars().count() <= limit && !name.chars().any(is_hidden) }
