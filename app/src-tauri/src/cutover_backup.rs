//! The file side of the cut-over's backup (build spec section 26 D2): where backups go, the date they are named by, the one way a copy
//! of the store is made, the one way it is opened again, and the one way a note is written. It lives outside `crew/` because the crew's
//! code-grep guard (`readers/crew/guard.rs`, locked) keeps `crew/` from writing any file; this is the only file that writes under the
//! backup root, and it has no function that removes, renames or truncates anything: a new file or an error, never an overwrite.

use rusqlite::{params, Connection};
use std::collections::BTreeMap;

pub(crate) const DAY_MS: i64 = 86_400_000;
/// How long a backup is kept before the captain may delete it: 14 days, named in its `RESTORE.txt`. Nothing in Kinas deletes it.
pub(crate) const BACKUP_KEEP_DAYS: i64 = 14;
/// The folder under the home in which the captain's backups live by default; the injected root replaces it in tests and the e2e.
const DEFAULT_ROOT: &str = "backups/kinas";

/// Where backups go: `~/backups/kinas` in production; a temp folder in tests and the e2e (`KINAS_BACKUP_ROOT`). The app creates
/// folders and files under it and nothing else: it has no code that removes anything.
pub struct BackupRoot(pub std::path::PathBuf);

impl BackupRoot {
    pub fn from_env() -> Self {
        let named = std::env::var_os("KINAS_BACKUP_ROOT").filter(|v| !v.to_string_lossy().trim().is_empty()).map(std::path::PathBuf::from);
        BackupRoot(named.unwrap_or_else(|| std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::PathBuf::from("/")).join(DEFAULT_ROOT)))
    }
}

/// The date of a moment, `2026-12-08`, on the Lisbon calendar every date in the app uses.
pub(crate) fn day_of(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms).ok().and_then(|t| t.in_tz("Europe/Lisbon").ok()).map(|z| z.strftime("%Y-%m-%d").to_string()).unwrap_or_else(|| "0000-00-00".into())
}

pub(crate) fn counts_text(counts: &BTreeMap<String, i64>) -> String {
    counts.iter().map(|(t, n)| format!("{t}\t{n}\n")).collect()
}

/// The store copied whole into a file that does not exist yet (SQLite refuses one that does), consistent as of now.
pub(crate) fn vacuum_into(conn: &Connection, target: &std::path::Path) -> rusqlite::Result<()> {
    conn.execute("VACUUM INTO ?1", params![target.to_string_lossy()])?;
    Ok(())
}

/// A read-only, immutable open of a file that never changes while it is read: a backup. No journal or lock file is made beside it.
pub(crate) fn open_backup(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let mut uri = String::from("file:");
    for b in path.to_string_lossy().bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~') {
            uri.push(b as char);
        } else {
            uri.push_str(&format!("%{b:02X}"));
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    Connection::open_with_flags(uri, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI)
}

/// A new file, owner-only; an existing one is an error (never overwritten).
pub(crate) fn write_new(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    f.write_all(text.as_bytes())
}

/// The backup's folder, made (with any parent it lacks) and closed to everyone but the owner.
pub(crate) fn make_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// A file made owner-only (the store holds the captain's words), whatever mode it was made with.
pub(crate) fn seal(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}
