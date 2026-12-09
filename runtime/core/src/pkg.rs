// SPDX-License-Identifier: AGPL-3.0-only
//! RC-08 TeX package installer (section 6.4 of the plan): the bounded tar reader, the TeX Live package database (parse,
//! dependency closure, file index, support rules) and OpenPGP packet parsing. Decompression (xzwasm), fetch, IndexedDB and the
//! RSA verification on Web Crypto stay in JavaScript.
//! Operations: `pkg.tar_read`, `pkg.tlpdb_*` (a parsed database stays in this instance behind an id), `pkg.pgp_*`.
use serde_json::Value;

mod openpgp;
mod tar;
mod tlpdb;

pub fn call(name: &str, args: &Value, bytes: &[u8]) -> crate::Output {
    match name {
        "tar_read" => tar::call(args, bytes),
        n if n.starts_with("tlpdb_") => tlpdb::call(&n[6..], args, bytes),
        n if n.starts_with("pgp_") => openpgp::call(&n[4..], args),
        _ => Err(format!("Unknown pkg operation: {name}")),
    }
}

/// JavaScript's `String.prototype.slice(0, 80)`: 80 UTF-16 units, for the error messages the tests match.
fn clip(s: &str) -> String { String::from_utf16_lossy(&s.encode_utf16().take(80).collect::<Vec<_>>()) }

/// A JSON number the way JavaScript prints it: whole values without a fraction.
fn num(v: f64) -> Value { if v.fract() == 0.0 && v.abs() < 9e15 { Value::from(v as i64) } else { Value::from(v) } }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unknown_operations_are_refused() {
        assert!(call("nope", &Value::Null, &[]).is_err());
        assert!(call("tlpdb_nope", &Value::Null, &[]).is_err());
        assert!(call("pgp_nope", &Value::Null, &[]).is_err());
        assert_eq!(clip(&"x".repeat(100)).len(), 80);
    }
}
