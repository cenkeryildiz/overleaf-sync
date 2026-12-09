// SPDX-License-Identifier: AGPL-3.0-only
//! Authorship marks (AG-07). Keys: d typed directly, a:<agent> AI, b before history, u unknown. A shared log entry carries d or a:<agent>
//! only; whatever else a peer sends is refused, never recorded as direct.
use super::text::{is_hidden, safe_int};
use serde_json::Value;

const MAX_SPANS: usize = 2000;
fn agent(rest: &str) -> bool { let n = rest.chars().count(); (1..=80).contains(&n) && !rest.chars().any(is_hidden) }
pub fn valid_source(v: &str) -> bool { v == "d" || v.strip_prefix("a:").is_some_and(agent) }
pub fn valid_key(v: &str) -> bool { matches!(v, "d" | "b" | "u") || v.strip_prefix("a:").is_some_and(agent) }

/// A peer's spans ([length, key] pairs) for a text of `length`, as plain copies, or null when they do not fit it.
pub fn checked(spans: &Value, length: &Value) -> Value {
    let Some(list) = spans.as_array().filter(|s| s.len() <= MAX_SPANS) else { return Value::Null };
    let mut total = 0.0;
    for span in list {
        let (Some(n), true) = (safe_int(&span[0]).filter(|n| *n > 0), span[1].as_str().is_some_and(valid_key)) else { return Value::Null };
        total += n as f64;
    }
    if length.as_f64() != Some(total) { return Value::Null; }
    Value::Array(list.iter().map(|s| Value::Array(vec![s[0].clone(), s[1].clone()])).collect())
}
