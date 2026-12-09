// SPDX-License-Identifier: AGPL-3.0-only
//! Takes servers."latex-local" out of VS Code's mcp.json (JSON with comments), leaving every other byte as it was.
//! Adding is done by VS Code's own `code --add-mcp`; it has no command for removal.
use std::{fs, path::Path};

const ENTRY: &str = "latex-local";
const DEEPEST: usize = 64;

struct Member { key: String, start: usize, value: (usize, usize) }
struct Parser<'a> { text: &'a [u8], at: usize }
type Parsed<T> = Result<T, String>;

impl Parser<'_> {
    fn bad<T>(&self) -> Parsed<T> { Err("The VS Code MCP file does not parse; it was left as it was".into()) }
    fn peek(&self) -> Option<u8> { self.text.get(self.at).copied() }
    fn space(&mut self) -> Parsed<()> {
        loop {
            match self.peek() {
                Some(b' ' | b'\t' | b'\r' | b'\n') => self.at += 1,
                Some(b'/') if self.text[self.at..].starts_with(b"//") => while self.peek().is_some_and(|b| b != b'\n') { self.at += 1; },
                Some(b'/') if self.text[self.at..].starts_with(b"/*") => match self.text[self.at + 2..].windows(2).position(|pair| pair == b"*/") { Some(end) => self.at += end + 4, None => return self.bad() },
                _ => return Ok(()),
            }
        }
    }
    fn string(&mut self) -> Parsed<String> {
        let start = self.at;
        if self.peek() != Some(b'"') { return self.bad(); }
        self.at += 1;
        loop {
            match self.peek() { Some(b'"') => break, Some(b'\\') => self.at += 2, Some(_) => self.at += 1, None => return self.bad() }
        }
        self.at += 1;
        serde_json::from_slice(&self.text[start..self.at]).or_else(|_| self.bad())
    }
    fn value(&mut self, depth: usize) -> Parsed<()> {
        if depth > DEEPEST { return self.bad(); }
        match self.peek() {
            Some(b'{') => self.object(depth).map(|_| ()),
            Some(b'[') => {
                self.at += 1;
                loop {
                    self.space()?;
                    if self.peek() == Some(b']') { self.at += 1; return Ok(()); }
                    self.value(depth + 1)?; self.space()?;
                    match self.peek() { Some(b',') => self.at += 1, Some(b']') => (), _ => return self.bad() }
                }
            }
            Some(b'"') => self.string().map(|_| ()),
            _ => {
                let start = self.at;
                while self.peek().is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')) { self.at += 1; }
                if serde_json::from_slice::<serde_json::Value>(&self.text[start..self.at]).is_ok() { Ok(()) } else { self.bad() }
            }
        }
    }
    fn object(&mut self, depth: usize) -> Parsed<Vec<Member>> {
        if depth > DEEPEST || self.peek() != Some(b'{') { return self.bad(); }
        self.at += 1;
        let mut members = vec![];
        loop {
            self.space()?;
            if self.peek() == Some(b'}') { self.at += 1; return Ok(members); }
            let start = self.at;
            let key = self.string()?;
            self.space()?;
            if self.peek() != Some(b':') { return self.bad(); }
            self.at += 1; self.space()?;
            let from = self.at;
            self.value(depth + 1)?;
            members.push(Member { key, start, value: (from, self.at) });
            self.space()?;
            match self.peek() { Some(b',') => self.at += 1, Some(b'}') => (), _ => return self.bad() }
        }
    }
}

fn members(text: &[u8], at: usize) -> Parsed<(Vec<Member>, usize)> { let mut parser = Parser { text, at }; let list = parser.object(0)?; Ok((list, parser.at)) }

/// The file without our entry; None when there is nothing to remove.
fn without(text: &[u8]) -> Parsed<Option<Vec<u8>>> {
    let mut start = Parser { text, at: if text.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 } };
    start.space()?;
    if start.at == text.len() { return Ok(None); }
    let (top, end) = members(text, start.at)?;
    let mut rest = Parser { text, at: end }; rest.space()?;
    if rest.at != text.len() { return rest.bad(); }
    let named: Vec<_> = top.iter().filter(|member| member.key == "servers").collect();
    if named.len() > 1 { return rest.bad(); }
    let Some(servers) = named.first().filter(|member| text[member.value.0] == b'{') else { return Ok(None) };
    let (list, _) = members(text, servers.value.0)?;
    let ours: Vec<_> = (0..list.len()).filter(|i| list[*i].key == ENTRY).collect();
    let [index] = ours[..] else { return if ours.is_empty() { Ok(None) } else { rest.bad() } };
    // From the entry to its comma; for the last entry also the comma before it. Comments outside that stay.
    let mut after = Parser { text, at: list[index].value.1 }; after.space()?;
    let (mut from, mut to) = (list[index].start, list[index].value.1);
    let mut out = text.to_vec();
    if text[after.at] == b',' { out.remove(after.at); if after.at == to { while to < out.len() && matches!(out[to], b' ' | b'\t') { to += 1; } } }
    else if index > 0 {
        let mut before = Parser { text, at: list[index - 1].value.1 }; before.space()?;
        out.remove(before.at); from -= 1; to -= 1;
    }
    while from > 0 && matches!(out[from - 1], b' ' | b'\t') { from -= 1; }
    if from > 0 && out[from - 1] == b'\n' && out.get(to).is_some_and(|b| matches!(b, b'\r' | b'\n')) { from -= if from > 1 && out[from - 2] == b'\r' { 2 } else { 1 }; } // its own lines go with it
    out.drain(from..to);
    if without(&out)?.is_some() { return rest.bad(); } // still parses, and the entry is gone
    Ok(Some(out))
}

pub fn remove_entry(path: &Path) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) { Ok(meta) => meta, Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()), Err(_) => return Err("The VS Code MCP file is unavailable".into()) };
    if !meta.is_file() || meta.len() > 4 * 1024 * 1024 { return Err("The VS Code MCP file is not an ordinary file; it was left as it was".into()); }
    let old = fs::read(path).map_err(|_| "The VS Code MCP file is unavailable")?;
    match without(&old)? { Some(new) => super::socket::replace_file(path, &old, &new), None => Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::without;
    fn gone(text: &str) -> Option<String> { without(text.as_bytes()).unwrap().map(|bytes| String::from_utf8(bytes).unwrap()) }

    #[test]
    fn removes_only_our_entry() {
        assert_eq!(gone("{\"servers\":{\"latex-local\":{\"a\":1}}}").unwrap(), "{\"servers\":{}}");
        assert_eq!(gone("{\"servers\":{\"a\":1,\"latex-local\":{}}}").unwrap(), "{\"servers\":{\"a\":1}}");
        assert_eq!(gone("{\"servers\":{\"latex-local\":{},\"a\":1}}").unwrap(), "{\"servers\":{\"a\":1}}");
        assert_eq!(gone("{\"servers\":{\"a\":1,\"latex-local\":{},}}").unwrap(), "{\"servers\":{\"a\":1,}}");
        let text = "\u{feff}// top\r\n{\r\n\t\"inputs\": [1, 2,],\r\n\t\"servers\": { // mine\r\n\t\t\"a\": {\"env\": {\"K\": \"x // not a comment\"}}, /* keep */\r\n\t\t\"latex-local\": {\"command\": \"/x y\", \"args\": [\"mcp\"]}\r\n\t}\r\n}\r\n";
        let out = gone(text).unwrap();
        for kept in ["// top", "// mine", "/* keep */", "\"K\": \"x // not a comment\"", "\"inputs\": [1, 2,]"] { assert!(out.contains(kept), "{kept}: {out}"); }
        assert!(!out.contains("latex-local"));
        // The name elsewhere is someone else's.
        assert_eq!(gone("{\"latex-local\":1,\"servers\":{\"a\":{\"latex-local\":2}}}"), None);
        for none in ["", " // only a comment", "{}", "{\"servers\":{}}", "{\"servers\":[]}"] { assert_eq!(gone(none), None); }
    }

    #[test]
    fn refuses_what_does_not_parse() {
        for bad in ["{", "{\"servers\":{\"latex-local\":{}}", "{\"servers\":{\"latex-local\":{}}}x", "{\"a\" 1}", "{\"a\":01x}", "/*", "{\"servers\":{},\"servers\":{\"latex-local\":1}}", "{\"servers\":{\"latex-local\":1,\"latex-local\":2}}", "{\"a\":\"\\"] { assert!(without(bad.as_bytes()).is_err(), "{bad}"); }
        assert!(without(("[".repeat(5000) + &"]".repeat(5000)).as_bytes()).is_err());
    }

    #[test]
    fn file_is_replaced_whole_or_left_alone() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let folder = std::env::temp_dir().join(format!("latex-agent-{}", super::super::socket::random().unwrap()));
        fs::create_dir(&folder).unwrap();
        let path = folder.join("mcp.json");
        super::remove_entry(&path).unwrap(); // nothing there
        fs::write(&path, "{\"servers\":{\"latex-local\":{},\"k\":1}}").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        super::remove_entry(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"servers\":{\"k\":1}}");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
        fs::write(&path, "{bad").unwrap();
        assert!(super::remove_entry(&path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{bad");
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1, "no copy stays behind");
        fs::remove_dir_all(folder).unwrap();
    }
}
