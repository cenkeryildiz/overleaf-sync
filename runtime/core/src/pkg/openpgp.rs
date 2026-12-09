// SPDX-License-Identifier: AGPL-3.0-only
//! OpenPGP armor and packet parsing (a port of the parsing half of runtime/packages/openpgp.mjs). Only what TeX Live uses is
//! understood: v4 RSA keys and v4 RSA signatures. The SHA-1 key fingerprint and the RSA verification stay on Web Crypto in
//! JavaScript, so replies carry the bytes to hash/verify with and the parsed fields.
use serde_json::{json, Value};

const MAX_ARMOR: usize = 1 << 20;

fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }
fn js_space(c: char) -> bool { c.is_whitespace() || c == '\u{feff}' }

/// The body of the first armored block at or after `p` (just after "-----BEGIN PGP "): label line, header lines, blank line, then
/// everything up to the newline before an optional `=CRC` line and "-----END PGP ".
fn armor_body(text: &str, p: usize) -> Option<&str> {
    let b = text.as_bytes();
    let label = b[p..].iter().take_while(|c| c.is_ascii_uppercase() || **c == b' ').count();
    if label == 0 || !text[p + label..].starts_with("-----\n") { return None; }
    let mut at = p + label + 6;
    loop {   // header lines are non-empty; the first empty line ends them
        match b.get(at)? { b'\n' => { at += 1; break; } _ => at += text[at..].find('\n')? + 1 }
    }
    let mut from = at;
    loop {
        let nl = from + text[from..].find('\n')?; let after = nl + 1;
        if text[after..].starts_with("-----END PGP ") { return Some(&text[at..nl]); }
        if b.get(after) == Some(&b'=') { if let Some(e) = text[after..].find('\n') { if text[after + e + 1..].starts_with("-----END PGP ") { return Some(&text[at..nl]); } } }
        from = after;
    }
}

/// `atob`: whitespace already removed; padding optional; anything outside the alphabet is refused.
fn atob(s: &str) -> Result<Vec<u8>, String> {
    let bad = || "The string to be decoded is not correctly encoded.".to_string();
    let mut v = s.as_bytes();
    if v.len() % 4 == 0 { for _ in 0..2 { if let [rest @ .., b'='] = v { v = rest; } } }
    if v.len() % 4 == 1 { return Err(bad()); }
    let (mut out, mut acc, mut bits) = (Vec::with_capacity(v.len() * 3 / 4), 0u32, 0u32);
    for &c in v {
        let d = match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => return Err(bad()) };
        acc = (acc << 6) | d as u32; bits += 6;
        if bits >= 8 { bits -= 8; out.push((acc >> bits) as u8); acc &= (1 << bits) - 1; }
    }
    Ok(out)
}

pub fn dearmor(armored: &str) -> Result<Vec<u8>, String> {
    if armored.len() > MAX_ARMOR { return Err("Not an armored OpenPGP block".into()); }
    let text = armored.replace('\r', ""); let mut from = 0;
    while let Some(i) = text[from..].find("-----BEGIN PGP ") {
        let at = from + i;
        if let Some(body) = armor_body(&text, at + 15) { return atob(&body.chars().filter(|c| !js_space(*c)).collect::<String>()); }
        from = at + 1;
    }
    Err("Not an armored OpenPGP block".into())
}

/// Every packet as (tag, body); the first malformed packet is an error, as a stream is not trusted beyond it.
fn packets(bytes: &[u8]) -> Result<Vec<(u8, &[u8])>, String> {
    let (mut out, mut at) = (Vec::new(), 0usize);
    let truncated = || "Truncated OpenPGP packet".to_string();
    while at < bytes.len() {
        let head = bytes[at]; at += 1;
        if head & 0x80 == 0 { return Err("Corrupt OpenPGP packet".into()); }
        let (tag, length) = if head & 0x40 != 0 {
            let o = *bytes.get(at).ok_or_else(truncated)?; at += 1;
            let length = match o {
                0..=191 => o as usize,
                192..=223 => { let n = *bytes.get(at).ok_or_else(truncated)?; at += 1; ((o as usize - 192) << 8) + n as usize + 192 }
                255 => { let n = bytes.get(at..at + 4).ok_or_else(truncated)?; at += 4; u32::from_be_bytes(n.try_into().unwrap()) as usize }
                _ => return Err("Partial OpenPGP lengths are not supported".into()),
            };
            (head & 0x3f, length)
        } else {
            let n = match head & 3 { 0 => 1, 1 => 2, 2 => 4, _ => return Err("Indeterminate OpenPGP length".into()) };
            let field = bytes.get(at..at + n).ok_or_else(truncated)?; at += n;
            ((head >> 2) & 0x0f, field.iter().fold(0usize, |l, &b| l.saturating_mul(256).saturating_add(b as usize)))
        };
        let end = at.checked_add(length).filter(|&e| e <= bytes.len()).ok_or_else(truncated)?;
        out.push((tag, &bytes[at..end])); at = end;
    }
    Ok(out)
}
/// A multiprecision integer at `at`: (start, end) of its value bytes inside `b`, or None when it runs past the data.
fn mpi(b: &[u8], at: usize) -> Option<(usize, usize)> {
    let bits = ((*b.get(at)? as usize) << 8) | *b.get(at + 1)? as usize; let end = at + 2 + bits.div_ceil(8);
    (end <= b.len()).then_some((at + 2, end))
}

/// RSA keys (primary and subkeys): JSON [{o, f, n, e}] and bytes = per key [framed packet (0x99 + length + body)][n][e] with those lengths.
fn keys(args: &Value) -> crate::Output {
    let raw = dearmor(args["armored"].as_str().ok_or("Not an armored OpenPGP block")?)?;
    let (mut list, mut bytes) = (Vec::new(), Vec::new());
    for (tag, body) in packets(&raw)? {
        if (tag != 6 && tag != 14) || body.first() != Some(&4) || !matches!(body.get(5), Some(1) | Some(3)) { continue; }
        let Some((ns, ne)) = mpi(body, 6) else { continue }; let Some((es, ee)) = mpi(body, ne) else { continue };
        let o = bytes.len();
        bytes.extend_from_slice(&[0x99, (body.len() >> 8) as u8, body.len() as u8]); bytes.extend_from_slice(body); bytes.extend_from_slice(&body[ns..ne]); bytes.extend_from_slice(&body[es..ee]);
        list.push(json!({ "o": o, "f": 3 + body.len(), "n": ne - ns, "e": ee - es }));
    }
    Ok((json!({ "keys": list }), bytes))
}

/// The first signature packet: JSON {type, hash, issuer, hashedEnd}; bytes = the hashed prefix of the packet, then the RSA value.
fn signature(args: &Value) -> crate::Output {
    let raw = dearmor(args["armored"].as_str().ok_or("Not an armored OpenPGP block")?)?;
    let all = packets(&raw)?; let sig = all.iter().find(|p| p.0 == 2).map(|p| p.1);
    let sig = match sig { Some(s) if s.first() == Some(&4) => s, _ => return Err("Unsupported signature version".into()) };
    let unsupported = || "Unsupported signature algorithm".to_string();
    let (kind, algo, hash_id) = (*sig.get(1).ok_or_else(unsupported)?, *sig.get(2).ok_or_else(unsupported)?, *sig.get(3).ok_or_else(unsupported)?);
    let hash = match hash_id { 8 => "SHA-256", 9 => "SHA-384", 10 => "SHA-512", _ => return Err(unsupported()) };
    if ![1, 3].contains(&algo) || ![0, 1].contains(&kind) { return Err(unsupported()); }
    let word = |at: usize| ((*sig.get(at).unwrap_or(&0) as usize) << 8) | *sig.get(at + 1).unwrap_or(&0) as usize;
    let hashed_end = 6 + word(4); let after = hashed_end + 2 + word(hashed_end);
    let mut issuer: Option<String> = None;   // issuer fingerprint (33) or key ID (16) subpacket, hashed or not
    for (from, to) in [(6, hashed_end), (hashed_end + 2, after)] {
        let mut at = from;
        while at < to {
            let Some(&first) = sig.get(at) else { break }; at += 1;
            let len = match first {
                192..=254 => { let Some(&n) = sig.get(at) else { break }; at += 1; ((first as usize - 192) << 8) + n as usize + 192 }
                255 => { let Some(n) = sig.get(at..at + 4) else { break }; at += 4; u32::from_be_bytes(n.try_into().unwrap()) as usize }
                _ => first as usize,
            };
            let Some(&k) = sig.get(at) else { break };
            let end = at.saturating_add(len).min(sig.len()); let data = &sig[(at + 1).min(end)..end]; at = at.saturating_add(len);
            if k & 0x7f == 33 && data.first() == Some(&4) { issuer = Some(hex(&data[1..])); } else if k & 0x7f == 16 && issuer.is_none() { issuer = Some(hex(data)); }
        }
    }
    let value = mpi(sig, after + 2).map_or(&[][..], |(s, e)| &sig[s..e]);
    let mut bytes = sig[..hashed_end.min(sig.len())].to_vec(); bytes.extend_from_slice(value);
    Ok((json!({ "type": kind, "hash": hash, "issuer": issuer, "hashedEnd": hashed_end, "hashed": hashed_end.min(sig.len()) }), bytes))
}

pub fn call(name: &str, args: &Value) -> crate::Output {
    match name {
        "dearmor" => Ok((Value::Null, dearmor(args["armored"].as_str().ok_or("Not an armored OpenPGP block")?)?)),
        "keys" => keys(args),
        "signature" => signature(args),
        _ => Err(format!("Unknown pkg operation: pgp_{name}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn b64(b: &[u8]) -> String {
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        b.chunks(3).map(|c| { let n = c.iter().enumerate().fold(0u32, |a, (i, &x)| a | (x as u32) << (16 - 8 * i)); (0..=c.len()).map(|i| T[(n >> (18 - 6 * i) & 63) as usize] as char).chain(std::iter::repeat('=').take(3 - c.len())).collect::<String>() }).collect()
    }
    fn armor(raw: &[u8]) -> String { format!("-----BEGIN PGP PUBLIC KEY BLOCK-----\nVersion: x\n\n{}\n=ABCD\n-----END PGP PUBLIC KEY BLOCK-----\n", b64(raw)) }
    fn mpi_bytes(v: &[u8]) -> Vec<u8> { let bits = (v.len() * 8 - v[0].leading_zeros() as usize) as u16; let mut o = bits.to_be_bytes().to_vec(); o.extend_from_slice(v); o }

    #[test]
    fn dearmors_with_and_without_crc_and_refuses_garbage() {
        assert_eq!(dearmor(&armor(b"hello world!!")).unwrap(), b"hello world!!");
        assert_eq!(dearmor("-----BEGIN PGP SIGNATURE-----\r\n\r\naGk=\r\n-----END PGP SIGNATURE-----").unwrap(), b"hi", "no CRC line, CRLF line ends");
        for bad in ["not armored", "-----BEGIN PGP X-----\nHeader: 1\n-----END PGP X-----", "-----BEGIN PGP X-----\n\n@@@@\n-----END PGP X-----", "-----BEGIN PGP X-----\n\nabcde\n-----END PGP X-----", ""] { assert!(dearmor(bad).is_err(), "{bad}"); }
        assert_eq!(dearmor("not armored").unwrap_err(), "Not an armored OpenPGP block");
        assert!(dearmor(&"a".repeat(MAX_ARMOR + 1)).is_err());
    }
    #[test]
    fn parses_rsa_key_packets_and_skips_others() {
        let mut body = vec![4, 0, 0, 0, 0, 1]; body.extend(mpi_bytes(&[0xc1, 2, 3, 4])); body.extend(mpi_bytes(&[1, 0, 1]));
        let mut raw = vec![0xc6, body.len() as u8]; raw.extend(&body);
        let mut dsa = vec![4, 0, 0, 0, 0, 17]; dsa.extend(mpi_bytes(&[5])); raw.extend([0xc6, dsa.len() as u8]); raw.extend(&dsa);
        raw.extend([0xb4, 3, b'a', b'b', b'c']);   // old-format user id: ignored
        let (v, bytes) = keys(&json!({ "armored": armor(&raw) })).unwrap();
        assert_eq!(v["keys"].as_array().unwrap().len(), 1); let k = &v["keys"][0];
        assert_eq!((k["f"].as_u64(), k["n"].as_u64(), k["e"].as_u64()), (Some(3 + body.len() as u64), Some(4), Some(3)));
        assert_eq!(&bytes[..3], &[0x99, 0, body.len() as u8]); assert_eq!(&bytes[bytes.len() - 7..], &[0xc1, 2, 3, 4, 1, 0, 1]);
        let mut cut = body.clone(); cut.truncate(cut.len() - 2); let mut r2 = vec![0xc6, cut.len() as u8]; r2.extend(&cut);
        assert_eq!(keys(&json!({ "armored": armor(&r2) })).unwrap().0["keys"].as_array().unwrap().len(), 0, "a key whose integers run past the packet is skipped");
    }
    #[test]
    fn parses_signature_fields_and_refuses_unsupported_ones() {
        let issuer = [0xabu8; 20];
        let mut hashed = vec![22, 33, 4]; hashed.extend(issuer);   // issuer fingerprint subpacket
        let mut sig = vec![4, 0, 1, 10, 0, hashed.len() as u8]; sig.extend(&hashed); sig.extend([0, 0, 0xde, 0xad]); sig.extend(mpi_bytes(&[0x80, 1, 2]));
        let mut raw = vec![0xc2, sig.len() as u8]; raw.extend(&sig);
        let (v, bytes) = signature(&json!({ "armored": armor(&raw) })).unwrap();
        assert_eq!((v["hash"].as_str(), v["type"].as_u64(), v["hashedEnd"].as_u64()), (Some("SHA-512"), Some(0), Some(6 + hashed.len() as u64)));
        assert_eq!(v["issuer"].as_str().unwrap(), "ab".repeat(20)); assert_eq!(&bytes[bytes.len() - 3..], &[0x80, 1, 2]); assert_eq!(bytes.len(), 6 + hashed.len() + 3);
        let mut other = sig.clone(); other[3] = 2; let mut r = vec![0xc2, other.len() as u8]; r.extend(&other);
        assert_eq!(signature(&json!({ "armored": armor(&r) })).unwrap_err(), "Unsupported signature algorithm");
        let mut v3 = sig.clone(); v3[0] = 3; let mut r = vec![0xc2, v3.len() as u8]; r.extend(&v3);
        assert_eq!(signature(&json!({ "armored": armor(&r) })).unwrap_err(), "Unsupported signature version");
        assert_eq!(signature(&json!({ "armored": armor(&[0xb4, 1, 1]) })).unwrap_err(), "Unsupported signature version", "no signature packet");
    }
    #[test]
    fn malformed_packets_are_refused() {
        for (raw, why) in [(vec![0x01u8], "Corrupt OpenPGP packet"), (vec![0xc2, 5, 1], "Truncated OpenPGP packet"), (vec![0xc2], "Truncated OpenPGP packet"), (vec![0xc2, 255, 0, 0], "Truncated OpenPGP packet"), (vec![0xc2, 255, 0xff, 0xff, 0xff, 0xff], "Truncated OpenPGP packet"),
            (vec![0xc2, 224], "Partial OpenPGP lengths are not supported"), (vec![0x83], "Indeterminate OpenPGP length"), (vec![0x80], "Truncated OpenPGP packet")] {
            assert_eq!(packets(&raw).err().unwrap(), why, "{raw:?}");
        }
        assert_eq!(packets(&[0xc2, 192, 0, 9]).err().unwrap(), "Truncated OpenPGP packet");   // two-byte length 192 > data
        assert!(call("keys", &json!({ "armored": armor(&[0xc2, 9]) })).is_err());
    }
}
