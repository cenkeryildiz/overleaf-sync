// SPDX-License-Identifier: AGPL-3.0-only
//! Room permissions and owner-signed copy tickets (S2-04): the decisions only. Signing, verifying and key custody stay in the host's WebCrypto.
use super::text::{safe_int, units};
use serde_json::{json, Map, Value};

pub const KINDS: [&str; 4] = ["copy", "export", "download", "persist"];
pub const REQUEST: usize = 512;
pub const WINDOW: i64 = 120_000;
pub const TTL: i64 = 120_000;
pub const SKEW: i64 = 60_000;
pub const SEEN: usize = 256;

/// The rights a participant can hold, least first: `view` sees the project live; `online` also edits; `copy` also keeps copies. Anything else
/// (an unknown or forged value) holds none of them: `allows` refuses it every action but viewing.
pub const ROLES: [&str; 3] = ["view", "online", "copy"];

/// Reading a document or catching up on its log changes nothing: the other `update` kinds (op, fill, and any unknown one) write.
fn reads(k: Option<&str>) -> bool { matches!(k, Some("join" | "sync")) }
/// The action each participant message type needs from the owner (`k`: the message's own kind, which splits `update`). Unknown types are not here: they end the connection.
pub fn room_action(kind: &str, k: Option<&str>) -> Option<&'static str> {
    Some(match kind {
        "update" if reads(k) => "view",
        "update" | "fs" => "edit",
        "cursor" | "snapshot" | "file" | "want" | "leave" | "review" | "dm" | "member" | "compile" => "view",
        "copy" | "export" | "download" | "work" => "copy",
        _ => return None,
    })
}
/// The edit/view action the host's permission hook is asked about; chat and comments are for everyone, tracked changes and decisions need edit.
pub fn host_action(message: &Value) -> Option<&'static str> {
    let kind = message["t"].as_str()?;
    if kind == "review" && matches!(message["item"]["k"].as_str(), Some("track" | "decide")) { return Some("edit"); }
    match kind { "update" if reads(message["k"].as_str()) => Some("view"), "update" | "fs" => Some("edit"), "cursor" | "snapshot" | "want" | "review" | "dm" => Some("view"), _ => None }
}
/// May a participant with `grant` do `action` now? Viewing needs only a live session; editing needs the owner's edit or copy grant, copying the copy grant.
pub fn allows(live: bool, grant: Option<&str>, action: &str) -> bool {
    live && match action { "view" => true, "edit" => matches!(grant, Some("online" | "copy")), "copy" => grant == Some("copy"), _ => false }
}

fn base64url(s: &str) -> bool { !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }
fn reference(v: &Value) -> Option<&str> { v.as_str().filter(|s| (16..=32).contains(&s.len()) && base64url(s)) }
fn time(o: &Map<String, Value>, k: &str) -> Option<i64> { o.get(k).and_then(safe_int).filter(|n| *n >= 0) }

/// The room's public key as a participant may pin it: 87 base64url characters, naming this room.
pub fn key_ok(message: &Value, room: &str) -> bool {
    message["room"].as_str() == Some(room) && message["key"].as_str().is_some_and(|k| k.len() == 87 && base64url(k))
}

/// A participant's copy/export/download request, as the owner decides it. `seen`: [id, time] of recent requests (replay memory, kept by the host).
/// Returns {kind, id, expire, record, deny, ref}: `expire` ids to forget, `record` the id to remember (also when denied), `deny` a reason or null.
pub fn request(message: &Value, name: &str, now: i64, seen: &[(String, i64)], grantee: bool) -> Value {
    let reference = reference(&message["ref"]);
    let outcome = |deny: Option<&str>, expire: Vec<&str>, record: Option<String>, kind: Option<&str>| json!({"deny": deny, "ref": reference, "expire": expire, "record": record, "kind": kind});
    let kind = if message["t"] == "copy" { message["kind"].as_str() } else { message["t"].as_str() };
    if units(&message.to_string()) > REQUEST { return outcome(Some("oversized"), vec![], None, None); }
    let sent = message.as_object().and_then(|m| time(m, "ts"));
    let (Some(kind), Some(_), Some(sent)) = (kind.filter(|k| KINDS.contains(k)), reference, sent) else { return outcome(Some("malformed"), vec![], None, None) };
    if (now - sent).abs() > WINDOW { return outcome(Some("stale"), vec![], None, None); }
    let expire: Vec<&str> = seen.iter().filter(|(_, at)| now - at > WINDOW).map(|(id, _)| id.as_str()).collect();
    let id = format!("{name}|{}", reference.unwrap_or_default());
    if seen.iter().any(|(other, _)| *other == id && !expire.contains(&other.as_str())) { return outcome(Some("replayed"), expire, None, None); }
    if seen.len() - expire.len() >= SEEN { return outcome(Some("busy"), expire, None, None); }
    outcome(if grantee { None } else { Some("not allowed") }, expire, Some(id), Some(kind))
}

/// Everything about a ticket except its signature and its epoch order, which the host checks (the epoch against the highest it has used).
pub fn ticket_ok(ticket: &Value, room: &str, name: &str, kind: &str, have_key: bool, locked: bool, now: i64) -> bool {
    let Some(t) = ticket.as_object().filter(|_| have_key && !locked) else { return false };
    if t.get("room").and_then(Value::as_str) != Some(room) || t.get("sub").and_then(Value::as_str) != Some(name) || t.get("kind").and_then(Value::as_str) != Some(kind) { return false; }
    if !t.get("sig").and_then(Value::as_str).is_some_and(base64url) { return false; }
    let (Some(_), Some(iat), Some(exp)) = (time(t, "epoch"), time(t, "iat"), time(t, "exp")) else { return false };
    exp - iat <= TTL && now >= iat - SKEW && now <= exp + SKEW
}
