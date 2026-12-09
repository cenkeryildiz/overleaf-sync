// SPDX-License-Identifier: AGPL-3.0-only
//! latex-core: the rules LaTeX Local applies in the browser (as WebAssembly, through `core.mjs`) and in the native helpers (as a
//! path dependency). One call shape for every operation: `dispatch(op, args, bytes)` returns a JSON value and optional bytes.
//! Errors are plain messages for the person; no panics cross the boundary (release builds abort on panic).
use serde_json::Value;

pub mod zip;       // RC-01 import/export: ZIP entry validation and bounded processing
pub mod synctex;   // RC-02 source <-> PDF navigation: SyncTeX parse, index, lookup
pub mod transfer;  // RC-03 transfer and integrity: manifests, chunks, hashes
pub mod store;     // RC-04 persistence and recovery: schema, generation/ownership checks, recovery decisions
pub mod collab;    // RC-05 collaboration: message validation, coordinator/owner transitions
pub mod policy;    // RC-06 permissions and agent authorization
pub mod github;    // RC-07 GitHub snapshots: manifest, digest, review-log checks
pub mod binding;   // GH-04 project binding: marker schema, repository links by stable ids, what may be opened or linked
pub mod pkg;       // RC-08 TeX package installer: tlpdb, tar, OpenPGP packets
pub mod ot;        // RC-09 live-edit merging (operational transform) and reconnect conflict planning
#[cfg(target_arch = "wasm32")]
mod wasm;

/// What an operation returns: a JSON result and, for byte-producing operations, raw bytes (empty otherwise).
pub type Output = Result<(Value, Vec<u8>), String>;

/// Routes `"<module>.<name>"` to its module. Each module's `call` answers `Err` for names it does not know.
pub fn dispatch(op: &str, args: &Value, bytes: &[u8]) -> Output {
    let (module, name) = op.split_once('.').ok_or("Unknown core operation")?;
    match module {
        "zip" => zip::call(name, args, bytes),
        "synctex" => synctex::call(name, args, bytes),
        "transfer" => transfer::call(name, args, bytes),
        "store" => store::call(name, args, bytes),
        "collab" => collab::call(name, args, bytes),
        "policy" => policy::call(name, args, bytes),
        "github" => github::call(name, args, bytes),
        "binding" => binding::call(name, args, bytes),
        "pkg" => pkg::call(name, args, bytes),
        "ot" => ot::call(name, args, bytes),
        "core" if name == "version" => Ok((serde_json::json!({"version": env!("CARGO_PKG_VERSION")}), Vec::new())),
        _ => Err("Unknown core operation".into()),
    }
}

/// Lowercase hex SHA-256, shared by every module.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routes_and_refuses_unknown() {
        assert_eq!(dispatch("core.version", &Value::Null, &[]).unwrap().0["version"], "0.1.0");
        assert!(dispatch("nope", &Value::Null, &[]).is_err());
        assert!(dispatch("zip.nope", &Value::Null, &[]).is_err());
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
