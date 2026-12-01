// SPDX-License-Identifier: AGPL-3.0-only
//! The private socket directory, the peer check and bounded line reading shared by both sides.
use std::{ffi::CString, fs::{self, DirBuilder, File}, io::{self, Read}, time::{Duration, Instant},
    os::{fd::AsRawFd, unix::{ffi::OsStrExt, fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt}, net::{UnixListener, UnixStream}}}, path::{Path, PathBuf}};

/// Agent -> tab. Chrome accepts at most 1 MB per message from a native host.
pub const MAX_REQUEST: usize = 800_000;
/// Tab -> agent: a page image or a long file.
pub const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_PATH: usize = 103; // macOS sun_path without its terminator

fn me() -> u32 { unsafe { libc::geteuid() } }

/// The directory if it exists and is really ours: not a link, owned by this user, closed to everyone else.
pub fn directory(create: bool) -> Result<Option<PathBuf>, String> {
    let home = std::env::var_os("HOME").ok_or("Home folder unavailable")?;
    let path = Path::new(&home).join("Library/Application Support/LaTeX Local/agent");
    if create { DirBuilder::new().recursive(true).mode(0o700).create(&path).map_err(|_| "Agent folder unavailable")?; }
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Agent folder unavailable".into()),
    };
    if !meta.is_dir() || meta.uid() != me() || meta.permissions().mode() & 0o077 != 0 { return Err("The agent folder is not private to this user".into()); }
    Ok(Some(path))
}

/// Removes its socket file when dropped.
pub struct Bound { pub listener: UnixListener, path: PathBuf }
impl Drop for Bound { fn drop(&mut self) { let _ = fs::remove_file(&self.path); } }

pub fn bind() -> Result<Bound, String> {
    let path = directory(true)?.ok_or("Agent folder unavailable")?.join(format!("{}.sock", random()?));
    if path.as_os_str().as_bytes().len() > MAX_PATH { return Err("Your home folder's path is too long for a local agent connection".into()); }
    let listener = UnixListener::bind(&path).map_err(|_| "Agent connection unavailable")?;
    let bound = Bound { listener, path }; // the 0700 folder already keeps other users out while the mode is set
    fs::set_permissions(&bound.path, fs::Permissions::from_mode(0o600)).map_err(|_| "Agent connection unavailable")?;
    Ok(bound)
}

pub fn random() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom").and_then(|mut file| file.read_exact(&mut bytes)).map_err(|_| "Random source unavailable")?;
    Ok(format!("{:032x}", u128::from_ne_bytes(bytes)))
}

/// The other end must run as this user.
pub fn same_user(stream: &UnixStream) -> bool {
    let (mut uid, mut gid) = (0, 0);
    unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == me() }
}

/// Every live tab's connection. Files that are not our own sockets are ignored; sockets nobody listens on are removed.
pub fn connect_all() -> Result<Vec<UnixStream>, String> {
    let Some(folder) = directory(false)? else { return Ok(vec![]) };
    let mut live = vec![];
    for entry in fs::read_dir(folder).map_err(|_| "Agent folder unavailable")?.flatten().take(64) {
        let path = entry.path();
        let ours = entry.file_name().to_str().and_then(|name| name.strip_suffix(".sock")).is_some_and(|name| name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit()));
        if !ours || !fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_socket() && meta.uid() == me()) { continue; }
        match UnixStream::connect(&path) {
            Ok(stream) if same_user(&stream) => live.push(stream),
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => { let _ = fs::remove_file(&path); }
            Err(_) => (),
        }
    }
    Ok(live)
}

/// One line, within `limit` bytes and `within` overall, so a slow or endless sender cannot hold a thread.
pub fn read_line(stream: &mut UnixStream, limit: usize, within: Duration) -> Result<Vec<u8>, String> {
    let end = Instant::now() + within;
    let (mut line, mut part) = (Vec::new(), [0u8; 16 * 1024]);
    loop {
        let left = end.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()).ok_or("The request took too long")?;
        let _ = stream.set_read_timeout(Some(left)); // macOS refuses this once the other side has finished; what it sent can still be read
        let count = match stream.read(&mut part) {
            Ok(0) => return Err("Connection closed".into()),
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err("The request took too long".into()),
            Err(_) => return Err("Connection closed".into()),
        };
        let newline = part[..count].iter().position(|byte| *byte == b'\n');
        line.extend_from_slice(&part[..newline.unwrap_or(count)]);
        if line.len() > limit { return Err("Message too large".into()); }
        if newline.is_some() { return Ok(line); }
    }
}

/// Replaces `path` with `bytes` through a private temporary file, keeping a copy until the result is read back.
pub fn replace_file(path: &Path, old: &[u8], bytes: &[u8]) -> Result<(), String> {
    use std::{fs::OpenOptions, io::Write, os::unix::fs::OpenOptionsExt};
    let tag = random()?;
    let beside = |kind: &str| { let mut name = path.as_os_str().to_owned(); name.push(format!(".{kind}-{tag}")); PathBuf::from(name) };
    let (copy, temporary) = (beside("latex-local-copy"), beside("latex-local-new"));
    let write = |target: &Path, bytes: &[u8], mode: u32| -> io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(target)?;
        file.write_all(bytes)?; file.set_permissions(fs::Permissions::from_mode(mode))?; file.sync_all()
    };
    let mode = fs::metadata(path).map_err(|_| "Settings file unavailable")?.permissions().mode() & 0o777;
    let changed = write(&copy, old, 0o600).and_then(|_| write(&temporary, bytes, mode)).and_then(|_| {
        if fs::read(path)? != old { return Err(io::Error::other("changed")); } // someone saved it meanwhile
        fs::rename(&temporary, path)
    });
    if changed.is_err() { let _ = fs::remove_file(&temporary); let _ = fs::remove_file(&copy); return Err("The settings file could not be updated; it was left as it was".into()); }
    if fs::read(path).ok().as_deref() != Some(bytes) {
        fs::rename(&copy, path).map_err(|_| "The settings file could not be restored; its copy is beside it")?;
        return Err("The settings file could not be verified and was restored".into());
    }
    let _ = fs::remove_file(&copy);
    // Make the rename durable; a failure here cannot undo it.
    if let Some(parent) = path.parent().and_then(|parent| CString::new(parent.as_os_str().as_bytes()).ok()) {
        unsafe { let fd = libc::open(parent.as_ptr(), libc::O_RDONLY); if fd >= 0 { libc::fsync(fd); libc::close(fd); } }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn a_long_line_from_a_finished_sender_arrives_whole() {
        let (mut from, mut to) = UnixStream::pair().unwrap();
        let line = "x".repeat(300_000);
        let sent = line.clone();
        let sender = std::thread::spawn(move || { from.write_all(sent.as_bytes()).unwrap(); from.write_all(b"\n").unwrap(); });
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(read_line(&mut to, MAX_RESPONSE, Duration::from_secs(5)).unwrap(), line.as_bytes());
        sender.join().unwrap();
    }

    #[test]
    fn too_long_too_slow_or_cut_off_is_refused() {
        let (mut from, mut to) = UnixStream::pair().unwrap();
        from.write_all(b"12345\n").unwrap();
        assert!(read_line(&mut to, 4, Duration::from_secs(1)).is_err());
        let (_open, mut to) = UnixStream::pair().unwrap();
        assert!(read_line(&mut to, 4, Duration::from_millis(80)).is_err());
        let (mut from, mut to) = UnixStream::pair().unwrap();
        from.write_all(b"12").unwrap(); drop(from);
        assert!(read_line(&mut to, 4, Duration::from_secs(1)).is_err());
    }
}
