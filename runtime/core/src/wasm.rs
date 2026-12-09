// SPDX-License-Identifier: AGPL-3.0-only
//! The WebAssembly boundary, no bindgen: the host allocates input in linear memory, calls `core_call`, reads the output frame and frees it.
//! Frame (both directions): u32 LE length of a UTF-8 JSON header, the header, then raw bytes.
//! Input header: {"op": "<module>.<name>", "args": ...}. Output header: {"ok": value} or {"err": "message"}.
use serde_json::{json, Value};

#[no_mangle]
pub extern "C" fn core_alloc(len: usize) -> *mut u8 { let mut v = Vec::<u8>::with_capacity(len.max(1)); let p = v.as_mut_ptr(); std::mem::forget(v); p }
/// # Safety: `ptr`/`cap` must come from `core_alloc` (or a returned frame) and be freed once.
#[no_mangle]
pub unsafe extern "C" fn core_free(ptr: *mut u8, cap: usize) { drop(Vec::from_raw_parts(ptr, 0, cap.max(1))); }

fn frame(header: &Value, bytes: &[u8]) -> Vec<u8> {
    let h = header.to_string(); let mut out = Vec::with_capacity(4 + h.len() + bytes.len());
    out.extend_from_slice(&(h.len() as u32).to_le_bytes()); out.extend_from_slice(h.as_bytes()); out.extend_from_slice(bytes); out
}
fn run(input: &[u8]) -> Vec<u8> {
    let parsed = (|| -> Result<(String, Value, &[u8]), String> {
        let n = u32::from_le_bytes(input.get(..4).ok_or("Invalid core frame")?.try_into().unwrap()) as usize;
        let header: Value = serde_json::from_slice(input.get(4..4 + n).ok_or("Invalid core frame")?).map_err(|_| "Invalid core frame")?;
        Ok((header["op"].as_str().ok_or("Invalid core frame")?.to_owned(), header["args"].clone(), &input[4 + n..]))
    })();
    match parsed.and_then(|(op, args, bytes)| crate::dispatch(&op, &args, bytes)) {
        Ok((value, bytes)) => frame(&json!({"ok": value}), &bytes),
        Err(message) => frame(&json!({"err": message}), &[]),
    }
}
/// Consumes the input buffer (freed here) and returns the output frame packed as (ptr << 32) | len; its capacity equals len.
/// # Safety: `ptr`/`len` must be a buffer from `core_alloc(len)` filled by the host.
#[no_mangle]
pub unsafe extern "C" fn core_call(ptr: *mut u8, len: usize) -> u64 {
    let input = Vec::from_raw_parts(ptr, len, len.max(1));
    let mut out = run(&input).into_boxed_slice(); drop(input);
    let (p, n) = (out.as_mut_ptr(), out.len()); std::mem::forget(out);
    ((p as u64) << 32) | n as u64
}
