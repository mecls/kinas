//! The single writer of `kinas.sqlite` (PRD R7–R10).

use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

/// Every migration, in order. Forward-only: shipped entries are never edited (R10).
pub const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../../migrations/0001_init.sql")),
    (2, include_str!("../../../migrations/0002_usage_details.sql")),
    (3, include_str!("../../../migrations/0003_provider_metrics.sql")),
    (4, include_str!("../../../migrations/0004_hostinger.sql")),
    (5, include_str!("../../../migrations/0005_crew.sql")),
    (6, include_str!("../../../migrations/0006_crew_seen.sql")),
    (7, include_str!("../../../migrations/0007_crew_current.sql")),
    (8, include_str!("../../../migrations/0008_cloud_factory.sql")),
    (9, include_str!("../../../migrations/0009_crew_review.sql")),
    (10, include_str!("../../../migrations/0010_crew_worktree_scan.sql")),
    (11, include_str!("../../../migrations/0011_crew_local_moved.sql")),
    (12, include_str!("../../../migrations/0012_engine.sql")),
    (13, include_str!("../../../migrations/0013_engine_advisory_note.sql")),
    (14, include_str!("../../../migrations/0014_engine_model_changes.sql")),
    (15, include_str!("../../../migrations/0015_engine_cutover_steps.sql")),
];

pub const DB_FILE: &str = "kinas.sqlite";

/// Settings written with the org on first launch (PRD §3.1 step 2). Values are JSON.
const DEFAULT_SETTINGS: &[(&str, &str)] = &[
    ("menu_bar_quota", r#""claude-plan/session""#),
    ("global_hotkey", r#""Cmd+Shift+Space""#),
    ("launch_at_login", "true"),
];

pub struct Store {
    conn: Mutex<Connection>,
    org_id: String,
    path: PathBuf,
}

impl Store {
    /// Opens or creates the store in `dir`: WAL, busy timeout, persistent WAL files, migrations,
    /// and exactly one org row.
    pub fn open(dir: &Path) -> Result<Store, String> {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        let path = dir.join(DB_FILE);
        let mut conn = Connection::open(&path).map_err(|e| e.to_string())?;

        let mode: String = conn
            .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(format!("journal_mode is {mode}, expected wal"));
        }
        conn.busy_timeout(Duration::from_millis(2000))
            .map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA foreign_keys=ON")
            .map_err(|e| e.to_string())?;
        persist_wal(&conn)?;

        migrate(&mut conn)?;
        let org_id = ensure_org(&mut conn)?;
        Ok(Store { conn: Mutex::new(conn), org_id, path })
    }

    pub fn org_id(&self) -> &str {
        &self.org_id
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Keeps `-wal` and `-shm` on disk after the last connection closes. Without them a read-only open
/// (the CLI) fails with "unable to open database file" while the app is quit — measured in task 1.7.
fn persist_wal(conn: &Connection) -> Result<(), String> {
    let mut on: std::ffi::c_int = 1;
    // SAFETY: the handle belongs to an open connection and `on` outlives the call.
    let rc = unsafe {
        rusqlite::ffi::sqlite3_file_control(
            conn.handle(),
            c"main".as_ptr(),
            rusqlite::ffi::SQLITE_FCNTL_PERSIST_WAL,
            (&mut on as *mut std::ffi::c_int).cast(),
        )
    };
    if rc == rusqlite::ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(format!("SQLITE_FCNTL_PERSIST_WAL failed with code {rc}"))
    }
}

fn migrate(conn: &mut Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
           version INTEGER PRIMARY KEY,
           applied_at INTEGER NOT NULL
         )",
    )
    .map_err(|e| e.to_string())?;
    let current: i64 = conn
        .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let newest = MIGRATIONS.last().map(|(v, _)| *v).unwrap_or(0);
    if current > newest {
        return Err(format!(
            "the store's schema is version {current}, newer than this app (version {newest})"
        ));
    }
    for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v > current) {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(sql)
            .map_err(|e| format!("migration {version} failed: {e}"))?;
        tx.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![version, now_ms()],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Returns the one org id, creating it (and the default settings) on first launch (R9).
fn ensure_org(conn: &mut Connection) -> Result<String, String> {
    let count: i64 = conn
        .query_row("SELECT count(*) FROM orgs", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count > 1 {
        return Err(format!("the store holds {count} orgs; Build 1 requires exactly one"));
    }
    let existing: Option<String> = conn
        .query_row("SELECT id FROM orgs LIMIT 1", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = uuid::Uuid::now_v7().to_string();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO orgs (id, name, created_at) VALUES (?1, 'default', ?2)",
        params![id, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    for (key, value) in DEFAULT_SETTINGS {
        tx.execute(
            "INSERT INTO settings (org_id, key, value) VALUES (?1, ?2, ?3)",
            params![id, key, value],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(id)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn count(store: &Store, sql: &str) -> i64 {
        store.conn().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn fresh_store_has_one_org_wal_and_latest_schema() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT count(*) FROM orgs"), 1);
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let mode: String = store.conn().query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "wal");
        assert_eq!(count(&store, "SELECT count(*) FROM settings"), DEFAULT_SETTINGS.len() as i64);
    }

    #[test]
    fn reopening_keeps_one_org_and_applies_nothing_twice() {
        let dir = tempfile::tempdir().unwrap();
        let first_id = Store::open(dir.path()).unwrap().org_id().to_string();
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.org_id(), first_id);
        assert_eq!(count(&store, "SELECT count(*) FROM orgs"), 1);
        assert_eq!(count(&store, "SELECT count(*) FROM schema_migrations"), MIGRATIONS.len() as i64);
    }

    #[test]
    fn org_id_is_not_null_on_every_table_except_orgs_and_schema_migrations() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        // The exact query from PRD §5.2.
        let missing = count(
            &store,
            "SELECT count(*) FROM sqlite_master m
             WHERE m.type = 'table' AND m.name NOT IN ('orgs','schema_migrations','sqlite_sequence')
               AND NOT EXISTS (SELECT 1 FROM pragma_table_info(m.name) p WHERE p.name = 'org_id' AND p.\"notnull\" = 1)",
        );
        assert_eq!(missing, 0);
    }

    #[test]
    fn wal_files_survive_the_last_close() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store.conn().execute("UPDATE orgs SET name = 'x'", []).unwrap();
        drop(store);
        assert!(dir.path().join("kinas.sqlite-wal").exists(), "-wal was deleted on close");
        assert!(dir.path().join("kinas.sqlite-shm").exists(), "-shm was deleted on close");
    }

    #[test]
    fn a_store_newer_than_the_app_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .conn()
            .execute("INSERT INTO schema_migrations (version, applied_at) VALUES (999, 0)", [])
            .unwrap();
        drop(store);
        let err = Store::open(dir.path()).err().expect("newer schema must be refused");
        assert!(err.contains("newer than this app"), "{err}");
    }

    #[test]
    fn every_migration_file_is_listed_in_order() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let mut files: Vec<i64> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.ends_with(".sql"))
            .map(|n| n[..4].parse().unwrap())
            .collect();
        files.sort();
        let listed: Vec<i64> = MIGRATIONS.iter().map(|(v, _)| *v).collect();
        assert_eq!(files, listed);
    }

    /// hostinger R15: a store written by the previous build upgrades in place, keeps its rows, and only then
    /// accepts the new reader id.
    ///
    /// Both halves are load-bearing. An upgrade that dropped `reader_status` and recreated it empty would still
    /// let the final insert succeed, so the *surviving row* is what proves the rebuild copied rather than
    /// recreated — which is the one thing a create/INSERT…SELECT/drop/rename can get wrong silently.
    #[test]
    fn upgrading_from_v3_keeps_reader_status_rows_and_admits_hostinger() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
                .unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 3) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute("INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0)", []).unwrap();
            conn.execute(
                "INSERT INTO reader_status (org_id, reader, state, last_attempt_at, last_success_at, last_error, stale_after_ms, dead_after_ms)
                 VALUES ('org-1', 'convex', 'ok', 11, 22, NULL, 600000, 43200000)",
                [],
            )
            .unwrap();
            // The CHECK is precisely what 0004 widens: at v3 this id must be refused, or the migration is pointless.
            let refused = conn.execute(
                "INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms)
                 VALUES ('org-1', 'hostinger', 'ok', 600000, 43200000)",
                [],
            );
            assert!(refused.is_err(), "v3 accepted 'hostinger' — then 0004 is not testing what it claims");
        }

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        assert_eq!(count(&store, "SELECT count(*) FROM orgs"), 1, "the upgrade must not mint a second org");

        let (state, last_success): (String, i64) = store
            .conn()
            .query_row("SELECT state, last_success_at FROM reader_status WHERE reader = 'convex'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!((state.as_str(), last_success), ("ok", 22), "the rebuild lost or altered the existing row");

        store
            .conn()
            .execute(
                "INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms)
                 VALUES ('org-1', 'hostinger', 'ok', 600000, 43200000)",
                [],
            )
            .expect("v4 must accept the reader id 'hostinger'");
    }

    /// The first mate (build spec §11.2): a store written by the previous build upgrades in place — its rows kept,
    /// `reader_status` rebuilt by copy — and only then admits the reader id 'crew' and the four mirror tables. The
    /// same two halves as the v3 test above, for the same reason.
    #[test]
    fn upgrading_from_v4_keeps_rows_and_admits_crew() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
                .unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 4) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute("INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0)", []).unwrap();
            conn.execute("INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"')", []).unwrap();
            conn.execute(
                "INSERT INTO reader_status (org_id, reader, state, last_attempt_at, last_success_at, last_error, stale_after_ms, dead_after_ms)
                 VALUES ('org-1', 'hostinger', 'error', 33, 22, 'HTTP 401', 600000, 43200000)",
                [],
            )
            .unwrap();
            let refused = conn.execute(
                "INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000)",
                [],
            );
            assert!(refused.is_err(), "v4 accepted 'crew' — then 0005's rebuild is not testing what it claims");
        }

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        assert_eq!(count(&store, "SELECT count(*) FROM orgs"), 1, "the upgrade must not mint a second org");
        assert_eq!(count(&store, "SELECT count(*) FROM settings WHERE key = 'appearance'"), 1);
        let row: (String, i64, i64, String) = store
            .conn()
            .query_row("SELECT state, last_attempt_at, last_success_at, last_error FROM reader_status WHERE reader = 'hostinger'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!(row, ("error".into(), 33, 22, "HTTP 401".into()), "the rebuild lost or altered the existing row");
        store
            .conn()
            .execute("INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000)", [])
            .expect("v5 must accept the reader id 'crew'");
        for table in ["crew_tasks", "crew_workers", "crew_events", "crew_decisions"] {
            assert_eq!(count(&store, &format!("SELECT count(*) FROM {table}")), 0, "{table}");
        }
    }

    /// Done work clears (build spec §11.2): the captain's store is at v5 with a mirror full of tasks; it upgrades in
    /// place, every row kept, and no task starts out seen.
    #[test]
    fn upgrading_from_v5_keeps_the_crew_and_stamps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
                .unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 5) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute("INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0)", []).unwrap();
            conn.execute(
                "INSERT INTO crew_tasks (org_id, id, kind, backlog_state, snapshot_generated, first_seen_at, last_seen_at, done_at)
                 VALUES ('org-1', 'done-9c2e', 'ship', 'done', 'g', 1, 1, 5)",
                [],
            )
            .unwrap();
        }

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        assert_eq!(count(&store, "SELECT count(*) FROM crew_tasks WHERE done_at = 5"), 1, "the row kept");
        assert_eq!(count(&store, "SELECT count(*) FROM crew_tasks WHERE board_seen_at IS NULL AND overnight_seen_at IS NULL"), 1, "seen by no page yet");
    }

    /// Firstmate, current (build spec §6.9, §11.4): 0007 only adds — no word in it drops, renames, deletes or
    /// rewrites — and a store at v6 with rows in every crew table migrates to v7 with every row of every table kept.
    #[test]
    fn migration_0009_only_adds_three_columns() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 9).expect("0009 listed").1;
        let statements: Vec<&str> = sql.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("--")).collect();
        assert_eq!(
            statements,
            [
                "ALTER TABLE crew_tasks ADD COLUMN pr_touches TEXT;",
                "ALTER TABLE crew_tasks ADD COLUMN branch_touches TEXT;",
                "ALTER TABLE crew_tasks ADD COLUMN branch_checked_at INTEGER;",
            ]
        );
    }

    /// The worktree scan (ADR 0028): 0010 only adds two columns.
    #[test]
    fn migration_0010_only_adds_two_columns() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 10).expect("0010 listed").1;
        let statements: Vec<&str> = sql.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("--")).collect();
        assert_eq!(
            statements,
            ["ALTER TABLE crew_tasks ADD COLUMN worktree_touches TEXT;", "ALTER TABLE crew_tasks ADD COLUMN worktree_checked_at INTEGER;"]
        );
    }

    /// The local-only landing's check (ADR 0029): 0011 only adds one column.
    #[test]
    fn migration_0011_only_adds_one_column() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 11).expect("0011 listed").1;
        let statements: Vec<&str> = sql.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("--")).collect();
        assert_eq!(statements, ["ALTER TABLE crew_tasks ADD COLUMN local_moved TEXT;"]);
    }

    #[test]
    fn migration_0007_only_adds() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 7).expect("0007 listed").1;
        let words: Vec<String> = sql
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .map(|w| w.to_ascii_uppercase())
            .collect();
        for forbidden in ["DROP", "RENAME", "DELETE", "UPDATE", "REPLACE"] {
            assert!(!words.iter().any(|w| w == forbidden), "0007 contains {forbidden}");
        }
        for line in sql.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("--")) {
            let statement_start = line.starts_with("ALTER TABLE crew_tasks ADD COLUMN ")
                || line.starts_with("CREATE TABLE crew_ledger (")
                || line.starts_with("CREATE INDEX crew_ledger_task ");
            let inside_create = !line.contains(';') || line == ");";
            assert!(statement_start || inside_create, "0007 has a statement that is not an ADD COLUMN or a CREATE: {line}");
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let tables = |conn: &Connection| -> Vec<(String, i64)> {
            let names: Vec<String> = conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect();
            names
                .into_iter()
                .map(|n| {
                    let c = conn.query_row(&format!("SELECT count(*) FROM \"{n}\""), [], |r| r.get(0)).unwrap();
                    (n, c)
                })
                .collect()
        };
        let before = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
                .unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 6) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(
                "INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0);
                 INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"');
                 INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000);
                 INSERT INTO crew_tasks (org_id, id, kind, backlog_state, snapshot_generated, first_seen_at, last_seen_at, done_at, board_seen_at)
                   VALUES ('org-1', 'done-9c2e', 'ship', 'done', 'g', 1, 1, 5, 6);
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('org-1', 'live-9c2e', 'scout', 'g', 2, 3);
                 INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES ('org-1', 'live-9c2e', 's', 'w1:p1', 1, 3);
                 INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('org-1', 'live-9c2e', 2, 'word', 'working');
                 INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 'live-9c2e', 'k', 'needs-decision', 'q', 2);",
            )
            .unwrap();
            tables(&conn)
        };
        assert!(before.iter().filter(|(_, c)| *c > 0).count() >= 7, "the v6 store has rows in the tables it must keep: {before:?}");

        let store = Store::open(dir.path()).unwrap();
        // Amended 2026-11-18 (the factory in the cloud): the store opens at the latest migration, as the 0006 test
        // above already reads it, so schema_migrations gains one row per migration after 6.
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let after = tables(&store.conn());
        let added = MIGRATIONS.iter().filter(|(v, _)| *v > 6).count() as i64;
        for (name, rows) in &before {
            let kept = after.iter().find(|(n, _)| n == name).map(|(_, c)| *c);
            let expected = if name == "schema_migrations" { rows + added } else { *rows };
            assert_eq!(kept, Some(expected), "{name}: rows before {rows}, after {kept:?}");
        }
        assert_eq!(after.iter().find(|(n, _)| n == "crew_ledger").map(|(_, c)| *c), Some(0), "crew_ledger is new and empty");
        let row: (i64, Option<i64>, Option<String>, Option<String>) = store
            .conn()
            .query_row("SELECT done_at, board_seen_at, branch, merged_via FROM crew_tasks WHERE id = 'done-9c2e'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!(row, (5, Some(6), None, None), "the row kept, its new columns empty");
        let bad = store.conn().execute("INSERT INTO crew_ledger (org_id, task_id, event, at) VALUES ('org-1', 'x', 'status', 1)", []);
        assert!(bad.is_err(), "crew_ledger keeps only the four events");
    }

    /// The factory in the cloud (build spec §6, §17 2026-11-18): 0008 only adds — CREATE TABLE and CREATE INDEX, no
    /// word that drops, renames, deletes, updates or replaces — and a store at v7 with rows in its tables migrates to v8
    /// with every row of every table kept and the four new tables empty.
    #[test]
    fn migration_0008_only_adds() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 8).expect("0008 listed").1;
        let code: String = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
        let words: Vec<String> = code.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').map(|w| w.to_ascii_uppercase()).collect();
        for forbidden in ["DROP", "RENAME", "DELETE", "UPDATE", "REPLACE", "ALTER", "INSERT"] {
            assert!(!words.iter().any(|w| w == forbidden), "0008 contains {forbidden}");
        }
        for line in code.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let statement_start = line.starts_with("CREATE TABLE ") || line.starts_with("CREATE INDEX ");
            let inside_create = !line.contains(';') || line == ");";
            assert!(statement_start || inside_create, "0008 has a statement that is not a CREATE: {line}");
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let tables = |conn: &Connection| -> Vec<(String, i64)> {
            let names: Vec<String> = conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
                .unwrap()
                .query_map([], |r| r.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect();
            names.into_iter().map(|n| { let c = conn.query_row(&format!("SELECT count(*) FROM \"{n}\""), [], |r| r.get(0)).unwrap(); (n, c) }).collect()
        };
        let before = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 7) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(
                "INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0);
                 INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"');
                 INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000);
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('org-1', 'live-9c2e', 'scout', 'g', 2, 3);
                 INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('org-1', 'live-9c2e', 'dispatched', 1, '');",
            )
            .unwrap();
            tables(&conn)
        };
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let after = tables(&store.conn());
        let added = MIGRATIONS.iter().filter(|(v, _)| *v > 7).count() as i64;
        for (name, rows) in &before {
            let kept = after.iter().find(|(n, _)| n == name).map(|(_, c)| *c);
            let expected = if name == "schema_migrations" { rows + added } else { *rows };
            assert_eq!(kept, Some(expected), "{name}: rows before {rows}, after {kept:?}");
        }
        for new in ["vps_reachability", "crew_answers", "factory_events", "focus_spans"] {
            assert_eq!(after.iter().find(|(n, _)| n == new).map(|(_, c)| *c), Some(0), "{new} is new and empty");
        }
        let conn = store.conn();
        assert!(conn.execute("INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('org-1', 't', 'p', 'status', 1)", []).is_err(), "only the factory's events");
        assert!(conn.execute("INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('org-1', 'r', 't', 'k', 'approve', 'mac', 'queued')", []).is_err(), "only the five outcomes");
    }

    /// Every table and index of a store, as SQLite wrote it: kind, name, table and the CREATE text, byte for byte.
    fn schema_objects(conn: &Connection) -> Vec<(String, String, String, Option<String>)> {
        conn.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    /// What migrations after 0013 add to a store (0014's table, and the `sqlite_sequence` SQLite makes for its AUTOINCREMENT): the
    /// older migrations' tests open a store with every migration applied, so they set these aside and judge only their own.
    fn later_than_0013(o: &(String, String, String, Option<String>)) -> bool {
        matches!(o.2.as_str(), "engine_model_changes" | "engine_cutover_steps" | "sqlite_sequence")
    }

    /// What migrations after 0014 add (0015's table): the 0014 test opens a store with every migration applied, so it sets these aside.
    fn later_than_0014(o: &(String, String, String, Option<String>)) -> bool {
        o.2 == "engine_cutover_steps"
    }

    /// A row in every table a v13 store has (the 0014 and 0015 tests seed it, then migrate and compare every row).
    pub(crate) const SEED_EVERY_TABLE_V13: &str = "INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0);
                 INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"');
                 INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000);
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at, done_at, pr_touches, local_moved)
                   VALUES ('org-1', 'done-9c2e', 'ship', 'g', 1, 1, 5, '{}', '{}');
                 INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES ('org-1', 'done-9c2e', 's', 'w1:p1', 1, 3);
                 INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('org-1', 'done-9c2e', 2, 'word', 'working');
                 INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 'done-9c2e', 'k', 'needs-decision', 'q', 2);
                 INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('org-1', 'done-9c2e', 'dispatched', 1, '');
                 INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('org-1', 'r0', 'done-9c2e', 'done-9c2e@k@2', 'answer', 'mac', 'delivered');
                 INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('org-1', 'done-9c2e', 'p', 'dispatched', 4);
                 INSERT INTO focus_spans (org_id, start, end) VALUES ('org-1', 1, 2);
                 INSERT INTO vps_reachability (org_id, label, last_attempt_at) VALUES ('org-1', 'vps-1', 9);
                 INSERT INTO hosts (org_id, machine, cpu_pct, mem_used_gb, mem_total_gb, disk_used_gb, disk_total_gb, updated_at) VALUES ('org-1', 'm', 1.0, 1.0, 2.0, 1.0, 2.0, 1);
                 INSERT INTO quotas (org_id, subscription, \"window\", used_pct, source, updated_at) VALUES ('org-1', 'claude-plan', 'session', 5.0, 's', 1);
                 INSERT INTO provider_metrics (org_id, provider, metric, \"window\", used, source, updated_at) VALUES ('org-1', 'convex', 'calls', 'month', 3.0, 's', 1);
                 INSERT INTO usage_daily (org_id, date, provider, model, harness, machine) VALUES ('org-1', '2026-12-01', 'p', 'm', 'pi', 'mac');
                 INSERT INTO usage_seen (org_id, harness, message_key, date, provider, model, machine, tokens_in, tokens_cache_read, tokens_out) VALUES ('org-1', 'pi', 'k', '2026-12-01', 'p', 'm', 'mac', 1, 0, 1);
                 INSERT INTO log_cursors (org_id, path, inode, \"offset\", updated_at) VALUES ('org-1', '/x', 1, 0, 1);
                 INSERT INTO engine_state (org_id, engine, observed_at, status, version, info) VALUES ('org-1', 'hermes', 5, 'up', '0.23.6', '{}');
                 INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES ('org-1', 't_0a1b2c3d', 'scratch-repo', 'A task', 'pi-local', 1, 5);
                 INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, tests_state, security_state, advisory, corrections, tokens_source, observed_at, advisory_note)
                   VALUES ('org-1', 't_0a1b2c3d', 'ready', 'pi-local', 'local', 'passed', 'passed', 'consistent', 1, 'unknown', 5, 'a note');
                 INSERT INTO engine_runs (org_id, task_id, run_id, attempt) VALUES ('org-1', 't_0a1b2c3d', 3, 1);
                 INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES ('org-1', 't_0a1b2c3d', 'scratch-repo', 'ready', 5);
                 INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 't_0a1b2c3d', 'ready-0123456789abcdef0123456789abcdef01234567', 'ready-to-merge', 's', 5);
                 INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('org-1', 'r1', 't_0a1b2c3d', 'k', 'answer', 'mac', 'delivered');";

    /// SQLite's own autoincrement counters, which `all_rows` leaves out with the other `sqlite_` tables.
    fn sequences(conn: &Connection) -> Vec<(String, i64)> {
        conn.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    /// Every row of every table, in rowid order, value by value.
    fn all_rows(conn: &Connection) -> std::collections::BTreeMap<String, Vec<Vec<rusqlite::types::Value>>> {
        let names: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        names
            .into_iter()
            .map(|n| {
                let mut stmt = conn.prepare(&format!("SELECT * FROM \"{n}\" ORDER BY rowid")).unwrap();
                let width = stmt.column_count();
                let rows = stmt
                    .query_map([], |r| (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>())
                    .unwrap()
                    .map(Result::unwrap)
                    .collect();
                (n, rows)
            })
            .collect()
    }

    /// The Hermes engine (ADR 0035; build spec §11.3, test 23): 0012 creates the `engine_*` tables and changes no
    /// existing one. Held at three levels: the SQL says only CREATE (words, not just intent); every table and index that
    /// exists at 0011 has the byte-identical `sqlite_master` text after 0012; and a store seeded with a row in each of its
    /// tables, migrated, holds every one of those rows unchanged beside the new, empty tables.
    ///
    /// Fails if 0012 ever alters, rebuilds, renames, drops or writes an existing table or index.
    #[test]
    fn migration_0012_creates_new_tables_and_changes_no_existing_one() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 12).expect("0012 listed").1;
        let code: String = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
        let words: Vec<String> = code.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').map(|w| w.to_ascii_uppercase()).collect();
        for forbidden in ["DROP", "RENAME", "DELETE", "UPDATE", "REPLACE", "ALTER", "INSERT", "PRAGMA", "ATTACH", "VACUUM"] {
            assert!(!words.iter().any(|w| w == forbidden), "0012 contains {forbidden}");
        }
        for statement in code.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            let head: Vec<&str> = statement.split_whitespace().take(3).collect();
            let creates = head.starts_with(&["CREATE", "TABLE"]) || head.starts_with(&["CREATE", "INDEX"]) || head.starts_with(&["CREATE", "UNIQUE", "INDEX"]);
            assert!(creates, "0012 has a statement that is not a CREATE TABLE or CREATE INDEX: {statement}");
            if head[1] == "TABLE" {
                let name = statement.split_whitespace().nth(2).unwrap();
                assert!(name.starts_with("engine_"), "0012 creates a table outside the engine's own: {name}");
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let (objects_before, rows_before) = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 11) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(
                "INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0);
                 INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"');
                 INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('org-1', 'crew', 'ok', 60000, 43200000);
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at, done_at, pr_touches, local_moved)
                   VALUES ('org-1', 'done-9c2e', 'ship', 'g', 1, 1, 5, '{}', '{}');
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('org-1', 'live-9c2e', 'scout', 'g', 2, 3);
                 INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES ('org-1', 'live-9c2e', 's', 'w1:p1', 1, 3);
                 INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('org-1', 'live-9c2e', 2, 'word', 'working');
                 INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 'live-9c2e', 'k', 'needs-decision', 'q', 2);
                 INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('org-1', 'live-9c2e', 'dispatched', 1, '');
                 INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('org-1', 'r1', 'live-9c2e', 'live-9c2e@k@2', 'answer', 'mac', 'delivered');
                 INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('org-1', 'live-9c2e', 'p', 'dispatched', 4);
                 INSERT INTO focus_spans (org_id, start, end) VALUES ('org-1', 1, 2);
                 INSERT INTO vps_reachability (org_id, label, last_attempt_at) VALUES ('org-1', 'vps-1', 9);",
            )
            .unwrap();
            let rows = all_rows(&conn);
            for table in ["orgs", "settings", "reader_status", "crew_tasks", "crew_workers", "crew_events", "crew_decisions", "crew_ledger", "crew_answers", "factory_events", "focus_spans", "vps_reachability"] {
                assert!(!rows[table].is_empty(), "the v11 store has a row in {table}");
            }
            (schema_objects(&conn), rows)
        };

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let conn = store.conn();
        let objects_after = schema_objects(&conn);
        for before in &objects_before {
            assert!(objects_after.contains(before), "{} {} is not byte-identical after 0012", before.0, before.1);
        }
        let new: Vec<&(String, String, String, Option<String>)> = objects_after.iter().filter(|o| !objects_before.contains(o) && !later_than_0013(o)).collect();
        assert!(!new.is_empty() && new.iter().all(|o| o.2.starts_with("engine_")), "0012 added something that is not the engine's: {new:?}");
        let new_tables: Vec<&str> = new.iter().filter(|o| o.0 == "table").map(|o| o.1.as_str()).collect();
        assert_eq!(new_tables, ["engine_answers", "engine_decisions", "engine_events", "engine_runs", "engine_state", "engine_task_state", "engine_tasks"]);

        let rows_after = all_rows(&conn);
        for (name, rows) in &rows_before {
            let mut kept = rows_after.get(name).cloned().unwrap_or_default();
            if name == "schema_migrations" {
                let later = MIGRATIONS.iter().filter(|(v, _)| *v > 11).count();
                assert_eq!(kept.len(), rows.len() + later, "schema_migrations gains exactly the migrations after 0011");
                kept.truncate(rows.len());
            }
            assert_eq!(&kept, rows, "{name}: rows changed by 0012");
        }
        for table in new_tables {
            assert!(rows_after[table].is_empty(), "{table} starts empty");
        }
        assert!(conn.execute("INSERT INTO engine_state (org_id, engine) VALUES ('org-1', 'claude')", []).is_err(), "only the two engines");
        assert!(conn.execute("INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES ('org-1', 't_00000000', 'p', 'status', 1)", []).is_err(), "only the contract's event words");
    }

    /// The advisory review's note (build spec §22 D9): 0013 adds one nullable column to `engine_task_state` and nothing else.
    /// Held at three levels: the SQL is exactly that one statement; every other table and index of a v12 store keeps its
    /// byte-identical `sqlite_master` text; and a v12 store seeded with a row in every table, migrated, keeps every row of
    /// every table value for value, the engine's task state rows gaining the column as NULL, never as a made-up value.
    ///
    /// Fails if 0013 ever drops, rebuilds, renames, rewrites or backfills anything, or adds a column that is not nullable.
    #[test]
    fn migration_0013_adds_one_nullable_column_and_changes_nothing_else() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 13).expect("0013 listed").1;
        let statements: Vec<&str> = sql.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("--")).collect();
        assert_eq!(statements, ["ALTER TABLE engine_task_state ADD COLUMN advisory_note TEXT;"]);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let (objects_before, rows_before) = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 12) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(
                "INSERT INTO orgs (id, name, created_at) VALUES ('org-1', 'test', 0);
                 INSERT INTO settings (org_id, key, value) VALUES ('org-1', 'appearance', '\"dark\"');
                 INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('org-1', 'live-9c2e', 'scout', 'g', 2, 3);
                 INSERT INTO engine_state (org_id, engine, observed_at, status, version, info) VALUES ('org-1', 'hermes', 5, 'up', '0.23.6', '{}');
                 INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES ('org-1', 't_0a1b2c3d', 'scratch-repo', 'A task', 'pi-local', 1, 5);
                 INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, tests_state, security_state, advisory, corrections, tokens_source, observed_at)
                   VALUES ('org-1', 't_0a1b2c3d', 'ready', 'pi-local', 'local', 'passed', 'passed', 'consistent', 1, 'unknown', 5);
                 INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, tests_state, security_state, advisory, corrections, escalation_reason, escalation_at, tokens_source, observed_at)
                   VALUES ('org-1', 't_0a1b2c3e', 'working', 'pi-cloud', 'cloud', 'not-run', 'not-run', 'none', 0, 'captain', 4, 'unknown', 5);
                 INSERT INTO engine_runs (org_id, task_id, run_id, attempt) VALUES ('org-1', 't_0a1b2c3d', 3, 1);
                 INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES ('org-1', 't_0a1b2c3d', 'scratch-repo', 'ready', 5);
                 INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 't_0a1b2c3d', 'ready-0123456789abcdef0123456789abcdef01234567', 'ready-to-merge', 's', 5);
                 INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('org-1', 'r1', 't_0a1b2c3d', 'k', 'answer', 'mac', 'delivered');",
            )
            .unwrap();
            let rows = all_rows(&conn);
            for table in ["orgs", "settings", "crew_tasks", "engine_state", "engine_tasks", "engine_task_state", "engine_runs", "engine_events", "engine_decisions", "engine_answers"] {
                assert!(!rows[table].is_empty(), "the v12 store has a row in {table}");
            }
            (schema_objects(&conn), rows)
        };

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let conn = store.conn();
        let objects_after = schema_objects(&conn);
        let changed: Vec<&(String, String, String, Option<String>)> = objects_before.iter().filter(|o| !objects_after.contains(o)).collect();
        assert_eq!(changed.len(), 1, "0013 changes one schema object: {changed:?}");
        assert_eq!((changed[0].0.as_str(), changed[0].1.as_str()), ("table", "engine_task_state"));
        assert!(objects_after.iter().filter(|o| !later_than_0013(o)).count() == objects_before.len(), "0013 creates and drops no table or index");
        let columns = |c: &Connection| -> Vec<(String, String, i64, i64)> {
            c.prepare("SELECT name, type, \"notnull\", pk FROM pragma_table_info('engine_task_state')").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect()
        };
        let after_columns = columns(&conn);
        assert_eq!(after_columns.last().unwrap(), &("advisory_note".to_string(), "TEXT".to_string(), 0, 0), "a nullable TEXT column, last");
        assert_eq!(after_columns.len(), 28, "the 27 columns it had, and one");

        let rows_after = all_rows(&conn);
        for (name, rows) in &rows_before {
            let mut kept = rows_after.get(name).cloned().unwrap_or_default();
            if name == "schema_migrations" {
                assert_eq!(kept.len(), rows.len() + MIGRATIONS.iter().filter(|(v, _)| *v > 12).count(), "schema_migrations gains exactly the migrations after 0012");
                kept.truncate(rows.len());
            }
            if name == "engine_task_state" {
                for row in &mut kept {
                    assert_eq!(row.pop(), Some(rusqlite::types::Value::Null), "the new column starts NULL on every row");
                }
            }
            assert_eq!(&kept, rows, "{name}: rows changed by 0013");
        }
    }
    /// The captain's changes of the default model (build spec section 24 D5): 0014 creates one new table and nothing else. Held at
    /// three levels: the SQL is exactly one CREATE TABLE of the engine's own, with a not-null org; every table and index of a v13
    /// store keeps its byte-identical `sqlite_master` text; and a v13 store seeded with a row in every table, migrated, keeps every
    /// row of every table value for value, beside the new table, empty. Nothing is altered, so the count of every other table is
    /// the same before and after.
    ///
    /// Fails if 0014 ever alters, rebuilds, renames, drops or writes an existing table or index, or makes more than its one table.
    #[test]
    fn migration_0014_creates_one_new_table_and_changes_no_existing_one() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 14).expect("0014 listed").1;
        let code: String = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
        let words: Vec<String> = code.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').map(|w| w.to_ascii_uppercase()).collect();
        for forbidden in ["DROP", "RENAME", "DELETE", "UPDATE", "REPLACE", "ALTER", "INSERT", "PRAGMA", "ATTACH", "VACUUM", "INDEX", "TRIGGER", "VIEW"] {
            assert!(!words.iter().any(|w| w == forbidden), "0014 contains {forbidden}");
        }
        let statements: Vec<&str> = code.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
        assert_eq!(statements.len(), 1, "0014 is one statement");
        assert!(statements[0].starts_with("CREATE TABLE engine_model_changes ("), "{}", statements[0]);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let (objects_before, rows_before) = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 13) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(
                SEED_EVERY_TABLE_V13,
            )
            .unwrap();
            let rows = all_rows(&conn);
            let empty: Vec<&String> = rows.iter().filter(|(n, r)| r.is_empty() && n.as_str() != "sqlite_sequence").map(|(n, _)| n).collect();
            assert!(empty.is_empty(), "the v13 store the test seeds has a row in every table, but these are empty: {empty:?}");
            (schema_objects(&conn), rows)
        };

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let conn = store.conn();
        let objects_after = schema_objects(&conn);
        for before in &objects_before {
            assert!(objects_after.contains(before), "{} {} is not byte-identical after 0014", before.0, before.1);
        }
        let new: Vec<(&str, &str)> = objects_after.iter().filter(|o| !objects_before.contains(o) && !later_than_0014(o)).map(|o| (o.0.as_str(), o.1.as_str())).collect();
        assert_eq!(new, [("table", "engine_model_changes"), ("table", "sqlite_sequence")], "0014 adds its one table (and SQLite's own bookkeeping for AUTOINCREMENT) and nothing else");

        let rows_after = all_rows(&conn);
        for (name, rows) in &rows_before {
            let mut kept = rows_after.get(name).cloned().unwrap_or_default();
            if name == "schema_migrations" {
                assert_eq!(kept.len(), rows.len() + MIGRATIONS.iter().filter(|(v, _)| *v > 13).count(), "schema_migrations gains exactly the migrations after 0013");
                kept.truncate(rows.len());
            }
            assert_eq!(&kept, rows, "{name}: rows changed by 0014");
            if name != "schema_migrations" {
                assert_eq!(rows_after[name].len(), rows.len(), "{name}: the count is the same after 0014");
            }
        }
        assert!(rows_after["engine_model_changes"].is_empty(), "the new table starts empty");
        let columns: Vec<(String, String, i64, i64)> = conn
            .prepare("SELECT name, type, \"notnull\", pk FROM pragma_table_info('engine_model_changes')")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let expected = [("org_id", "TEXT", 1, 0), ("id", "INTEGER", 0, 1), ("at", "INTEGER", 1, 0), ("from_id", "TEXT", 0, 0), ("to_id", "TEXT", 1, 0)].map(|(n, t, nn, pk)| (n.to_string(), t.to_string(), nn, pk));
        assert_eq!(columns, expected);
        assert!(conn.execute("INSERT INTO engine_model_changes (org_id, at, from_id, to_id) VALUES ('no-such-org', 1, NULL, 'm')", []).is_err(), "an org that does not exist is refused");
        conn.execute("INSERT INTO engine_model_changes (org_id, at, from_id, to_id) VALUES ('org-1', 1, NULL, 'm')", []).unwrap();
        assert!(conn.execute("INSERT INTO engine_model_changes (org_id, at, from_id, to_id) VALUES ('org-1', 1, NULL, NULL)", []).is_err(), "a change names where it went");
    }
    /// The cut-over's record (build spec section 26 D1): 0015 creates one new table and nothing else, append-only by use. Held at the
    /// three levels of 0014's test: the SQL is exactly one CREATE TABLE of the engine's own, with a not-null org and a closed list of
    /// kinds; every table and index of a v14 store keeps its byte-identical `sqlite_master` text; and a v14 store seeded with a row in
    /// every table, migrated, keeps every row of every table value for value (so the count of every old table is the same), beside
    /// the new table, empty.
    ///
    /// Fails if 0015 ever alters, rebuilds, renames, drops or writes an existing table or index, or makes more than its one table.
    #[test]
    fn migration_0015_creates_one_new_table_and_changes_no_existing_one() {
        let sql = MIGRATIONS.iter().find(|(v, _)| *v == 15).expect("0015 listed").1;
        let code: String = sql.lines().filter(|l| !l.trim_start().starts_with("--")).collect::<Vec<_>>().join("\n");
        let words: Vec<String> = code.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').map(|w| w.to_ascii_uppercase()).collect();
        for forbidden in ["DROP", "RENAME", "DELETE", "UPDATE", "REPLACE", "ALTER", "INSERT", "PRAGMA", "ATTACH", "VACUUM", "INDEX", "TRIGGER", "VIEW"] {
            assert!(!words.iter().any(|w| w == forbidden), "0015 contains {forbidden}");
        }
        let statements: Vec<&str> = code.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
        assert_eq!(statements.len(), 1, "0015 is one statement");
        assert!(statements[0].starts_with("CREATE TABLE engine_cutover_steps ("), "{}", statements[0]);

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        let (objects_before, rows_before, sequences_before) = {
            let mut conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
            for (version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 14) {
                let tx = conn.transaction().unwrap();
                tx.execute_batch(sql).unwrap();
                tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
                tx.commit().unwrap();
            }
            conn.execute_batch(SEED_EVERY_TABLE_V13).unwrap();
            conn.execute_batch("INSERT INTO engine_model_changes (org_id, at, from_id, to_id) VALUES ('org-1', 1, NULL, 'm');").unwrap();
            let rows = all_rows(&conn);
            let empty: Vec<&String> = rows.iter().filter(|(n, r)| r.is_empty() && n.as_str() != "sqlite_sequence").map(|(n, _)| n).collect();
            assert!(empty.is_empty(), "the v14 store the test seeds has a row in every table, but these are empty: {empty:?}");
            (schema_objects(&conn), rows, sequences(&conn))
        };

        let store = Store::open(dir.path()).unwrap();
        assert_eq!(count(&store, "SELECT MAX(version) FROM schema_migrations"), MIGRATIONS.last().unwrap().0);
        let conn = store.conn();
        let objects_after = schema_objects(&conn);
        for before in &objects_before {
            assert!(objects_after.contains(before), "{} {} is not byte-identical after 0015", before.0, before.1);
        }
        let new: Vec<(&str, &str)> = objects_after.iter().filter(|o| !objects_before.contains(o)).map(|o| (o.0.as_str(), o.1.as_str())).collect();
        assert_eq!(new, [("table", "engine_cutover_steps")], "0015 adds its one table and nothing else (the sequence table already exists)");

        assert_eq!(sequences(&conn), sequences_before, "SQLite's own counters (0014's table's) are as they were");
        assert!(!sequences_before.is_empty(), "the test seeds a counter, so a write to it would show");
        let rows_after = all_rows(&conn);
        for (name, rows) in &rows_before {
            let mut kept = rows_after.get(name).cloned().unwrap_or_default();
            if name == "schema_migrations" {
                assert_eq!(kept.len(), rows.len() + MIGRATIONS.iter().filter(|(v, _)| *v > 14).count(), "schema_migrations gains exactly the migrations after 0014");
                kept.truncate(rows.len());
            } else {
                assert_eq!(rows_after[name].len(), rows.len(), "{name}: the count is the same after 0015");
            }
            assert_eq!(&kept, rows, "{name}: rows changed by 0015");
        }
        assert!(rows_after["engine_cutover_steps"].is_empty(), "the new table starts empty");
        let columns: Vec<(String, String, i64, i64)> = conn
            .prepare("SELECT name, type, \"notnull\", pk FROM pragma_table_info('engine_cutover_steps')")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let expected = [("org_id", "TEXT", 1, 0), ("id", "INTEGER", 0, 1), ("at", "INTEGER", 1, 0), ("kind", "TEXT", 1, 0), ("ref", "TEXT", 0, 0), ("detail", "TEXT", 0, 0)].map(|(n, t, nn, pk)| (n.to_string(), t.to_string(), nn, pk));
        assert_eq!(columns, expected);
        let insert = |org: &str, kind: &str| conn.execute("INSERT INTO engine_cutover_steps (org_id, at, kind) VALUES (?1, 1, ?2)", params![org, kind]);
        assert!(insert("no-such-org", "backup").is_err(), "an org that does not exist is refused");
        assert!(insert("org-1", "rollback").is_err(), "only the six kinds");
        for kind in ["backup", "trial-started", "first-real-task", "reboot-check", "cut-over", "switched-back"] {
            insert("org-1", kind).unwrap_or_else(|e| panic!("{kind}: {e}"));
        }
        assert!(conn.execute("INSERT INTO engine_cutover_steps (org_id, at, kind) VALUES ('org-1', NULL, 'backup')", []).is_err(), "a step has its time");
    }
}
