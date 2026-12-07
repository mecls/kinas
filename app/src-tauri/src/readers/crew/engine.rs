//! The crew's collector for the Hermes engine (ADR 0035, ADR 0041; build spec §11.3): while `engine_state.engine` is
//! `hermes`, a cycle asks the engine's companion for its `reading` through the one door, checks the reply is the Hermes
//! engine's own envelope, parses it, and applies it in one transaction. Nothing of the Firstmate path runs.
//!
//! A reading that cannot be taken — the door fails, the address is not the engine's, the reading is refused, the write
//! fails — leaves every engine table as it was (ADR 0004: the last good reading stays) and the crew reader's row says why
//! in one line. A reply of another engine's is never parsed as a reading: the envelope names the engine, and anything but
//! `hermes` is the one fixed line below.

use super::bundle::{self, CompanionInfo};
use super::{changed, neutral, CrewLive};
use crate::crew::engine_read::{engine_of, Engine};
use crate::readers::runtime::ReaderControl;
use crate::redact::{write_reader_status, Outcome, Reader};
use crate::remote::{self, Request, Unreachable};
use crate::store::{now_ms, Store};
use rusqlite::Connection;
use std::time::Instant;
use tauri::{AppHandle, Manager};

/// What the Mac says when an address answers as anything but the Hermes engine: an old companion refusing the verb, another
/// engine's reply, an error in place of a reading. Fixed, so it can never carry a byte of what the other side sent.
pub(crate) const NOT_HERMES: &str = "this address is not the Hermes engine's";
/// The engine answered, as itself, that it has made no reading yet (its first loop has not finished).
pub(crate) const NO_READING_YET: &str = "the engine has made no reading yet";
/// What the Mac says while the engine is Hermes and no address is set.
pub(crate) const NO_ADDRESS: &str = "no engine address";

/// Whether the pages read the Hermes engine now (the engine row, under a short guard).
pub(crate) fn is_hermes(app: &AppHandle) -> bool {
    let store = app.state::<Store>();
    let conn = store.conn();
    engine_of(&conn, store.org_id()) == Engine::Hermes
}

/// The companion's reply to `reading`: `{ "v": 1, "engine": "hermes", "reading": <kinas-crew.v1> }` and nothing else. Any
/// other shape — an error, a refusal, another engine's name, a missing reading — is not the Hermes engine's.
fn open_envelope(value: serde_json::Value) -> Result<serde_json::Value, &'static str> {
    let serde_json::Value::Object(mut o) = value else { return Err(NOT_HERMES) };
    let ours = o.len() == 3 && o.get("v").and_then(serde_json::Value::as_u64) == Some(1) && o.get("engine").and_then(serde_json::Value::as_str) == Some("hermes");
    match (ours, o.remove("reading")) {
        (true, Some(reading)) => Ok(reading),
        _ => Err(NOT_HERMES),
    }
}

/// Why a reading was not taken, and what to tell the reachability row: `why` is None when the door was reached and the
/// engine answered as itself.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct NotTaken {
    pub line: String,
    pub why: Option<Unreachable>,
}

/// The whole reading or none of it: one transaction, rolled back if anything fails.
fn apply_in_one_transaction(conn: &mut Connection, org: &str, reading: &neutral::NeutralReading, now: i64) -> rusqlite::Result<neutral::Applied> {
    let tx = conn.transaction()?;
    let applied = neutral::apply_neutral(&tx, org, reading, now)?;
    tx.commit()?;
    Ok(applied)
}

/// One attempt, from the door's reply to the rows: the pure chain a test can drive without a window. On success the
/// reading is applied in one transaction, the crew reader's row is ok and the door is recorded as reached; on any failure
/// no engine table changes, the reader's row carries the one line, and the door is recorded as it answered.
pub(crate) fn take(conn: &mut Connection, org: &str, label: &str, now: i64, reply: Result<serde_json::Value, Unreachable>) -> Result<neutral::Applied, NotTaken> {
    let outcome = reply
        .map_err(|why| match why {
            // An old companion answers an unknown verb with a refusal and exit 2: that is not the engine's.
            Unreachable::CompanionRefused => NotTaken { line: NOT_HERMES.into(), why: Some(why) },
            other => NotTaken { line: other.words(label), why: Some(other) },
        })
        .and_then(|value| open_envelope(value).map_err(|line| NotTaken { line: line.into(), why: Some(Unreachable::CompanionRefused) }))
        .and_then(|reading| match reading {
            // The engine's own words for "not yet": a companion that is the engine, with nothing to say.
            serde_json::Value::Null => Err(NotTaken { line: NO_READING_YET.into(), why: None }),
            reading => neutral::parse_value(reading).map_err(|line| NotTaken { line, why: Some(Unreachable::BadReply) }),
        })
        .and_then(|reading| {
            apply_in_one_transaction(conn, org, &reading, now)
                .map(|applied| (applied, reading))
                .map_err(|_| NotTaken { line: "the reading could not be kept".into(), why: Some(Unreachable::CompanionFailed) })
        });
    match outcome {
        Ok((applied, reading)) => {
            let info = CompanionInfo { version: reading.companion.version.0.clone(), heartbeat_at: reading.companion.heartbeat_at.0 as i64 };
            let _ = bundle::remember(conn, org, label, now, Ok(&bundle::heartbeat_here(&info, Some(reading.at.0 as i64), now)));
            let _ = write_reader_status(conn, org, Reader::Crew, Outcome::Success, now);
            Ok(applied)
        }
        Err(not_taken) => {
            match not_taken.why {
                Some(why) => {
                    let _ = bundle::remember(conn, org, label, now, Err(why));
                    let _ = write_reader_status(conn, org, Reader::Crew, Outcome::Error(&not_taken.line), now);
                }
                None => {
                    let _ = write_reader_status(conn, org, Reader::Crew, Outcome::NotConfigured(&not_taken.line), now);
                }
            }
            Err(not_taken)
        }
    }
}

/// One cycle while the engine is Hermes: one `reading` through the door with no guard held, then `take`. Returns whether the
/// reading was taken.
pub(crate) fn cycle_engine(app: &AppHandle) -> bool {
    let started = Instant::now();
    let now = now_ms();
    let store = app.state::<Store>();
    let (address, cursor) = {
        let conn = store.conn();
        (crate::place::engine_place(&conn, store.org_id()), neutral::cursor_of(&conn, store.org_id()))
    };
    let live = app.state::<CrewLive>();
    let ok = match address {
        None => {
            let conn = store.conn();
            let _ = write_reader_status(&conn, store.org_id(), Reader::Crew, Outcome::NotConfigured(NO_ADDRESS), now);
            true
        }
        Some((target, label)) => {
            let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
            let reply = remote::call(&target, &data_dir, &Request::Reading { cursor });
            let mut conn = store.conn();
            let taken = take(&mut conn, store.org_id(), &label, now_ms(), reply);
            live.set_remote_failing(taken.as_ref().err().is_some_and(|n| n.why.is_some()), now);
            match &taken {
                Ok(a) => log::info!("crew: engine reading {} tasks, {} runs, {} new events in {} ms", a.tasks, a.runs, a.new_events, started.elapsed().as_millis()),
                Err(_) => log::info!("crew: engine reading failed in {} ms", started.elapsed().as_millis()),
            }
            taken.is_ok()
        }
    };
    changed(app);
    ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crew::engine_read::set_engine;
    use serde_json::{json, Value};

    fn reading_text() -> String {
        std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/engine/reading.full.synthetic.json")).unwrap()
    }

    fn envelope(edit: impl FnOnce(&mut Value)) -> Value {
        let mut reading: Value = serde_json::from_str(&reading_text()).unwrap();
        edit(&mut reading);
        json!({"v": 1, "engine": "hermes", "reading": reading})
    }

    fn open() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        set_engine(&store.conn(), store.org_id(), Engine::Hermes).unwrap();
        (dir, store)
    }

    fn engine_rows(conn: &Connection) -> Vec<(String, Vec<Vec<rusqlite::types::Value>>)> {
        let names: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'engine_%' ORDER BY name")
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

    fn reader(conn: &Connection) -> (String, Option<String>, Option<i64>) {
        conn.query_row("SELECT state, last_error, last_success_at FROM reader_status WHERE reader = 'crew'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    }

    fn reach(conn: &Connection) -> (Option<String>, Option<i64>) {
        conn.query_row("SELECT reason, last_success_at FROM vps_reachability", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    /// Fails if a good reading is not applied, the crew reader's row not ok, or the door not recorded as reached.
    #[test]
    fn a_good_reply_is_applied_and_the_reader_is_ok() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        let applied = take(&mut conn, store.org_id(), "lab", 1_796_590_650_000, Ok(envelope(|_| {}))).unwrap();
        assert_eq!((applied.tasks, applied.runs, applied.new_events), (16, 3, 3));
        assert_eq!(reader(&conn), ("ok".into(), None, Some(1_796_590_650_000)));
        assert_eq!(reach(&conn), (None, Some(1_796_590_650_000)));
        let heartbeat: i64 = conn.query_row("SELECT companion_heartbeat_at FROM vps_reachability", [], |r| r.get(0)).unwrap();
        assert_eq!(heartbeat, 1_796_590_650_000 - 10_000, "as old here as it was there when served");
    }

    /// Fails if a refused reading changes an engine table, or replaces the last good reading.
    #[test]
    fn a_refused_reading_keeps_the_last_good_one_and_says_why_in_one_line() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        take(&mut conn, store.org_id(), "lab", 1_000, Ok(envelope(|_| {}))).unwrap();
        let good = engine_rows(&conn);
        assert!(good.iter().any(|(n, rows)| n == "engine_tasks" && rows.len() == 16));
        let bad: Vec<(&str, Value)> = vec![
            ("another version", envelope(|r| r["v"] = json!(2))),
            ("an unknown field", envelope(|r| r["surprise"] = json!(1))),
            ("a task ready with no tests", envelope(|r| {
                r["tasks"][0]["word"] = json!("ready");
            })),
            ("a card id that is not one", envelope(|r| r["tasks"][1]["id"] = json!("t_nothex"))),
            ("a null where unknown belongs", envelope(|r| r["tasks"][2]["tests"]["passed"] = Value::Null)),
        ];
        for (name, reply) in bad {
            let err = take(&mut conn, store.org_id(), "lab", 2_000, Ok(reply)).unwrap_err();
            assert!(!err.line.is_empty() && !err.line.contains('\n'), "{name}: {:?}", err.line);
            assert_eq!(engine_rows(&conn), good, "{name}: a refused reading changed an engine table");
            let (state, error, last_success) = reader(&conn);
            assert_eq!((state.as_str(), error.as_deref(), last_success), ("error", Some(err.line.as_str()), Some(1_000)), "{name}");
            assert_eq!(reach(&conn).0.as_deref(), Some("bad-reply"), "{name}");
        }
        let err = take(&mut conn, store.org_id(), "lab", 2_000, Ok(envelope(|r| r["v"] = json!(2)))).unwrap_err();
        assert!(err.line.starts_with("reading version "), "{}", err.line);
        // And the next good one is applied as if nothing had happened.
        take(&mut conn, store.org_id(), "lab", 3_000, Ok(envelope(|_| {}))).unwrap();
        assert_eq!(reader(&conn).0, "ok");
    }

    /// Fails if another engine's bytes, an error, or an old companion's refusal can reach the parser or change a table.
    #[test]
    fn an_address_that_is_not_the_hermes_engine_is_refused_with_the_one_fixed_line() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        take(&mut conn, store.org_id(), "lab", 1_000, Ok(envelope(|_| {}))).unwrap();
        let good = engine_rows(&conn);
        let reading: Value = serde_json::from_str(&reading_text()).unwrap();
        let replies: Vec<(&str, Result<Value, Unreachable>)> = vec![
            ("an old companion's refusal and exit 2", Err(Unreachable::CompanionRefused)),
            ("a refusal in a reply", Ok(json!({"v": 1, "error": "refused", "why": "no such verb"}))),
            ("the Firstmate companion's bundle", Ok(json!({"v": 1, "installed": true, "companion": {"version": "0.1.0", "heartbeat_at": 1}}))),
            ("another engine's name", Ok(json!({"v": 1, "engine": "firstmate", "reading": reading}))),
            ("an engine that is none", Ok(json!({"v": 1, "engine": "none", "reading": reading}))),
            ("an ambiguous engine", Ok(json!({"v": 1, "engine": "ambiguous", "reading": reading}))),
            ("a reading with no engine", Ok(json!({"v": 1, "reading": reading}))),
            ("an envelope with no reading", Ok(json!({"v": 1, "engine": "hermes"}))),
            ("an envelope with a field more", Ok(json!({"v": 1, "engine": "hermes", "reading": reading, "x": 1}))),
            ("another envelope version", Ok(json!({"v": 2, "engine": "hermes", "reading": reading}))),
            ("the bare reading, unwrapped", Ok(reading.clone())),
            ("not an object", Ok(json!([1, 2]))),
        ];
        for (name, reply) in replies {
            let err = take(&mut conn, store.org_id(), "lab", 2_000, reply).unwrap_err();
            assert_eq!(err.line, NOT_HERMES, "{name}");
            assert_eq!(engine_rows(&conn), good, "{name}: an engine table changed");
            assert_eq!(reader(&conn), ("error".into(), Some("this address is not the Hermes engine's".into()), Some(1_000)), "{name}");
            assert_eq!(reach(&conn).0.as_deref(), Some("refused"), "{name}");
        }
    }

    /// Fails if the engine's "no reading yet" is taken for a reading, an error, or a failed door.
    #[test]
    fn a_hermes_companion_with_no_reading_yet_is_not_an_error_and_changes_nothing() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        let err = take(&mut conn, store.org_id(), "lab", 1_000, Ok(json!({"v": 1, "engine": "hermes", "reading": null}))).unwrap_err();
        assert_eq!((err.line.as_str(), err.why), (NO_READING_YET, None));
        assert_eq!(conn.query_row::<i64, _, _>("SELECT count(*) FROM engine_tasks", [], |r| r.get(0)).unwrap(), 0);
        let (state, line, _) = reader(&conn);
        assert_eq!((state.as_str(), line.as_deref()), ("not_configured", Some(NO_READING_YET)));
        assert_eq!(conn.query_row::<i64, _, _>("SELECT count(*) FROM vps_reachability", [], |r| r.get(0)).unwrap(), 0, "the door was not failing");
    }

    /// Fails if a door that could not be reached is described in ssh's words, or changes a table.
    #[test]
    fn a_door_that_fails_says_so_in_the_doors_words_and_keeps_the_last_reading() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        take(&mut conn, store.org_id(), "lab", 1_000, Ok(envelope(|_| {}))).unwrap();
        let good = engine_rows(&conn);
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let err = take(&mut conn, store.org_id(), "lab", 2_000, Err(why)).unwrap_err();
            assert_eq!(err.line, why.words("lab"));
            assert!(err.line.starts_with("can't reach lab: "));
            assert_eq!(engine_rows(&conn), good);
            assert_eq!(reach(&conn), (Some(why.code().into()), Some(1_000)), "the last success is kept across a failure");
        }
        assert_eq!(reader(&conn).2, Some(1_000));
    }

    /// Fails if a reading reaches a table the engine does not own, whichever way the attempt ends.
    #[test]
    fn taking_a_reading_writes_no_crew_table() {
        let (_dir, store) = open();
        let mut conn = store.conn();
        conn.execute_batch(&format!(
            "INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{0}', 'live-9c2e', 'scout', 'g', 2, 3);
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{0}', 'live-9c2e', 'k', 'needs-decision', 'q', 2);
             INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('{0}', 'r1', 'live-9c2e', 'live-9c2e@k@2', 'answer', 'mac', 'delivered');",
            store.org_id()
        ))
        .unwrap();
        let crew = |conn: &Connection| -> Vec<i64> {
            ["crew_tasks", "crew_workers", "crew_events", "crew_decisions", "crew_ledger", "crew_answers"]
                .iter()
                .map(|t| conn.query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0)).unwrap())
                .collect()
        };
        let before = crew(&conn);
        assert_eq!(before, [1, 0, 0, 1, 0, 1]);
        take(&mut conn, store.org_id(), "lab", 1_000, Ok(envelope(|_| {}))).unwrap();
        let _ = take(&mut conn, store.org_id(), "lab", 2_000, Ok(json!({"v": 1, "error": "refused"})));
        assert_eq!(crew(&conn), before);
    }
}
