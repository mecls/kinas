//! The Hermes engine's Factory source (build spec §24 D5): one row per task the engine has had, computed from the engine's own
//! tables (`engine_tasks`, `engine_task_state`, `engine_runs`, `engine_events`, `engine_decisions`, `engine_answers`) and nothing
//! else. It never reads a table of the Firstmate era, its event log included. A figure the store does not hold is `null`, never 0 and
//! never a guess; the page counts weeks from these rows with `@kinas/factory`'s helpers, as it does for the Firstmate era.

use super::engine_read::{answered, escalation_view, EscalationView};
use super::CrewError;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashMap;
use tauri::Manager;

/// How a task ended, from the last word the lab gave it: merged, closed and failed are the three that end one; every other word is a
/// task still open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Merged,
    Closed,
    Failed,
    Open,
}

/// One task of the Hermes engine, as the Factory page counts it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineFactoryTask {
    pub id: String,
    pub project: String,
    pub first_seen_at: i64,
    /// When the task was asked for, as `engine_tasks.requested_at` holds it; null when the store has none. `first_seen_at` is when this
    /// Mac first read the task, not a start time, so a duration is counted from this field alone.
    pub requested_at: Option<i64>,
    /// The merged, closed or failed time when the store holds it, else null; always null for an open task.
    pub ended_at: Option<i64>,
    pub outcome: Outcome,
    /// `local` or `cloud`: the latest run's, or the lab's own word for a task that has no run yet.
    pub model_kind: String,
    /// The latest run's model, null when there is no run or the lab did not name it.
    pub model: Option<String>,
    pub runs: i64,
    /// Corrections the lab counted for the task (the runs that began as one).
    pub corrections: i64,
    /// The first run's tests passed and the task needed no correction. Never true when tests were not run or unknown.
    pub first_run_success: bool,
    pub escalation: Option<EscalationView>,
    /// Total milliseconds the captain took to answer or approve what the task asked of them; null when nothing was answered.
    pub waiting_ms: Option<i64>,
    /// Summed over the runs that gave a figure; null when none did.
    pub tokens_in: Option<i64>,
    pub tokens_out: Option<i64>,
    pub tokens_source: String,
}

/// What the Factory page reads for the Hermes engine: the rows, when the crew reader last read, and whether that was a success.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineFactory {
    pub tasks: Vec<EngineFactoryTask>,
    pub as_of: Option<i64>,
    pub fresh: bool,
}

/// A decision's waiting, as the Factory counts it: it opened, and the captain answered or approved. The resolving word in
/// `engine_events` is `answered` for a question and `merged` for a pull request ready to merge (the captain's approval, whether
/// given here or on GitHub); a failure that holds a task has none, since a Retry or an Escalate leaves no event of its own.
/// When the crew reader last read successfully, and whether its last attempt was a success: the same rule the Firstmate era's Factory read uses, kept as a twin here
/// because that file is locked (scripts/old-crew-path.test.ts).
pub(crate) fn crew_freshness(conn: &Connection, org: &str) -> (Option<i64>, bool) {
    conn.query_row("SELECT last_success_at, state FROM reader_status WHERE org_id = ?1 AND reader = 'crew'", params![org], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, String>(1)?)))
        .map(|(at, state)| (at, state == "ok"))
        .unwrap_or((None, false))
}

fn resolving_word(verb: &str) -> Option<&'static str> {
    match verb {
        "question" => Some("answered"),
        "ready-to-merge" => Some("merged"),
        _ => None,
    }
}

/// The last word's outcome: merged, closed and failed end a task; every other word is a task still open.
fn outcome_of(word: &str) -> Outcome {
    match word {
        "merged" => Outcome::Merged,
        "closed" => Outcome::Closed,
        "failed" => Outcome::Failed,
        _ => Outcome::Open,
    }
}

impl Outcome {
    fn word(self) -> Option<&'static str> {
        match self {
            Outcome::Merged => Some("merged"),
            Outcome::Closed => Some("closed"),
            Outcome::Failed => Some("failed"),
            Outcome::Open => None,
        }
    }
}

/// One run as the Factory reads it.
struct RunRow {
    model: Option<String>,
    kind: Option<String>,
    tests: Option<String>,
    tokens_in: Option<i64>,
    tokens_out: Option<i64>,
    source: Option<String>,
}

/// One decision as the Factory reads it.
struct DecisionRow {
    key: String,
    verb: String,
    opened_at: i64,
}

/// The tokens of a task: each direction summed over the runs that gave it (null when none did), and the source of the sum. It is
/// `reported` only when every run of the task reported its figures; it is `estimated` when any figure was estimated, was given with no
/// source, or when some run gave none (the sum then leaves a run out); it is `unknown`, with both numbers null, when no run gave one.
fn tokens_of(runs: &[RunRow]) -> (Option<i64>, Option<i64>, &'static str) {
    let sum = |pick: fn(&RunRow) -> Option<i64>| runs.iter().filter_map(pick).reduce(i64::saturating_add);
    let (tokens_in, tokens_out) = (sum(|r| r.tokens_in), sum(|r| r.tokens_out));
    let gave = |r: &&RunRow| r.tokens_in.is_some() || r.tokens_out.is_some();
    if !runs.iter().any(|r| gave(&r)) {
        return (None, None, "unknown");
    }
    let every_run_reported = runs.iter().all(|r| gave(&r) && r.source.as_deref() == Some("reported"));
    (tokens_in, tokens_out, if every_run_reported { "reported" } else { "estimated" })
}

/// The total time the captain took over a task's decisions: for each decision, from its opening to the earlier of the answer the Mac
/// recorded for it and the resolving event inside its window (from its opening up to the next decision of the task, so that a later
/// decision never borrows an earlier one's resolution). A decision nothing has resolved adds nothing; none resolved is null.
fn waiting_of(conn: &Connection, org: &str, task: &str, decisions: &[DecisionRow], events: &[(String, i64)]) -> rusqlite::Result<Option<i64>> {
    let mut total: Option<i64> = None;
    for (i, d) in decisions.iter().enumerate() {
        let next = decisions[i + 1..].iter().map(|n| n.opened_at).find(|&at| at > d.opened_at).unwrap_or(i64::MAX);
        let by_event = resolving_word(&d.verb).and_then(|word| events.iter().filter(|(w, at)| w == word && *at >= d.opened_at && *at < next).map(|(_, at)| *at).min());
        let by_answer = answered(conn, org, task, &d.key, d.opened_at)?.map(|a| a.at);
        if let Some(resolved) = [by_event, by_answer].into_iter().flatten().min() {
            total = Some(total.unwrap_or(0).saturating_add((resolved - d.opened_at).max(0)));
        }
    }
    Ok(total)
}

/// Everything of one table, grouped by task, in the order the Factory reads it.
fn grouped<T>(conn: &Connection, sql: &str, org: &str, row: impl Fn(&rusqlite::Row) -> rusqlite::Result<(String, T)>) -> rusqlite::Result<HashMap<String, Vec<T>>> {
    let mut stmt = conn.prepare(sql)?;
    let mut out: HashMap<String, Vec<T>> = HashMap::new();
    for item in stmt.query_map(params![org], |r| row(r))? {
        let (task, value) = item?;
        out.entry(task).or_default().push(value);
    }
    Ok(out)
}

pub(crate) fn read(conn: &Connection, org: &str, to: i64) -> rusqlite::Result<EngineFactory> {
    let runs = grouped(
        conn,
        "SELECT task_id, model, model_kind, tests_state, tokens_in, tokens_out, tokens_source FROM engine_runs WHERE org_id = ?1 ORDER BY task_id, run_id",
        org,
        |r| Ok((r.get(0)?, RunRow { model: r.get(1)?, kind: r.get(2)?, tests: r.get(3)?, tokens_in: r.get(4)?, tokens_out: r.get(5)?, source: r.get(6)? })),
    )?;
    let events = grouped(
        conn,
        "SELECT task_id, word, at FROM engine_events WHERE org_id = ?1 AND word IN ('merged','closed','failed','answered') ORDER BY task_id, at",
        org,
        |r| Ok((r.get(0)?, (r.get::<_, String>(1)?, r.get::<_, i64>(2)?))),
    )?;
    let decisions = grouped(
        conn,
        "SELECT task_id, key, verb, opened_at FROM engine_decisions WHERE org_id = ?1 ORDER BY task_id, opened_at, key",
        org,
        |r| Ok((r.get(0)?, DecisionRow { key: r.get(1)?, verb: r.get(2)?, opened_at: r.get(3)? })),
    )?;

    let mut stmt = conn.prepare(
        "SELECT t.id, t.project, t.first_seen_at, t.requested_at, s.word, s.model_kind, s.corrections, s.escalation_reason, s.escalation_at, s.ended_at
         FROM engine_tasks t JOIN engine_task_state s ON s.org_id = t.org_id AND s.task_id = t.id
         WHERE t.org_id = ?1 AND t.first_seen_at < ?2 ORDER BY t.first_seen_at, t.id",
    )?;
    let base = stmt
        .query_map(params![org, to], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, Option<i64>>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, i64>(6)?, r.get::<_, Option<String>>(7)?, r.get::<_, Option<i64>>(8)?, r.get::<_, Option<i64>>(9)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let none: (Vec<RunRow>, Vec<(String, i64)>, Vec<DecisionRow>) = Default::default();
    let mut tasks = Vec::with_capacity(base.len());
    for (id, project, first_seen_at, requested_at, word, state_kind, corrections, reason, escalated_at, state_ended_at) in base {
        let (task_runs, task_events, task_decisions) = (runs.get(&id).unwrap_or(&none.0), events.get(&id).unwrap_or(&none.1), decisions.get(&id).unwrap_or(&none.2));
        let outcome = outcome_of(&word);
        let ended_at = outcome.word().and_then(|w| state_ended_at.or_else(|| task_events.iter().filter(|(ew, _)| ew == w).map(|(_, at)| *at).max()));
        let (tokens_in, tokens_out, tokens_source) = tokens_of(task_runs);
        let latest = task_runs.last();
        tasks.push(EngineFactoryTask {
            waiting_ms: waiting_of(conn, org, &id, task_decisions, task_events)?,
            project,
            first_seen_at,
            requested_at,
            ended_at,
            outcome,
            model_kind: latest.and_then(|r| r.kind.clone()).unwrap_or(state_kind),
            model: latest.and_then(|r| r.model.clone()),
            runs: task_runs.len() as i64,
            first_run_success: corrections == 0 && task_runs.first().is_some_and(|r| r.tests.as_deref() == Some("passed")),
            corrections,
            escalation: escalation_view(reason, escalated_at),
            tokens_in,
            tokens_out,
            tokens_source: tokens_source.to_string(),
            id,
        });
    }
    let (as_of, fresh) = crew_freshness(conn, org);
    Ok(EngineFactory { tasks, as_of, fresh })
}

/// The Hermes engine's Factory source: every task first seen before `to`, oldest first.
#[tauri::command]
pub async fn crew_engine_factory(app: tauri::AppHandle, to: i64) -> Result<EngineFactory, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<crate::store::Store>();
        let conn = store.conn();
        read(&conn, store.org_id(), to).map_err(|e| CrewError::internal(format!("could not read the engine's factory: {e}")))
    })
    .await
    .map_err(|e| CrewError::internal(format!("the engine's factory could not be read: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use serde_json::{json, Value};

    const T: i64 = 1_796_000_000_000;
    const MIN: i64 = 60_000;

    fn open() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }

    /// A task, its live state and its runs, written straight into the engine's tables; a run's id is its place in the list.
    struct Seed<'a> {
        id: String,
        first_seen: i64,
        word: &'a str,
        corrections: i64,
        ended_at: Option<i64>,
        kind: &'a str,
        escalation: Option<(Option<&'a str>, i64)>,
        runs: Vec<Run<'a>>,
    }
    struct Run<'a> {
        model: Option<&'a str>,
        kind: Option<&'a str>,
        tests: Option<&'a str>,
        tokens: (Option<i64>, Option<i64>, Option<&'a str>),
    }
    fn run<'a>(model: &'a str, kind: &'a str, tests: &'a str) -> Run<'a> {
        Run { model: Some(model), kind: Some(kind), tests: Some(tests), tokens: (None, None, Some("unknown")) }
    }
    impl<'a> Run<'a> {
        fn tokens(mut self, i: i64, o: i64, source: &'a str) -> Run<'a> {
            self.tokens = (Some(i), Some(o), Some(source));
            self
        }
    }
    fn seed<'a>(id: &str) -> Seed<'a> {
        Seed { id: id.to_string(), first_seen: T, word: "working", corrections: 0, ended_at: None, kind: "local", escalation: None, runs: vec![] }
    }

    fn put(store: &Store, s: Seed) {
        let (conn, org) = (store.conn(), store.org_id());
        conn.execute("INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES (?1, ?2, 'scratch-repo', 't', 'pi-local', ?3, ?3)", params![org, s.id, s.first_seen]).unwrap();
        conn.execute(
            "INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, tests_state, security_state, advisory, corrections, escalation_reason, escalation_at, tokens_source, ended_at, observed_at)
             VALUES (?1, ?2, ?3, 'pi-local', ?4, 'not-run', 'not-run', 'none', ?5, ?6, ?7, 'unknown', ?8, ?9)",
            params![org, s.id, s.word, s.kind, s.corrections, s.escalation.and_then(|e| e.0), s.escalation.map(|e| e.1), s.ended_at, T],
        )
        .unwrap();
        for (i, r) in s.runs.iter().enumerate() {
            conn.execute(
                "INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state, tokens_in, tokens_out, tokens_source) VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![org, s.id, i as i64 + 1, r.model, r.kind, r.tests, r.tokens.0, r.tokens.1, r.tokens.2],
            )
            .unwrap();
        }
    }

    fn event(store: &Store, task: &str, word: &str, at: i64) {
        store.conn().execute("INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES (?1, ?2, 'scratch-repo', ?3, ?4)", params![store.org_id(), task, word, at]).unwrap();
    }

    fn decision(store: &Store, task: &str, key: &str, verb: &str, opened: i64) {
        store.conn().execute("INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, ?2, ?3, ?4, 's', ?5)", params![store.org_id(), task, key, verb, opened]).unwrap();
    }

    fn answer_row(store: &Store, task: &str, key: &str, opened: i64, delivered: i64, outcome: &str) {
        store
            .conn()
            .execute(
                "INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome, delivered_at) VALUES (?1, ?2, ?3, ?4, 'approve', 'mac', ?5, ?6)",
                params![store.org_id(), format!("r-{task}-{key}-{delivered}"), task, format!("{task}@{key}@{opened}"), outcome, delivered],
            )
            .unwrap();
    }

    fn rows(store: &Store, to: i64) -> Vec<Value> {
        serde_json::to_value(read(&store.conn(), store.org_id(), to).unwrap()).unwrap()["tasks"].as_array().unwrap().clone()
    }
    fn row(store: &Store, id: &str) -> Value {
        rows(store, i64::MAX).into_iter().find(|r| r["id"] == id).unwrap_or_else(|| panic!("{id} is not in the output"))
    }

    const READY_A: &str = "ready-0123456789abcdef0123456789abcdef01234567";
    const READY_B: &str = "ready-89abcdef0123456789abcdef0123456789abcdef";

    /// Fails if the Factory source is anything but a row per task, with every field the page counts from, in the shape the page reads.
    #[test]
    fn a_merged_first_run_task_is_one_row_with_every_field() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", ended_at: Some(T + 90 * MIN), runs: vec![run("local-default", "local", "passed").tokens(1200, 340, "reported")], ..seed("t_00000001") });
        assert_eq!(
            rows(&store, i64::MAX),
            [json!({
                "id": "t_00000001", "project": "scratch-repo", "first_seen_at": T, "requested_at": null, "ended_at": T + 90 * MIN, "outcome": "merged",
                "model_kind": "local", "model": "local-default", "runs": 1, "corrections": 0, "first_run_success": true,
                "escalation": null, "waiting_ms": null, "tokens_in": 1200, "tokens_out": 340, "tokens_source": "reported"
            })]
        );
        let whole = serde_json::to_value(read(&store.conn(), store.org_id(), i64::MAX).unwrap()).unwrap();
        assert_eq!(whole.as_object().unwrap().keys().map(String::as_str).collect::<Vec<_>>(), ["as_of", "fresh", "tasks"]);
    }

    /// Fails if corrections, the first run's success or the model are taken from anywhere but the lab's count and the right run.
    #[test]
    fn a_task_with_two_corrections_is_not_a_first_run_success_and_names_its_latest_runs_model() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", corrections: 2, ended_at: Some(T + 10), runs: vec![run("local-a", "local", "failed"), run("local-a", "local", "failed"), run("local-b", "local", "passed")], ..seed("t_00000002") });
        let r = row(&store, "t_00000002");
        assert_eq!((&r["runs"], &r["corrections"], &r["first_run_success"], &r["model"]), (&json!(3), &json!(2), &json!(false), &json!("local-b")));
        // A passing first run does not make a corrected task a success.
        put(&store, Seed { word: "merged", corrections: 1, ended_at: Some(T + 10), runs: vec![run("m", "local", "passed"), run("m", "local", "passed")], ..seed("t_00000012") });
        assert_eq!(row(&store, "t_00000012")["first_run_success"], json!(false));
        // The first run's tests are the first run's, not the latest's: a first run that failed and a later pass is no success.
        put(&store, Seed { word: "merged", ended_at: Some(T + 10), runs: vec![run("m", "local", "failed"), run("m", "local", "passed")], ..seed("t_00000013") });
        assert_eq!(row(&store, "t_00000013")["first_run_success"], json!(false));
        // And a first run that passed counts even if a later run (a restart) did not.
        put(&store, Seed { word: "merged", ended_at: Some(T + 10), runs: vec![run("m", "local", "passed"), run("m", "local", "not-run")], ..seed("t_00000014") });
        assert_eq!(row(&store, "t_00000014")["first_run_success"], json!(true));
        // Runs are taken in the order of their ids, not the order they were stored.
        put(&store, Seed { word: "merged", ended_at: Some(T + 10), ..seed("t_00000015") });
        for (run_id, tests, model) in [(2, "failed", "second"), (1, "passed", "first")] {
            store
                .conn()
                .execute("INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state) VALUES (?1, 't_00000015', ?2, ?2, ?4, 'local', ?3)", params![store.org_id(), run_id, tests, model])
                .unwrap();
        }
        let r = row(&store, "t_00000015");
        assert_eq!((&r["first_run_success"], &r["model"]), (&json!(true), &json!("second")));
    }

    /// Fails if a task whose tests were not run, are unknown, failed, or that has no run at all is ever a first-run success.
    #[test]
    fn first_run_success_is_never_true_without_tests_that_passed() {
        let (_d, store) = open();
        for (i, tests) in ["not-run", "unknown", "failed"].into_iter().enumerate() {
            put(&store, Seed { word: "merged", ended_at: Some(T + 10), runs: vec![run("m", "local", tests)], ..seed(&format!("t_0000002{i}")) });
            assert_eq!(row(&store, &format!("t_0000002{i}"))["first_run_success"], json!(false), "{tests}");
        }
        put(&store, Seed { word: "merged", ended_at: Some(T + 10), runs: vec![Run { tests: None, ..run("m", "local", "x") }], ..seed("t_00000025") });
        put(&store, Seed { word: "merged", ended_at: Some(T + 10), ..seed("t_00000026") });
        assert_eq!(row(&store, "t_00000025")["first_run_success"], json!(false), "a run the reading never stamped");
        assert_eq!(row(&store, "t_00000026")["first_run_success"], json!(false), "no run");
    }

    /// Fails if an escalated cloud task does not say its kind and model from its latest run, with the reason and time the lab gave,
    /// or an escalation with no reason is dropped.
    #[test]
    fn an_escalated_cloud_task_names_the_cloud_model_and_the_escalation() {
        let (_d, store) = open();
        put(
            &store,
            Seed {
                word: "ready",
                corrections: 2,
                kind: "cloud",
                escalation: Some((Some("corrections-limit"), T + 40 * MIN)),
                runs: vec![run("local-a", "local", "failed"), run("local-a", "local", "failed"), run("cloud-strong", "cloud", "passed").tokens(40_000, 5_200, "estimated")],
                ..seed("t_00000003")
            },
        );
        put(&store, Seed { word: "working", kind: "cloud", escalation: Some((None, T + 41 * MIN)), runs: vec![run("cloud-strong", "cloud", "not-run")], ..seed("t_00000004") });
        let r = row(&store, "t_00000003");
        assert_eq!((&r["model_kind"], &r["model"], &r["outcome"], &r["ended_at"]), (&json!("cloud"), &json!("cloud-strong"), &json!("open"), &Value::Null), "ready is still open");
        assert_eq!(r["escalation"], json!({"reason": "corrections-limit", "at": T + 40 * MIN}));
        assert_eq!(row(&store, "t_00000004")["escalation"], json!({"reason": null, "at": T + 41 * MIN}), "an escalation whose reason the lab did not give");
        put(&store, Seed { word: "merged", ended_at: Some(T), ..seed("t_00000005") });
        assert_eq!(row(&store, "t_00000005")["escalation"], Value::Null, "none made");
    }

    /// Fails if the outcome is not the task's last word (merged, closed or failed; anything else open), or an end time is shown for
    /// a task that has not ended, or is invented for one the store holds no time for.
    #[test]
    fn the_outcome_is_the_last_word_and_the_end_time_is_the_one_the_store_holds() {
        let (_d, store) = open();
        for (i, (word, outcome)) in [("merged", "merged"), ("closed", "closed"), ("failed", "failed"), ("working", "open"), ("ready", "open"), ("stuck", "open"), ("interrupted", "open"), ("needs-you", "open"), ("queued", "open"), ("unknown", "open")].into_iter().enumerate() {
            put(&store, Seed { word, ended_at: Some(T + 5 * MIN), ..seed(&format!("t_0000003{i}")) });
            let r = row(&store, &format!("t_0000003{i}"));
            let ended = if outcome == "open" { Value::Null } else { json!(T + 5 * MIN) };
            assert_eq!((&r["outcome"], &r["ended_at"]), (&json!(outcome), &ended), "{word}");
        }
        // The state's own end time, else the time of the event of the task's own outcome (the latest one), else null.
        put(&store, Seed { word: "merged", ..seed("t_00000040") });
        event(&store, "t_00000040", "merged", T + 7 * MIN);
        event(&store, "t_00000040", "merged", T + 9 * MIN);
        event(&store, "t_00000040", "closed", T + 99 * MIN);
        assert_eq!(row(&store, "t_00000040")["ended_at"], json!(T + 9 * MIN));
        put(&store, Seed { word: "failed", ended_at: Some(T + 3 * MIN), ..seed("t_00000041") });
        event(&store, "t_00000041", "failed", T + 8 * MIN);
        assert_eq!(row(&store, "t_00000041")["ended_at"], json!(T + 3 * MIN), "the state's time wins");
        put(&store, Seed { word: "closed", ..seed("t_00000042") });
        event(&store, "t_00000042", "merged", T + 8 * MIN);
        assert_eq!(row(&store, "t_00000042")["ended_at"], Value::Null, "another word's time is not this task's end");
        put(&store, Seed { word: "working", ..seed("t_00000043") });
        event(&store, "t_00000043", "merged", T + 8 * MIN);
        assert_eq!((&row(&store, "t_00000043")["outcome"], &row(&store, "t_00000043")["ended_at"]), (&json!("open"), &Value::Null), "an event does not end a task whose word has not");
    }

    /// Fails if a task that has no run is given a model, a token figure or a success it does not have, or if it is left out.
    #[test]
    fn a_task_with_no_runs_has_no_model_no_tokens_and_the_labs_kind() {
        let (_d, store) = open();
        put(&store, Seed { word: "queued", kind: "cloud", ..seed("t_00000050") });
        assert_eq!(
            row(&store, "t_00000050"),
            json!({
                "id": "t_00000050", "project": "scratch-repo", "first_seen_at": T, "requested_at": null, "ended_at": null, "outcome": "open",
                "model_kind": "cloud", "model": null, "runs": 0, "corrections": 0, "first_run_success": false,
                "escalation": null, "waiting_ms": null, "tokens_in": null, "tokens_out": null, "tokens_source": "unknown"
            })
        );
        // A run the lab did not name a model or a kind for: the model is unknown, the kind is the lab's for the task.
        put(&store, Seed { word: "working", runs: vec![Run { model: None, kind: None, tests: Some("not-run"), tokens: (None, None, None) }], ..seed("t_00000051") });
        let r = row(&store, "t_00000051");
        assert_eq!((&r["model"], &r["model_kind"], &r["tokens_source"], &r["runs"]), (&Value::Null, &json!("local"), &json!("unknown"), &json!(1)));
    }

    /// Fails if the tokens are not the sum over the runs with the strongest honest source, if a missing figure becomes 0, or if
    /// a figure from some runs is called reported when another run has none.
    #[test]
    fn tokens_are_summed_over_the_runs_with_the_strongest_honest_source() {
        let (_d, store) = open();
        let tokens = |runs: Vec<Run>| {
            let id = format!("t_{:08x}", 0x100 + rows(&store, i64::MAX).len());
            put(&store, Seed { word: "merged", ended_at: Some(T), runs, ..seed(&id) });
            let r = row(&store, &id);
            (r["tokens_in"].clone(), r["tokens_out"].clone(), r["tokens_source"].clone())
        };
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(100, 10, "reported"), run("m", "local", "passed").tokens(50, 5, "reported")]), (json!(150), json!(15), json!("reported")), "every run reported");
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(100, 10, "reported"), run("m", "cloud", "passed").tokens(50, 5, "estimated")]), (json!(150), json!(15), json!("estimated")), "any estimated");
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(7, 3, "estimated")]), (json!(7), json!(3), json!("estimated")));
        assert_eq!(tokens(vec![run("m", "local", "passed"), run("m", "local", "passed")]), (Value::Null, Value::Null, json!("unknown")), "no figures: unknown, never 0");
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(100, 10, "reported"), run("m", "local", "passed")]), (json!(100), json!(10), json!("estimated")), "a run with no figure makes the sum partial, so not reported");
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(100, 10, "reported"), Run { tokens: (None, None, None), ..run("m", "local", "passed") }]), (json!(100), json!(10), json!("estimated")), "a run whose source was never stamped");
        assert_eq!(tokens(vec![run("m", "local", "passed").tokens(0, 0, "reported")]), (json!(0), json!(0), json!("reported")), "a reported zero is a zero");
        // A figure a run gave for one direction only: the other direction is unknown.
        assert_eq!(tokens(vec![Run { tokens: (Some(9), None, Some("reported")), ..run("m", "local", "passed") }]), (json!(9), Value::Null, json!("reported")));
        // A figure with a source of unknown (it should not exist) is never called reported.
        assert_eq!(tokens(vec![Run { tokens: (Some(9), Some(1), Some("unknown")), ..run("m", "local", "passed") }]).2, json!("estimated"));
    }

    /// Fails if the time waiting for the captain is anything but the time from each decision opening to its own answer or approval,
    /// summed, or if a decision nobody answered, an answer for another decision, or a Firstmate-era row is counted.
    #[test]
    fn waiting_is_the_time_from_each_decision_opening_to_its_answer_or_approval() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", ended_at: Some(T + 60 * MIN), ..seed("t_00000060") });
        // A question answered 5 minutes after it opened, then a pull request approved (merged) 15 minutes after it was ready.
        decision(&store, "t_00000060", "b1-1", "question", T + MIN);
        event(&store, "t_00000060", "answered", T + 6 * MIN);
        decision(&store, "t_00000060", READY_A, "ready-to-merge", T + 20 * MIN);
        event(&store, "t_00000060", "merged", T + 35 * MIN);
        assert_eq!(row(&store, "t_00000060")["waiting_ms"], json!(20 * MIN), "5 + 15 minutes");

        // An answer the Mac recorded through the door counts for the decision whose key it names, and the earliest of the two counts once.
        put(&store, Seed { word: "ready", ..seed("t_00000061") });
        decision(&store, "t_00000061", READY_A, "ready-to-merge", T);
        answer_row(&store, "t_00000061", READY_A, T, T + 4 * MIN, "delivered");
        assert_eq!(row(&store, "t_00000061")["waiting_ms"], json!(4 * MIN));
        event(&store, "t_00000061", "merged", T + 9 * MIN);
        assert_eq!(row(&store, "t_00000061")["waiting_ms"], json!(4 * MIN), "the earlier of the answer and the merge");
        // An answer that was not delivered, or for another key, is not an answer to this one.
        put(&store, Seed { word: "ready", ..seed("t_00000062") });
        decision(&store, "t_00000062", READY_A, "ready-to-merge", T);
        answer_row(&store, "t_00000062", READY_A, T, T + MIN, "unreachable");
        answer_row(&store, "t_00000062", READY_B, T, T + MIN, "delivered");
        assert_eq!(row(&store, "t_00000062")["waiting_ms"], Value::Null);

        // Nothing waited, or nothing answered yet: null, never 0. An open decision adds nothing.
        put(&store, Seed { word: "needs-you", ..seed("t_00000063") });
        decision(&store, "t_00000063", "b1-1", "question", T);
        assert_eq!(row(&store, "t_00000063")["waiting_ms"], Value::Null, "still waiting");
        decision(&store, "t_00000060", "b9-9", "question", T + 50 * MIN);
        assert_eq!(row(&store, "t_00000060")["waiting_ms"], json!(20 * MIN), "an unanswered one adds nothing");
        // An event that happened before the decision opened, or on another task, is not its answer.
        put(&store, Seed { word: "needs-you", ..seed("t_00000064") });
        decision(&store, "t_00000064", "b1-1", "question", T + 10 * MIN);
        event(&store, "t_00000064", "answered", T + MIN);
        event(&store, "t_00000063", "answered", T + 12 * MIN);
        assert_eq!(row(&store, "t_00000064")["waiting_ms"], Value::Null);
        assert_eq!(row(&store, "t_00000063")["waiting_ms"], json!(12 * MIN), "its own answer");
        // The word that answers a question is `answered`, and the one that approves a pull request is `merged`: not each other's.
        put(&store, Seed { word: "ready", ..seed("t_00000065") });
        decision(&store, "t_00000065", READY_A, "ready-to-merge", T);
        event(&store, "t_00000065", "answered", T + MIN);
        put(&store, Seed { word: "needs-you", ..seed("t_00000066") });
        decision(&store, "t_00000066", "b1-1", "question", T);
        event(&store, "t_00000066", "merged", T + MIN);
        assert_eq!((&row(&store, "t_00000065")["waiting_ms"], &row(&store, "t_00000066")["waiting_ms"]), (&Value::Null, &Value::Null));
        // A failure that holds a task is answered by a retry the Mac does not record: no figure.
        put(&store, Seed { word: "failed", ended_at: Some(T), ..seed("t_00000067") });
        decision(&store, "t_00000067", "b2-2", "failed-needs-you", T);
        event(&store, "t_00000067", "merged", T + MIN);
        event(&store, "t_00000067", "answered", T + MIN);
        assert_eq!(row(&store, "t_00000067")["waiting_ms"], Value::Null);
    }

    /// Fails if `requested_at` is anything but the store's own `engine_tasks.requested_at` (null when it has none), if it is replaced
    /// by `first_seen_at`, or if any other duration is derived: no field of the row is a start-to-end time.
    #[test]
    fn requested_at_is_the_stores_own_and_null_when_it_has_none() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", ended_at: Some(T + 90 * MIN), first_seen: T + 80 * MIN, ..seed("t_00000071") });
        put(&store, Seed { word: "merged", ended_at: Some(T + 90 * MIN), first_seen: T + 80 * MIN, ..seed("t_00000072") });
        store.conn().execute("UPDATE engine_tasks SET requested_at = ?1 WHERE id = 't_00000072'", params![T + 5 * MIN]).unwrap();
        let (none, some) = (row(&store, "t_00000071"), row(&store, "t_00000072"));
        assert_eq!((&none["requested_at"], &none["first_seen_at"]), (&Value::Null, &json!(T + 80 * MIN)), "no request time: null, never the first sight");
        assert_eq!((&some["requested_at"], &some["first_seen_at"]), (&json!(T + 5 * MIN), &json!(T + 80 * MIN)));
        let keys: Vec<&str> = some.as_object().unwrap().keys().map(String::as_str).collect();
        assert!(!keys.iter().any(|k| k.contains("duration") || k.contains("elapsed")), "{keys:?}");
    }

    /// Fails if a decision's waiting is counted to a later resolving event of its window instead of the first one.
    #[test]
    fn waiting_ends_at_the_first_resolving_event_of_the_decisions_window() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", ended_at: Some(T + 60 * MIN), ..seed("t_00000073") });
        decision(&store, "t_00000073", "b1-1", "question", T);
        event(&store, "t_00000073", "answered", T + 3 * MIN);
        event(&store, "t_00000073", "answered", T + 30 * MIN);
        assert_eq!(row(&store, "t_00000073")["waiting_ms"], json!(3 * MIN));
    }

    /// Fails if a Deny's correction hides a later approval in the first decision's time, or the first decision's wait is invented: the
    /// second pull request's approval belongs to the second decision alone.
    #[test]
    fn a_later_decision_on_the_same_task_does_not_borrow_the_earlier_ones_resolution() {
        let (_d, store) = open();
        put(&store, Seed { word: "merged", ended_at: Some(T + 100 * MIN), corrections: 1, ..seed("t_00000070") });
        decision(&store, "t_00000070", READY_A, "ready-to-merge", T + 10 * MIN);
        decision(&store, "t_00000070", READY_B, "ready-to-merge", T + 50 * MIN);
        event(&store, "t_00000070", "merged", T + 70 * MIN);
        assert_eq!(row(&store, "t_00000070")["waiting_ms"], json!(20 * MIN), "only the second: 70 - 50");
    }

    /// Fails if a task first seen at or after `to` is included, one just before it is not, the order is not oldest first (then by id),
    /// or a task that left the reading is dropped.
    #[test]
    fn tasks_are_those_first_seen_before_to_oldest_first_and_a_gone_task_stays() {
        let (_d, store) = open();
        for (id, at) in [("t_00000083", T + 3), ("t_00000081", T + 1), ("t_00000082", T + 1), ("t_00000080", T), ("t_00000084", T + 4)] {
            put(&store, Seed { first_seen: at, ..seed(id) });
        }
        store.conn().execute("UPDATE engine_tasks SET gone_at = ?1 WHERE id = 't_00000080'", params![T + 9]).unwrap();
        let ids = |to: i64| rows(&store, to).iter().map(|r| r["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(T + 4), ["t_00000080", "t_00000081", "t_00000082", "t_00000083"], "first seen exactly at `to` is not before it");
        assert_eq!(ids(T + 5).len(), 5);
        assert_eq!(ids(T), Vec::<String>::new());
        assert_eq!(ids(i64::MIN).len(), 0);
    }

    /// Fails if a Firstmate-era row of any kind reaches the output, or if reading the Factory writes anything.
    #[test]
    fn a_firstmate_era_row_is_never_in_the_output_and_reading_writes_nothing() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        put(&store, Seed { word: "merged", ended_at: Some(T + MIN), runs: vec![run("local-default", "local", "passed")], ..seed("t_00000090") });
        {
            let conn = store.conn();
            conn.execute("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at, done_at) VALUES (?1, 'live-9c2e', 'scout', 'g', ?2, ?2, ?2)", params![org, T]).unwrap();
            conn.execute("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES (?1, 't_00000091', 'ship', 'g', ?2, ?2)", params![org, T]).unwrap();
            conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 't_00000090', 'k', 'needs-decision', 'q', ?2)", params![org, T]).unwrap();
            conn.execute("INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES (?1, 'r', 't_00000090', 't_00000090@k@1', 'answer', 'mac', 'delivered')", params![org]).unwrap();
            conn.execute("INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES (?1, 'live-9c2e', 'p', 'dispatched', ?2)", params![org, T]).unwrap();
            conn.execute("INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES (?1, 't_00000090', 'p', 'merged', ?2)", params![org, T + 99 * MIN]).unwrap();
            conn.execute("INSERT INTO factory_events (org_id, task_id, project, event, at, value) VALUES (?1, 't_00000090', 'p', 'tokens', ?2, 5000)", params![org, T + 99 * MIN]).unwrap();
        }
        let dump = |store: &Store| -> Vec<(String, i64)> {
            let conn = store.conn();
            let names: Vec<String> = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            names.into_iter().map(|n| { let c = conn.query_row(&format!("SELECT count(*) FROM \"{n}\""), [], |r| r.get(0)).unwrap(); (n, c) }).collect()
        };
        let before = dump(&store);
        let got = rows(&store, i64::MAX);
        assert_eq!(dump(&store), before, "reading the Factory changed a table");
        assert_eq!(got.iter().map(|r| r["id"].clone()).collect::<Vec<_>>(), [json!("t_00000090")], "only the engine's own task, even when a Firstmate-era row shares its id");
        let r = &got[0];
        assert_eq!((&r["ended_at"], &r["tokens_in"], &r["waiting_ms"], &r["tokens_source"]), (&json!(T + MIN), &Value::Null, &Value::Null, &json!("unknown")), "the era's merge, tokens and answer do not leak in");
        // The module's own code names no table of the other era.
        let code = include_str!("engine_factory.rs").split("#[cfg(test)]").next().unwrap().to_lowercase();
        for forbidden in ["factory_events", "crew_tasks", "crew_decisions", "crew_events", "crew_workers", "crew_answers", "crew_ledger", "delete from", "insert into", "update engine", "update crew"] {
            assert!(!code.contains(forbidden), "{forbidden}");
        }
    }

    /// Fails if `as_of` and `fresh` are not the crew reader's own: its last success, and whether its last attempt was one.
    #[test]
    fn as_of_and_fresh_follow_the_crew_reader_as_the_other_factory_read_does() {
        let (_d, store) = open();
        let get = || { let f = read(&store.conn(), store.org_id(), i64::MAX).unwrap(); (f.as_of, f.fresh) };
        assert_eq!(get(), (None, false));
        let now = 1_796_100_000_000_i64;
        store.conn().execute("INSERT INTO reader_status (org_id, reader, state, last_attempt_at, last_success_at, stale_after_ms, dead_after_ms) VALUES (?1, 'crew', 'ok', ?2, ?2, 60000, 600000)", params![store.org_id(), now]).unwrap();
        assert_eq!(get(), (Some(now), true));
        store.conn().execute("UPDATE reader_status SET state = 'error', last_attempt_at = ?2 WHERE org_id = ?1 AND reader = 'crew'", params![store.org_id(), now + 1]).unwrap();
        assert_eq!(get(), (Some(now), false));
        let theirs = crate::crew::factory::read(&store.conn(), store.org_id(), i64::MAX).unwrap();
        assert_eq!((theirs.as_of, theirs.fresh), get(), "the two reads say the same");
    }
}
