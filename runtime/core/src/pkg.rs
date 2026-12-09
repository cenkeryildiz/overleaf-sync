// SPDX-License-Identifier: AGPL-3.0-only
//! Owned by its RC agent: see docs/COLLABORATIVE_LATEX_PLAN.md section 6.4 (RC-08).
use serde_json::Value;

pub fn call(name: &str, _args: &Value, _bytes: &[u8]) -> crate::Output {
    match name { _ => Err(format!("Unknown pkg operation: {name}")) }
}
