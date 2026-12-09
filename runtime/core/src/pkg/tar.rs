// SPDX-License-Identifier: AGPL-3.0-only
//! Bounded ustar/GNU/pax reader for TeX Live package archives (a port of runtime/packages/tar.mjs). Regular files only; links,
//! devices, absolute paths, `..`, backslashes and NULs are refused, as are archives over the file/byte limits. The reply is the
//! list of {path, offset, length} into the archive the caller sent; the caller slices its own copy, so no file bytes come back.
use serde_json::{json, Value};

const CORRUPT: &str = "Corrupt archive header";
const DEFAULT_FILES: u64 = 5000;
const DEFAULT_BYTES: u64 = 256 * 1024 * 1024;

/// Text of a header field: up to the first NUL.
fn field(b: &[u8], from: usize, len: usize) -> String {
    let s = &b[from..from + len];
    String::from_utf8_lossy(&s[..s.iter().position(|&c| c == 0).unwrap_or(len)]).into_owned()
}
fn octal(b: &[u8], from: usize, len: usize) -> Result<u64, String> {
    let s = field(b, from, len); let s = s.trim();
    if !s.bytes().all(|c| (b'0'..=b'7').contains(&c)) { return Err(CORRUPT.into()); }
    if s.is_empty() { Ok(0) } else { u64::from_str_radix(s, 8).map_err(|_| CORRUPT.into()) }
}
/// The first `<digits> path=<value>\n` record of a pax extended header.
fn pax_path(body: &[u8]) -> Option<String> {
    let mut start = 0;
    loop {
        let rest = &body[start..]; let digits = rest.iter().take_while(|c| c.is_ascii_digit()).count();
        if digits > 0 && rest[digits..].starts_with(b" path=") {
            let value = &rest[digits + 6..];
            if let Some(end) = value.iter().position(|&c| c == b'\n') { return Some(String::from_utf8_lossy(&value[..end]).into_owned()); }
        }
        start += rest.iter().position(|&c| c == b'\n')? + 1;
    }
}

pub struct Entry { pub path: String, pub offset: usize, pub len: usize }

pub fn read(bytes: &[u8], max_files: u64, max_bytes: u64) -> Result<Vec<Entry>, String> {
    let (mut files, mut at, mut total) = (Vec::new(), 0u64, 0u64);
    let (mut long_name, mut pax): (Option<String>, Option<String>) = (None, None);
    let len = bytes.len() as u64;
    while at + 512 <= len {
        let header = &bytes[at as usize..at as usize + 512];
        if header.iter().all(|&b| b == 0) { break; }
        let sum: u64 = header.iter().enumerate().map(|(i, &b)| if (148..156).contains(&i) { 32 } else { b as u64 }).sum();
        if sum != octal(header, 148, 8)? { return Err(CORRUPT.into()); }
        let size = octal(header, 124, 12)?; let kind = if header[156] == 0 { b'0' } else { header[156] }; let start = at + 512;
        if start + size > len { return Err("Truncated archive".into()); }
        let body = &bytes[start as usize..(start + size) as usize]; at = start + size.div_ceil(512) * 512;
        match kind {
            b'L' => { long_name = Some(field(body, 0, body.len())); continue; }
            b'x' => { pax = pax_path(body); continue; }
            b'g' => continue,
            _ => {}
        }
        let prefix = field(header, 345, 155);
        let name = pax.take().or_else(|| long_name.take()).unwrap_or_else(|| (if prefix.is_empty() { String::new() } else { prefix + "/" }) + &field(header, 0, 100));
        (long_name, pax) = (None, None);
        if kind == b'5' { continue; }
        if kind != b'0' && kind != b'7' { return Err(format!("Archive entry {} is not a regular file", super::clip(&name))); }
        if name.is_empty() || name.starts_with('/') || name.contains('\\') || name.contains('\0') || name.split('/').any(|p| p == "..") { return Err(format!("Archive path is not allowed: {}", super::clip(&name))); }
        total = total.saturating_add(size);
        if files.len() as u64 >= max_files || total > max_bytes { return Err("Archive exceeds the size limit".into()); }
        files.push(Entry { path: name.strip_prefix("./").unwrap_or(&name).to_owned(), offset: start as usize, len: size as usize });
    }
    Ok(files)
}

pub fn call(args: &Value, bytes: &[u8]) -> crate::Output {
    let limit = |key: &str, default: u64| args[key].as_f64().map_or(default, |v| v.max(0.0) as u64);
    let files = read(bytes, limit("maxFiles", DEFAULT_FILES), limit("maxBytes", DEFAULT_BYTES))?;
    Ok((json!({ "files": files.iter().map(|f| json!({ "path": f.path, "offset": f.offset, "length": f.len })).collect::<Vec<_>>() }), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(name: &str, data: &str, kind: u8, good_sum: bool) -> Vec<u8> {
        let mut h = [0u8; 512]; let put = |h: &mut [u8; 512], s: &str, at: usize| h[at..at + s.len()].copy_from_slice(s.as_bytes());
        put(&mut h, name, 0); put(&mut h, "0000644\0", 100); put(&mut h, &format!("{:011o}\0", data.len()), 124); put(&mut h, "        ", 148); h[156] = kind; put(&mut h, "ustar\0", 257);
        if good_sum { let s: u64 = h.iter().map(|&b| b as u64).sum(); put(&mut h, &format!("{s:06o}\0 "), 148); }
        let mut out = h.to_vec(); out.extend_from_slice(data.as_bytes()); out.resize(512 + data.len().div_ceil(512) * 512, 0); out
    }
    fn archive(parts: &[Vec<u8>]) -> Vec<u8> { let mut v: Vec<u8> = parts.concat(); v.extend(vec![0; 1024]); v }
    fn err(parts: &[Vec<u8>]) -> String { read(&archive(parts), 5000, 1 << 28).err().expect("refused") }

    #[test]
    fn reads_regular_files_long_names_and_pax_paths() {
        let a = archive(&[entry("texmf-dist/", "", b'5', true), entry("./texmf-dist/a.sty", "hello", b'0', true)]);
        let f = read(&a, 5000, 1 << 28).unwrap(); assert_eq!(f.len(), 1); assert_eq!(f[0].path, "texmf-dist/a.sty"); assert_eq!(&a[f[0].offset..f[0].offset + f[0].len], b"hello");
        let long = format!("texmf-dist/{}.sty", "x".repeat(150));
        assert_eq!(read(&archive(&[entry("././@LongLink", &long, b'L', true), entry("short", "y", b'0', true)]), 5000, 1 << 28).unwrap()[0].path, long);
        assert_eq!(read(&archive(&[entry("PaxHeader", "1 mtime=1\n27 path=texmf-dist/p/q.sty\n", b'x', true), entry("short", "y", b'7', true)]), 5000, 1 << 28).unwrap()[0].path, "texmf-dist/p/q.sty");
    }
    #[test]
    fn refuses_hostile_headers() {
        for (name, kind, why) in [("../evil", b'0', "not allowed"), ("/etc/evil", b'0', "not allowed"), ("a/../../b", b'0', "not allowed"), ("a\\b", b'0', "not allowed"), ("link", b'2', "not a regular file"), ("hard", b'1', "not a regular file"), ("dev", b'3', "not a regular file"), ("fifo", b'6', "not a regular file")] {
            assert!(err(&[entry(name, "x", kind, true)]).contains(why), "{name}");
        }
        assert_eq!(err(&[entry("a.sty", "x", b'0', false)]), CORRUPT);
        assert!(err(&[entry("1", "", b'L', true), entry("n", "z", b'0', true)]).contains("not allowed"), "an empty long name is refused, not replaced");
        assert!(err(&[entry("x", "6 path=a\0b\n", b'x', true), entry("n", "z", b'0', true)]).contains("not allowed"));
    }
    #[test]
    fn enforces_limits_truncation_and_corrupt_sizes() {
        let big = entry("texmf-dist/big", &"z".repeat(2000), b'0', true);
        assert_eq!(read(&archive(&[big.clone()]), 5000, 1000).err().unwrap(), "Archive exceeds the size limit");
        assert_eq!(read(&archive(&[entry("a", "1", b'0', true), entry("b", "2", b'0', true)]), 1, 1 << 28).err().unwrap(), "Archive exceeds the size limit");
        assert_eq!(read(&big[..700], 5000, 1 << 28).err().unwrap(), "Truncated archive");
        let mut bad = entry("a", "1", b'0', true); bad[124..135].copy_from_slice(b"77777777777"); let s: u64 = bad.iter().enumerate().take(512).map(|(i, &b)| if (148..156).contains(&i) { 32 } else { b as u64 }).sum(); bad[148..156].copy_from_slice(format!("{s:06o}\0 ").as_bytes());
        assert_eq!(read(&archive(&[bad]), 5000, u64::MAX).err().unwrap(), "Truncated archive", "a size beyond the data is never trusted");
        let mut letters = entry("a", "1", b'0', true); letters[124] = b'9'; assert!(read(&archive(&[letters]), 5000, 1 << 28).is_err());
        assert!(read(&[], 5000, 1 << 28).unwrap().is_empty() && read(&vec![0; 1024], 5000, 1 << 28).unwrap().is_empty());
        assert!(call(&json!({ "maxFiles": 1 }), &archive(&[entry("a", "1", b'0', true), entry("b", "2", b'0', true)])).is_err());
    }
}
