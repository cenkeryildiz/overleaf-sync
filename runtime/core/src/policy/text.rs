// SPDX-License-Identifier: AGPL-3.0-only
//! Text rules the policies share. Lengths count UTF-16 units (what JavaScript's `.length` counts), so limits mean the same in both hosts.
use serde_json::Value;

pub fn units(text: &str) -> usize { text.encode_utf16().count() }

/// Unicode category Cf (format characters). The table follows Unicode 16; a host's regex engine may know a newer version.
pub fn is_format(c: char) -> bool {
    matches!(c as u32, 0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x890..=0x891 | 0x8E2 | 0x180E | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064
        | 0x2066..=0x206F | 0xFEFF | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F)
}
/// Control (Cc) or format (Cf): invisible characters that must not appear in names that travel in a shared log.
pub fn is_hidden(c: char) -> bool { c.is_control() || is_format(c) }

/// A display name: hidden characters removed, trimmed, at most `max` characters; `fallback` when nothing is left.
pub fn label(raw: &str, max: usize, fallback: &str) -> String {
    let clean: String = raw.chars().filter(|c| !is_hidden(*c)).collect();
    let name: String = clean.trim().chars().take(max).collect();
    if name.is_empty() { fallback.into() } else { name }
}

/// An integer JavaScript calls safe (|n| <= 2^53 - 1); `5.0` counts as 5 like it does after JSON.parse.
pub fn safe_int(value: &Value) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    match value {
        Value::Number(n) => n.as_i64().filter(|i| i.unsigned_abs() <= MAX as u64).or_else(|| n.as_f64().filter(|f| f.fract() == 0.0 && f.abs() <= MAX).map(|f| f as i64)),
        _ => None,
    }
}
