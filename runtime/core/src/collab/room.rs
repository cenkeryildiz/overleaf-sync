// SPDX-License-Identifier: AGPL-3.0-only
//! LAN/internet room rules (lan-room.mjs): passcodes and links, the hostile-peer flood limits, who may enter, and how a join is
//! admitted. Sealing keys, counters and the socket stay in JavaScript. Who may do what once joined is lan-grants / policy, not here.
use super::{b64url, nat, ok, Res};
use serde_json::{json, Value};

pub const EXTENSION_ID: &str = "oekjjadnainlmdbgbdjokegaikafafke";
pub const MAX_MESSAGE: u64 = 512 * 1024;
pub const PROTOCOL: u64 = 3; // 3: the `view` right (2: every edit carries who wrote it, authorship.mjs); an older peer reads an unknown grant wrongly, so it is refused
pub const HANDSHAKE: u64 = 15_000;
pub const MAX_UNJOINED: u64 = 16;
pub const MAX_PEERS: u64 = 64;
pub const FLOOD_WINDOW: f64 = 10_000.0;
pub const FLOOD_MESSAGES: f64 = 4000.0;
pub const FLOOD_BYTES: f64 = 256.0 * 1024.0 * 1024.0;
pub const FLOOD_QUEUED: f64 = 128.0 * 1024.0 * 1024.0;
const ALPHABET: &str = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const OLD: &str = "Update LaTeX Local on both computers to share this project";

/// The 16 symbols of a passcode, however the person typed them (case, spaces, dashes), or null.
pub(super) fn passcode(value: &str) -> Option<String> {
    let code: String = value.to_uppercase().chars().filter(|c| !(c.is_whitespace() || *c == '\u{feff}' || *c == '-')).collect();
    (code.chars().count() == 16 && code.chars().all(|c| ALPHABET.contains(c))).then_some(code)
}
fn octet(p: &str) -> Option<u8> {
    if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) || (p.len() > 1 && p.starts_with('0')) { return None; }
    p.parse::<u8>().ok()
}
/// A private LAN IPv4 address (10/8, 127/8, 192.168/16, 169.254/16, 172.16/12).
fn valid_host(host: &str) -> bool {
    let p: Vec<Option<u8>> = host.split('.').map(octet).collect();
    if p.len() != 4 || p.iter().any(Option::is_none) { return false; }
    let p: Vec<u8> = p.into_iter().flatten().collect();
    matches!(p[0], 10 | 127) || (p[0] == 192 && p[1] == 168) || (p[0] == 169 && p[1] == 254) || (p[0] == 172 && (16..=31).contains(&p[1]))
}
fn valid_port(port: u64) -> bool { (1024..=65535).contains(&port) }
fn room_id(s: &str) -> bool { b64url(s, 22) }
fn link_prefix() -> String { format!("chrome-extension://{EXTENSION_ID}/extension/index.html#") }

fn parse_link(link: &str) -> Res<Value> {
    const BAD: &str = "This is not a valid join link";
    let rest = link.strip_prefix("chrome-extension://").ok_or(BAD)?;
    let (ext, rest) = rest.split_at_checked(32).ok_or(BAD)?;
    let rest = rest.strip_prefix("/extension/index.html#").ok_or(BAD)?;
    if ext != EXTENSION_ID { return Err(BAD.into()); }
    if let Some(room) = rest.strip_prefix("room=") {
        return if room_id(room) { Ok(json!({"roomId": room, "url": format!("p2p:{room}"), "p2p": true})) } else { Err(BAD.into()) };
    }
    let (host, rest) = rest.strip_prefix("join=").and_then(|r| r.split_once(':')).ok_or(BAD)?;
    let (port, room) = rest.split_once('/').ok_or(BAD)?;
    let digits = (4..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit());
    let dotted = !host.is_empty() && host.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    let n = port.parse::<u64>().unwrap_or(0);
    if !(digits && dotted && room_id(room) && valid_host(host) && valid_port(n)) { return Err(BAD.into()); }
    Ok(json!({"host": host, "port": n, "roomId": room, "url": format!("ws://{host}:{n}/r/{room}")}))
}

pub fn call(op: &str, a: &Value) -> crate::Output {
    let s = |k: &str| a[k].as_str().unwrap_or("");
    match op {
        "passcode" => ok(passcode(s("value")).map_or(Value::Null, Value::String)),
        // The link carries routing only; the passcode never enters a URL.
        "join_link" => {
            let (host, port, room) = (s("host"), nat(&a["port"]).unwrap_or(0), s("roomId"));
            if !valid_host(host) || !valid_port(port) || !room_id(room) { return Err("Invalid sharing address".into()); }
            ok(json!(format!("{}join={host}:{port}/{room}", link_prefix())))
        }
        "room_link" => if room_id(s("roomId")) { ok(json!(format!("{}room={}", link_prefix(), s("roomId")))) } else { Err("Invalid room".into()) },
        "parse_link" => ok(parse_link(s("link"))?),
        // SU-07 hostile peers: one frame of `len` bytes arrives on a connection whose window state is given; `drop` ends the connection.
        "flood" => {
            let f = |k: &str| a[k].as_f64().unwrap_or(0.0);
            let (mut since, mut count, mut bytes) = (f("since"), f("count"), f("bytes"));
            let (now, len, queued) = (f("now"), f("len"), f("queued") + f("len"));
            if now - since >= FLOOD_WINDOW { since = now; count = 0.0; bytes = 0.0; }
            count += 1.0; bytes += len;
            let drop = count > FLOOD_MESSAGES || bytes > FLOOD_BYTES || queued > FLOOD_QUEUED;
            ok(json!({"since": since, "count": count, "bytes": bytes, "queued": queued, "drop": drop}))
        }
        // A new connection: refused while stopped, for a peer already known, and past the handshake or peer limits.
        "connect" => {
            let f = |k: &str| a[k].as_u64().unwrap_or(0);
            ok(json!(!(a["stopped"] == true || a["known"] == true || f("unjoined") >= MAX_UNJOINED || f("peers") >= MAX_PEERS)))
        }
        // First sealed message of a join, before the identity check: a name, and the same protocol on both sides.
        "join_pre" => {
            if !a["name"].is_string() { return Err("Invalid join".into()); }
            if a["protocol"].as_u64() != Some(PROTOCOL) { return ok(json!({"refuse": {"reason": OLD}, "error": "Other protocol"})); }
            ok(json!({}))
        }
        // After the identity check: refuse, or admit (dropping a stale connection of the same participant). `grant` says where the
        // grant comes from: the identity check, the resume record, or a fresh join.
        "join_admit" => {
            let valid = a["verdictGrant"].is_string() || (a["resuming"] == true && a["tokenOk"] == true);
            let refuse = |reason: &str, code: Option<&str>, error: &str| ok(json!({"refuse": {"reason": reason, "code": code}, "error": error}));
            if let Some(reason) = a["verdictRefuse"].as_str() { return refuse(reason, (a["verdictCode"] == "resume").then_some("resume"), "Refused member"); }
            if a["resuming"] == true && !valid { return refuse("This session can no longer be resumed", Some("resume"), "Stale resume"); }
            if a["retired"] == true && !valid { return refuse("This passcode was replaced. Ask the owner for the current one", None, "Retired passcode"); }
            if a["held"] == true && !valid { return refuse("That name is already in use in this session", None, "Name in use"); }
            let grant = if a["verdictGrant"].is_string() { "verdict" } else if valid { "kept" } else { "fresh" };
            ok(json!({"dropHeld": a["held"] == true, "grant": grant}))
        }
        // The owner's first answer to a participant's join: ended with a reason, or admitted.
        "welcome" => {
            if a["t"] == "refused" { return ok(json!({"end": {"reason": a["reason"], "code": if a["code"] == "resume" { "resume" } else { "refused" }}})); }
            if a["t"] == "welcome" && a["protocol"].as_u64() != Some(PROTOCOL) { return ok(json!({"end": {"reason": OLD, "code": "refused"}})); }
            if a["t"] != "welcome" || a["grantOk"] != true { return Err("Malformed welcome".into()); }
            ok(json!({"resume": a["resume"].as_str().filter(|r| room_id(r))}))
        }
        _ => Err(format!("Unknown collab operation: room_{op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::t;
    use serde_json::json;
    #[test]
    fn passcodes_normalize_like_the_typed_form() {
        assert_eq!(t("room_passcode", json!({"value": "abcd-efgh jkmn-pqrs"})).unwrap(), json!("ABCDEFGHJKMNPQRS"));
        for v in ["ABCD", "ABCD-EFGH-JKMN-PQR0", "ABCD-EFGH-JKMN-PQRSS", "", "ABCD-EFGH-JKMN-PQR\u{200b}"] { assert!(t("room_passcode", json!({"value": v})).unwrap().is_null(), "{v}"); }
    }
    #[test]
    fn links_round_trip_and_reject_public_hosts() {
        let room = "A".repeat(22);
        let link = t("room_join_link", json!({"host": "192.168.1.5", "port": 5000, "roomId": room})).unwrap();
        let back = t("room_parse_link", json!({"link": link})).unwrap();
        assert_eq!(back, json!({"host": "192.168.1.5", "port": 5000, "roomId": room, "url": format!("ws://192.168.1.5:5000/r/{room}")}));
        for host in ["8.8.8.8", "172.32.0.1", "01.2.3.4", "10.0.0", "10.0.0.256"] { assert_eq!(t("room_join_link", json!({"host": host, "port": 5000, "roomId": room})).unwrap_err(), "Invalid sharing address", "{host}"); }
        assert!(t("room_join_link", json!({"host": "10.0.0.1", "port": 80, "roomId": room})).is_err());
        assert!(t("room_join_link", json!({"host": "10.0.0.1", "port": 5000, "roomId": "short"})).is_err());
        let p2p = t("room_room_link", json!({"roomId": room})).unwrap();
        let p2p = p2p.as_str().unwrap();
        assert_eq!(t("room_parse_link", json!({"link": p2p})).unwrap(), json!({"roomId": room, "url": format!("p2p:{room}"), "p2p": true}));
        assert_eq!(t("room_room_link", json!({"roomId": "x"})).unwrap_err(), "Invalid room");
        let other = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/extension/index.html#room=AAAAAAAAAAAAAAAAAAAAAA";
        for bad in ["http://x", other, &format!("{p2p}x"), "chrome-extension://é"] {
            assert_eq!(t("room_parse_link", json!({"link": bad})).unwrap_err(), "This is not a valid join link", "{bad}");
        }
    }
    #[test]
    fn flood_windows_and_limits() {
        let f = |s: serde_json::Value| t("room_flood", s).unwrap();
        let r = f(json!({"since": 0, "count": 3999, "bytes": 10, "queued": 0, "now": 5000, "len": 5}));
        assert_eq!(r["drop"], false); assert_eq!(r["count"], 4000.0);
        assert_eq!(f(json!({"since": 0, "count": 4000, "bytes": 10, "queued": 0, "now": 5000, "len": 5}))["drop"], true);
        let fresh = f(json!({"since": 0, "count": 4000, "bytes": 10, "queued": 0, "now": 10000, "len": 5}));
        assert_eq!(fresh["drop"], false); assert_eq!(fresh["count"], 1.0); assert_eq!(fresh["since"], 10000.0);
        assert_eq!(f(json!({"since": 0, "count": 0, "bytes": 0, "queued": 128 * 1024 * 1024, "now": 1, "len": 1}))["drop"], true);
    }
    #[test]
    fn connections_and_joins() {
        assert_eq!(t("room_connect", json!({"stopped": false, "known": false, "unjoined": 15, "peers": 63})).unwrap(), true);
        assert_eq!(t("room_connect", json!({"stopped": false, "known": false, "unjoined": 16, "peers": 1})).unwrap(), false);
        assert_eq!(t("room_connect", json!({"stopped": true, "known": false, "unjoined": 0, "peers": 0})).unwrap(), false);
        assert_eq!(t("room_join_pre", json!({"name": null, "protocol": 3})).unwrap_err(), "Invalid join");
        assert_eq!(t("room_join_pre", json!({"name": "Ann", "protocol": 2})).unwrap()["error"], "Other protocol");
        assert_eq!(t("room_join_pre", json!({"name": "Ann", "protocol": 3})).unwrap(), json!({}));
        let admit = |v: serde_json::Value| t("room_join_admit", v).unwrap();
        assert_eq!(admit(json!({"verdictRefuse": "no", "verdictCode": "resume"}))["refuse"]["code"], "resume");
        assert_eq!(admit(json!({"resuming": true, "tokenOk": false}))["error"], "Stale resume");
        assert_eq!(admit(json!({"retired": true}))["error"], "Retired passcode");
        assert_eq!(admit(json!({"held": true}))["error"], "Name in use");
        assert_eq!(admit(json!({"held": true, "resuming": true, "tokenOk": true})), json!({"dropHeld": true, "grant": "kept"}));
        assert_eq!(admit(json!({"retired": true, "verdictGrant": "copy"}))["grant"], "verdict");
        assert_eq!(admit(json!({}))["grant"], "fresh");
    }
    #[test]
    fn welcome_replies() {
        let w = |v: serde_json::Value| t("room_welcome", v);
        assert_eq!(w(json!({"t": "refused", "reason": "r", "code": "resume"})).unwrap()["end"], json!({"reason": "r", "code": "resume"}));
        assert_eq!(w(json!({"t": "welcome", "protocol": 2, "grantOk": true})).unwrap()["end"]["code"], "refused");
        assert_eq!(w(json!({"t": "welcome", "protocol": 3, "grantOk": false})).unwrap_err(), "Malformed welcome");
        assert_eq!(w(json!({"t": "x", "protocol": 3, "grantOk": true})).unwrap_err(), "Malformed welcome");
        assert_eq!(w(json!({"t": "welcome", "protocol": 3, "grantOk": true, "resume": "A".repeat(22)})).unwrap()["resume"], "A".repeat(22));
        assert!(w(json!({"t": "welcome", "protocol": 3, "grantOk": true, "resume": "bad"})).unwrap()["resume"].is_null());
    }
}
