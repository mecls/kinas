//! The one read module for the Hermes engine (ADR 0035; build spec §11.1): it answers the Crew page, the Inbox's count
//! and the task panel from the `engine_*` tables, in the page types the Firstmate era already uses, so the React pages
//! change only where the PRD changed them. Which engine a page reads is `engine_state.engine`, a Mac-side row (hand-set in
//! Slice 1, set by the cut-over command later). A store with no row, or a damaged one, reads as Firstmate: nothing then
//! looks at an engine table.

use super::read::{AnsweredView, CrewSnapshot, CrewTaskDetail, DecisionRow, DetailPaths, EventRow, PrView, TaskRow};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

const DAY_MS: i64 = 86_400_000;
/// As the Firstmate era: finished work stays on the board 7 days, a task that left the reading 24 hours.
const DONE_SHOWN_MS: i64 = 7 * DAY_MS;
const GONE_SHOWN_MS: i64 = DAY_MS;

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

/// `KINAS_E2E_ENGINE=hermes|<target>|<label>` (debug builds only, README Environment variables): the target and label of a
/// well-formed value, validated as Settings validates them, and None for anything else. Pure.
#[cfg(debug_assertions)]
pub(crate) fn parse_e2e_engine(value: &str) -> Option<(String, String)> {
    let mut parts = value.split('|');
    let (Some("hermes"), Some(target), Some(label), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else { return None };
    (crate::place::valid_target(target).is_ok() && crate::place::valid_label(label).is_ok()).then(|| (target.to_string(), label.to_string()))
}

/// At app start in a debug build: the e2e's way to make the engine Hermes with an address, with no Settings and no command.
/// A value that does not parse is ignored without a word. The call site is behind `cfg(debug_assertions)`.
#[cfg(debug_assertions)]
pub(crate) fn apply_e2e_engine(conn: &Connection, org: &str, value: Option<&str>) {
    let Some((target, label)) = value.and_then(parse_e2e_engine) else { return };
    if crate::place::save_engine(conn, org, &target, &label).is_ok() {
        let _ = set_engine(conn, org, Engine::Hermes);
    }
}

/// The page's word for the lab's word (ADR 0035: the lab derives it, the Mac maps it). A word this list does not hold is
/// `unknown`, never a guess.
pub(crate) fn page_word(lab_word: &str) -> &'static str {
    match lab_word {
        "queued" | "waiting-model" => "queued",
        "planning" => "planning",
        "working" => "working",
        "testing" => "testing",
        "reviewing" => "reviewing",
        "needs-you" => "needs decision",
        "worker-says-done" => "worker says done",
        "ready" => "ready",
        "merged" => "done",
        "closed" => "gone",
        "failed" => "failed",
        "interrupted" => "interrupted",
        "stuck" => "stuck",
        _ => "unknown",
    }
}

/// The page's verb for the contract's decision kind, so the Inbox's existing sections hold: a question is blocked on you,
/// a pull request ready to merge needs your decision, a failure needs you and holds.
pub(crate) fn page_verb(kind: &str) -> &'static str {
    match kind {
        "question" => "blocked",
        "ready-to-merge" => "needs-decision",
        "failed-needs-you" => "captain-hold",
        _ => "needs-decision",
    }
}

/// What the Crew page draws of an engine task beyond the shared row. `null` is unknown: the page draws the word, never a
/// number it made up.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EngineTaskView {
    /// The word the lab derived, as it sent it.
    pub lab_word: String,
    pub lane: String,
    pub model_kind: String,
    pub queue_position: Option<i64>,
    pub wait_estimate_s: Option<i64>,
    pub tests: TestsView,
    pub security: SecurityView,
    pub advisory: String,
    /// Hermes's advisory review, in words, as the lab gave them; null when there are none. Shown, never read for a decision.
    pub advisory_note: Option<String>,
    pub corrections: i64,
    pub escalation: Option<EscalationView>,
    pub tokens: TokensView,
    pub last_activity_at: Option<i64>,
    /// The latest run's.
    pub model: Option<String>,
    pub harness: Option<String>,
    pub sandbox: Option<String>,
    pub worktree: Option<String>,
    pub activity: Option<String>,
    pub run_status: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct TestsView {
    pub state: String,
    pub passed: Option<i64>,
    pub failed: Option<i64>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct SecurityView {
    pub state: String,
    pub findings: Option<i64>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EscalationView {
    pub reason: Option<String>,
    pub at: i64,
}

/// An escalation exists when its time is set; its reason is null when the lab did not say one.
pub(crate) fn escalation_view(reason: Option<String>, at: Option<i64>) -> Option<EscalationView> {
    at.map(|at| EscalationView { reason, at })
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct TokensView {
    #[serde(rename = "in")]
    pub input: Option<i64>,
    pub out: Option<i64>,
    pub source: String,
}

/// One attempt, for the worker panel.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EngineRunView {
    pub run_id: i64,
    pub attempt: i64,
    pub model: Option<String>,
    pub model_kind: Option<String>,
    pub harness: Option<String>,
    pub sandbox: Option<String>,
    pub worktree: Option<String>,
    pub activity: Option<String>,
    pub status: Option<String>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub tests: Option<TestsView>,
    pub tokens: Option<TokensView>,
}

/// The task panel's engine part: the card's view and every attempt, newest first.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EngineDetail {
    #[serde(flatten)]
    pub view: EngineTaskView,
    pub runs: Vec<EngineRunView>,
}

/// What a reading says about the engine itself, as `engine_state.info` keeps it (a reading replaces it whole). `null` is
/// unknown: the Crew page's Hermes card draws the word.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct StoredInfo {
    pub name: String,
    pub version: Option<String>,
    pub pinned: bool,
    pub status: String,
    pub login_days_left: Option<i64>,
    pub checks: Vec<CheckView>,
    pub models: Vec<ModelView>,
    pub health: HealthView,
    pub allowlist: Vec<String>,
    /// The limits the lab works under; a row stored before the reading carried them has none (every one null).
    #[serde(default)]
    pub limits: LimitsView,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct CheckView {
    pub id: String,
    pub ok: bool,
    pub why: Option<String>,
    /// The part's release; null when the lab could not read it, and for a row stored before the reading carried it.
    #[serde(default)]
    pub version: Option<String>,
}

/// The engine's four limits as the lab stated them; null is unknown.
#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
pub struct LimitsView {
    pub local_sessions: Option<i64>,
    pub corrections: Option<i64>,
    pub stuck_minutes: Option<i64>,
    pub longest_task_minutes: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ModelView {
    pub id: String,
    pub kind: String,
    pub default: bool,
    pub available: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct HealthView {
    pub ram_used_pct: Option<i64>,
    pub cpu_pct: Option<i64>,
    pub gpu: Option<String>,
    pub model_busy: Option<bool>,
}

/// The last change of the default model the captain made through this Mac (`engine_model_changes`): the model that was the default
/// in the header this Mac held (null when it held none), the one chosen, and when.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct ModelChangedView {
    pub from: Option<String>,
    pub to: String,
    pub at: i64,
}

/// The Crew page's Hermes card header: the engine's facts and when this Mac last took a reading of them, and the latest change of
/// the default model (null when the captain has made none; always present).
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EngineHeaderView {
    #[serde(flatten)]
    pub info: StoredInfo,
    pub observed_at: i64,
    pub model_changed: Option<ModelChangedView>,
}

/// The stored header's text, or None before the first reading and for a text that is not one.
fn stored_info(conn: &Connection, org: &str) -> Option<(StoredInfo, i64)> {
    let (info, observed_at): (Option<String>, Option<i64>) =
        conn.query_row("SELECT info, observed_at FROM engine_state WHERE org_id = ?1", params![org], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten()?;
    Some((serde_json::from_str(&info?).ok()?, observed_at?))
}

/// The header from the last reading taken; None before the first, or if the stored text is not one.
fn header(conn: &Connection, org: &str) -> Option<EngineHeaderView> {
    let (info, observed_at) = stored_info(conn, org)?;
    Some(EngineHeaderView { info, observed_at, model_changed: model_changed(conn, org) })
}

/// The latest change of the default, by the order it was recorded in (a clock stepped back never hides the last one).
fn model_changed(conn: &Connection, org: &str) -> Option<ModelChangedView> {
    conn.query_row("SELECT from_id, to_id, at FROM engine_model_changes WHERE org_id = ?1 ORDER BY id DESC LIMIT 1", params![org], |r| {
        Ok(ModelChangedView { from: r.get(0)?, to: r.get(1)?, at: r.get(2)? })
    })
    .optional()
    .ok()
    .flatten()
}

/// The model that is the default in the last header this Mac held, or None when it holds none or none is marked.
pub(crate) fn stored_default_model(conn: &Connection, org: &str) -> Option<String> {
    stored_info(conn, org)?.0.models.into_iter().find(|m| m.default).map(|m| m.id)
}

/// Records one change of the default model, after the door said it was made. It writes `engine_model_changes` and nothing else.
pub(crate) fn record_model_change(conn: &Connection, org: &str, from: Option<&str>, to: &str, at: i64) -> rusqlite::Result<()> {
    conn.execute("INSERT INTO engine_model_changes (org_id, at, from_id, to_id) VALUES (?1, ?2, ?3, ?4)", params![org, at, from, to])?;
    Ok(())
}

/// One engine task joined to its live state and its latest run, with the row's own columns by name below.
const TASK_SELECT: &str = "SELECT t.id, t.project, t.title, t.lane, t.first_seen_at, t.gone_at,
       s.word, s.model_kind, s.queue_position, s.wait_estimate_s, s.pr_url, s.pr_number, s.pr_checks_total, s.pr_checks_failed,
       s.tests_state, s.tests_passed, s.tests_failed, s.security_state, s.security_findings, s.advisory, s.corrections,
       s.escalation_reason, s.escalation_at, s.tokens_in, s.tokens_out, s.tokens_source, s.last_activity_at, s.started_at, s.ended_at,
       r.model, r.harness, r.sandbox, r.worktree_name, r.activity, r.run_status,
       (SELECT e.at FROM engine_events e WHERE e.org_id = t.org_id AND e.task_id = t.id ORDER BY e.at DESC, e.id DESC LIMIT 1),
       (SELECT e.word FROM engine_events e WHERE e.org_id = t.org_id AND e.task_id = t.id ORDER BY e.at DESC, e.id DESC LIMIT 1),
       r.harness_version, s.advisory_note
     FROM engine_tasks t
     JOIN engine_task_state s ON s.org_id = t.org_id AND s.task_id = t.id
     LEFT JOIN engine_runs r ON r.org_id = t.org_id AND r.task_id = t.id
       AND r.run_id = (SELECT MAX(o.run_id) FROM engine_runs o WHERE o.org_id = t.org_id AND o.task_id = t.id)";

fn task_row(r: &rusqlite::Row) -> rusqlite::Result<TaskRow> {
    let lab_word: String = r.get(6)?;
    let gone_at: Option<i64> = r.get(5)?;
    let ended_at: Option<i64> = r.get(28)?;
    let mapped = page_word(&lab_word);
    // A task that left the reading is gone, as the Firstmate era says it, unless it had already landed.
    let word = if gone_at.is_some() && lab_word != "merged" { "gone" } else { mapped };
    let merged = lab_word == "merged";
    let closed = lab_word == "closed";
    let pr_number: Option<i64> = r.get(11)?;
    let view = EngineTaskView {
        lab_word: lab_word.clone(),
        lane: r.get(3)?,
        model_kind: r.get(7)?,
        queue_position: r.get(8)?,
        wait_estimate_s: r.get(9)?,
        tests: TestsView { state: r.get(14)?, passed: r.get(15)?, failed: r.get(16)? },
        security: SecurityView { state: r.get(17)?, findings: r.get(18)? },
        advisory: r.get(19)?,
        advisory_note: r.get(38)?,
        corrections: r.get(20)?,
        escalation: escalation_view(r.get(21).ok().flatten(), r.get(22)?),
        tokens: TokensView { input: r.get(23)?, out: r.get(24)?, source: r.get(25)? },
        last_activity_at: r.get(26)?,
        model: r.get(29)?,
        harness: r.get(30)?,
        sandbox: r.get(31)?,
        worktree: r.get(32)?,
        activity: r.get(33)?,
        run_status: r.get(34)?,
    };
    let harness = view.harness.clone();
    Ok(TaskRow {
        id: r.get(0)?,
        title: Some(r.get(2)?),
        repo: None,
        project_name: Some(r.get(1)?),
        kind: view.lane.clone(),
        word,
        overnight_word: mapped,
        harness,
        first_seen_at: r.get(4)?,
        first_working_at: r.get(27)?,
        done_at: (merged || closed).then_some(ended_at).flatten(),
        gone_at: gone_at.or_else(|| closed.then_some(ended_at).flatten()),
        last_event_at: r.get(35)?,
        last_event_text: r.get(36)?,
        pr: pr_number.map(|n| PrView { number: n as u32, state: None, draft: false, mergeable: None, checks_total: r.get(12).ok().flatten(), checks_failed: r.get(13).ok().flatten() }),
        has_pane: false,
        finished: merged || closed || gone_at.is_some(),
        board_seen_at: None,
        overnight_seen_at: None,
        dispatched_at: None,
        merged_at: merged.then_some(ended_at).flatten(),
        merged_via: None,
        review: None,
        worktree: None,
        local_moved: None,
        engine: Some(view),
    })
}

fn tasks(conn: &Connection, org: &str, now: i64) -> rusqlite::Result<Vec<TaskRow>> {
    let sql = format!(
        "{TASK_SELECT} WHERE t.org_id = ?1 AND (t.gone_at IS NULL OR t.gone_at > ?2)
           AND (s.word NOT IN ('merged','closed') OR COALESCE(s.ended_at, s.observed_at) > ?3) ORDER BY t.first_seen_at DESC, t.id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![org, now - GONE_SHOWN_MS, now - DONE_SHOWN_MS], task_row)?;
    rows.collect()
}

/// An answer delivered for a decision's current opening (`engine_answers`, as the Firstmate era's).
pub(crate) fn answered(conn: &Connection, org: &str, task: &str, key: &str, opened_at: i64) -> rusqlite::Result<Option<AnsweredView>> {
    conn.query_row(
        "SELECT origin, delivered_at, read_at, reply FROM engine_answers
         WHERE org_id = ?1 AND task_id = ?2 AND outcome = 'delivered' AND delivered_at >= ?4 AND substr(item_key, 1, length(?3)) = ?3
         ORDER BY delivered_at, request_id LIMIT 1",
        params![org, task, format!("{task}@{key}@"), opened_at],
        |r| Ok(AnsweredView { from: r.get(0)?, at: r.get(1)?, read_at: r.get(2)?, reply: r.get(3)? }),
    )
    .optional()
}

fn decisions(conn: &Connection, org: &str, task: Option<&str>) -> rusqlite::Result<Vec<DecisionRow>> {
    let mut stmt = conn.prepare(
        "SELECT d.task_id, d.key, d.verb, d.summary, t.title, t.project, d.opened_at, d.copied_at, s.pr_number
         FROM engine_decisions d LEFT JOIN engine_tasks t ON t.org_id = d.org_id AND t.id = d.task_id
           LEFT JOIN engine_task_state s ON s.org_id = d.org_id AND s.task_id = d.task_id
         WHERE d.org_id = ?1 AND d.closed_at IS NULL AND (?2 IS NULL OR d.task_id = ?2)
         ORDER BY d.opened_at DESC, d.task_id, d.key",
    )?;
    let rows = stmt.query_map(params![org, task], |r| {
        let verb: String = r.get(2)?;
        let held = page_verb(&verb) == "captain-hold";
        Ok(DecisionRow {
            task_id: r.get(0)?,
            key: r.get(1)?,
            verb: page_verb(&verb).to_string(),
            summary: r.get(3)?,
            task_title: r.get(4)?,
            repo: r.get(5)?,
            opened_at: r.get(6)?,
            copied_at: r.get(7)?,
            // The held item's PR, by number only; its address stays in the store (`crew_open_pr` reads it by task id).
            pr_number: if held { r.get::<_, Option<i64>>(8)?.map(|n| n as u32) } else { None },
            answered: None,
        })
    })?;
    let mut rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    for d in &mut rows {
        d.answered = answered(conn, org, &d.task_id, &d.key, d.opened_at)?;
    }
    Ok(rows)
}

/// The one waiting count while the engine is Hermes: open engine decisions, copied or not.
pub(crate) fn waiting(conn: &Connection, org: &str) -> rusqlite::Result<u32> {
    conn.query_row("SELECT count(*) FROM engine_decisions WHERE org_id = ?1 AND closed_at IS NULL", params![org], |r| r.get(0))
}

/// The page's state: running while the engine is up or degraded, installed when it is down (or never heard from).
fn page_of(conn: &Connection, org: &str) -> &'static str {
    let status: Option<String> = conn.query_row("SELECT status FROM engine_state WHERE org_id = ?1", params![org], |r| r.get(0)).optional().ok().flatten().flatten();
    match status.as_deref() {
        Some("up") | Some("degraded") => "running",
        _ => "installed",
    }
}

/// The Crew page's reading while the engine is Hermes: the same snapshot type as the Firstmate era's, from the `engine_*`
/// tables. The reader row is the crew's own (`crew`), which the engine's cycle writes.
pub(crate) fn snapshot_view_engine(conn: &Connection, org: &str, now: i64, generated: Option<String>) -> rusqlite::Result<CrewSnapshot> {
    Ok(CrewSnapshot {
        now,
        generated,
        reader: super::read::reader(conn, org)?,
        page: page_of(conn, org),
        blocked: None,
        tasks: tasks(conn, org, now)?,
        decisions: decisions(conn, org, None)?,
        reconcile: Vec::new(),
        waiting: waiting(conn, org)?,
        overnight_since: crate::crew::focus::overnight_since(&crate::crew::focus::stamps(conn, org), now),
        engine: header(conn, org),
        crew_repos: Vec::new(),
        lanes: None,
        // An answer to the engine is delivered through the door, never put on the clipboard.
        answers_by_note: true,
    })
}

fn run_views(conn: &Connection, org: &str, task: &str) -> rusqlite::Result<Vec<EngineRunView>> {
    let mut stmt = conn.prepare(
        "SELECT run_id, attempt, model, model_kind, harness, sandbox, worktree_name, activity, run_status, started_at, ended_at,
           tests_state, tests_passed, tests_failed, tokens_in, tokens_out, tokens_source
         FROM engine_runs WHERE org_id = ?1 AND task_id = ?2 ORDER BY run_id DESC",
    )?;
    let rows = stmt.query_map(params![org, task], |r| {
        let tests_state: Option<String> = r.get(11)?;
        let tokens_source: Option<String> = r.get(16)?;
        Ok(EngineRunView {
            run_id: r.get(0)?,
            attempt: r.get(1)?,
            model: r.get(2)?,
            model_kind: r.get(3)?,
            harness: r.get(4)?,
            sandbox: r.get(5)?,
            worktree: r.get(6)?,
            activity: r.get(7)?,
            status: r.get(8)?,
            started_at: r.get(9)?,
            ended_at: r.get(10)?,
            tests: tests_state.map(|state| TestsView { state, passed: r.get(12).ok().flatten(), failed: r.get(13).ok().flatten() }),
            tokens: tokens_source.map(|source| TokensView { input: r.get(14).ok().flatten(), out: r.get(15).ok().flatten(), source }),
        })
    })?;
    rows.collect()
}

/// One engine task for the right panel, or None when the Mac has never held it. No activity feed yet (a later slice).
pub(crate) fn task_view_engine(conn: &Connection, org: &str, id: &str) -> rusqlite::Result<Option<CrewTaskDetail>> {
    let sql = format!("{TASK_SELECT} WHERE t.org_id = ?1 AND t.id = ?2");
    let Some(task) = conn.query_row(&sql, params![org, id], task_row).optional()? else { return Ok(None) };
    let view = task.engine.clone().expect("an engine row carries its view");
    let mut stmt = conn.prepare("SELECT at, word FROM engine_events WHERE org_id = ?1 AND task_id = ?2 ORDER BY at, id")?;
    let events = stmt.query_map(params![org, id], |r| Ok(EventRow { at: r.get(0)?, kind: r.get::<_, String>(1)?, text: r.get::<_, String>(1)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let held_pr_number = conn
        .query_row(
            "SELECT s.pr_number FROM engine_decisions d JOIN engine_task_state s ON s.org_id = d.org_id AND s.task_id = d.task_id
             WHERE d.org_id = ?1 AND d.task_id = ?2 AND d.closed_at IS NULL AND d.verb = 'failed-needs-you' LIMIT 1",
            params![org, id],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()?
        .flatten()
        .map(|n| n as u32);
    Ok(Some(CrewTaskDetail {
        state_line: Some(format!("state: {}", view.lab_word)),
        state_observed_at: None,
        mode: None,
        yolo: false,
        backend: None,
        branch: None,
        held_pr_number,
        excerpt: None,
        brief_path: None,
        report_path: None,
        report_present: false,
        worktree_display: None,
        worktree_present: None,
        pr_review: None,
        checks: Vec::new(),
        events,
        decisions: decisions(conn, org, Some(id))?,
        paths: DetailPaths::default(),
        engine: Some(EngineDetail { view, runs: run_views(conn, org, id)? }),
        task,
    }))
}

/// The pull request address of a task's held item, for `crew_open_pr` while the engine is Hermes: read by task id, never
/// handed to the webview.
pub(crate) fn pr_url_of(conn: &Connection, org: &str, id: &str) -> rusqlite::Result<Option<String>> {
    Ok(conn.query_row("SELECT pr_url FROM engine_task_state WHERE org_id = ?1 AND task_id = ?2", params![org, id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::readers::crew::neutral::{apply_neutral, parse};
    use crate::store::Store;
    use serde_json::{json, Value};

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/engine").join(name)).unwrap()
    }

    fn apply(conn: &mut Connection, org: &str, text: &str, now: i64) {
        let reading = parse(text).unwrap();
        let tx = conn.transaction().unwrap();
        apply_neutral(&tx, org, &reading, now).unwrap();
        tx.commit().unwrap();
    }

    fn changed(edit: impl FnOnce(&mut Value)) -> String {
        let mut v: Value = serde_json::from_str(&fixture("reading.full.synthetic.json")).unwrap();
        edit(&mut v);
        v.to_string()
    }

    fn hermes_store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        set_engine(&store.conn(), store.org_id(), Engine::Hermes).unwrap();
        (dir, store)
    }

    const NOW: i64 = 1_796_590_700_000;

    /// Fails if a malformed `KINAS_E2E_ENGINE` is acted on, or a well-formed one is not.
    #[test]
    fn the_e2e_engine_variable_is_parsed_strictly_and_applied_once_well_formed() {
        assert_eq!(parse_e2e_engine("hermes|engine@203.0.113.25|lab"), Some(("engine@203.0.113.25".to_string(), "lab".to_string())));
        for bad in ["", "hermes", "hermes|h", "hermes|h|", "hermes||lab", "firstmate|h|lab", "Hermes|h|lab", "hermes|-oProxyCommand=x|lab", "hermes|a b|lab", "hermes|h|Lab", "hermes|h|lab|x", "|h|lab", "hermes|h:22|lab", "hermes|h|lab\n"] {
            assert_eq!(parse_e2e_engine(bad), None, "{bad:?}");
        }
        let (_dir, store) = hermes_store();
        let conn = store.conn();
        let org = store.org_id();
        set_engine(&conn, org, Engine::Firstmate).unwrap();
        apply_e2e_engine(&conn, org, Some("hermes|nonsense"));
        apply_e2e_engine(&conn, org, None);
        assert_eq!((engine_of(&conn, org), crate::place::engine_place(&conn, org)), (Engine::Firstmate, None), "nothing happened");
        apply_e2e_engine(&conn, org, Some("hermes|engine@h|lab"));
        assert_eq!((engine_of(&conn, org), crate::place::engine_place(&conn, org)), (Engine::Hermes, Some(("engine@h".to_string(), "lab".to_string()))));
    }

    /// Fails if the header changes a key, drops a part of the reading, or draws an unknown as anything but null.
    #[test]
    fn the_snapshot_carries_the_engines_header_and_the_firstmate_path_carries_none() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        assert!(serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap().get("engine").is_none(), "none before the first reading");
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let snap = serde_json::to_value(snapshot_view_engine(&conn, &org, NOW + 5, None).unwrap()).unwrap();
        assert_eq!(
            snap["engine"],
            json!({
                "name": "hermes", "version": "0.23.6", "pinned": true, "status": "up", "login_days_left": 22, "observed_at": NOW,
                "checks": [
                    {"id": "gateway", "ok": true, "why": null, "version": "0.23.6"},
                    {"id": "colibri", "ok": true, "why": null, "version": "2.3.0"},
                    {"id": "sandbox", "ok": false, "why": "not proven yet", "version": null}
                ],
                "limits": {"local_sessions": 1, "corrections": 2, "stuck_minutes": 10, "longest_task_minutes": 360},
                "model_changed": null,
                "models": [{"id": "local-default", "kind": "local", "default": true, "available": true}, {"id": "cloud-strong", "kind": "cloud", "default": false, "available": true}],
                "health": {"ram_used_pct": 41, "cpu_pct": 12, "gpu": "Example GPU", "model_busy": false},
                "allowlist": ["kinas", "scratch-repo"]
            })
        );
        // Unknowns are null, and the next reading replaces the header whole.
        apply(&mut conn, &org, &fixture("reading.unknowns.synthetic.json"), NOW + 1_000);
        let snap = serde_json::to_value(snapshot_view_engine(&conn, &org, NOW + 5, None).unwrap()).unwrap();
        assert_eq!((&snap["engine"]["version"], &snap["engine"]["login_days_left"], &snap["engine"]["health"]["model_busy"], &snap["engine"]["observed_at"]), (&Value::Null, &Value::Null, &Value::Null, &json!(NOW + 1_000)));
        set_engine(&conn, &org, Engine::Firstmate).unwrap();
        let old = serde_json::to_value(super::super::read::snapshot_view(&conn, &org, NOW, true, true, None).unwrap()).unwrap();
        assert!(old.get("engine").is_none(), "the Firstmate payload is unchanged");
    }

    /// Fails if the header's new fields are not carried as the reading gave them: each check's release, the four limits, and an
    /// unknown (the word, or null) as null and never as a made-up number or an empty string.
    #[test]
    fn the_header_carries_each_checks_release_and_the_four_limits_with_unknowns_as_null() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &changed(|r| {
            r["engine"]["limits"]["stuck_minutes"] = json!("unknown");
            r["engine"]["limits"]["corrections"] = json!(0);
        }), NOW);
        let snap = serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap();
        assert_eq!(snap["engine"]["limits"], json!({"local_sessions": 1, "corrections": 0, "stuck_minutes": null, "longest_task_minutes": 360}));
        let versions: Vec<&Value> = snap["engine"]["checks"].as_array().unwrap().iter().map(|c| &c["version"]).collect();
        assert_eq!(versions, [&json!("0.23.6"), &json!("2.3.0"), &Value::Null]);
        // Every unknown at once, and the next reading replaces the header whole.
        apply(&mut conn, &org, &fixture("reading.unknowns.synthetic.json"), NOW + 1);
        let snap = serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap();
        assert_eq!(snap["engine"]["limits"], json!({"local_sessions": null, "corrections": null, "stuck_minutes": null, "longest_task_minutes": null}));
        assert_eq!(snap["engine"]["checks"], json!([]));
        // The stored text is the same view, and parses back to it.
        let stored: String = conn.query_row("SELECT info FROM engine_state", [], |r| r.get(0)).unwrap();
        let info: StoredInfo = serde_json::from_str(&stored).unwrap();
        assert_eq!(serde_json::to_string(&info).unwrap(), stored);
    }

    /// Fails if a header stored before the reading carried limits and releases stops reading: such a row has neither key, and reads
    /// with every limit null and every release null, the rest as it was, and `model_changed` null.
    #[test]
    fn a_header_stored_before_limits_and_releases_still_reads_with_them_null() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let conn = store.conn();
        let old = r#"{"name":"hermes","version":"0.23.6","pinned":true,"status":"up","login_days_left":22,
            "checks":[{"id":"gateway","ok":true,"why":null},{"id":"sandbox","ok":false,"why":"not proven yet"}],
            "models":[{"id":"local-default","kind":"local","default":true,"available":true}],
            "health":{"ram_used_pct":41,"cpu_pct":12,"gpu":"Example GPU","model_busy":false},"allowlist":["kinas"]}"#;
        conn.execute("UPDATE engine_state SET info = ?2, observed_at = ?3, status = 'up' WHERE org_id = ?1", params![org, old, NOW]).unwrap();
        let snap = serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap();
        let engine = &snap["engine"];
        assert_eq!(engine["limits"], json!({"local_sessions": null, "corrections": null, "stuck_minutes": null, "longest_task_minutes": null}));
        assert_eq!(engine["checks"], json!([{"id": "gateway", "ok": true, "why": null, "version": null}, {"id": "sandbox", "ok": false, "why": "not proven yet", "version": null}]));
        assert_eq!((&engine["version"], &engine["login_days_left"], &engine["observed_at"], &engine["model_changed"]), (&json!("0.23.6"), &json!(22), &json!(NOW), &Value::Null));
        assert_eq!(engine["models"][0]["id"], json!("local-default"));
        // A row whose limits are present but not numbers is not a header: the page draws none, as for any damaged text.
        conn.execute("UPDATE engine_state SET info = ?2 WHERE org_id = ?1", params![org, old.replace(r#""allowlist":["kinas"]"#, r#""allowlist":["kinas"],"limits":{"local_sessions":"many","corrections":2,"stuck_minutes":10,"longest_task_minutes":360}"#)]).unwrap();
        assert!(serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap().get("engine").is_none());
    }

    /// Fails if `model_changed` is not the latest recorded change (by the order it was recorded in, not by its clock), if it is ever
    /// missing from the header, or if one org's change is read by another.
    #[test]
    fn model_changed_is_the_latest_recorded_change_and_null_with_none() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let changed_of = |conn: &Connection| serde_json::to_value(snapshot_view_engine(conn, &org, NOW, None).unwrap()).unwrap()["engine"]["model_changed"].clone();
        assert_eq!(changed_of(&conn), Value::Null, "none made");
        assert!(serde_json::to_value(snapshot_view_engine(&conn, &org, NOW, None).unwrap()).unwrap()["engine"].as_object().unwrap().contains_key("model_changed"), "the key is always there");
        record_model_change(&conn, &org, None, "local-default", NOW + 10).unwrap();
        assert_eq!(changed_of(&conn), json!({"from": null, "to": "local-default", "at": NOW + 10}));
        record_model_change(&conn, &org, Some("local-default"), "local-b", NOW + 20).unwrap();
        assert_eq!(changed_of(&conn), json!({"from": "local-default", "to": "local-b", "at": NOW + 20}));
        // A later row with an earlier clock is still the latest recorded.
        record_model_change(&conn, &org, Some("local-b"), "local-c", NOW + 5).unwrap();
        assert_eq!(changed_of(&conn), json!({"from": "local-b", "to": "local-c", "at": NOW + 5}));
        // Another org's change is not this org's.
        conn.execute("INSERT INTO orgs (id, name, created_at) VALUES ('other', 'o', 0)", []).unwrap();
        record_model_change(&conn, "other", None, "elsewhere", NOW + 99).unwrap();
        assert_eq!(changed_of(&conn), json!({"from": "local-b", "to": "local-c", "at": NOW + 5}));
        // A reading does not erase it.
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW + 50);
        assert_eq!(changed_of(&conn)["to"], json!("local-c"));
        // The stored default is the header's marked model, and none before a reading.
        assert_eq!(stored_default_model(&conn, &org).as_deref(), Some("local-default"));
        conn.execute("UPDATE engine_state SET info = NULL", []).unwrap();
        assert_eq!(stored_default_model(&conn, &org), None);
    }

    /// Fails if a lab word is mapped to the wrong page word, or an unlisted word is given a guess instead of `unknown`.
    #[test]
    fn every_lab_word_has_its_page_word_and_an_unlisted_one_is_unknown() {
        let table = [
            ("queued", "queued"),
            ("planning", "planning"),
            ("working", "working"),
            ("waiting-model", "queued"),
            ("testing", "testing"),
            ("reviewing", "reviewing"),
            ("needs-you", "needs decision"),
            ("worker-says-done", "worker says done"),
            ("ready", "ready"),
            ("merged", "done"),
            ("closed", "gone"),
            ("failed", "failed"),
            ("interrupted", "interrupted"),
            ("stuck", "stuck"),
            ("unknown", "unknown"),
        ];
        for (lab, page) in table {
            assert_eq!(page_word(lab), page, "{lab}");
        }
        for unlisted in ["", "done", "running", "Queued", "needs decision", "ready ", "worker says done"] {
            assert_eq!(page_word(unlisted), "unknown", "{unlisted:?}");
        }
        // The contract's whole list is covered: no word of words.ts falls to the guess by accident.
        let words = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/engine-contract/src/words.ts")).unwrap();
        let list = words.split("export const TASK_WORDS = [").nth(1).unwrap().split(']').next().unwrap().to_string();
        let contract: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(contract, table.map(|(lab, _)| lab), "a word the contract has and this table has not");
    }

    /// Fails if the snapshot reads the Firstmate-era tables, if a word is not the lab's, or if any engine task misses a field.
    #[test]
    fn the_engine_snapshot_carries_every_task_with_the_labs_word_and_never_a_firstmate_row() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        conn.execute("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES (?1, 'live-9c2e', 'scout', 'g', ?2, ?2)", params![org, NOW]).unwrap();
        conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 'live-9c2e', 'k', 'needs-decision', 'q', 2)", params![org]).unwrap();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let snap = snapshot_view_engine(&conn, &org, NOW, None).unwrap();
        assert!(snap.tasks.iter().all(|t| t.id.starts_with("t_")), "a Firstmate-era row reached the engine's page");
        assert_eq!(snap.tasks.len(), 16);
        let word_of = |id: &str| snap.tasks.iter().find(|t| t.id == id).unwrap().word;
        for (id, page) in [
            ("t_00000000", "queued"),
            ("t_00000001", "planning"),
            ("t_00000002", "working"),
            ("t_00000003", "queued"),
            ("t_00000004", "testing"),
            ("t_00000005", "reviewing"),
            ("t_00000006", "needs decision"),
            ("t_00000007", "ready"),
            ("t_00000008", "done"),
            ("t_00000009", "gone"),
            ("t_0000000a", "failed"),
            ("t_0000000b", "interrupted"),
            ("t_0000000c", "stuck"),
            ("t_0000000d", "unknown"),
            ("t_000000f1", "worker says done"),
        ] {
            assert_eq!(word_of(id), page, "{id}");
        }
        assert!(snap.tasks.iter().all(|t| t.engine.is_some() && !t.has_pane));
        assert_eq!(snap.decisions.len(), 2, "the engine's two, not the Firstmate era's one");
        assert_eq!(snap.waiting, 2);
        assert!(snap.answers_by_note);
    }

    /// Fails if the page's state is not the engine's: up or degraded is running, down (or never heard) is installed.
    #[test]
    fn the_page_is_running_while_the_engine_is_up_or_degraded_and_installed_when_down() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        assert_eq!(snapshot_view_engine(&conn, &org, NOW, None).unwrap().page, "installed", "never heard from");
        for (status, page) in [("up", "running"), ("degraded", "running"), ("down", "installed")] {
            apply(&mut conn, &org, &changed(|r| r["engine"]["status"] = json!(status)), NOW);
            assert_eq!(snapshot_view_engine(&conn, &org, NOW, None).unwrap().page, page, "{status}");
        }
        assert_eq!(snapshot_view_engine(&conn, &org, NOW, None).unwrap().reader.reader, "crew", "the crew's own reader row");
    }

    /// Fails if the serialised view changes its keys or draws an unknown as anything but null.
    #[test]
    fn the_engine_view_serialises_as_the_page_reads_it() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let snap = snapshot_view_engine(&conn, &org, NOW, None).unwrap();
        let view = |id: &str| serde_json::to_value(snap.tasks.iter().find(|t| t.id == id).unwrap().engine.as_ref().unwrap()).unwrap();
        // A queued task: nothing known about its run, every unknown is null.
        assert_eq!(
            view("t_00000000"),
            json!({
                "lab_word": "queued", "lane": "pi-local", "model_kind": "local", "queue_position": 1, "wait_estimate_s": 900,
                "tests": {"state": "not-run", "passed": null, "failed": null},
                "security": {"state": "not-run", "findings": null},
                "advisory": "none", "advisory_note": null, "corrections": 0, "escalation": null,
                "tokens": {"in": null, "out": null, "source": "unknown"},
                "last_activity_at": null, "model": null, "harness": null, "sandbox": null, "worktree": null, "activity": null, "run_status": null
            })
        );
        // A working task with a worker row.
        assert_eq!(
            view("t_00000002"),
            json!({
                "lab_word": "working", "lane": "pi-local", "model_kind": "local", "queue_position": null, "wait_estimate_s": null,
                "tests": {"state": "not-run", "passed": null, "failed": null},
                "security": {"state": "not-run", "findings": null},
                "advisory": "none", "advisory_note": null, "corrections": 0, "escalation": null,
                "tokens": {"in": null, "out": null, "source": "unknown"},
                "last_activity_at": 1796590500000u64, "model": "local-default", "harness": "pi 0.85.1", "sandbox": "bwrap",
                "worktree": "wt-0a1b", "activity": "editing a test file", "run_status": "working"
            })
        );
        // An escalated, ready cloud task, and an escalation whose reason the lab did not give.
        let cloud = view("t_000000f0");
        assert_eq!(cloud["escalation"], json!({"reason": "corrections-limit", "at": 1796589000000u64}));
        assert_eq!(cloud["tokens"], json!({"in": 40000, "out": 5200, "source": "estimated"}));
        assert_eq!(cloud["tests"], json!({"state": "passed", "passed": 4, "failed": 0}));
        assert_eq!(cloud["advisory"], json!("concerns"));
        assert_eq!(cloud["advisory_note"], json!("The report says the tests passed but names no test for the new check."));
        assert_eq!(view("t_00000007")["advisory_note"], json!("The report matches the request."));
        assert_eq!(view("t_00000007")["advisory"], json!("consistent"));
        // A task with no note draws null, never an empty string, and the key is always there.
        assert!(snap.tasks.iter().all(|t| serde_json::to_value(t.engine.as_ref().unwrap()).unwrap().as_object().unwrap().contains_key("advisory_note")));
        assert_eq!(view("t_000000f1")["escalation"], json!({"reason": null, "at": 1796589500000u64}));
        // The shared row names the engine's view only when there is one, and the Firstmate era's rows never carry it.
        let row = serde_json::to_value(snap.tasks.iter().find(|t| t.id == "t_00000002").unwrap()).unwrap();
        assert_eq!(row["engine"]["lab_word"], json!("working"));
        assert_eq!(row["word"], json!("working"));
        assert_eq!(row["pr"], Value::Null);
        let pr = serde_json::to_value(snap.tasks.iter().find(|t| t.id == "t_00000005").unwrap()).unwrap();
        assert_eq!(pr["pr"], json!({"number": 8, "state": null, "draft": false, "mergeable": null, "checks_total": 3, "checks_failed": 0}));
    }

    /// Fails if a Firstmate-era row ever serialises an `engine` key: the page's old payload must not change.
    #[test]
    fn a_firstmate_era_row_does_not_serialise_an_engine_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let conn = store.conn();
        conn.execute("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES (?1, 'live-9c2e', 'scout', 'g', ?2, ?2)", params![store.org_id(), NOW]).unwrap();
        let snap = super::super::read::snapshot_view(&conn, store.org_id(), NOW, true, true, None).unwrap();
        let row = serde_json::to_value(&snap.tasks[0]).unwrap();
        assert!(row.as_object().unwrap().get("engine").is_none(), "{row}");
        assert_eq!(engine_of(&conn, store.org_id()), Engine::Firstmate, "no row reads as Firstmate");
    }

    /// Fails if a finished task never leaves the board, or a task that left the reading is shown past its 24 hours.
    #[test]
    fn finished_and_gone_tasks_leave_the_board_on_the_firstmate_eras_clock() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let ids = |conn: &Connection, now: i64| -> Vec<String> { snapshot_view_engine(conn, &org, now, None).unwrap().tasks.into_iter().map(|t| t.id).collect() };
        assert!(ids(&conn, NOW).contains(&"t_00000008".to_string()), "a merged task shows for 7 days");
        let eight_days = NOW + 8 * DAY_MS;
        let later = ids(&conn, eight_days);
        assert!(!later.contains(&"t_00000008".to_string()) && !later.contains(&"t_00000009".to_string()), "merged and closed work clears after 7 days");
        assert!(later.contains(&"t_00000002".to_string()), "a task still working stays");
        let dropped = changed(|r| {
            r["tasks"].as_array_mut().unwrap().truncate(2);
            r["decisions"] = json!([]);
        });
        apply(&mut conn, &org, &dropped, NOW);
        assert_eq!(ids(&conn, NOW + 2 * 3_600_000).len(), 16, "gone this hour: still shown");
        assert_eq!(ids(&conn, NOW + 2 * DAY_MS), ["t_00000000", "t_00000001"], "a day later only what the reading still carries");
        let snap = snapshot_view_engine(&conn, &org, NOW + 2 * 3_600_000, None).unwrap();
        let gone = snap.tasks.iter().find(|t| t.id == "t_00000002").unwrap();
        assert_eq!((gone.word, gone.finished, gone.gone_at), ("gone", true, Some(NOW)));
        assert_eq!(gone.overnight_word, "working", "the word it had");
    }

    /// Fails if a decision's verb is not the page's word for the contract's kind, or the count is the Firstmate era's.
    #[test]
    fn decisions_read_in_the_pages_words_and_the_one_waiting_count_is_the_engines() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 'live-9c2e', 'k', 'needs-decision', 'q', 2)", params![org]).unwrap();
        apply(&mut conn, &org, &changed(|r| {
            r["decisions"].as_array_mut().unwrap().push(json!({"task": "t_0000000a", "key": "failed", "kind": "failed-needs-you", "summary": "Tests failed twice", "opened_at": 1796590350000u64}));
        }), NOW);
        let snap = snapshot_view_engine(&conn, &org, NOW, None).unwrap();
        let by_task = |t: &str| snap.decisions.iter().find(|d| d.task_id == t).unwrap();
        assert_eq!(by_task("t_00000006").verb, "blocked");
        assert_eq!(by_task("t_000000f0").verb, "needs-decision");
        assert_eq!(by_task("t_0000000a").verb, "captain-hold");
        assert_eq!(by_task("t_00000006").task_title.as_deref(), Some("Task number 6: needs-you"));
        assert_eq!(by_task("t_00000006").summary, "Should the licence check also cover the docs folder?");
        assert_eq!(by_task("t_00000006").pr_number, None);
        assert_eq!(snap.waiting, 3);
        assert_eq!(super::super::read::waiting(&conn, &org).unwrap(), 3, "the tray and the sidebar read the engine's count");
        set_engine(&conn, &org, Engine::Firstmate).unwrap();
        assert_eq!(super::super::read::waiting(&conn, &org).unwrap(), 1, "back on Firstmate the old count returns, untouched");
        assert_eq!(super::super::read::held_pr_url(&conn, &org, "t_0000000a").unwrap(), None);
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        assert_eq!(super::super::read::held_pr_url(&conn, &org, "t_000000f0").unwrap().as_deref(), Some("https://github.com/example-owner/kinas/pull/12"));
    }

    /// Fails if the panel reads one run instead of every attempt, or takes the task's model from the wrong one.
    #[test]
    fn the_task_panel_shows_every_run_newest_first_and_its_latest_runs_model() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &changed(|r| {
            r["tasks"][2]["tests"] = json!({"state": "failed", "passed": 10, "failed": 2});
            r["tasks"][2]["word"] = json!("failed");
        }), NOW);
        apply(&mut conn, &org, &changed(|r| {
            r["workers"][0]["run_id"] = json!(4);
            r["workers"][0]["model"] = json!("cloud-strong");
            r["workers"][0]["kind"] = json!("cloud");
        }), NOW + 1);
        let detail = task_view_engine(&conn, &org, "t_00000002").unwrap().unwrap();
        let engine = detail.engine.as_ref().unwrap();
        assert_eq!(engine.runs.iter().map(|r| (r.run_id, r.attempt)).collect::<Vec<_>>(), [(4, 2), (3, 1)]);
        assert_eq!(engine.view.model.as_deref(), Some("cloud-strong"), "the task's model is its latest run's");
        assert_eq!(engine.runs[1].model.as_deref(), Some("local-default"), "an earlier attempt keeps its own");
        assert_eq!(engine.runs[1].tests.as_ref().map(|t| (t.state.as_str(), t.passed, t.failed)), Some(("failed", Some(10), Some(2))), "and its own tests");
        assert_eq!(engine.runs[0].tests.as_ref().map(|t| t.state.as_str()), Some("not-run"), "the new attempt starts with none");
        assert_eq!(detail.state_line.as_deref(), Some("state: working"));
        assert_eq!(detail.task.id, "t_00000002");
        assert!(detail.checks.is_empty() && detail.brief_path.is_none() && detail.excerpt.is_none());
        assert_eq!(task_view_engine(&conn, &org, "t_ffffffff").unwrap().map(|d| d.task.id), None, "a task the Mac never held");
        // The panel's JSON: the view's keys flat beside the runs, and the Firstmate-era keys still there.
        let json = serde_json::to_value(&detail).unwrap();
        assert_eq!(json["engine"]["lab_word"], json!("working"));
        assert_eq!(json["engine"]["runs"][0]["model"], json!("cloud-strong"));
        assert_eq!(json["engine"]["runs"][1]["tests"]["state"], json!("failed"));
        assert!(json["task"]["engine"].is_object());
    }

    /// Fails if the panel's engine JSON changes a key, flattens differently, or draws an unknown as anything but null.
    #[test]
    fn the_engine_detail_serialises_as_the_panel_reads_it() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        let detail = task_view_engine(&conn, &org, "t_00000002").unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(detail.engine.as_ref().unwrap()).unwrap(),
            json!({
                "lab_word": "working", "lane": "pi-local", "model_kind": "local", "queue_position": null, "wait_estimate_s": null,
                "tests": {"state": "not-run", "passed": null, "failed": null},
                "security": {"state": "not-run", "findings": null},
                "advisory": "none", "advisory_note": null, "corrections": 0, "escalation": null,
                "tokens": {"in": null, "out": null, "source": "unknown"},
                "last_activity_at": 1796590500000u64, "model": "local-default", "harness": "pi 0.85.1", "sandbox": "bwrap",
                "worktree": "wt-0a1b", "activity": "editing a test file", "run_status": "working",
                "runs": [{
                    "run_id": 3, "attempt": 1, "model": "local-default", "model_kind": "local", "harness": "pi 0.85.1", "sandbox": "bwrap",
                    "worktree": "wt-0a1b", "activity": "editing a test file", "status": "working", "started_at": 1796590000000u64, "ended_at": null,
                    "tests": {"state": "not-run", "passed": null, "failed": null},
                    "tokens": {"in": null, "out": null, "source": "unknown"}
                }]
            })
        );
    }

    /// Fails if an answer to an engine decision is looked up in the Firstmate era's table.
    #[test]
    fn an_engine_decisions_answer_is_the_engine_answers_row() {
        let (_dir, store) = hermes_store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply(&mut conn, &org, &fixture("reading.full.synthetic.json"), NOW);
        conn.execute(
            "INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome, delivered_at, reply) VALUES (?1, 'r1', 't_00000006', 't_00000006@57@x', 'answer', 'mac', 'delivered', ?2, 'ok')",
            params![org, NOW],
        )
        .unwrap();
        let snap = snapshot_view_engine(&conn, &org, NOW, None).unwrap();
        let d = snap.decisions.iter().find(|d| d.task_id == "t_00000006").unwrap();
        assert_eq!(d.answered.as_ref().map(|a| (a.from.as_str(), a.reply.as_deref())), Some(("mac", Some("ok"))));
        assert_eq!(conn.query_row::<i64, _, _>("SELECT count(*) FROM crew_answers", [], |r| r.get(0)).unwrap(), 0);
    }
}
