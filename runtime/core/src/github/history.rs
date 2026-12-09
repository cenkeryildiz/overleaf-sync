// SPDX-License-Identifier: AGPL-3.0-only
//! GH-07 history: the small rules for reading GitHub's recent checkpoints of the open project, comparing one with the project as it is now,
//! and bounding what a person or an agent reads from an older version. The helper (page rules, commit ids) and the tab (comparison) use these
//! same functions. Nothing here touches the project: a restore is planned from the older snapshot with `ot.plan_merge` (the project as the base)
//! and applied as new edits, so it becomes one more version on GitHub and no older version is rewritten or removed.
//! Cache rule: no history is cached on this computer. A list is asked from GitHub each time and an older file is read on demand (the
//! helper holds one verified snapshot in memory until `pull_end`), so there is nothing to evict: pending saves, conflict records and
//! the remote history live elsewhere and are never touched by looking back.
use super::{is_sha256, safe_path, MAX_FILES};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Checkpoints on one page unless a different number is asked for, and the most one page may hold (GitHub's own limit is 100).
pub const DEFAULT: u64 = 20;
pub const MAX: u64 = 50;
/// The most pages back a person can reach (GitHub's commit list is paged by number).
pub const MAX_PAGE: u64 = 1000;
/// The largest text file read from an older version, for the person's comparison and for an agent.
pub const MAX_READ: u64 = 2 * 1024 * 1024;
/// The most changed files an agent's whole-version restore proposal may cover (each becomes one ordinary suggestion).
pub const MAX_PROPOSED: usize = 50;

/// A Git commit id: 40 lowercase hex digits.
pub fn is_commit(value: &str) -> bool { value.len() == 40 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) }

/// `page` (1-based, default 1) and `per_page` (default 20, at most 50) of a checkpoint list.
pub fn page(args: &Value) -> Result<(u64, u64), String> {
    let whole = |key: &str, least: u64, most: u64, default: u64| match &args[key] {
        Value::Null => Ok(default),
        v => v.as_u64().or_else(|| v.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f < 9e15).map(|f| f as u64)).filter(|n| (least..=most).contains(n)).ok_or_else(|| format!("Invalid {key}")),
    };
    Ok((whole("page", 1, MAX_PAGE, 1)?, whole("per_page", 1, MAX, DEFAULT)?))
}

/// What turning the project into the older version changes: `checkpoint` and `current` are {path: sha256} of the older version and of the project now.
/// `changed`: both have the file, with different content; `added`: only the older version has it (restoring brings it back); `removed`: only the
/// project has it (restoring the whole version removes it; restoring a single file never does). Sorted like JavaScript sorts paths.
pub fn changes(args: &Value) -> Result<Value, String> {
    let digests = |key: &str| -> Result<BTreeMap<&str, &str>, String> {
        let map = args[key].as_object().filter(|m| m.len() <= MAX_FILES).ok_or("Invalid file list")?;
        map.iter().map(|(p, h)| Ok((p.as_str(), h.as_str().filter(|h| is_sha256(h) && safe_path(p)).ok_or("Invalid file list")?))).collect()
    };
    let (older, now) = (digests("checkpoint")?, digests("current")?);
    let mut rows: Vec<(&str, &str)> = older.iter().filter_map(|(p, h)| match now.get(p) { None => Some((*p, "added")), Some(n) if n != h => Some((*p, "changed")), _ => None })
        .chain(now.keys().filter(|p| !older.contains_key(*p)).map(|p| (*p, "removed"))).collect();
    rows.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    Ok(json!({"changes": rows.iter().map(|(path, status)| json!({"path": path, "status": status})).collect::<Vec<_>>()}))
}

pub fn call(name: &str, args: &Value) -> crate::Output {
    let value = match name {
        "limits" => json!({"default": DEFAULT, "max": MAX, "max_read": MAX_READ, "max_proposed": MAX_PROPOSED}),
        "page" => { let (page, per_page) = page(args)?; json!({"page": page, "per_page": per_page}) }
        "changes" => changes(args)?,
        _ => return Err(format!("Unknown github operation: history_{name}")),
    };
    Ok((value, Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn h(c: char) -> String { c.to_string().repeat(64) }

    #[test]
    fn a_page_defaults_to_twenty_and_is_bounded() {
        assert_eq!(page(&json!({})), Ok((1, 20)));
        assert_eq!(page(&json!({"page": 3, "per_page": 50.0})), Ok((3, 50)));
        for (key, bad) in [("page", json!(0)), ("page", json!(1001)), ("page", json!(-1)), ("page", json!(1.5)), ("page", json!("2")), ("per_page", json!(0)), ("per_page", json!(51))] {
            assert_eq!(page(&json!({key: bad.clone()})).unwrap_err(), format!("Invalid {key}"), "{key} {bad}");
        }
        assert_eq!(page(&json!({"per_page": null})), Ok((1, 20)), "null means the default");
        assert_eq!(call("limits", &json!({})).unwrap().0, json!({"default": 20, "max": 50, "max_read": 2097152, "max_proposed": 50}));
    }

    #[test]
    fn commit_ids_are_forty_lowercase_hex_digits() {
        assert!(is_commit(&"a".repeat(40)) && is_commit("0123456789abcdef0123456789abcdef01234567"));
        for bad in ["", "a", &"A".repeat(40), &"a".repeat(39), &"a".repeat(41), &"g".repeat(40), "main", "HEAD~1"] { assert!(!is_commit(bad), "{bad}"); }
    }

    #[test]
    fn the_changes_name_what_a_restore_would_do() {
        let older = json!({"main.tex": h('1'), "figs/a.png": h('2'), "ü.tex": h('3'), "same.tex": h('4')});
        let now = json!({"main.tex": h('9'), "new.tex": h('5'), "ü.tex": h('3'), "same.tex": h('4')});
        let got = changes(&json!({"checkpoint": older, "current": now})).unwrap();
        assert_eq!(got["changes"], json!([{"path": "figs/a.png", "status": "added"}, {"path": "main.tex", "status": "changed"}, {"path": "new.tex", "status": "removed"}]));
        assert_eq!(changes(&json!({"checkpoint": {}, "current": {}})).unwrap()["changes"], json!([]));
        assert_eq!(changes(&json!({"checkpoint": now, "current": now})).unwrap()["changes"], json!([]));
    }

    #[test]
    fn hostile_file_lists_are_refused() {
        let ok = json!({"a.tex": h('1')});
        for bad in [json!({"../x": h('1')}), json!({"a.tex": "xyz"}), json!({"a.tex": 5}), json!({"a\\b": h('1')}), json!({"/abs": h('1')}), json!([1]), Value::Null] {
            assert_eq!(changes(&json!({"checkpoint": bad.clone(), "current": ok})).unwrap_err(), "Invalid file list", "{bad}");
            assert_eq!(changes(&json!({"checkpoint": ok, "current": bad})).unwrap_err(), "Invalid file list");
        }
        let many: serde_json::Map<String, Value> = (0..=MAX_FILES).map(|i| (format!("f{i}.tex"), json!(h('1')))).collect();
        assert_eq!(changes(&json!({"checkpoint": many, "current": ok})).unwrap_err(), "Invalid file list");
        assert!(call("nope", &json!({})).is_err());
    }
}
