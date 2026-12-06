//! The one read module for the Hermes engine (ADR 0035; build spec §11.1): it answers the Crew page, the Inbox's count
//! and the task panel from the `engine_*` tables, in the page types the Firstmate era already uses, so the React pages
//! change only where the PRD changed them. Which engine a page reads is `engine_state.engine`, a Mac-side row (hand-set in
//! Slice 1, set by the cut-over command later). A store with no row, or a damaged one, reads as Firstmate: nothing then
//! looks at an engine table.

use rusqlite::{params, Connection, OptionalExtension};

/// Which engine the pages read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Engine {
    Firstmate,
    Hermes,
}

impl Engine {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Engine::Firstmate => "firstmate",
            Engine::Hermes => "hermes",
        }
    }
}

/// The engine the pages read. No row reads as Firstmate.
pub(crate) fn engine_of(conn: &Connection, org: &str) -> Engine {
    let stored: Option<String> = conn.query_row("SELECT engine FROM engine_state WHERE org_id = ?1", params![org], |r| r.get(0)).optional().ok().flatten();
    match stored.as_deref() {
        Some("hermes") => Engine::Hermes,
        _ => Engine::Firstmate,
    }
}

/// Sets which engine the pages read. Used by the tests today and by the cut-over command (Slice 11) later, which adds the
/// backup and row-count checks the captain's rule asks of it; this function itself only flips the row. It writes
/// `engine_state` and nothing else.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn set_engine(conn: &Connection, org: &str, engine: Engine) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO engine_state (org_id, engine) VALUES (?1, ?2) ON CONFLICT (org_id) DO UPDATE SET engine = excluded.engine",
        params![org, engine.as_str()],
    )?;
    Ok(())
}
