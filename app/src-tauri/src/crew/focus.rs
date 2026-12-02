//! "The end of your last session" on the Mac (DESIGN.md 1.4; build spec §7 Window focus): the last time the window had
//! focus before a stretch of 60 minutes without it. Two settings keys hold it — `window_focus_last_at`, stamped on every
//! focus change and each minute while focused, and `window_session_end_at`, which takes the last stamp when focus
//! returns more than 60 minutes after it. Home's Overnight counts what happened since then, 24 hours at most.

use crate::system::{get_setting, put_setting};
use rusqlite::Connection;

pub(crate) const LAST_KEY: &str = "window_focus_last_at";
pub(crate) const END_KEY: &str = "window_session_end_at";
const SESSION_GAP_MS: i64 = 60 * 60_000;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Stamps {
    pub last: Option<i64>,
    pub session_end: Option<i64>,
}

/// The stamps after a focus change (`focused`) or the minute's tick while focused (`false`): the last one moves to now;
/// focus coming back more than 60 minutes after it ends the session there.
pub(crate) fn on_focus(prev: &Stamps, focused: bool, now: i64) -> Stamps {
    let session_end = match prev.last {
        Some(last) if focused && now - last > SESSION_GAP_MS => Some(last),
        _ => prev.session_end,
    };
    Stamps { last: Some(now), session_end }
}

/// When the night began: the end of the last session, 24 hours ago at most.
pub(crate) fn overnight_since(s: &Stamps, now: i64) -> i64 {
    s.session_end.unwrap_or(0).max(now - DAY_MS)
}

pub(crate) fn stamps(conn: &Connection, org: &str) -> Stamps {
    let at = |key| get_setting(conn, org, key).and_then(|v| v.as_i64());
    Stamps { last: at(LAST_KEY), session_end: at(END_KEY) }
}

/// Reads, moves and writes the stamps under the caller's one guard.
pub(crate) fn stamp(conn: &Connection, org: &str, focused: bool, now: i64) -> rusqlite::Result<()> {
    let next = on_focus(&stamps(conn, org), focused, now);
    if let Some(last) = next.last {
        put_setting(conn, org, LAST_KEY, &serde_json::json!(last))?;
    }
    if let Some(end) = next.session_end {
        put_setting(conn, org, END_KEY, &serde_json::json!(end))?;
    }
    Ok(())
}

// ---- spans: when the window had focus, for "While you were away" (build spec §7 Focus spans; PRD rule 19) ----

/// What happened to the window's focus: it was gained, the minute's tick came while it had it, or it was lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Focus {
    Gained,
    Tick,
    Lost,
}

/// The open span's start, while the window has focus (a setting, so a crash leaves the span's last tick as its end).
const SPAN_KEY: &str = "window_focus_span_start";

/// Record the focus change in `focus_spans`: a span opens (start = end = now) when focus is gained or a tick finds none open,
/// each tick moves its end to now, and losing focus ends it there. A span left open by a crash keeps its last tick as its end.
/// Rows are only added or have their `end` moved later, never removed.
pub(crate) fn span(conn: &Connection, org: &str, focus: Focus, now: i64) -> rusqlite::Result<()> {
    let open = get_setting(conn, org, SPAN_KEY).and_then(|v| v.as_i64());
    match (focus, open) {
        (Focus::Lost, Some(start)) => {
            move_end(conn, org, start, now)?;
            put_setting(conn, org, SPAN_KEY, &serde_json::Value::Null)?;
        }
        (Focus::Lost, None) => {}
        (Focus::Tick, Some(start)) => move_end(conn, org, start, now)?,
        (Focus::Gained | Focus::Tick, _) => {
            // Gained after a span the crash left open, or a tick with none: a new span from now.
            conn.execute("INSERT OR IGNORE INTO focus_spans (org_id, start, end) VALUES (?1, ?2, ?2)", rusqlite::params![org, now])?;
            put_setting(conn, org, SPAN_KEY, &serde_json::json!(now))?;
        }
    }
    Ok(())
}

fn move_end(conn: &Connection, org: &str, start: i64, end: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE focus_spans SET end = ?3 WHERE org_id = ?1 AND start = ?2 AND end < ?3", rusqlite::params![org, start, end])?;
    Ok(())
}

/// The spans that end at or after `from`, oldest first: what the Mac reports to the companion.
pub(crate) fn spans_since(conn: &Connection, org: &str, from: i64) -> rusqlite::Result<Vec<(i64, i64)>> {
    let mut stmt = conn.prepare("SELECT start, end FROM focus_spans WHERE org_id = ?1 AND end >= ?2 ORDER BY start")?;
    let rows = stmt.query_map(rusqlite::params![org, from], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

/// How far the Mac has reported its spans: the latest end the companion has been told (a setting).
const REPORTED_KEY: &str = "crew_focus_reported_to";
/// A focus report carries at most this many spans (the companion's validator refuses more).
pub(crate) const REPORT_CAP: usize = 500;

/// The spans the companion has not heard yet: those that end after what was last reported, oldest first, at most REPORT_CAP.
/// An open span is told again each time its end moves, and never while it stands still.
pub(crate) fn to_report(conn: &Connection, org: &str) -> rusqlite::Result<Vec<(i64, i64)>> {
    let reported = get_setting(conn, org, REPORTED_KEY).and_then(|v| v.as_i64()).unwrap_or(0);
    let mut spans = spans_since(conn, org, reported.saturating_add(1))?;
    spans.truncate(REPORT_CAP);
    Ok(spans)
}

/// Remember that these spans reached the companion: the next report starts after the latest end among them.
pub(crate) fn reported(conn: &Connection, org: &str, sent: &[(i64, i64)]) -> rusqlite::Result<()> {
    if let Some(latest) = sent.iter().map(|s| s.1).max() {
        put_setting(conn, org, REPORTED_KEY, &serde_json::json!(latest))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;
    const NINE: i64 = 1_790_000_000_000;

    #[test]
    fn sixty_minutes_ends_a_session() {
        let at_nine = Stamps { last: Some(NINE), session_end: None };
        assert_eq!(on_focus(&at_nine, true, NINE + 61 * MIN), Stamps { last: Some(NINE + 61 * MIN), session_end: Some(NINE) });
        assert_eq!(on_focus(&at_nine, true, NINE + 59 * MIN), Stamps { last: Some(NINE + 59 * MIN), session_end: None }, "under an hour: the same session");
        assert_eq!(on_focus(&at_nine, false, NINE + 3 * 60 * MIN).session_end, None, "losing focus or the minute's tick never ends one");
        assert_eq!(on_focus(&Stamps::default(), true, NINE), Stamps { last: Some(NINE), session_end: None });

        let ended = Stamps { last: Some(NINE + 61 * MIN), session_end: Some(NINE) };
        assert_eq!(overnight_since(&ended, NINE + 2 * 60 * MIN), NINE);
        assert_eq!(overnight_since(&ended, NINE + 30 * 60 * MIN), NINE + 6 * 60 * MIN, "capped at 24 hours");
        assert_eq!(overnight_since(&Stamps::default(), NINE), NINE - DAY_MS);
    }

    #[test]
    fn the_stamps_round_trip_through_settings() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let conn = store.conn();
        stamp(&conn, store.org_id(), true, NINE).unwrap();
        stamp(&conn, store.org_id(), true, NINE + 90 * MIN).unwrap();
        assert_eq!(stamps(&conn, store.org_id()), Stamps { last: Some(NINE + 90 * MIN), session_end: Some(NINE) });
    }
    fn rows(store: &crate::store::Store) -> Vec<(i64, i64)> {
        spans_since(&store.conn(), store.org_id(), 0).unwrap()
    }

    #[test]
    fn a_span_opens_on_focus_grows_with_each_tick_and_ends_when_focus_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE)]);
        span(&c, store.org_id(), Focus::Tick, NINE + MIN).unwrap();
        span(&c, store.org_id(), Focus::Tick, NINE + 2 * MIN).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + 2 * MIN)]);
        span(&c, store.org_id(), Focus::Lost, NINE + 2 * MIN + 20_000).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + 2 * MIN + 20_000)]);
        // A tick after the loss would be a window that has focus again with no event: it opens a new span.
        span(&c, store.org_id(), Focus::Tick, NINE + 10 * MIN).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + 2 * MIN + 20_000), (NINE + 10 * MIN, NINE + 10 * MIN)]);
    }

    #[test]
    fn losing_focus_with_no_span_open_adds_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        span(&store.conn(), store.org_id(), Focus::Lost, NINE).unwrap();
        assert!(rows(&store).is_empty());
    }

    #[test]
    fn a_span_a_crash_left_open_keeps_its_last_tick_and_the_next_focus_opens_a_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        span(&c, store.org_id(), Focus::Tick, NINE + MIN).unwrap();
        // The app is killed here; hours later the window gains focus.
        span(&c, store.org_id(), Focus::Gained, NINE + 5 * 60 * MIN).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + MIN), (NINE + 5 * 60 * MIN, NINE + 5 * 60 * MIN)]);
    }

    #[test]
    fn an_end_only_moves_later_and_a_lost_event_at_an_earlier_time_cannot_shorten_a_span() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        span(&c, store.org_id(), Focus::Tick, NINE + 5 * MIN).unwrap();
        span(&c, store.org_id(), Focus::Lost, NINE + MIN).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + 5 * MIN)]);
    }

    #[test]
    fn spans_since_lists_those_that_end_at_or_after_the_time_oldest_first() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        for (start, end) in [(NINE + 600 * MIN, NINE + 610 * MIN), (NINE, NINE + 30 * MIN), (NINE + 100 * MIN, NINE + 120 * MIN)] {
            c.execute("INSERT INTO focus_spans (org_id, start, end) VALUES (?1, ?2, ?3)", rusqlite::params![store.org_id(), start, end]).unwrap();
        }
        assert_eq!(spans_since(&c, store.org_id(), NINE + 120 * MIN).unwrap(), vec![(NINE + 100 * MIN, NINE + 120 * MIN), (NINE + 600 * MIN, NINE + 610 * MIN)]);
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap().len(), 3);
    }

    #[test]
    fn no_span_is_ever_removed() {
        let source = include_str!("focus.rs");
        let code = source.split("#[cfg(test)]").next().unwrap().to_uppercase();
        assert!(!code.contains("DELETE FROM"), "a span is a record: no DELETE");
    }
    #[test]
    fn a_span_that_starts_where_one_already_does_keeps_the_longer_end() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        c.execute("INSERT INTO focus_spans (org_id, start, end) VALUES (?1, ?2, ?3)", rusqlite::params![store.org_id(), NINE, NINE + 10 * MIN]).unwrap();
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        assert_eq!(spans_since(&c, store.org_id(), 0).unwrap(), vec![(NINE, NINE + 10 * MIN)], "a record is never replaced");
    }
    #[test]
    fn a_report_carries_what_the_companion_has_not_heard_and_nothing_twice() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        assert!(to_report(&c, store.org_id()).unwrap().is_empty(), "no spans, nothing to say");
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        span(&c, store.org_id(), Focus::Tick, NINE + MIN).unwrap();
        let first = to_report(&c, store.org_id()).unwrap();
        assert_eq!(first, vec![(NINE, NINE + MIN)]);
        reported(&c, store.org_id(), &first).unwrap();
        assert!(to_report(&c, store.org_id()).unwrap().is_empty(), "a span that stands still is not told again");
        span(&c, store.org_id(), Focus::Tick, NINE + 2 * MIN).unwrap();
        assert_eq!(to_report(&c, store.org_id()).unwrap(), vec![(NINE, NINE + 2 * MIN)], "its end moved, so it is told again");
        span(&c, store.org_id(), Focus::Lost, NINE + 2 * MIN + 5_000).unwrap();
        span(&c, store.org_id(), Focus::Gained, NINE + 30 * MIN).unwrap();
        assert_eq!(to_report(&c, store.org_id()).unwrap(), vec![(NINE, NINE + 2 * MIN + 5_000), (NINE + 30 * MIN, NINE + 30 * MIN)]);
    }

    #[test]
    fn a_report_that_failed_is_told_again_because_the_mark_moves_only_on_success() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        span(&c, store.org_id(), Focus::Gained, NINE).unwrap();
        let first = to_report(&c, store.org_id()).unwrap();
        // The call failed: reported() is not called.
        assert_eq!(to_report(&c, store.org_id()).unwrap(), first);
        reported(&c, store.org_id(), &[]).unwrap();
        assert_eq!(to_report(&c, store.org_id()).unwrap(), first, "an empty report moves nothing");
    }

    #[test]
    fn a_report_is_at_most_the_cap_and_the_next_one_goes_on_from_there() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let c = store.conn();
        for i in 0..(REPORT_CAP as i64 + 20) {
            c.execute("INSERT INTO focus_spans (org_id, start, end) VALUES (?1, ?2, ?3)", rusqlite::params![store.org_id(), NINE + i * 10 * MIN, NINE + i * 10 * MIN + MIN]).unwrap();
        }
        assert_eq!(REPORT_CAP, 500, "the companion's validator refuses a report of more");
        let first = to_report(&c, store.org_id()).unwrap();
        assert_eq!(first.len(), REPORT_CAP);
        assert_eq!(first[0].0, NINE, "the oldest first");
        reported(&c, store.org_id(), &first).unwrap();
        let rest = to_report(&c, store.org_id()).unwrap();
        assert_eq!(rest.len(), 20);
        assert_eq!(rest[0].0, NINE + REPORT_CAP as i64 * 10 * MIN);
    }
}
