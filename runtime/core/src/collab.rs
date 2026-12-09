// SPDX-License-Identifier: AGPL-3.0-only
//! RC-05 collaboration: the typed-message validation and the coordinator/owner transition rules that LAN rooms, internet rooms and
//! the review log share. Everything here is a pure decision over small JSON arguments; sockets, timers, WebRTC, sealing keys and the
//! text OT stay in the browser modules, which keep their own state and ask these functions what to do next.
//! Rule that every function keeps: coordinating never grants ownership; ownership comes only from the signed member list (`membership`).
use serde_json::{json, Value};

mod membership;
mod p2p;
mod review;
mod room;
mod sync;

pub(crate) const MAX_SAFE: i64 = 9_007_199_254_740_991;
pub(crate) type Res<T> = Result<T, String>;

/// JavaScript `Number.isSafeInteger`.
pub(crate) fn safe_int(v: &Value) -> Option<i64> {
    let n = v.as_number()?;
    if let Some(i) = n.as_i64() { return (-MAX_SAFE..=MAX_SAFE).contains(&i).then_some(i); }
    if n.as_u64().is_some() { return None; }
    let f = n.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX_SAFE as f64).then_some(f as i64)
}
/// A safe integer that is not negative.
pub(crate) fn nat(v: &Value) -> Option<u64> { safe_int(v).filter(|i| *i >= 0).map(|i| i as u64) }
/// JavaScript `string.length`.
pub(crate) fn utf16(s: &str) -> usize { s.encode_utf16().count() }
/// Length of `JSON.stringify(value)` in UTF-16 units (the size the logs are budgeted in).
pub(crate) fn json_size(v: &Value) -> usize { utf16(&v.to_string()) }
pub(crate) fn ok(v: Value) -> crate::Output { Ok((v, Vec::new())) }
fn all(s: &str, f: impl Fn(u8) -> bool) -> bool { s.bytes().all(f) }
/// `/^[A-Za-z0-9_-]{n}$/`
pub(crate) fn b64url(s: &str, n: usize) -> bool { s.len() == n && all(s, |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }
pub(crate) fn hex(s: &str, n: usize) -> bool { s.len() == n && all(s, |b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) }
/// A member key: base64url of a 65-byte uncompressed P-256 point (the same shape as p2p-identity.mjs `KEY`).
pub(crate) fn key(v: &Value) -> bool { v.as_str().is_some_and(|s| b64url(s, 87)) }
/// Review item and entry ids: `<32 hex>.r<1-9 digits>`.
pub(crate) fn review_id(s: &str) -> bool {
    s.split_once(".r").is_some_and(|(c, n)| hex(c, 32) && (1..=9).contains(&n.len()) && all(n, |b| b.is_ascii_digit()))
}

pub fn call(name: &str, a: &Value, _bytes: &[u8]) -> crate::Output {
    let (group, op) = name.split_once('_').unwrap_or((name, ""));
    match group {
        "constants" => ok(constants()),
        "review" => review::call(op, a),
        "room" => room::call(op, a),
        "sync" => sync::call(op, a),
        "log" => sync::log(op, a),
        "membership" => membership::call(op, a),
        "p2p" | "replica" | "guest" | "host" => p2p::call(group, op, a),
        _ => Err(format!("Unknown collab operation: {name}")),
    }
}

/// Every limit the browser modules re-export, so there is one definition.
fn constants() -> Value {
    json!({
        "extensionId": room::EXTENSION_ID, "maxMessage": room::MAX_MESSAGE, "protocol": room::PROTOCOL,
        "handshake": room::HANDSHAKE, "maxUnjoined": room::MAX_UNJOINED, "maxPeers": room::MAX_PEERS,
        "flood": { "window": room::FLOOD_WINDOW as u64, "messages": room::FLOOD_MESSAGES as u64, "bytes": room::FLOOD_BYTES as u64, "queued": room::FLOOD_QUEUED as u64 },
        "review": { "entries": review::ENTRIES, "bytes": review::BYTES, "text": review::TEXT, "mine": review::MINE, "page": review::PAGE },
        "sync": { "pendingOps": sync::PENDING_OPS, "pendingBytes": sync::PENDING_BYTES, "opBytes": sync::OP_BYTES, "logEntries": sync::LOG_ENTRIES,
                  "logBytes": sync::LOG_BYTES, "pageBytes": sync::PAGE_BYTES, "snapshotBytes": sync::SNAPSHOT_BYTES },
        "replica": { "entries": p2p::REPLICA_ENTRIES, "bytes": p2p::REPLICA_BYTES, "docs": p2p::REPLICA_DOCS, "wait": p2p::REPLICA_WAIT, "settle": p2p::REPLICA_SETTLE },
        "membership": { "maxMembers": membership::MAX_MEMBERS, "maxChain": membership::MAX_CHAIN },
        "p2p": { "step": p2p::STEP as u64, "fillWindow": p2p::FILL_WINDOW, "giveUp": p2p::GIVE_UP as u64, "heartbeat": p2p::HEARTBEAT, "loss": p2p::LOSS },
    })
}

#[cfg(test)]
pub(crate) fn t(op: &str, args: Value) -> Result<Value, String> { crate::dispatch(&format!("collab.{op}"), &args, &[]).map(|o| o.0) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn helpers_match_javascript() {
        assert_eq!(safe_int(&json!(5)), Some(5));
        assert_eq!(safe_int(&json!(9007199254740992u64)), None);
        assert_eq!(safe_int(&json!(1.5)), None);
        assert_eq!(nat(&json!(-1)), None);
        assert_eq!(utf16("a\u{1F600}"), 3);
        assert!(review_id(&format!("{}.r12", "a".repeat(32))));
        assert!(!review_id(&format!("{}.r", "a".repeat(32))));
        assert!(!review_id(&format!("{}.r1234567890", "a".repeat(32))));
        assert!(t("nope", json!({})).is_err());
        assert_eq!(t("constants", Value::Null).unwrap()["flood"]["messages"], 4000);
    }
}
