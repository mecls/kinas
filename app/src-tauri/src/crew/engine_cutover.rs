//! The cut-over (build spec section 26; PRD rules 2, 11 and 14): the captain's steps to the Hermes engine and the switch itself.
//! Mac only. Nothing here deletes anything: not a row of the old era, not a file under the backup root. The module's code holds
//! the five steps (`backup`, `first-real-task`, `reboot-check`, `switched`, `switched-back`) in `engine_cutover_steps` (migration
//! 0015, append-only), and the commands that make them.

use super::engine_read::{engine_of, Engine};
use super::CrewError;
use crate::cutover_backup::{counts_text, day_of, make_private_dir, open_backup, seal, vacuum_into, write_new, BackupRoot, BACKUP_KEEP_DAYS, DAY_MS};
use crate::readers::runtime::ReaderControl;
use crate::store::{now_ms, Store};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::{AppHandle, Manager};

/// How a refusal travels: a reason word and one plain sentence a person reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub reason: &'static str,
    pub why: String,
}

fn refusal(reason: &'static str, why: impl Into<String>) -> Refusal {
    Refusal { reason, why: why.into() }
}

/// One table and how many rows it held, as the pre-flight lists them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableRows {
    pub table: String,
    pub rows: i64,
}

/// The count of every old table before and after a switch (AC-12), as the step's `detail` keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Preflight {
    pub before: Vec<TableRows>,
    pub after: Vec<TableRows>,
}

/// Every table that is not the engine's own (`engine_*`) and not SQLite's (`sqlite_*`), with its row count, by name.
fn old_counts(conn: &Connection) -> rusqlite::Result<BTreeMap<String, i64>> {
    counts_where(conn, |name| !name.starts_with("engine_"))
}

/// Every table but SQLite's own, with its row count, by name.
fn all_counts(conn: &Connection) -> rusqlite::Result<BTreeMap<String, i64>> {
    counts_where(conn, |_| true)
}

fn counts_where(conn: &Connection, keep: impl Fn(&str) -> bool) -> rusqlite::Result<BTreeMap<String, i64>> {
    let names: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = BTreeMap::new();
    for name in names.into_iter().filter(|n| keep(n)) {
        let rows: i64 = conn.query_row(&format!("SELECT count(*) FROM \"{}\"", name.replace('"', "\"\"")), [], |r| r.get(0))?;
        out.insert(name, rows);
    }
    Ok(out)
}

fn listed(counts: &BTreeMap<String, i64>) -> Vec<TableRows> {
    counts.iter().map(|(table, rows)| TableRows { table: table.clone(), rows: *rows }).collect()
}

/// The first table whose count (or whose existence) differs between two lists: its name, the count before, the count after.
fn first_difference(before: &BTreeMap<String, i64>, after: &BTreeMap<String, i64>) -> Option<(String, Option<i64>, Option<i64>)> {
    let names: std::collections::BTreeSet<&String> = before.keys().chain(after.keys()).collect();
    names.into_iter().find(|n| before.get(*n) != after.get(*n)).map(|n| (n.clone(), before.get(n).copied(), after.get(n).copied()))
}

/// The two ways the flip fails: a table moved, or the store failed.
#[derive(Debug, PartialEq)]
pub(crate) enum FlipError {
    Moved { table: String, before: Option<i64>, after: Option<i64> },
    Store(String),
}

impl From<rusqlite::Error> for FlipError {
    fn from(e: rusqlite::Error) -> Self {
        FlipError::Store(e.to_string())
    }
}

/// The flip itself: the engine row, and, going to Hermes, the backup reference. It does not set the cut-over time (that is the
/// second stage's). It writes `engine_state` and nothing else.
fn write_engine_row(tx: &Transaction, org: &str, to: Engine, backup_ref: Option<&str>) -> rusqlite::Result<()> {
    match to {
        Engine::Hermes => tx.execute(
            "INSERT INTO engine_state (org_id, engine, backup_ref) VALUES (?1, 'hermes', ?2)
             ON CONFLICT (org_id) DO UPDATE SET engine = 'hermes', backup_ref = excluded.backup_ref",
            params![org, backup_ref],
        )?,
        Engine::Firstmate => tx.execute(
            "INSERT INTO engine_state (org_id, engine) VALUES (?1, 'firstmate') ON CONFLICT (org_id) DO UPDATE SET engine = 'firstmate'",
            params![org],
        )?,
    };
    Ok(())
}

/// The cut-over's own write: the time rule 14 was met, kept from the first time. It writes `engine_state` and nothing else.
fn write_cut_over(tx: &Transaction, org: &str, now: i64) -> rusqlite::Result<()> {
    tx.execute("UPDATE engine_state SET cut_over_at = COALESCE(cut_over_at, ?2) WHERE org_id = ?1", params![org, now])?;
    Ok(())
}

/// The three steps that carry the count proof: the trial's start, the cut-over, and the way back.
const PROVEN_STEPS: [&str; 3] = ["trial-started", "cut-over", "switched-back"];

/// Every change of the engine row goes through one transaction with its count proof (AC-12, test 26): count every old table, do the
/// step's `work`, count again, compare; any difference, even one row in one table, rolls everything back and names the table. The
/// step (`kind`, one of `PROVEN_STEPS`) is appended in the same transaction, its detail holding both lists. `work` is the step's own
/// write; the check around it cannot be skipped, so a test hands it a step that also touches an old table, and the production
/// paths hand it `write_engine_row` or `write_cut_over`.
fn flip_with(conn: &mut Connection, org: &str, kind: &'static str, now: i64, work: impl FnOnce(&Transaction) -> rusqlite::Result<()>) -> Result<Preflight, FlipError> {
    debug_assert!(PROVEN_STEPS.contains(&kind));
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let before = old_counts(&tx)?;
    work(&tx)?;
    let after = old_counts(&tx)?;
    if let Some((table, b, a)) = first_difference(&before, &after) {
        return Err(FlipError::Moved { table, before: b, after: a });
    }
    let preflight = Preflight { before: listed(&before), after: listed(&after) };
    let detail = serde_json::json!({ "step": kind, "before": preflight.before, "after": preflight.after }).to_string();
    tx.execute("INSERT INTO engine_cutover_steps (org_id, at, kind, ref, detail) VALUES (?1, ?2, ?3, NULL, ?4)", params![org, now, kind, detail])?;
    tx.commit()?;
    Ok(preflight)
}

/// How old the engine's last reading may be and still be fresh: the companion writes it every 15 seconds, and Home and Crew
/// (`engineHome.ts`) call a reading stale after the same 120 seconds.
pub(crate) const FRESH_MS: i64 = 120_000;

/// One recorded step, as `engine_cutover_steps` holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StepView {
    pub at: i64,
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    pub detail: Option<String>,
}

fn append_step(conn: &Connection, org: &str, kind: &str, reference: Option<&str>, detail: Option<&str>, now: i64) -> rusqlite::Result<()> {
    conn.execute("INSERT INTO engine_cutover_steps (org_id, at, kind, ref, detail) VALUES (?1, ?2, ?3, ?4, ?5)", params![org, now, kind, reference, detail])?;
    Ok(())
}

/// The latest step of a kind (by the order recorded in), or None.
fn latest_step(conn: &Connection, org: &str, kind: &str) -> rusqlite::Result<Option<StepView>> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT at, ref, detail FROM engine_cutover_steps WHERE org_id = ?1 AND kind = ?2 ORDER BY id DESC LIMIT 1", params![org, kind], |r| {
        Ok(StepView { at: r.get(0)?, reference: r.get(1)?, detail: r.get(2)? })
    })
    .optional()
}

/// The last reading is one a person can trust now: the crew reader's last attempt was a success, it was taken within the last two
/// minutes (a stamp in the future is not fresh: the clock stepped back), and the engine said it was up.
fn reading_fresh_and_up(conn: &Connection, org: &str, now: i64) -> Result<(), Refusal> {
    use rusqlite::OptionalExtension;
    let state: Option<String> = conn.query_row("SELECT state FROM reader_status WHERE org_id = ?1 AND reader = 'crew'", params![org], |r| r.get(0)).optional().ok().flatten();
    let engine: Option<(Option<i64>, Option<String>)> = conn.query_row("SELECT observed_at, status FROM engine_state WHERE org_id = ?1", params![org], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
    let Some((Some(observed_at), status)) = engine else {
        return Err(refusal("engine-unreachable", "Kinas has not read the engine yet."));
    };
    if state.as_deref() != Some("ok") || !(0..=FRESH_MS).contains(&(now - observed_at)) {
        return Err(refusal("engine-unreachable", "The engine could not be reached just now, so its last reading is out of date. Try again in a minute."));
    }
    if status.as_deref() != Some("up") {
        return Err(refusal("engine-unreachable", "The engine does not say it is fully up right now."));
    }
    Ok(())
}

fn events_epoch(conn: &Connection, org: &str) -> Option<String> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT events_epoch FROM engine_state WHERE org_id = ?1", params![org], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
}

/// What the first-task check found, for the step's detail and the card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FirstTask {
    pub task: String,
    pub title: String,
    pub pr_url: String,
    /// The commit the captain approved: the 40 digits in the key of the decision they approved.
    pub approved_sha: String,
    pub run_id: i64,
    /// How the approval is known: see `APPROVAL_BASES`.
    pub approval: &'static str,
    /// What ties the approved commit to the tested one: `tested_sha` when the store holds one, else the latest run alone.
    pub tie: &'static str,
}

/// A task as the check reads it: title, the lab's word, pull request address, tests word, escalation time.
type TaskFacts = (String, Option<String>, Option<String>, Option<String>, Option<i64>);
/// A run as the check reads it: its id, kind, tests word and tested commit.
type RunFacts = (i64, Option<String>, Option<String>, Option<String>);

/// Whether the engine's own tables show a real first task for rule 14: the lab's latest word for it is `merged`; every run it had
/// was local and the latest passed its tests (a cloud-escalated pull request is not the local model's work, whatever an earlier
/// run's tests said); the captain approved a ready pull request of it through Kinas; and it has a pull request address. The commit
/// the captain approved is in the decision's key; the Mac stores no tested commit for a run, so the strongest tie that exists is
/// that the latest run was local and passed and that nothing was ever escalated; a stored `tested_sha` must equal the approved one.
pub(crate) fn first_task_check(conn: &Connection, org: &str, task: &str) -> Result<FirstTask, Refusal> {
    use rusqlite::OptionalExtension;
    let found: Option<TaskFacts> = conn
        .query_row(
            "SELECT t.title, s.word, s.pr_url, s.tests_state, s.escalation_at FROM engine_tasks t
             LEFT JOIN engine_task_state s ON s.org_id = t.org_id AND s.task_id = t.id WHERE t.org_id = ?1 AND t.id = ?2",
            params![org, task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| refusal("task-unknown", format!("Kinas could not read that task: {e}")))?;
    let Some((title, word, pr_url, tests, escalated_at)) = found else {
        return Err(refusal("task-unknown", "Kinas has no record of that task."));
    };
    if word.as_deref() != Some("merged") {
        return Err(refusal("not-merged", "That task has not been merged yet. The first real task counts once it has landed."));
    }
    let no_local = || refusal("no-local-passing-run", "That task's pull request did not come from a local run that passed its tests.");
    let runs: Vec<RunFacts> = conn
        .prepare("SELECT run_id, model_kind, tests_state, tested_sha FROM engine_runs WHERE org_id = ?1 AND task_id = ?2 ORDER BY run_id")
        .and_then(|mut s| s.query_map(params![org, task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<rusqlite::Result<_>>())
        .map_err(|_| no_local())?;
    let escalated_event: i64 = conn
        .query_row("SELECT count(*) FROM engine_events WHERE org_id = ?1 AND task_id = ?2 AND word = 'escalated'", params![org, task], |r| r.get(0))
        .map_err(|_| no_local())?;
    let Some((run_id, _, _, tested_sha)) = runs.last().cloned() else { return Err(no_local()) };
    let latest_passed = runs.last().is_some_and(|r| r.2.as_deref() == Some("passed"));
    if !runs.iter().all(|r| r.1.as_deref() == Some("local")) || !latest_passed || tests.as_deref() != Some("passed") || escalated_at.is_some() || escalated_event > 0 {
        return Err(no_local());
    }
    let (approved_sha, approval) = approved_commit(conn, org, task).ok_or_else(|| refusal("no-approval", "Kinas has no record that you approved a pull request of that task."))?;
    if tested_sha.as_deref().is_some_and(|sha| sha != approved_sha) {
        return Err(no_local());
    }
    let pr_url = pr_url.filter(|u| !u.trim().is_empty()).ok_or_else(|| refusal("no-pr", "That task has no pull request on record."))?;
    Ok(FirstTask { task: task.to_string(), title, pr_url, approved_sha, run_id, approval, tie: if tested_sha.is_some() { "tested-sha" } else { "latest-local-run" } })
}

/// How the captain's approval of a task's pull request is known, strongest first: `answer-recorded` (a delivered Approve in
/// `engine_answers`, which nothing on the Mac writes yet), or `decision-closed-and-merged` (the ready-to-merge decision the Mac held
/// is closed and the lab says the task merged; nothing but the captain's Approve, here or on GitHub, merges, since workers may not).
const APPROVAL_BASES: [&str; 2] = ["answer-recorded", "decision-closed-and-merged"];

/// The commit the captain approved for a task and how that is known: the digits in the key of the ready-to-merge decision. None
/// when there is no such approval, or the decision it names is not one the Mac holds.
fn approved_commit(conn: &Connection, org: &str, task: &str) -> Option<(String, &'static str)> {
    let item_keys: Vec<String> = conn
        .prepare("SELECT item_key FROM engine_answers WHERE org_id = ?1 AND task_id = ?2 AND kind = 'approve' AND outcome = 'delivered' ORDER BY delivered_at DESC, request_id")
        .ok()?
        .query_map(params![org, task], |r| r.get(0))
        .ok()?
        .collect::<rusqlite::Result<_>>()
        .ok()?;
    let recorded = item_keys.iter().find_map(|item| {
        let mut parts = item.split('@');
        let (t, key) = (parts.next()?, parts.next()?);
        let held: i64 = conn
            .query_row("SELECT count(*) FROM engine_decisions WHERE org_id = ?1 AND task_id = ?2 AND key = ?3 AND verb = 'ready-to-merge'", params![org, task, key], |r| r.get(0))
            .ok()?;
        (t == task && super::engine::decision_key(key) && held > 0).then(|| key.trim_start_matches("ready-").to_string())
    });
    if let Some(sha) = recorded {
        return Some((sha, APPROVAL_BASES[0]));
    }
    let merged_event: i64 = conn.query_row("SELECT count(*) FROM engine_events WHERE org_id = ?1 AND task_id = ?2 AND word = 'merged'", params![org, task], |r| r.get(0)).ok()?;
    if merged_event == 0 {
        return None;
    }
    let keys: Vec<String> = conn
        .prepare("SELECT key FROM engine_decisions WHERE org_id = ?1 AND task_id = ?2 AND verb = 'ready-to-merge' AND closed_at IS NOT NULL ORDER BY closed_at DESC, opened_at DESC, key")
        .ok()?
        .query_map(params![org, task], |r| r.get(0))
        .ok()?
        .collect::<rusqlite::Result<_>>()
        .ok()?;
    keys.iter().find(|k| super::engine::decision_key(k)).map(|k| (k.trim_start_matches("ready-").to_string(), APPROVAL_BASES[1]))
}

/// How a step ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Done,
    Already,
    Refused,
}

/// What a step command returns: `done`, `already`, or `refused` with the reason word and the one sentence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CutoverResult {
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl CutoverResult {
    fn done() -> Self {
        CutoverResult { outcome: Outcome::Done, reason: None, why: None }
    }
    fn already() -> Self {
        CutoverResult { outcome: Outcome::Already, reason: None, why: None }
    }
    fn refused(r: Refusal) -> Self {
        CutoverResult { outcome: Outcome::Refused, reason: Some(r.reason.to_string()), why: Some(r.why) }
    }
}

/// The second stage and the two records need the trial: the Hermes engine in use, so that its pages and readings exist.
fn not_on_trial() -> Refusal {
    refusal("not-on-trial", "Start the trial of the Hermes engine first: the first task and the restart check are done with it in use.")
}

/// Records the first real task (rule 14), or says why not. Already recorded: `already`. Nothing is written on a refusal. The step's
/// detail names what was found and the engine's restart marker at this moment, which the restart check must see change.
pub(crate) fn record_first_task(conn: &Connection, org: &str, task: &str, now: i64) -> Result<CutoverResult, String> {
    if engine_of(conn, org) != Engine::Hermes {
        return Ok(CutoverResult::refused(not_on_trial()));
    }
    if latest_step(conn, org, "first-real-task").map_err(|e| e.to_string())?.is_some() {
        return Ok(CutoverResult::already());
    }
    let found = match first_task_check(conn, org, task) {
        Ok(f) => f,
        Err(r) => return Ok(CutoverResult::refused(r)),
    };
    let detail = serde_json::json!({
        "task": found.task, "title": found.title, "pr_url": found.pr_url, "approved_commit": found.approved_sha, "approval": found.approval, "run": found.run_id, "tie": found.tie,
        "events_epoch": events_epoch(conn, org),
    })
    .to_string();
    append_step(conn, org, "first-real-task", Some(&found.task), Some(&detail), now).map_err(|e| e.to_string())?;
    Ok(CutoverResult::done())
}

/// What the first-task step says of the engine's restart marker, and what it is now: the restart check needs the two to differ.
fn epoch_recorded(first: &StepView) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(first.detail.as_deref()?).ok()?.get("events_epoch")?.as_str().map(str::to_string)
}

/// The words the card shows when nothing in the engine's reading can prove a restart.
pub(crate) const RESTART_BY_WORD: &str = "Nothing in the engine's reading changes across a restart, so this check is your word that the engine came back by itself.";

/// Records the restart check (rule 14, AC-10): the first task is recorded, the last reading is fresh and says the engine is up,
/// and, when the first task's step holds the engine's restart marker, that marker is different now (the engine's companion started
/// again). Already recorded: `already`.
pub(crate) fn record_reboot_check(conn: &Connection, org: &str, now: i64) -> Result<CutoverResult, String> {
    if engine_of(conn, org) != Engine::Hermes {
        return Ok(CutoverResult::refused(not_on_trial()));
    }
    if latest_step(conn, org, "reboot-check").map_err(|e| e.to_string())?.is_some() {
        return Ok(CutoverResult::already());
    }
    let Some(first) = latest_step(conn, org, "first-real-task").map_err(|e| e.to_string())? else {
        return Ok(CutoverResult::refused(refusal("no-first-task", "Record the first real task before the restart check.")));
    };
    if let Err(r) = reading_fresh_and_up(conn, org, now) {
        return Ok(CutoverResult::refused(r));
    }
    let seen = events_epoch(conn, org);
    if let Some(before) = epoch_recorded(&first) {
        if seen.as_deref() == Some(before.as_str()) || seen.is_none() {
            return Ok(CutoverResult::refused(refusal("no-restart-seen", "The engine has not restarted since the first task was recorded, so there is nothing to check yet.")));
        }
    }
    let detail = serde_json::json!({ "events_epoch": seen, "proof": if epoch_recorded(&first).is_some() { "restart-marker-changed" } else { "captains-word" } }).to_string();
    append_step(conn, org, "reboot-check", None, Some(&detail), now).map_err(|e| e.to_string())?;
    Ok(CutoverResult::done())
}

/// The backup (build spec section 26 D2): the store's own copy, verified, under the injected root. The caller holds the store's one
/// connection (`conn`) from before the first count until after the last, so the app cannot write between them; the CLI opens the
/// store read-only. `copy` makes the file; production hands `vacuum_into`, and a test hands one that spoils the copy, since the
/// comparison after it is the same either way. On any unequal count nothing is deleted: the copy stays, a `FAILED` note names the
/// table, nothing is recorded and the command refuses.
fn backup_with(
    conn: &Connection,
    live_path: &std::path::Path,
    root: &std::path::Path,
    org: &str,
    now: i64,
    copy: impl FnOnce(&Connection, &std::path::Path) -> rusqlite::Result<()>,
) -> Result<CutoverResult, String> {
    let dir = root.join(format!("{}-engine-cutover", day_of(now)));
    let file = dir.join("kinas.sqlite");
    if file.exists() || dir.join("FAILED").exists() {
        let recorded = latest_step(conn, org, "backup").map_err(|e| e.to_string())?;
        if recorded.is_some_and(|s| s.reference.as_deref() == Some(&file.to_string_lossy()) && file.is_file()) {
            return Ok(CutoverResult::already());
        }
        return Ok(CutoverResult::refused(refusal(
            "backup-exists",
            format!("A backup folder for today is already there ({}). Kinas never overwrites or removes a backup: move that folder aside yourself, then try again.", dir.display()),
        )));
    }
    if let Err(e) = make_private_dir(&dir) {
        return Ok(CutoverResult::refused(refusal("backup-failed", format!("Kinas could not make the backup folder ({e}), so it took no backup."))));
    }
    let live = all_counts(conn).map_err(|e| e.to_string())?;
    if let Err(e) = copy(conn, &file) {
        return Ok(CutoverResult::refused(refusal("backup-failed", format!("Kinas could not make the copy ({e}), so it took no backup. Anything it left is in {}.", dir.display()))));
    }
    seal(&file);
    // Opened read-only, as a separate file: its own rows are counted, and its own pages checked.
    let verdict: Result<BTreeMap<String, i64>, String> = open_backup(&file).map_err(|e| e.to_string()).and_then(|c| {
        let integrity: String = c.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
        if integrity != "ok" {
            return Err(format!("its own check said: {integrity}"));
        }
        all_counts(&c).map_err(|e| e.to_string())
    });
    let live_again = all_counts(conn).map_err(|e| e.to_string())?;
    let problem = match &verdict {
        Err(e) => Some(e.clone()),
        Ok(copied) => first_difference(&live, copied).or_else(|| first_difference(&live, &live_again)).map(|(t, l, c)| format!("{t} has {} rows in the store and {} in the copy", l.map_or("no".into(), |n| n.to_string()), c.map_or("no".into(), |n| n.to_string()))),
    };
    if let Some(problem) = problem {
        let _ = write_new(&dir.join("FAILED"), &format!("This copy did not match the store: {problem}.\nKinas recorded nothing and left the copy as it is; it deletes nothing. Look at it, then move this folder aside.\n"));
        return Ok(CutoverResult::refused(refusal(
            "backup-unverified",
            format!("The copy did not match the store ({problem}), so Kinas did not record it as a backup. It is left in {} for you to look at.", dir.display()),
        )));
    }
    let version: i64 = conn.query_row("SELECT COALESCE(MAX(version), 0) FROM schema_migrations", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    let data_dir = live_path.parent().unwrap_or_else(|| std::path::Path::new("/"));
    let delete_from = day_of(now + BACKUP_KEEP_DAYS * DAY_MS);
    let note = format!(
        "The Mac's store as it was on {today}, schema version {version}, taken by Kinas for the switch to the Hermes engine (after the new build's own migrations had run, so this is not the pre-install copy).\n\
         Made with VACUUM INTO while Kinas held the store; backup.counts equals live.counts at that moment ({tables} tables). integrity_check: ok.\n\
         Restore only if the store breaks after the switch:\n\
         \x20 1. Quit Kinas.\n\
         \x20 2. Move kinas.sqlite, kinas.sqlite-wal and kinas.sqlite-shm out of \"{data}/\" (do not delete them).\n\
         \x20 3. Copy \"{file}\" there.\n\
         Kinas never opens this copy to write and has no command that deletes it.\n\
         Delete from: {delete_from}, and not before the captain's check.\n",
        today = day_of(now),
        tables = live.len(),
        data = data_dir.display(),
        file = file.display(),
    );
    for (name, text) in [("backup.counts", counts_text(&live)), ("live.counts", counts_text(&live)), ("RESTORE.txt", note)] {
        write_new(&dir.join(name), &text).map_err(|e| format!("could not write {name}: {e}"))?;
    }
    let detail = serde_json::json!({ "dir": dir.to_string_lossy(), "tables": live.len(), "schema_version": version, "delete_from": delete_from, "integrity": "ok" }).to_string();
    append_step(conn, org, "backup", Some(&file.to_string_lossy()), Some(&detail), now).map_err(|e| e.to_string())?;
    Ok(CutoverResult::done())
}

/// The backup, as the command takes it: the store's copy under `root`, verified.
pub(crate) fn backup_store(conn: &Connection, live_path: &std::path::Path, root: &std::path::Path, org: &str, now: i64) -> Result<CutoverResult, String> {
    backup_with(conn, live_path, root, org, now, vacuum_into)
}

/// The tables a switch refuses to go on without, when the store holds fewer rows of one than the backup did: tables the code never
/// deletes from, so a lost row means something outside the app (or a bug) took it. The list is by name, with the evidence read
/// from the source on 2026-12-08, and `the_crate_and_the_migrations_never_delete_from_a_grow_only_table` fails if a `DELETE`,
/// `DROP` or `TRUNCATE` of a listed table appears anywhere. Rows only ever added or rewritten, never removed:
///
/// - `crew_tasks`: `readers/crew/mirror.rs` inserts (`ON CONFLICT DO UPDATE`) and updates; a task the snapshot stops listing gains `gone_at`; `crew/seen.rs` updates stamps.
/// - `crew_events`: `readers/crew/mirror.rs` `INSERT OR IGNORE` only.
/// - `crew_decisions`: `readers/crew/mirror.rs` inserts and sets `closed_at`; `crew/answer.rs` sets `copied_at`; "never deleted".
/// - `crew_answers`: `crew/answer.rs` inserts (`ON CONFLICT DO UPDATE`) and updates its outcome, read and reply columns.
/// - `crew_ledger`: `readers/crew/mirror.rs` `INSERT OR IGNORE` only.
/// - `factory_events`: `crew/factory.rs` `INSERT OR IGNORE` only, and its own test pins "no DELETE".
/// - `focus_spans`: `crew/focus.rs` `INSERT OR IGNORE` and an `UPDATE` of the end; its own test pins "no DELETE".
///
/// Known not to qualify, and left out: `crew_workers` (the Firstmate collector deletes and rewrites it every read,
/// `readers/crew/mirror.rs` `write_workers`); `settings` (`commands.rs` removes the accent on a reset); `log_cursors`, `usage_daily`
/// and `usage_seen` (re-derived from the harnesses' logs, so a re-scan may rebuild them); `provider_metrics`, `quotas`, `hosts`,
/// `vps_reachability` and `reader_status` (snapshots replaced by upsert; migrations 0003 to 0005 rebuilt `reader_status`); `orgs`
/// and `schema_migrations` (bookkeeping, not work).
pub(crate) const GROW_ONLY: &[(&str, &str)] = &[
    ("crew_tasks", "mirror.rs inserts and updates; a task that leaves the snapshot gains gone_at"),
    ("crew_events", "mirror.rs INSERT OR IGNORE only"),
    ("crew_decisions", "mirror.rs inserts and closes; answer.rs stamps copied_at; never deleted"),
    ("crew_answers", "answer.rs inserts and updates its outcome"),
    ("crew_ledger", "mirror.rs INSERT OR IGNORE only"),
    ("factory_events", "factory.rs INSERT OR IGNORE only; its test pins no DELETE"),
    ("focus_spans", "focus.rs INSERT OR IGNORE and an end update; its test pins no DELETE"),
];

fn moved_refusal(table: &str, before: Option<i64>, after: Option<i64>) -> Refusal {
    let count = |n: Option<i64>| n.map_or("no table".to_string(), |n| format!("{n} rows"));
    refusal(
        "counts-moved",
        format!("Switching would have changed what the old crew's store holds ({table} went from {} to {}), so nothing was changed.", count(before), count(after)),
    )
}

/// The recorded backup is still a store a person could restore: its file is there and opens read-only, it has the store's own
/// bookkeeping tables, and no table on the grow-only list has fewer rows in the store now than the backup holds.
fn backup_standing(conn: &Connection, org: &str) -> Result<(), Refusal> {
    let step = latest_step(conn, org, "backup").ok().flatten().ok_or_else(|| refusal("no-backup", "There is no verified backup of the store yet. Take one first."))?;
    let gone = || refusal("no-backup", "The backup that was recorded can't be found or opened any more. Take a new one.");
    let path = std::path::PathBuf::from(step.reference.ok_or_else(gone)?);
    if !path.is_file() {
        return Err(gone());
    }
    let backup = open_backup(&path).map_err(|_| gone())?;
    let backed = all_counts(&backup).map_err(|_| gone())?;
    if !backed.contains_key("orgs") || !backed.contains_key("schema_migrations") {
        return Err(gone());
    }
    let live = all_counts(conn).map_err(|_| refusal("no-backup", "Kinas could not read its own store to compare it with the backup."))?;
    for (table, _) in GROW_ONLY {
        if let (Some(b), Some(l)) = (backed.get(*table), live.get(*table)) {
            if l < b {
                return Err(refusal(
                    "backup-shrunk",
                    format!("The store holds fewer rows of {table} now ({l}) than the backup did ({b}), so something was removed since. Look into why, then take a new backup."),
                ));
            }
        }
    }
    Ok(())
}

/// Whether the trial may start now, and the backup it would name. The refusals, in the order the sentences name them: no engine
/// address, no verified backup, a backup that a table has shrunk below. (The count proof is the flip's own.) Reads only. The trial
/// needs no first task, restart check or fresh reading: none of them can exist before the engine's pages are in use.
fn may_start_trial(conn: &Connection, org: &str) -> Result<String, Refusal> {
    if crate::place::engine_place(conn, org).is_none() {
        return Err(refusal("no-address", "No engine address is saved yet. Save it in Settings first."));
    }
    backup_standing(conn, org)?;
    Ok(latest_step(conn, org, "backup").ok().flatten().and_then(|s| s.reference).unwrap_or_default())
}

fn cut_over_at_of(conn: &Connection, org: &str) -> Option<i64> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT cut_over_at FROM engine_state WHERE org_id = ?1", params![org], |r| r.get::<_, Option<i64>>(0)).optional().ok().flatten().flatten()
}

/// Whether the cut-over (rule 14) may be recorded now: the trial is on, the first real task and the restart check are recorded, and the
/// last reading is fresh and says the engine is up. In the order the sentences name them. Reads only.
fn may_finish(conn: &Connection, org: &str, now: i64) -> Result<(), Refusal> {
    if engine_of(conn, org) != Engine::Hermes {
        return Err(not_on_trial());
    }
    if latest_step(conn, org, "first-real-task").ok().flatten().is_none() {
        return Err(refusal("no-first-task", "The first real task has not been recorded yet. Run one through the new engine, then record it."));
    }
    if latest_step(conn, org, "reboot-check").ok().flatten().is_none() {
        return Err(refusal("no-reboot-check", "The restart check has not been recorded yet. Restart the engine's machine, then record that the engine came back by itself."));
    }
    reading_fresh_and_up(conn, org, now)
}

fn flip_result(r: Result<Preflight, FlipError>) -> Result<CutoverResult, String> {
    match r {
        Ok(_) => Ok(CutoverResult::done()),
        Err(FlipError::Moved { table, before, after }) => Ok(CutoverResult::refused(moved_refusal(&table, before, after))),
        Err(FlipError::Store(e)) => Err(e),
    }
}

/// The first stage and the way back (PRD §3.6; build spec section 26 D2). To Hermes: starts the trial, refused unless
/// `may_start_trial`, then the flip with its count proof; the cut-over time is not set. Back to the first mate: always allowed, with
/// the same proof and nothing else asked, since it deletes nothing; the cut-over time, if set, is kept, so a later trial resumes as
/// cut over. Already there: `already`. The caller holds the store's connection for all of it, so no reading lands between the checks
/// and the flip.
pub(crate) fn switch(conn: &mut Connection, org: &str, to: Engine, now: i64) -> Result<CutoverResult, String> {
    if engine_of(conn, org) == to {
        return Ok(CutoverResult::already());
    }
    match to {
        Engine::Hermes => {
            let backup_ref = match may_start_trial(conn, org) {
                Ok(path) => path,
                Err(r) => return Ok(CutoverResult::refused(r)),
            };
            flip_result(flip_with(conn, org, "trial-started", now, |tx| write_engine_row(tx, org, Engine::Hermes, Some(&backup_ref))))
        }
        Engine::Firstmate => flip_result(flip_with(conn, org, "switched-back", now, |tx| write_engine_row(tx, org, Engine::Firstmate, None))),
    }
}

/// The second stage (rule 14): the trial has run a real task end to end and come back from a restart, so the cut-over is recorded,
/// with the same count proof. Refused, in order, as `may_finish` says. `already` once recorded (the time is kept across a way back).
pub(crate) fn finish_cutover(conn: &mut Connection, org: &str, now: i64) -> Result<CutoverResult, String> {
    if engine_of(conn, org) == Engine::Hermes && cut_over_at_of(conn, org).is_some() {
        return Ok(CutoverResult::already());
    }
    if let Err(r) = may_finish(conn, org, now) {
        return Ok(CutoverResult::refused(r));
    }
    flip_result(flip_with(conn, org, "cut-over", now, |tx| write_cut_over(tx, org, now)))
}

/// The old crew's tasks that are not finished, which the switch hides and does not close.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OldOpen {
    pub count: i64,
    pub names: Vec<String>,
}

/// What the archive line counts: the old era, read only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Archive {
    pub tasks: i64,
    pub decisions: i64,
    pub factory_weeks: i64,
}

/// A merged task that would qualify as the first real task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Candidate {
    pub task_id: String,
    pub title: String,
    pub pr_url: String,
}

/// What the switch would say now, without doing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CanSwitch {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// A table of the old era whose row count is not the backup's now: rows the old crew added since (normal), or lost (the switch
/// refuses for those on the grow-only list).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Drift {
    pub table: String,
    pub backup_rows: i64,
    pub live_rows: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Steps {
    pub backup: Option<StepView>,
    pub trial: Option<StepView>,
    pub first_task: Option<StepView>,
    pub reboot_check: Option<StepView>,
    pub cut_over: Option<StepView>,
}

/// What Settings → The engine → Cut-over draws. Only reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CutoverView {
    pub engine: &'static str,
    /// `firstmate`, `trial` (the Hermes engine in use, rule 14 not yet met) or `cut-over`.
    pub stage: &'static str,
    pub steps: Steps,
    pub backup_ref: Option<String>,
    pub cut_over_at: Option<i64>,
    pub old_open: OldOpen,
    pub archive: Archive,
    pub candidates: Vec<Candidate>,
    pub preflight: Option<Preflight>,
    /// What starting the trial would say now.
    pub can_switch: CanSwitch,
    /// What recording the cut-over would say now.
    pub can_finish: CanSwitch,
    pub can_switch_back: bool,
    pub restart_check_note: String,
    pub backup_drift: Vec<Drift>,
    /// The engine's address as saved, or None before one is. The captain's own private ssh target: shown to them, never logged.
    pub engine_address: Option<EngineAddress>,
}

/// The engine's address, as `place::engine_place` reads it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineAddress {
    pub target: String,
    pub label: String,
}

const NAMES_SHOWN: i64 = 50;
const CANDIDATES_SHOWN: i64 = 20;

/// Monday 00:00 Lisbon time of the week an instant falls in, as `@kinas/factory`'s `weekStart` counts weeks.
fn week_start(ms: i64) -> Option<i64> {
    let zoned = jiff::Timestamp::from_millisecond(ms).ok()?.in_tz("Europe/Lisbon").ok()?;
    let date = zoned.date();
    let monday = date.checked_sub(jiff::Span::new().days(i64::from(date.weekday().to_monday_zero_offset()))).ok()?;
    monday.at(0, 0, 0, 0).in_tz("Europe/Lisbon").ok().map(|z| z.timestamp().as_millisecond())
}

fn archive_of(conn: &Connection, org: &str) -> rusqlite::Result<Archive> {
    let count = |sql: &str| conn.query_row(sql, params![org], |r| r.get::<_, i64>(0));
    // The hour is the finest bucket whose Lisbon date is certain (the zone is whole hours from UTC).
    let hours: Vec<i64> = conn
        .prepare("SELECT DISTINCT at / 3600000 FROM factory_events WHERE org_id = ?1")?
        .query_map(params![org], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let weeks: std::collections::BTreeSet<i64> = hours.into_iter().filter_map(|h| week_start(h * 3_600_000)).collect();
    Ok(Archive {
        tasks: count("SELECT count(*) FROM crew_tasks WHERE org_id = ?1")?,
        decisions: count("SELECT count(*) FROM crew_decisions WHERE org_id = ?1")?,
        factory_weeks: weeks.len() as i64,
    })
}

fn old_open_of(conn: &Connection, org: &str) -> rusqlite::Result<OldOpen> {
    let open = "FROM crew_tasks WHERE org_id = ?1 AND gone_at IS NULL AND done_at IS NULL";
    let count: i64 = conn.query_row(&format!("SELECT count(*) {open}"), params![org], |r| r.get(0))?;
    let names = conn
        .prepare(&format!("SELECT COALESCE(NULLIF(trim(title), ''), id) {open} ORDER BY first_seen_at, id LIMIT {NAMES_SHOWN}"))?
        .query_map(params![org], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(OldOpen { count, names })
}

fn candidates_of(conn: &Connection, org: &str) -> rusqlite::Result<Vec<Candidate>> {
    let ids: Vec<String> = conn
        .prepare(&format!("SELECT task_id FROM engine_task_state WHERE org_id = ?1 AND word = 'merged' ORDER BY COALESCE(ended_at, observed_at) DESC, task_id LIMIT {CANDIDATES_SHOWN}"))?
        .query_map(params![org], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ids.iter().filter_map(|id| first_task_check(conn, org, id).ok()).map(|f| Candidate { task_id: f.task, title: f.title, pr_url: f.pr_url }).collect())
}

fn drift_of(conn: &Connection, org: &str) -> Vec<Drift> {
    let Some(path) = latest_step(conn, org, "backup").ok().flatten().and_then(|s| s.reference) else { return Vec::new() };
    let Ok(backed) = open_backup(std::path::Path::new(&path)).and_then(|c| old_counts(&c)) else { return Vec::new() };
    let Ok(live) = old_counts(conn) else { return Vec::new() };
    backed.iter().filter_map(|(t, b)| live.get(t).filter(|l| *l != b).map(|l| Drift { table: t.clone(), backup_rows: *b, live_rows: *l })).collect()
}

/// The cut-over card's state, from the store alone (and the backup file, read-only). Changes nothing.
pub(crate) fn status(conn: &Connection, org: &str, now: i64) -> Result<CutoverView, String> {
    let db = |e: rusqlite::Error| e.to_string();
    let engine = engine_of(conn, org);
    let first = latest_step(conn, org, "first-real-task").map_err(db)?;
    let (backup_ref, cut_over_at): (Option<String>, Option<i64>) = {
        use rusqlite::OptionalExtension;
        conn.query_row("SELECT backup_ref, cut_over_at FROM engine_state WHERE org_id = ?1", params![org], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(db)?.unwrap_or((None, None))
    };
    let said = |r: Result<(), Refusal>| match r {
        Ok(()) => CanSwitch { ok: true, reason: None, why: None },
        Err(r) => CanSwitch { ok: false, reason: Some(r.reason.into()), why: Some(r.why) },
    };
    let can_switch = if engine == Engine::Hermes {
        CanSwitch { ok: false, reason: Some("already".into()), why: Some("The Hermes engine is already the engine in use.".into()) }
    } else {
        said(may_start_trial(conn, org).map(|_| ()))
    };
    let can_finish = if engine == Engine::Hermes && cut_over_at.is_some() {
        CanSwitch { ok: false, reason: Some("already".into()), why: Some("The cut-over is already recorded.".into()) }
    } else {
        said(may_finish(conn, org, now))
    };
    let stage = match (engine, cut_over_at) {
        (Engine::Firstmate, _) => "firstmate",
        (Engine::Hermes, None) => "trial",
        (Engine::Hermes, Some(_)) => "cut-over",
    };
    let preflight = {
        use rusqlite::OptionalExtension;
        let detail: Option<String> = conn
            .query_row("SELECT detail FROM engine_cutover_steps WHERE org_id = ?1 AND kind IN ('trial-started', 'cut-over', 'switched-back') ORDER BY id DESC LIMIT 1", params![org], |r| r.get(0))
            .optional()
            .map_err(db)?
            .flatten();
        detail.and_then(|d| serde_json::from_str::<Preflight>(&d).ok())
    };
    // The restart check is a real comparison when the engine's reading carries a marker that changes across a restart, recorded at
    // the first task: before that, whether one is there to record; after it, whether one was.
    let provable = match &first {
        Some(step) => epoch_recorded(step).is_some(),
        None => events_epoch(conn, org).is_some(),
    };
    Ok(CutoverView {
        engine: engine.as_str(),
        stage,
        steps: Steps {
            backup: latest_step(conn, org, "backup").map_err(db)?,
            trial: latest_step(conn, org, "trial-started").map_err(db)?,
            first_task: first.clone(),
            reboot_check: latest_step(conn, org, "reboot-check").map_err(db)?,
            cut_over: latest_step(conn, org, "cut-over").map_err(db)?,
        },
        backup_ref,
        cut_over_at,
        old_open: old_open_of(conn, org).map_err(db)?,
        archive: archive_of(conn, org).map_err(db)?,
        candidates: if first.is_some() || engine != Engine::Hermes { Vec::new() } else { candidates_of(conn, org).map_err(db)? },
        preflight,
        can_switch,
        can_finish,
        can_switch_back: engine == Engine::Hermes,
        restart_check_note: if provable { String::new() } else { RESTART_BY_WORD.to_string() },
        backup_drift: drift_of(conn, org),
        engine_address: crate::place::engine_place(conn, org).map(|(target, label)| EngineAddress { target, label }),
    })
}

/// Saves the engine's address (the trial's first condition). Refused while the Hermes engine is in use, so the address cannot move
/// under a running trial; refused with the place's own sentence when the target or the label is not one; `already` when that pair is
/// what is stored. Nothing is written on a refusal, and the two settings are written together or not at all.
pub(crate) fn save_address(conn: &Connection, org: &str, target: &str, label: &str) -> Result<CutoverResult, String> {
    if engine_of(conn, org) == Engine::Hermes {
        return Ok(CutoverResult::refused(refusal("on-trial", "Switch back to the first mate before changing the engine's address.")));
    }
    if let Err(help) = crate::place::valid_target(target).and_then(|()| crate::place::valid_label(label)) {
        return Ok(CutoverResult::refused(refusal("bad-address", help)));
    }
    if crate::place::engine_place(conn, org).is_some_and(|(t, l)| t == target && l == label) {
        return Ok(CutoverResult::already());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if let Err(help) = crate::place::save_engine(&tx, org, target, label) {
        return Ok(CutoverResult::refused(refusal("bad-address", help)));
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(CutoverResult::done())
}

fn store_failed(what: &str) -> impl Fn(String) -> CrewError + '_ {
    move |e| CrewError::internal(format!("{what}: {e}"))
}

/// Settings → The engine → Cut-over: where the steps stand and what the switch would say now. Reads only.
#[tauri::command]
pub async fn crew_cutover_status(app: AppHandle) -> Result<CutoverView, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        status(&conn, store.org_id(), now_ms()).map_err(store_failed("could not read the cut-over"))
    })
    .await
    .map_err(|e| CrewError::internal(format!("the cut-over reading did not finish: {e}")))?
}

/// Takes the store's backup and verifies it, under the injected root (`~/backups/kinas` in production). The store's connection is held
/// from the first count to the last, the file is copied once, and nothing is deleted whatever the outcome.
#[tauri::command]
pub async fn crew_backup_store(app: AppHandle) -> Result<CutoverResult, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let root = app.state::<BackupRoot>();
        let conn = store.conn();
        let result = backup_store(&conn, store.path(), &root.0, store.org_id(), now_ms()).map_err(store_failed("could not take the backup"))?;
        log::info!("crew: backup {:?} in {} ms", result.outcome, started.elapsed().as_millis());
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the backup did not finish: {e}")))?
}

/// Records that the first real task went the whole way (rule 14), or says which condition is missing.
#[tauri::command]
pub async fn crew_record_first_task(app: AppHandle, task_id: String) -> Result<CutoverResult, CrewError> {
    if !crate::readers::crew::neutral::valid_card_id(&task_id) {
        return Err(CrewError { code: "bad_task", message: "That is not a task of the Hermes engine".into() });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        let result = record_first_task(&conn, store.org_id(), &task_id, now_ms()).map_err(store_failed("could not record the first task"))?;
        log::info!("crew: first task {:?}", result.outcome);
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the record did not finish: {e}")))?
}

/// Records the restart check (rule 14, AC-10), or says why not.
#[tauri::command]
pub async fn crew_record_reboot_check(app: AppHandle) -> Result<CutoverResult, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        let result = record_reboot_check(&conn, store.org_id(), now_ms()).map_err(store_failed("could not record the restart check"))?;
        log::info!("crew: restart check {:?}", result.outcome);
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the record did not finish: {e}")))?
}

/// Saves where the Hermes engine's machine is (an ssh target and a label), which the trial needs. Neither value is logged.
#[tauri::command]
pub async fn crew_save_engine_address(app: AppHandle, target: String, label: String) -> Result<CutoverResult, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        let result = save_address(&conn, store.org_id(), &target, &label).map_err(store_failed("could not save the address"))?;
        log::info!("crew: engine address {:?}", result.outcome);
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the address did not save: {e}")))?
}

/// The second stage: records the cut-over (rule 14) once the trial has run a real task and come back from a restart, or says which
/// condition is missing. Nothing else changes: the pages are already the engine's.
#[tauri::command]
pub async fn crew_finish_cutover(app: AppHandle) -> Result<CutoverResult, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let mut conn = store.conn();
        let result = finish_cutover(&mut conn, store.org_id(), now_ms()).map_err(store_failed("could not record the cut-over"))?;
        log::info!("crew: cut-over {:?}", result.outcome);
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the cut-over did not finish: {e}")))?
}

/// `to` as the page says it.
fn engine_named(to: &str) -> Option<Engine> {
    match to {
        "hermes" => Some(Engine::Hermes),
        "firstmate" => Some(Engine::Firstmate),
        _ => None,
    }
}

/// The first stage and the way back, as the page asks for them. The page asks the captain first; the refusals here do not depend on that. After a switch the crew's pages
/// are told and the readers read at once, so the pages the captain meets are the new engine's.
#[tauri::command]
pub async fn crew_set_engine(app: AppHandle, to: String) -> Result<CutoverResult, CrewError> {
    let Some(engine) = engine_named(&to) else {
        return Err(CrewError { code: "bad_engine", message: "That is not an engine Kinas knows".into() });
    };
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let result = {
            let store = app.state::<Store>();
            let mut conn = store.conn();
            switch(&mut conn, store.org_id(), engine, now_ms()).map_err(store_failed("could not switch"))?
        };
        if result.outcome == Outcome::Done {
            use tauri::Emitter;
            if engine == Engine::Hermes {
                app.state::<crate::readers::crew::CrewLive>().forget_worker_words();
            }
            let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
            crate::tray::refresh(&app);
            app.state::<ReaderControl>().refresh();
        }
        log::info!("crew: switch to {to} {:?} in {} ms", result.outcome, started.elapsed().as_millis());
        Ok(result)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the switch did not finish: {e}")))?
}

/// Done work clears (the board's and Home's stamps), as the pages ask for it. While the engine is Hermes the pages show the engine's
/// tasks, which have no stamp, so nothing is stamped: a call naming an old task's id changes no old row.
pub(crate) fn seen_guarded(conn: &Connection, org: &str, surface: super::seen::Surface, ids: &[String], now: i64) -> rusqlite::Result<usize> {
    if engine_of(conn, org) == Engine::Hermes {
        return Ok(0);
    }
    super::seen::seen(conn, org, surface, ids, now)
}

/// The Factory's Firstmate-era source as the app serves it (`factory_data`). While the engine is Hermes it holds no event: the
/// engine's Factory is `crew_engine_factory`, and the old log is not shown. The captain's focus spans and when the crew reader last
/// read are not the old era's rows and are served as they were.
pub(crate) fn factory_data_for(conn: &Connection, org: &str, to: i64) -> rusqlite::Result<super::factory::FactoryData> {
    if engine_of(conn, org) == Engine::Hermes {
        let (as_of, fresh) = super::engine_factory::crew_freshness(conn, org);
        return Ok(super::factory::FactoryData { events: Vec::new(), spans: super::focus::spans_since(conn, org, 0)?, as_of, fresh });
    }
    super::factory::read(conn, org, to)
}

/// The twin of `factory_data` (`crew/factory.rs`, a locked file whose command cannot be given this guard, and whose name cannot be
/// taken twice): the same answer, with the old log withheld while the engine is Hermes. The Factory page calls this one.
#[tauri::command]
pub async fn crew_factory_data(app: AppHandle, to: i64) -> Result<super::factory::FactoryData, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        factory_data_for(&conn, store.org_id(), to).map_err(|e| CrewError::internal(format!("could not read the factory: {e}")))
    })
    .await
    .map_err(|e| CrewError::internal(format!("the factory could not be read: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    const NOW: i64 = 1_796_590_700_000;

    fn open() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }

    /// One row in several old tables: what the Firstmate era left.
    fn seed_old_era(conn: &Connection, org: &str) {
        conn.execute("INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES (?1, 'old-9c2e', 'An old task', 'ship', 'g', 1, 1)", params![org]).unwrap();
        conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 'old-9c2e', 'k', 'needs-decision', 'q', 2)", params![org]).unwrap();
        conn.execute("INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES (?1, 'r0', 'old-9c2e', 'old-9c2e@k@2', 'answer', 'mac', 'delivered')", params![org]).unwrap();
        conn.execute("INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES (?1, 'old-9c2e', 'p', 'dispatched', ?2)", params![org, NOW - 5 * 86_400_000]).unwrap();
    }

    fn step_kinds(conn: &Connection) -> Vec<String> {
        conn.prepare("SELECT kind FROM engine_cutover_steps ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn engine_row(conn: &Connection, org: &str) -> (String, Option<i64>, Option<String>) {
        conn.query_row("SELECT engine, cut_over_at, backup_ref FROM engine_state WHERE org_id = ?1", params![org], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    }

    /// Fails if the trial's start does not set the engine and the backup reference and leave the cut-over time alone, if the cut-over
    /// does not set that time (once, kept after), or if any of the three steps is not in the same transaction as its write with the
    /// count of every old table before and after in its detail.
    #[test]
    fn each_step_sets_its_own_row_and_records_the_counts_in_one_transaction() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        seed_old_era(&store.conn(), &org);
        let mut conn = store.conn();
        let p = flip_with(&mut conn, &org, "trial-started", NOW, |tx| write_engine_row(tx, &org, Engine::Hermes, Some("/b/kinas.sqlite"))).unwrap();
        assert_eq!(p.before, p.after);
        assert!(p.before.contains(&TableRows { table: "crew_tasks".into(), rows: 1 }) && p.before.contains(&TableRows { table: "factory_events".into(), rows: 1 }));
        assert!(p.before.iter().all(|t| !t.table.starts_with("engine_") && !t.table.starts_with("sqlite_")), "only the old era's tables are counted: {:?}", p.before);
        assert!(p.before.iter().any(|t| t.table == "orgs") && p.before.iter().any(|t| t.table == "schema_migrations") && p.before.iter().any(|t| t.table == "settings"), "every table, not only the crew's");
        assert_eq!(engine_row(&conn, &org), ("hermes".into(), None, Some("/b/kinas.sqlite".into())), "the trial does not set the cut-over time");
        assert_eq!(step_kinds(&conn), ["trial-started"]);
        let detail: String = conn.query_row("SELECT detail FROM engine_cutover_steps", [], |r| r.get(0)).unwrap();
        let parsed: Preflight = serde_json::from_str(&detail).unwrap();
        assert_eq!(parsed, p, "both lists are in the step's detail");
        let p1 = flip_with(&mut conn, &org, "cut-over", NOW + 5, |tx| write_cut_over(tx, &org, NOW + 5)).unwrap();
        assert_eq!(p1.before, p1.after);
        assert_eq!(engine_row(&conn, &org), ("hermes".into(), Some(NOW + 5), Some("/b/kinas.sqlite".into())));
        // Back: always the same proof, the cut-over time and the reference are left as they were.
        let p2 = flip_with(&mut conn, &org, "switched-back", NOW + 10, |tx| write_engine_row(tx, &org, Engine::Firstmate, None)).unwrap();
        assert_eq!(p2.before, p2.after);
        assert_eq!(engine_row(&conn, &org), ("firstmate".into(), Some(NOW + 5), Some("/b/kinas.sqlite".into())));
        flip_with(&mut conn, &org, "trial-started", NOW + 20, |tx| write_engine_row(tx, &org, Engine::Hermes, Some("/b/2.sqlite"))).unwrap();
        flip_with(&mut conn, &org, "cut-over", NOW + 30, |tx| write_cut_over(tx, &org, NOW + 30)).unwrap();
        assert_eq!(engine_row(&conn, &org), ("hermes".into(), Some(NOW + 5), Some("/b/2.sqlite".into())), "cut_over_at is the first one's");
        assert_eq!(step_kinds(&conn), ["trial-started", "cut-over", "switched-back", "trial-started", "cut-over"]);
    }

    /// The required negative control: a flip that also writes, rewrites or deletes a row of an old table is caught, the whole
    /// transaction (the engine row and the step too) is rolled back, and the refusal names the table. Fails if the proof does not
    /// look at every old table, or if a caught flip leaves anything behind.
    #[test]
    fn a_flip_that_moves_an_old_table_is_caught_and_rolled_back() {
        const PROVEN: [&str; 3] = ["trial-started", "cut-over", "switched-back"];
        let moves: [(&str, &str); 5] = [
            ("crew_tasks", "INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('ORG', 'sneak', 'ship', 'g', 1, 1)"),
            ("crew_decisions", "DELETE FROM crew_decisions"),
            ("factory_events", "DELETE FROM factory_events"),
            ("settings", "INSERT INTO settings (org_id, key, value) VALUES ('ORG', 'sneaky', '1')"),
            ("usage_daily", "INSERT INTO usage_daily (org_id, date, provider, model, harness, machine) VALUES ('ORG', '2026-12-01', 'p', 'm', 'pi', 'mac')"),
        ];
        for (table, sql, kind) in moves.iter().flat_map(|(t, q)| PROVEN.iter().map(move |k| (*t, *q, *k))) {
            let (_d, store) = open();
            let org = store.org_id().to_string();
            seed_old_era(&store.conn(), &org);
            let mut conn = store.conn();
            let before = all_counts(&conn).unwrap();
            let sql = sql.replace("ORG", &org);
            let r = flip_with(&mut conn, &org, kind, NOW, |tx| {
                write_engine_row(tx, &org, Engine::Hermes, Some("/b/kinas.sqlite"))?;
                tx.execute(&sql, [])?;
                Ok(())
            });
            match r {
                Err(FlipError::Moved { table: t, .. }) => assert_eq!(t, table),
                other => panic!("{kind}, {table}: expected the step to be caught, got {other:?}"),
            }
            assert_eq!(all_counts(&conn).unwrap(), before, "{kind}, {table}: nothing is left behind");
            assert_eq!(engine_of(&conn, &org), Engine::Firstmate, "{kind}, {table}: the engine row was rolled back");
            assert!(step_kinds(&conn).is_empty(), "{kind}, {table}: no step was kept");
        }
    }

    /// A flip that creates or drops a table of the old era is as much a move as a row. Fails if only counts of tables that existed
    /// before are compared.
    #[test]
    fn a_flip_that_adds_or_drops_an_old_table_is_caught() {
        for sql in ["CREATE TABLE sneaky_old (x)", "DROP TABLE focus_spans"] {
            let (_d, store) = open();
            let org = store.org_id().to_string();
            let mut conn = store.conn();
            let r = flip_with(&mut conn, &org, "trial-started", NOW, |tx| {
                write_engine_row(tx, &org, Engine::Hermes, None)?;
                tx.execute_batch(sql)
            });
            assert!(matches!(r, Err(FlipError::Moved { .. })), "{sql}: {r:?}");
            assert_eq!(engine_of(&conn, &org), Engine::Firstmate);
            assert!(conn.query_row("SELECT count(*) FROM sqlite_master WHERE name IN ('sneaky_old','focus_spans')", [], |r| r.get::<_, i64>(0)).unwrap() == 1, "the rollback undid the DDL too");
        }
    }

    /// The engine's own tables are the flip's to write: rows in `engine_*` are not a move. Fails if the proof counts them.
    #[test]
    fn the_engines_own_tables_are_not_counted() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        let p = flip_with(&mut conn, &org, "trial-started", NOW, |tx| {
            write_engine_row(tx, &org, Engine::Hermes, None)?;
            tx.execute("INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES (?1, 't_00000001', 'p', 't', 'pi-local', 1, 1)", params![org])?;
            Ok(())
        })
        .unwrap();
        assert!(p.before.iter().all(|t| !t.table.starts_with("engine_")));
    }

    /// Monday 2026-11-02 12:00 UTC and Monday 2026-11-09 12:00 UTC.
    const MON_1: i64 = 1_793_620_800_000;
    const MON_2: i64 = 1_794_225_600_000;
    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
    const OTHER_SHA: &str = "89abcdef0123456789abcdef0123456789abcdef";
    const TASK: &str = "t_00000042";

    fn exec(conn: &Connection, sql: &str) {
        conn.execute_batch(sql).unwrap_or_else(|e| panic!("{e}: {sql}"));
    }

    /// The engine row, as a reading leaves it (a reading arrives only while the Hermes engine is in use): up, read just now, with a restart
    /// marker; and the crew reader's row, ok. Where the row is made by this, the engine is Hermes.
    fn engine_read(conn: &Connection, org: &str, at: i64, epoch: &str) {
        exec(conn, &format!("INSERT INTO engine_state (org_id, engine, observed_at, status, events_epoch) VALUES ('{org}', 'hermes', {at}, 'up', '{epoch}') ON CONFLICT (org_id) DO UPDATE SET observed_at = {at}, status = 'up', events_epoch = '{epoch}'"));
        exec(conn, &format!("INSERT OR REPLACE INTO reader_status (org_id, reader, state, last_attempt_at, last_success_at, stale_after_ms, dead_after_ms) VALUES ('{org}', 'crew', 'ok', {at}, {at}, 60000, 600000)"));
    }

    /// A task that went the whole way on the local model: merged, one local run whose tests passed, a ready pull request the captain
    /// approved, and its address. Each test breaks one thing.
    fn seed_first_task(conn: &Connection, org: &str, id: &str) {
        exec(conn, &format!(
            "INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES ('{org}', '{id}', 'scratch-repo', 'Fix the typo', 'pi-local', 1, 5);
             INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, pr_url, pr_number, tests_state, security_state, advisory, corrections, tokens_source, observed_at, ended_at)
               VALUES ('{org}', '{id}', 'merged', 'pi-local', 'local', 'https://github.com/example-owner/scratch-repo/pull/7', 7, 'passed', 'passed', 'none', 0, 'unknown', 5, 9);
             INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state) VALUES ('{org}', '{id}', 1, 1, 'local-default', 'local', 'passed');
             INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at, closed_at) VALUES ('{org}', '{id}', 'ready-{SHA}', 'ready-to-merge', 'ready', 6, 8);
             INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome, delivered_at) VALUES ('{org}', 'r-approve-{id}', '{id}', '{id}@ready-{SHA}@6', 'approve', 'mac', 'delivered', 8);"
        ));
    }

    fn refused(r: Result<CutoverResult, String>) -> (String, String) {
        let r = r.unwrap();
        assert_eq!(r.outcome, Outcome::Refused, "{r:?}");
        (r.reason.unwrap(), r.why.unwrap())
    }

    fn steps(conn: &Connection) -> i64 {
        conn.query_row("SELECT count(*) FROM engine_cutover_steps", [], |r| r.get(0)).unwrap()
    }

    /// Fails if the first real task is not recorded when every condition of rule 14 holds, if its detail does not name the
    /// pull request, the approved commit and the engine's restart marker, or if a second press records a second step.
    #[test]
    fn a_task_that_went_the_whole_way_is_recorded_once() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        seed_first_task(&conn, &org, TASK);
        assert_eq!(record_first_task(&conn, &org, TASK, NOW).unwrap(), CutoverResult::done());
        let step = latest_step(&conn, &org, "first-real-task").unwrap().unwrap();
        assert_eq!((step.at, step.reference.as_deref()), (NOW, Some(TASK)));
        let detail: serde_json::Value = serde_json::from_str(step.detail.as_deref().unwrap()).unwrap();
        assert_eq!(detail["pr_url"], "https://github.com/example-owner/scratch-repo/pull/7");
        assert_eq!(detail["approved_commit"], SHA);
        assert_eq!(detail["approval"], "answer-recorded");
        assert_eq!(detail["title"], "Fix the typo", "the card shows the task's title");
        assert_eq!(detail["events_epoch"], "e100");
        assert_eq!(detail["tie"], "latest-local-run", "the Mac stores no tested commit, and the detail says which tie was used");
        assert_eq!(record_first_task(&conn, &org, "t_whatever", NOW + 1).unwrap(), CutoverResult::already(), "already recorded, whatever the id");
        assert_eq!(steps(&conn), 1);
    }

    /// Fails if any one of rule 14's conditions can be missing and the task still counts, or if a refusal names another reason than
    /// the condition that failed, or if a refusal writes anything.
    #[test]
    fn each_condition_of_the_first_task_refuses_with_its_reason_and_writes_nothing() {
        type Break = (&'static str, &'static str, &'static str);
        let breaks: &[Break] = &[
            ("no-local-passing-run", "UPDATE engine_runs SET model_kind = 'cloud'", "a cloud run"),
            ("no-local-passing-run", "UPDATE engine_runs SET model_kind = NULL", "a run of unknown kind"),
            ("no-local-passing-run", "UPDATE engine_runs SET tests_state = 'failed'", "tests failed"),
            ("no-local-passing-run", "UPDATE engine_runs SET tests_state = 'not-run'", "tests not run"),
            ("no-local-passing-run", "UPDATE engine_runs SET tests_state = NULL", "tests unknown"),
            ("no-local-passing-run", "DELETE FROM engine_runs", "no run at all"),
            ("no-local-passing-run", "UPDATE engine_task_state SET tests_state = 'unknown'", "the task's own tests word is not passed"),
            ("no-local-passing-run", "UPDATE engine_task_state SET escalation_at = 7, escalation_reason = 'captain'", "an escalation was recorded"),
            ("no-local-passing-run", "INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES ((SELECT org_id FROM engine_tasks), 't_00000042', 'p', 'escalated', 7)", "an escalated event"),
            ("no-local-passing-run", "UPDATE engine_runs SET tested_sha = '89abcdef0123456789abcdef0123456789abcdef'", "a stored tested commit that is not the approved one"),
            ("not-merged", "UPDATE engine_task_state SET word = 'ready'", "only ready"),
            ("not-merged", "DELETE FROM engine_task_state", "no state row"),
            ("no-approval", "DELETE FROM engine_answers", "no approval"),
            ("no-approval", "UPDATE engine_answers SET kind = 'deny'", "a deny"),
            ("no-approval", "UPDATE engine_answers SET kind = 'answer'", "an answer"),
            ("no-approval", "UPDATE engine_answers SET outcome = 'unreachable'", "an approval that never arrived"),
            ("no-approval", "UPDATE engine_answers SET item_key = 't_00000099@ready-0123456789abcdef0123456789abcdef01234567@6'", "an approval of another task's decision"),
            ("no-approval", "DELETE FROM engine_decisions", "the decision it names is not held"),
            ("no-approval", "UPDATE engine_decisions SET verb = 'question'", "the decision is not a ready pull request"),
            ("no-pr", "UPDATE engine_task_state SET pr_url = NULL", "no address"),
            ("no-pr", "UPDATE engine_task_state SET pr_url = '  '", "a blank address"),
        ];
        for (reason, sql, what) in breaks {
            let (_d, store) = open();
            let org = store.org_id().to_string();
            let conn = store.conn();
            engine_read(&conn, &org, NOW, "e100");
            seed_first_task(&conn, &org, TASK);
            exec(&conn, sql);
            let (got, why) = refused(record_first_task(&conn, &org, TASK, NOW));
            assert_eq!(got, *reason, "{what}: {why}");
            assert!(!why.is_empty() && !why.contains('_') && why.ends_with('.'), "{what}: one plain sentence, got {why:?}");
            assert_eq!(steps(&conn), 0, "{what}: nothing was written");
        }
        let (_d, store) = open();
        let org = store.org_id().to_string();
        engine_read(&store.conn(), &org, NOW, "e100");
        let (got, _) = refused(record_first_task(&store.conn(), &org, "t_00000099", NOW));
        assert_eq!(got, "task-unknown");
    }

    /// The case the captain named: a pull request made by a cloud run after a local run that passed must not count on the local run's
    /// tests. The Mac keeps an earlier run's tests as that run left them, so the earlier run still reads passed. Fails if the check
    /// looks for any local passing run rather than for the run that made the pull request.
    #[test]
    fn a_cloud_escalated_pull_request_does_not_count_on_an_earlier_local_runs_tests() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        seed_first_task(&conn, &org, TASK);
        exec(&conn, &format!("INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state) VALUES ('{org}', '{TASK}', 2, 2, 'cloud-strong', 'cloud', 'passed')"));
        let (got, _) = refused(record_first_task(&conn, &org, TASK, NOW));
        assert_eq!(got, "no-local-passing-run");
        // The same with a local run after the cloud one (the lab put it back on the local model): the pull request is still not the
        // local model's alone.
        exec(&conn, &format!("INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state) VALUES ('{org}', '{TASK}', 3, 3, 'local-default', 'local', 'passed')"));
        assert_eq!(refused(record_first_task(&conn, &org, TASK, NOW)).0, "no-local-passing-run");
        assert_eq!(steps(&conn), 0);
    }

    /// A task the local model needed corrections for is still the local model's work: more runs, all local, the latest passed. And a
    /// stored tested commit that equals the approved one is the strongest tie, and is the one named. Fails if either is refused.
    #[test]
    fn local_corrections_count_and_a_matching_tested_commit_is_the_tie_used() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        seed_first_task(&conn, &org, TASK);
        exec(&conn, &format!("UPDATE engine_runs SET tests_state = 'failed' WHERE run_id = 1; INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, tests_state, tested_sha) VALUES ('{org}', '{TASK}', 2, 2, 'local-default', 'local', 'passed', '{SHA}')"));
        assert_eq!(record_first_task(&conn, &org, TASK, NOW).unwrap(), CutoverResult::done());
        let detail: serde_json::Value = serde_json::from_str(latest_step(&conn, &org, "first-real-task").unwrap().unwrap().detail.as_deref().unwrap()).unwrap();
        assert_eq!((&detail["tie"], &detail["run"]), (&serde_json::json!("tested-sha"), &serde_json::json!(2)));
    }

    /// The approved commit is the one in the decision the captain approved, not any ready decision the task had: a task approved at one
    /// commit and then changed has a newer ready decision. Fails if the check uses a commit other than the latest approved one.
    #[test]
    fn the_approved_commit_is_the_one_of_the_latest_approved_decision() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        seed_first_task(&conn, &org, TASK);
        exec(&conn, &format!(
            "INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at, closed_at) VALUES ('{org}', '{TASK}', 'ready-{OTHER_SHA}', 'ready-to-merge', 'ready', 10, 12);
             INSERT INTO engine_answers (org_id, request_id, task_id, item_key, kind, origin, outcome, delivered_at) VALUES ('{org}', 'r-approve-2', '{TASK}', '{TASK}@ready-{OTHER_SHA}@10', 'approve', 'phone', 'delivered', 12);"
        ));
        assert_eq!(first_task_check(&conn, &org, TASK).unwrap().approved_sha, OTHER_SHA);
    }

    /// Fails if the restart check records without a fresh `up` reading, without the first task, or when the engine's restart marker
    /// is the one the first task recorded (or cannot be read); or if it does not record when the marker differs.
    #[test]
    fn the_restart_check_needs_a_fresh_up_reading_the_first_task_and_a_changed_marker() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW)).0, "no-first-task");
        seed_first_task(&conn, &org, TASK);
        record_first_task(&conn, &org, TASK, NOW).unwrap();
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW + 1_000)).0, "no-restart-seen", "the same marker: no restart seen");
        engine_read(&conn, &org, NOW + 10_000, "e200");
        // Stale: more than two minutes old, or from the future.
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW + 10_000 + FRESH_MS + 1)).0, "engine-unreachable");
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW + 9_999)).0, "engine-unreachable", "a reading stamped in the future is not fresh");
        // The crew reader's last attempt failed.
        exec(&conn, "UPDATE reader_status SET state = 'error' WHERE reader = 'crew'");
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW + 10_001)).0, "engine-unreachable");
        exec(&conn, "UPDATE reader_status SET state = 'ok'");
        // Not up.
        exec(&conn, "UPDATE engine_state SET status = 'degraded'");
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW + 10_001)).0, "engine-unreachable");
        exec(&conn, "UPDATE engine_state SET status = 'up'");
        assert_eq!(steps(&conn), 1, "only the first task so far: every refusal wrote nothing");
        assert_eq!(record_reboot_check(&conn, &org, NOW + FRESH_MS).unwrap(), CutoverResult::done());
        assert_eq!(record_reboot_check(&conn, &org, NOW + 5).unwrap(), CutoverResult::already());
        let detail: serde_json::Value = serde_json::from_str(latest_step(&conn, &org, "reboot-check").unwrap().unwrap().detail.as_deref().unwrap()).unwrap();
        assert_eq!((&detail["events_epoch"], &detail["proof"]), (&serde_json::json!("e200"), &serde_json::json!("restart-marker-changed")));
    }

    /// With no restart marker at the first task (the engine had told the Mac nothing of one), the check is the captain's word: a plain
    /// press, recorded as that. Fails if it refuses, or records a proof it did not have.
    #[test]
    fn with_no_marker_recorded_the_restart_check_is_the_captains_word() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        seed_first_task(&conn, &org, TASK);
        exec(&conn, "UPDATE engine_state SET events_epoch = NULL");
        record_first_task(&conn, &org, TASK, NOW).unwrap();
        assert_eq!(record_reboot_check(&conn, &org, NOW + 1).unwrap(), CutoverResult::done());
        let detail: serde_json::Value = serde_json::from_str(latest_step(&conn, &org, "reboot-check").unwrap().unwrap().detail.as_deref().unwrap()).unwrap();
        assert_eq!(detail["proof"], "captains-word");
    }

    fn read_counts_file(path: &std::path::Path) -> BTreeMap<String, i64> {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|l| {
                let (t, n) = l.split_once('\t').unwrap_or_else(|| panic!("a counts line is table, tab, rows: {l:?}"));
                (t.to_string(), n.parse().unwrap())
            })
            .collect()
    }

    fn mode(path: &std::path::Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// Fails if the backup is not a new file `<root>/<date>-engine-cutover/kinas.sqlite` holding every table's rows, with
    /// `backup.counts`, `live.counts` and `RESTORE.txt` beside it (the delete-from date 14 days out), owner-only; if the step is not
    /// recorded with the copy's address; or if anything is written outside the injected root.
    #[test]
    fn the_backup_is_a_verified_copy_with_its_counts_and_a_restore_note_under_the_injected_root() {
        let (data, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        let conn = store.conn();
        seed_old_era(&conn, &org);
        seed_first_task(&conn, &org, TASK);
        let live_before = all_counts(&conn).unwrap();
        assert_eq!(backup_store(&conn, store.path(), root.path(), &org, NOW).unwrap(), CutoverResult::done());
        let dir = root.path().join(format!("{}-engine-cutover", day_of(NOW)));
        let file = dir.join("kinas.sqlite");
        assert!(file.is_file());
        // Every table's count in the copy is the live count at that moment, and both lists are on disk.
        let copy = Connection::open_with_flags(&file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(all_counts(&copy).unwrap(), live_before);
        assert_eq!(read_counts_file(&dir.join("backup.counts")), live_before);
        assert_eq!(read_counts_file(&dir.join("live.counts")), live_before);
        assert!(live_before.len() >= 19, "every table, not only the crew's: {live_before:?}");
        // A real copy: the old era's rows are in it.
        assert_eq!(copy.query_row("SELECT title FROM crew_tasks", [], |r| r.get::<_, String>(0)).unwrap(), "An old task");
        let restore = std::fs::read_to_string(dir.join("RESTORE.txt")).unwrap();
        let delete_from = day_of(NOW + 14 * 86_400_000);
        assert!(restore.contains(&format!("Delete from: {delete_from}")), "{restore}");
        assert!(restore.contains(&file.display().to_string()) && restore.contains(&data.path().display().to_string()), "{restore}");
        assert!(restore.contains("kinas.sqlite-wal") && restore.contains("Quit Kinas"), "{restore}");
        // The step names the copy; the only thing the live store gained is that step.
        let step = latest_step(&conn, &org, "backup").unwrap().unwrap();
        assert_eq!(step.reference.as_deref(), Some(file.to_str().unwrap()));
        let mut live_after = live_before.clone();
        *live_after.get_mut("engine_cutover_steps").unwrap() += 1;
        assert_eq!(all_counts(&conn).unwrap(), live_after);
        // Owner-only: the store holds the captain's words.
        for f in [&file, &dir.join("backup.counts"), &dir.join("live.counts"), &dir.join("RESTORE.txt")] {
            assert_eq!(mode(f), 0o600, "{}", f.display());
        }
        assert_eq!(mode(&dir), 0o700);
        let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["RESTORE.txt", "backup.counts", "kinas.sqlite", "live.counts"]);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1, "one folder under the root");
    }

    /// Fails if a second press the same day takes another backup or refuses, or if a folder that holds a file no step names (what a
    /// failed run leaves) is touched or taken for a good backup. Nothing existing is ever overwritten.
    #[test]
    fn a_second_press_is_already_and_an_existing_unrecorded_copy_is_never_overwritten() {
        let (_d, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        let conn = store.conn();
        assert_eq!(backup_store(&conn, store.path(), root.path(), &org, NOW).unwrap(), CutoverResult::done());
        assert_eq!(backup_store(&conn, store.path(), root.path(), &org, NOW + 1_000).unwrap(), CutoverResult::already());
        assert_eq!(steps(&conn), 1);
        // A copy no step names, in the folder of another day.
        let later = NOW + 3 * 86_400_000;
        let dir = root.path().join(format!("{}-engine-cutover", day_of(later)));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("kinas.sqlite"), b"someone else's file").unwrap();
        let (reason, why) = refused(backup_store(&conn, store.path(), root.path(), &org, later));
        assert_eq!(reason, "backup-exists");
        assert!(why.contains("never overwrites"), "{why}");
        assert_eq!(std::fs::read(dir.join("kinas.sqlite")).unwrap(), b"someone else's file");
        assert_eq!(steps(&conn), 1, "nothing recorded");
    }

    /// The required control for the verification: when the copy's count of a table is not the store's, nothing is deleted (the copy
    /// stays), a FAILED marker names the table, nothing is recorded, and the command refuses. Fails if any of those is missing, or if
    /// a copy that differs is recorded.
    #[test]
    fn a_copy_that_differs_is_left_as_it_is_marked_failed_and_not_recorded() {
        let (_d, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        let conn = store.conn();
        seed_old_era(&conn, &org);
        let spoil = |conn: &Connection, target: &std::path::Path| -> rusqlite::Result<()> {
            vacuum_into(conn, target)?;
            let copy = Connection::open(target)?;
            copy.execute("DELETE FROM crew_decisions", [])?;
            Ok(())
        };
        let (reason, why) = refused(backup_with(&conn, store.path(), root.path(), &org, NOW, spoil));
        assert_eq!(reason, "backup-unverified");
        assert!(why.contains("crew_decisions") || why.contains("did not match"), "{why}");
        let dir = root.path().join(format!("{}-engine-cutover", day_of(NOW)));
        assert!(dir.join("kinas.sqlite").is_file(), "the copy is left where it is");
        let marker = std::fs::read_to_string(dir.join("FAILED")).unwrap();
        assert!(marker.contains("crew_decisions"), "the marker names the table: {marker}");
        assert!(!dir.join("RESTORE.txt").exists() && !dir.join("backup.counts").exists(), "no note for a copy that is not good");
        assert_eq!(steps(&conn), 0);
        assert!(latest_step(&conn, &org, "backup").unwrap().is_none());
        // A table the copy has more of is just as wrong as one it has fewer of, and a copy that cannot be made is a refusal too.
        let (_d2, store2) = open();
        let root2 = tempfile::tempdir().unwrap();
        let org2 = store2.org_id().to_string();
        let fatten = |conn: &Connection, target: &std::path::Path| -> rusqlite::Result<()> {
            vacuum_into(conn, target)?;
            Connection::open(target)?.execute("INSERT INTO settings (org_id, key, value) VALUES (?1, 'extra', '1')", params![conn.query_row("SELECT id FROM orgs", [], |r| r.get::<_, String>(0))?])?;
            Ok(())
        };
        assert_eq!(refused(backup_with(&store2.conn(), store2.path(), root2.path(), &org2, NOW, fatten)).0, "backup-unverified");
        let (_d3, store3) = open();
        let root3 = tempfile::tempdir().unwrap();
        let org3 = store3.org_id().to_string();
        let broken = |_: &Connection, _: &std::path::Path| -> rusqlite::Result<()> { Err(rusqlite::Error::InvalidQuery) };
        assert_eq!(refused(backup_with(&store3.conn(), store3.path(), root3.path(), &org3, NOW, broken)).0, "backup-failed");
        assert_eq!(steps(&store3.conn()), 0);
    }

    /// The captain's rule, in the source: the app has no code path that deletes, renames or truncates anything. Fails if either file
    /// of the cut-over's code (this one and the file side of the backup, everything above their tests) calls any function that does,
    /// so no path can reach the backup root.
    #[test]
    fn the_cutovers_code_has_nothing_that_deletes_renames_or_truncates_a_file() {
        let words = ["remove_file", "remove_dir", "fs::remove", "unlink", "fs::rename", "::rename(", "truncate", "set_len", "OpenOptions::truncate", ".truncate(", "File::create(", "fs::write("];
        for (name, source) in [("engine_cutover.rs", include_str!("engine_cutover.rs")), ("cutover_backup.rs", include_str!("../cutover_backup.rs"))] {
            assert!(source.len() > 2_000, "{name} was read");
            let code = source.split("#[cfg(test)]").next().unwrap();
            for w in words {
                assert!(!code.lines().filter(|l| !l.trim_start().starts_with("//")).any(|l| l.contains(w)), "{name}'s code contains {w}");
            }
        }
        // The control: the scan does see such a call.
        let planted = "fn x() { std::fs::remove_file(p); }";
        assert!(words.iter().any(|w| planted.contains(w)));
    }

    /// A store ready to start the trial in every way but the ones a test removes: an address saved, the old era's rows, an engine task
    /// that went the whole way (not yet recorded), and a verified backup in a scratch root. The engine in use is the first mate.
    struct Ready {
        _data: tempfile::TempDir,
        root: tempfile::TempDir,
        store: Store,
    }

    fn ready() -> Ready {
        let (data, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        {
            let conn = store.conn();
            crate::place::save_engine(&conn, &org, "engine@203.0.113.25", "lab").unwrap();
            seed_old_era(&conn, &org);
            seed_first_task(&conn, &org, TASK);
            assert_eq!(backup_store(&conn, store.path(), root.path(), &org, NOW + 1).unwrap(), CutoverResult::done());
        }
        Ready { _data: data, root, store }
    }

    /// `ready()` taken through the trial: Hermes in use, the first task and the restart check recorded (the marker changed), and a fresh
    /// reading that says up at `NOW + 40_000`.
    fn on_trial_with_rule_14_met() -> Ready {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 10_000).unwrap(), CutoverResult::done());
        engine_read(&conn, &org, NOW + 20_000, "e100");
        assert_eq!(record_first_task(&conn, &org, TASK, NOW + 20_001).unwrap(), CutoverResult::done());
        engine_read(&conn, &org, NOW + 40_000, "e200");
        assert_eq!(record_reboot_check(&conn, &org, NOW + 40_001).unwrap(), CutoverResult::done());
        drop(conn);
        r
    }

    fn state_of(conn: &Connection) -> (BTreeMap<String, i64>, String) {
        (all_counts(conn).unwrap(), conn.query_row("SELECT COALESCE((SELECT engine FROM engine_state), 'none')", [], |r| r.get(0)).unwrap())
    }

    fn backup_file(r: &Ready) -> std::path::PathBuf {
        r.root.path().join(format!("{}-engine-cutover", day_of(NOW + 1))).join("kinas.sqlite")
    }

    /// Fails if the trial can start with any one of its conditions missing, if the refusals come in another order than no address, no
    /// backup, a shrunk backup, if a refusal gives no plain sentence, or if a refusal writes anything. It asks for no first task, no
    /// restart check and no fresh reading: none can exist before the engine's pages are in use.
    #[test]
    fn the_trial_refuses_each_condition_in_its_order_and_writes_nothing() {
        let case = |reason: &str, spoil: &dyn Fn(&Ready)| {
            let r = ready();
            spoil(&r);
            let mut conn = r.store.conn();
            let before = state_of(&conn);
            let (got, why) = refused(switch(&mut conn, r.store.org_id(), Engine::Hermes, NOW + 30_000));
            assert_eq!(got, reason, "{why}");
            assert!(!why.is_empty() && why.ends_with('.') && !why.contains("engine_"), "{reason}: one plain sentence, got {why:?}");
            assert_eq!(state_of(&conn), before, "{reason}: nothing was written");
        };
        case("no-address", &|r| exec(&r.store.conn(), "DELETE FROM settings WHERE key = 'engine_target'"));
        case("no-address", &|r| exec(&r.store.conn(), "DELETE FROM settings WHERE key = 'engine_label'"));
        case("no-backup", &|r| exec(&r.store.conn(), "DELETE FROM engine_cutover_steps WHERE kind = 'backup'"));
        case("no-backup", &|r| std::fs::remove_file(backup_file(r)).unwrap());
        case("no-backup", &|r| std::fs::write(backup_file(r), b"not a store at all").unwrap());
        case("no-backup", &|r| {
            let f = backup_file(r);
            std::fs::remove_file(&f).unwrap();
            Connection::open(&f).unwrap().execute_batch("CREATE TABLE notes (x); INSERT INTO notes VALUES (1)").unwrap();
        });
        case("no-backup", &|r| exec(&r.store.conn(), "UPDATE engine_cutover_steps SET ref = '/no/such/place/kinas.sqlite' WHERE kind = 'backup'"));
        case("no-backup", &|r| exec(&r.store.conn(), "UPDATE engine_cutover_steps SET ref = NULL WHERE kind = 'backup'"));
        case("backup-shrunk", &|r| exec(&r.store.conn(), "DELETE FROM crew_decisions"));
        // The order: with everything missing the first one named is the address; each one given moves the refusal on.
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        assert_eq!(refused(switch(&mut conn, &org, Engine::Hermes, NOW)).0, "no-address");
        crate::place::save_engine(&conn, &org, "engine@203.0.113.25", "lab").unwrap();
        assert_eq!(refused(switch(&mut conn, &org, Engine::Hermes, NOW)).0, "no-backup");
    }

    /// Fails if the trial asks for a thing only the cut-over may ask for: a reading, a first task or a restart check; or if rows the old
    /// crew added since the backup, or a cache that shrank, are refused.
    #[test]
    fn the_trial_asks_for_no_reading_no_first_task_and_no_restart_check_and_takes_added_rows() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        assert!(conn.query_row("SELECT count(*) FROM engine_state", [], |r| r.get::<_, i64>(0)).unwrap() == 0, "no reading was ever taken");
        exec(&conn, &format!("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{org}', 'old-more', 'ship', 'g', 1, 1)"));
        exec(&conn, &format!("INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES ('{org}', 'old-9c2e', 's', 'w1:p1', 1, 3)"));
        exec(&conn, "DELETE FROM crew_workers");
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 30_000).unwrap(), CutoverResult::done());
        assert_eq!(step_kinds(&conn), ["backup", "trial-started"]);
    }

    /// Fails if the trial sets the engine and the backup reference but also the cut-over time, if starting it twice is not `already`,
    /// if the way back is not always allowed with nothing asked (no backup, no address, no reading) and keeps the cut-over time and the
    /// reference, or if a later trial after a cut-over resumes as cut over with only the backup's checks.
    #[test]
    fn the_trial_the_way_back_and_a_trial_resumed_after_a_cut_over() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        let counts_before = old_counts(&conn).unwrap();
        let engine_rows_before = conn.query_row("SELECT count(*) FROM engine_tasks", [], |r| r.get::<_, i64>(0)).unwrap();
        let at = NOW + 30_000;
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, at).unwrap(), CutoverResult::done());
        let backup_ref = latest_step(&conn, &org, "backup").unwrap().unwrap().reference.unwrap();
        assert_eq!(engine_row(&conn, &org), ("hermes".into(), None, Some(backup_ref.clone())));
        assert_eq!(old_counts(&conn).unwrap(), counts_before, "every old table, as it was");
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, at + 1).unwrap(), CutoverResult::already());
        // Back, with nothing in order: nothing is asked.
        exec(&conn, "DELETE FROM settings WHERE key = 'engine_target'");
        std::fs::remove_file(backup_file(&r)).unwrap();
        let counts_before_back = old_counts(&conn).unwrap();
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, at + 2).unwrap(), CutoverResult::done());
        assert_eq!(engine_row(&conn, &org), ("firstmate".into(), None, Some(backup_ref.clone())));
        assert_eq!(old_counts(&conn).unwrap(), counts_before_back);
        assert_eq!(conn.query_row("SELECT count(*) FROM engine_tasks", [], |r| r.get::<_, i64>(0)).unwrap(), engine_rows_before, "the engine's rows stay");
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, at + 3).unwrap(), CutoverResult::already());
        assert_eq!(step_kinds(&conn), ["backup", "trial-started", "switched-back"]);
        // A cut-over once made is kept across a way back, and a later trial resumes as cut over (only the trial's checks, the backup's among them).
        let done = on_trial_with_rule_14_met();
        let org = done.store.org_id().to_string();
        let mut conn = done.store.conn();
        assert_eq!(finish_cutover(&mut conn, &org, NOW + 40_002).unwrap(), CutoverResult::done());
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, NOW + 50_000).unwrap(), CutoverResult::done());
        assert_eq!(engine_row(&conn, &org).1, Some(NOW + 40_002), "the cut-over time is kept");
        assert_eq!(status(&conn, &org, NOW + 50_001).unwrap().stage, "firstmate");
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 60_000).unwrap(), CutoverResult::done());
        assert_eq!(status(&conn, &org, NOW + 60_001).unwrap().stage, "cut-over", "resumed as cut over, with no new first task or restart check");
        assert_eq!(finish_cutover(&mut conn, &org, NOW + 60_002).unwrap(), CutoverResult::already());
    }

    /// Fails if the cut-over can be recorded with any one of its conditions missing, if the refusals come in another order than not on
    /// trial, no first task, no restart check, engine unreachable, if a refusal writes anything, or if recording it sets the time once
    /// with the count proof in its step and then answers `already`.
    #[test]
    fn the_cut_over_refuses_each_condition_in_its_order_and_writes_nothing() {
        let case = |reason: &str, spoil: &dyn Fn(&Ready), at: i64| {
            let r = on_trial_with_rule_14_met();
            spoil(&r);
            let mut conn = r.store.conn();
            let before = state_of(&conn);
            let (got, why) = refused(finish_cutover(&mut conn, r.store.org_id(), at));
            assert_eq!(got, reason, "{why}");
            assert!(!why.is_empty() && why.ends_with('.') && !why.contains("engine_"), "{reason}: one plain sentence, got {why:?}");
            assert_eq!(state_of(&conn), before, "{reason}: nothing was written");
        };
        let at = NOW + 40_100;
        case("not-on-trial", &|r| exec(&r.store.conn(), "UPDATE engine_state SET engine = 'firstmate'"), at);
        case("no-first-task", &|r| exec(&r.store.conn(), "DELETE FROM engine_cutover_steps WHERE kind = 'first-real-task'"), at);
        case("no-reboot-check", &|r| exec(&r.store.conn(), "DELETE FROM engine_cutover_steps WHERE kind = 'reboot-check'"), at);
        case("engine-unreachable", &|_| {}, NOW + 40_000 + FRESH_MS + 1);
        case("engine-unreachable", &|r| exec(&r.store.conn(), "UPDATE reader_status SET state = 'error'"), at);
        case("engine-unreachable", &|r| exec(&r.store.conn(), "UPDATE engine_state SET status = 'down'"), at);
        // The order, with everything missing at once.
        let r = on_trial_with_rule_14_met();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        exec(&conn, "UPDATE engine_state SET engine = 'firstmate'; DELETE FROM engine_cutover_steps WHERE kind IN ('first-real-task','reboot-check'); UPDATE reader_status SET state = 'error'");
        assert_eq!(refused(finish_cutover(&mut conn, &org, at)).0, "not-on-trial");
        exec(&conn, "UPDATE engine_state SET engine = 'hermes'");
        assert_eq!(refused(finish_cutover(&mut conn, &org, at)).0, "no-first-task");
        exec(&conn, &format!("INSERT INTO engine_cutover_steps (org_id, at, kind) VALUES ('{org}', 1, 'first-real-task')"));
        assert_eq!(refused(finish_cutover(&mut conn, &org, at)).0, "no-reboot-check");
        exec(&conn, &format!("INSERT INTO engine_cutover_steps (org_id, at, kind) VALUES ('{org}', 1, 'reboot-check')"));
        assert_eq!(refused(finish_cutover(&mut conn, &org, at)).0, "engine-unreachable");
        // And when it is all in order.
        let r = on_trial_with_rule_14_met();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        let counts = old_counts(&conn).unwrap();
        assert_eq!(finish_cutover(&mut conn, &org, at).unwrap(), CutoverResult::done());
        assert_eq!(engine_row(&conn, &org).1, Some(at));
        assert_eq!(old_counts(&conn).unwrap(), counts);
        let detail: Preflight = serde_json::from_str(latest_step(&conn, &org, "cut-over").unwrap().unwrap().detail.as_deref().unwrap()).unwrap();
        assert_eq!(detail.before, detail.after);
        assert_eq!(detail.before.len(), counts.len());
        assert_eq!(finish_cutover(&mut conn, &org, at + 5).unwrap(), CutoverResult::already());
        assert_eq!(engine_row(&conn, &org).1, Some(at), "the time is the first one's");
        assert_eq!(step_kinds(&conn).iter().filter(|k| *k == "cut-over").count(), 1);
    }

    /// The first task and the restart check are the trial's: with the first mate in use they refuse, in the same sentence, before
    /// anything else, and write nothing. Fails if either records without the Hermes engine in use.
    #[test]
    fn the_first_task_and_the_restart_check_need_the_trial() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let conn = r.store.conn();
        assert_eq!(refused(record_first_task(&conn, &org, TASK, NOW)).0, "not-on-trial");
        assert_eq!(refused(record_reboot_check(&conn, &org, NOW)).0, "not-on-trial");
        engine_read(&conn, &org, NOW, "e100");
        exec(&conn, "UPDATE engine_state SET engine = 'firstmate'");
        assert_eq!(refused(record_first_task(&conn, &org, TASK, NOW)).0, "not-on-trial");
        assert_eq!(step_kinds(&conn), ["backup"]);
    }

    /// Fails if the refusal for a moved count names no table or says nothing a person can read.
    #[test]
    fn a_moved_count_is_refused_in_a_plain_sentence_naming_the_table() {
        let r = moved_refusal("crew_decisions", Some(3), Some(2));
        assert_eq!(r.reason, "counts-moved");
        assert!(r.why.contains("crew_decisions") && r.why.contains("nothing was changed") && r.why.ends_with('.'), "{}", r.why);
        assert!(moved_refusal("sneaky", None, Some(1)).why.contains("sneaky"));
    }

    /// The grow-only list is a decision with evidence, and the guard behind it: no `DELETE`, `DROP` or `TRUNCATE` of a listed table
    /// anywhere in the crate or the migrations. Fails if one appears (the control plants one and the scan must see it), if the list
    /// holds a table the code does delete from, or if a dynamic delete (a table named at run time) appears, which could reach any.
    #[test]
    fn nothing_in_the_crate_or_the_migrations_deletes_from_a_grow_only_table() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut files = Vec::new();
        for dir in [src.join("src"), src.join("../../migrations")] {
            collect_files(&dir, &mut files);
        }
        assert!(files.len() > 60, "the scan found the crate: {}", files.len());
        let mut found = Vec::new();
        for f in &files {
            let text = std::fs::read_to_string(f).unwrap();
            // This module's own tests delete on purpose, to prove the guards bite; its code does not.
            let text = if f.ends_with("engine_cutover.rs") { text.split("#[cfg(test)]").next().unwrap().to_string() } else { text };
            found.extend(forbidden_deletes(&text).into_iter().map(|w| format!("{}: {w}", f.display())));
        }
        assert!(found.is_empty(), "{found:?}");
        // The control, each way a table can be lost.
        for planted in [
            format!("conn.execute(\"DELETE {} crew_tasks WHERE x\", [])", "FROM"),
            format!("\"delete   {} \\\"factory_events\\\"\"", "from"),
            format!("DROP {} focus_spans;", "TABLE"),
            "DROP TABLE IF EXISTS crew_answers;".to_string(),
            "TRUNCATE TABLE crew_ledger".to_string(),
            format!("format!(\"DELETE {} {{t}}\")", "FROM"),
            format!("DELETE {} \"{{table}}\"", "FROM"),
        ] {
            assert!(!forbidden_deletes(&planted).is_empty(), "the scan missed {planted}");
        }
        // And the scan does not cry wolf on what the code legitimately deletes.
        for fine in [format!("DELETE {} crew_workers WHERE org_id = 1", "FROM"), format!("DELETE {} settings WHERE key = 'accent'", "FROM"), format!("DROP {} reader_status;", "TABLE")] {
            assert!(forbidden_deletes(&fine).is_empty(), "{fine}");
        }
        // The list names only tables the schema has, once each.
        let (_d, store) = open();
        let tables = all_counts(&store.conn()).unwrap();
        let mut seen = std::collections::BTreeSet::new();
        for (t, evidence) in GROW_ONLY {
            assert!(tables.contains_key(*t) && seen.insert(*t) && !evidence.is_empty(), "{t}");
        }
    }

    fn collect_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                collect_files(&p, out);
            } else if matches!(p.extension().and_then(|x| x.to_str()), Some("rs") | Some("sql")) {
                out.push(p);
            }
        }
    }

    /// What in a source text would delete from, drop or truncate a grow-only table (or any table, named at run time). Quotes and
    /// escapes are looked through, case and spacing do not matter.
    fn forbidden_deletes(text: &str) -> Vec<String> {
        let flat: String = text.to_lowercase().chars().map(|c| if matches!(c, '"' | '\\' | '`' | '[' | ']' | '\'') { ' ' } else { c }).collect();
        let flat = flat.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut found = Vec::new();
        for verb in ["delete from ", "drop table if exists ", "drop table ", "truncate table ", "truncate "] {
            for (at, _) in flat.match_indices(verb) {
                let name: String = flat[at + verb.len()..].chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '{' | '}')).collect();
                if name.starts_with('{') {
                    found.push(format!("{verb}{name}: a table named at run time"));
                } else if GROW_ONLY.iter().any(|(t, _)| *t == name) {
                    found.push(format!("{verb}{name}"));
                }
            }
        }
        found
    }

    /// Fails if the page's view is not what the Settings card reads: every step, the old crew's open tasks by name, the archive's
    /// counts (weeks as the Factory counts them, Monday to Monday in Lisbon), what the switch would say now without doing it, and
    /// the right words for the restart check.
    #[test]
    fn the_status_view_says_where_things_stand_without_changing_anything() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        let day = 86_400_000;
        // The old era: two open tasks (one named, one not), one done, one gone; two decisions; events in three different weeks.
        exec(&conn, &format!(
            "INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{org}', 'old-b', 'Second open', 'ship', 'g', 2, 2);
             INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{org}', 'old-a', 'First open', 'ship', 'g', 1, 1);
             INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{org}', 'old-untitled', 'ship', 'g', 3, 3);
             INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at, done_at) VALUES ('{org}', 'old-done', 'Finished', 'ship', 'g', 4, 4, 5);
             INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at, gone_at) VALUES ('{org}', 'old-gone', 'Vanished', 'ship', 'g', 5, 5, 6);
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{org}', 'old-a', 'k1', 'needs-decision', 'q', 2);
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{org}', 'old-a', 'k2', 'needs-decision', 'q', 3);
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'old-a', 'p', 'dispatched', {w1});
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'old-a', 'p', 'merged', {w1b});
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'old-b', 'p', 'dispatched', {w2});
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'old-b', 'p', 'dispatched', {w3});
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'old-b', 'p', 'merged', {w3b});",
            // Monday noon and Wednesday noon of one week, Monday noon of the next, and two days in a third (Lisbon weeks run Monday to Monday).
            w1 = MON_1, w1b = MON_1 + 2 * day, w2 = MON_2, w3 = NOW - 3 * day, w3b = NOW - 3 * day + 3_600_000,
        ));
        let before = all_counts(&conn).unwrap();
        let v = status(&conn, &org, NOW).unwrap();
        assert_eq!(all_counts(&conn).unwrap(), before, "a reading of the status changes nothing");
        assert_eq!((v.engine, v.stage), ("firstmate", "firstmate"));
        assert!(v.steps.backup.is_none() && v.steps.trial.is_none() && v.steps.first_task.is_none() && v.steps.reboot_check.is_none() && v.steps.cut_over.is_none());
        assert_eq!((v.backup_ref, v.cut_over_at, v.preflight), (None, None, None));
        assert_eq!(v.old_open, OldOpen { count: 3, names: vec!["First open".into(), "Second open".into(), "old-untitled".into()] }, "oldest first; an untitled task is named by its id");
        assert_eq!(v.archive, Archive { tasks: 5, decisions: 2, factory_weeks: 3 }, "five events on five days of three weeks");
        assert_eq!((v.can_switch.ok, v.can_switch.reason.as_deref()), (false, Some("no-address")));
        assert_eq!((v.can_finish.ok, v.can_finish.reason.as_deref()), (false, Some("not-on-trial")));
        assert!(v.can_switch.why.is_some() && v.can_finish.why.is_some() && !v.can_switch_back && v.backup_drift.is_empty() && v.candidates.is_empty());
    }

    /// Fails if a qualifying task is not offered as a candidate, a non-qualifying one is, or the offer outlives the record.
    #[test]
    fn the_status_view_offers_the_tasks_that_qualify_until_one_is_recorded() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        engine_read(&conn, &org, NOW, "e100");
        seed_first_task(&conn, &org, TASK);
        seed_first_task(&conn, &org, "t_00000043");
        exec(&conn, "UPDATE engine_runs SET model_kind = 'cloud' WHERE task_id = 't_00000043'");
        let v = status(&conn, &org, NOW).unwrap();
        assert_eq!(v.candidates, vec![Candidate { task_id: TASK.into(), title: "Fix the typo".into(), pr_url: "https://github.com/example-owner/scratch-repo/pull/7".into() }]);
        assert_eq!(v.restart_check_note, "", "the engine's restart marker is there to prove a restart: no caveat");
        record_first_task(&conn, &org, TASK, NOW).unwrap();
        let v = status(&conn, &org, NOW).unwrap();
        assert!(v.candidates.is_empty());
        assert_eq!(v.steps.first_task.as_ref().map(|s| s.reference.as_deref()), Some(Some(TASK)));
    }

    /// Fails if the card is not told, when nothing in the reading can prove a restart, that the check is the captain's word, or is told
    /// so when something can.
    #[test]
    fn the_restart_check_note_says_so_only_when_nothing_can_prove_a_restart() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        assert_eq!(status(&conn, &org, NOW).unwrap().restart_check_note, RESTART_BY_WORD, "no reading yet, so no marker");
        engine_read(&conn, &org, NOW, "e100");
        assert_eq!(status(&conn, &org, NOW).unwrap().restart_check_note, "");
        seed_first_task(&conn, &org, TASK);
        exec(&conn, "UPDATE engine_state SET events_epoch = NULL");
        record_first_task(&conn, &org, TASK, NOW).unwrap();
        exec(&conn, "UPDATE engine_state SET events_epoch = 'e100'");
        assert_eq!(status(&conn, &org, NOW).unwrap().restart_check_note, RESTART_BY_WORD, "the first task recorded none: the check can only be the captain's word");
    }

    /// Fails if the view does not follow the whole way: the trial allowed when the address and the backup are, the stage naming where it is
    /// (first mate, trial, cut-over), the cut-over allowed only when rule 14 is met, the pre-flight of the latest step, the archive
    /// and the backup's reference, the way back offered, and rows added to old tables since the backup shown as drift.
    #[test]
    fn the_status_view_follows_the_trial_and_the_cut_over_and_shows_what_moved_since_the_backup() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        let at = NOW + 30_000;
        let v = status(&conn, &org, at).unwrap();
        assert!(v.can_switch.ok && v.can_switch.reason.is_none() && v.can_switch.why.is_none());
        assert_eq!((v.stage, v.can_finish.reason.as_deref()), ("firstmate", Some("not-on-trial")));
        assert!(v.steps.backup.is_some() && v.steps.first_task.is_none() && v.preflight.is_none() && !v.can_switch_back && v.candidates.is_empty(), "no candidate offered before the engine is in use");
        // The old crew keeps writing before the trial: shown, not refused.
        exec(&conn, &format!("INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('{org}', 'old-more', 'ship', 'g', 1, 1)"));
        let v = status(&conn, &org, at).unwrap();
        assert_eq!(v.backup_drift, vec![Drift { table: "crew_tasks".into(), backup_rows: 1, live_rows: 2 }], "only old tables, only those that differ");
        assert!(v.can_switch.ok);
        // The trial.
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, at).unwrap(), CutoverResult::done());
        let v = status(&conn, &org, at).unwrap();
        assert_eq!((v.engine, v.stage), ("hermes", "trial"));
        assert_eq!((v.can_switch.ok, v.can_switch.reason.as_deref()), (false, Some("already")));
        assert!(v.can_switch_back && v.cut_over_at.is_none() && v.steps.trial.as_ref().map(|s| s.at) == Some(at) && v.steps.cut_over.is_none());
        assert_eq!(v.backup_ref, v.steps.backup.as_ref().and_then(|s| s.reference.clone()));
        assert_eq!(v.candidates.iter().map(|c| c.task_id.as_str()).collect::<Vec<_>>(), [TASK], "the merged task qualifies and is offered once the engine is in use");
        let p = v.preflight.clone().expect("the pre-flight is shown");
        assert_eq!(p.before, p.after);
        assert!(p.after.contains(&TableRows { table: "crew_tasks".into(), rows: 2 }));
        assert_eq!(v.archive, Archive { tasks: 2, decisions: 1, factory_weeks: 1 });
        // Rule 14 is not met: the cut-over says what is missing, in order.
        assert_eq!(v.can_finish.reason.as_deref(), Some("no-first-task"));
        engine_read(&conn, &org, at + 1_000, "e100");
        record_first_task(&conn, &org, TASK, at + 1_002).unwrap();
        assert_eq!(status(&conn, &org, at + 1_003).unwrap().can_finish.reason.as_deref(), Some("no-reboot-check"));
        engine_read(&conn, &org, at + 2_000, "e200");
        record_reboot_check(&conn, &org, at + 2_001).unwrap();
        let v = status(&conn, &org, at + 2_002).unwrap();
        assert!(v.can_finish.ok && v.can_finish.reason.is_none() && v.can_finish.why.is_none());
        assert!(v.steps.first_task.is_some() && v.steps.reboot_check.is_some() && v.candidates.is_empty());
        // Cut over.
        assert_eq!(finish_cutover(&mut conn, &org, at + 2_003).unwrap(), CutoverResult::done());
        let v = status(&conn, &org, at + 2_004).unwrap();
        assert_eq!((v.stage, v.cut_over_at), ("cut-over", Some(at + 2_003)));
        assert_eq!((v.can_finish.ok, v.can_finish.reason.as_deref()), (false, Some("already")));
        assert_eq!(v.steps.cut_over.as_ref().map(|s| s.at), Some(at + 2_003));
        assert!(v.preflight.is_some());
        // After switching back the pre-flight is the way back's, and the stage is the first mate's again.
        switch(&mut conn, &org, Engine::Firstmate, at + 3_000).unwrap();
        let v = status(&conn, &org, at + 3_001).unwrap();
        assert_eq!((v.engine, v.stage, v.cut_over_at), ("firstmate", "firstmate", Some(at + 2_003)));
        assert!(v.preflight.is_some());
        let proven: i64 = conn.query_row("SELECT count(*) FROM engine_cutover_steps WHERE kind IN ('trial-started','cut-over','switched-back')", [], |r| r.get(0)).unwrap();
        assert_eq!(proven, 3);
    }

    /// The names the page reads are the contract with the UI: fails if a field is renamed, dropped or made to vanish when empty
    /// (a step is `null`, a refusal's words are left out when there is none).
    #[test]
    fn the_view_serialises_with_the_names_the_page_reads() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let v = serde_json::to_value(status(&store.conn(), &org, NOW).unwrap()).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["archive", "backup_drift", "backup_ref", "can_finish", "can_switch", "can_switch_back", "candidates", "cut_over_at", "engine", "engine_address", "old_open", "preflight", "restart_check_note", "stage", "steps"]);
        assert_eq!(v["stage"], "firstmate");
        assert_eq!(v["steps"], serde_json::json!({"backup": null, "trial": null, "first_task": null, "reboot_check": null, "cut_over": null}));
        assert!(v["can_finish"]["reason"].is_string() && v["can_finish"]["why"].is_string());
        assert_eq!(v["old_open"], serde_json::json!({"count": 0, "names": []}));
        assert_eq!(v["archive"], serde_json::json!({"tasks": 0, "decisions": 0, "factory_weeks": 0}));
        assert_eq!(v["can_switch"]["ok"], false);
        assert!(v["can_switch"]["reason"].is_string() && v["can_switch"]["why"].is_string());
        let r = serde_json::to_value(CutoverResult::done()).unwrap();
        assert_eq!(r, serde_json::json!({"outcome": "done"}));
        let r = serde_json::to_value(CutoverResult::refused(refusal("no-backup", "x."))).unwrap();
        assert_eq!(r, serde_json::json!({"outcome": "refused", "reason": "no-backup", "why": "x."}));
        let step = serde_json::to_value(StepView { at: 1, reference: Some("r".into()), detail: None }).unwrap();
        assert_eq!(step, serde_json::json!({"at": 1, "ref": "r", "detail": null}));
        let ok = serde_json::to_value(CanSwitch { ok: true, reason: None, why: None }).unwrap();
        assert_eq!(ok, serde_json::json!({"ok": true}));
    }

    /// Every old-era row, value by value, of the tables the Firstmate era wrote and the focus spans: what "untouched" means.
    fn old_rows(conn: &Connection) -> Vec<(String, Vec<Vec<rusqlite::types::Value>>)> {
        let mut out = Vec::new();
        for table in ["crew_tasks", "crew_workers", "crew_events", "crew_decisions", "crew_ledger", "crew_answers", "factory_events", "focus_spans", "settings", "reader_status"] {
            let mut stmt = conn.prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid")).unwrap();
            let width = stmt.column_count();
            let rows = stmt.query_map([], |r| (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>()).unwrap().map(Result::unwrap).collect();
            out.push((table.to_string(), rows));
        }
        out
    }

    /// Both eras in one store: what the Firstmate era left (every row marked OLDMARK or `old-`), and a finished engine task with an
    /// open engine question.
    fn two_eras(store: &Store) {
        let org = store.org_id();
        let conn = store.conn();
        exec(&conn, &format!(
            "INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at) VALUES ('{org}', 't_00000050', 'scratch-repo', 'Engine work in flight', 'pi-local', {NOW}, {NOW});
             INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, tests_state, security_state, advisory, corrections, tokens_source, observed_at)
               VALUES ('{org}', 't_00000050', 'working', 'pi-local', 'local', 'not-run', 'not-run', 'none', 0, 'unknown', {NOW});
             INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{org}', 't_00000050', 'q-1', 'question', 'Engine question', 9);
             UPDATE crew_tasks SET title = 'OLDMARK task', repo = 'example-owner/oldrepo', state = 'working', held_pr_url = 'https://github.com/example-owner/oldrepo/pull/3', pending_decision = 1 WHERE id = 'old-9c2e';
             INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at, done_at) VALUES ('{org}', 'old-done', 'OLDMARK finished', 'ship', 'g', {NOW}, {NOW}, {NOW});
             INSERT INTO crew_workers (org_id, task_id, session, pane_id, workspace_id, alive, observed_at) VALUES ('{org}', 'old-9c2e', 'oldsession', 'w1:p1', 'w1', 1, {fresh});
             INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('{org}', 'old-9c2e', {NOW}, 'word', 'OLDMARK event');
             INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('{org}', 'old-9c2e', 'dispatched', {NOW}, '');
             UPDATE crew_decisions SET verb = 'captain-hold', summary = 'OLDMARK question', opened_at = {NOW};
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{org}', 'old-9c2e', 'k-2', 'blocked', 'OLDMARK second', {NOW});
             UPDATE crew_answers SET reply = 'OLDMARK reply', delivered_at = {NOW};
             UPDATE factory_events SET project = 'oldproj';",
            fresh = NOW + 29_000,
        ));
    }

    /// Everything the app can show of the crew, each by the function the app calls for it, as text. Returns the reader's name and what it
    /// gave. (The archive line and the old open items are the status view's, read-only, and are the one thing allowed to name the old era.)
    fn everything_the_app_shows(conn: &Connection, org: &str, now: i64, old_ids: &[String], engine_id: &str) -> Vec<(&'static str, String)> {
        use super::super::read;
        let json = |v: &dyn Fn() -> serde_json::Result<serde_json::Value>| v().unwrap().to_string();
        let mut out = Vec::new();
        // The Crew page, the Inbox (its rows and its count), Home's overnight list and the palette, which all read the one snapshot.
        out.push(("the crew snapshot", json(&|| serde_json::to_value(read::snapshot_view(conn, org, now, true, true, None).unwrap()))));
        // The task panel for an old id and for an engine id.
        out.push(("the task panel (old id)", old_ids.iter().map(|id| json(&|| serde_json::to_value(read::task_view(conn, org, id, now).unwrap()))).collect::<Vec<_>>().join("\n")));
        out.push(("the task panel (engine id)", json(&|| serde_json::to_value(read::task_view(conn, org, engine_id, now).unwrap()))));
        // The one waiting count: the sidebar, the Inbox and the menu bar.
        out.push(("the waiting count", read::waiting(conn, org).unwrap().to_string()));
        // Open the PR, focus a pane, an order's attribution, the chrome's pane badge, the reconcile lines, Add to crew's repositories.
        out.push(("open the PR", old_ids.iter().map(|id| format!("{:?}", read::held_pr_url(conn, org, id).unwrap())).collect::<Vec<_>>().join("\n")));
        out.push(("focus a pane", old_ids.iter().map(|id| format!("{:?}", read::fresh_worker(conn, org, id, now).unwrap())).collect::<Vec<_>>().join("\n")));
        out.push(("an order's workers", format!("{:?}", read::worker_panes(conn, org).unwrap().iter().map(|w| format!("{} {}", w.task_id, w.pane_id)).collect::<Vec<_>>())));
        out.push(("the pane badge's words", format!("{:?}", read::worker_words(conn, org).unwrap())));
        out.push(("the reconcile lines", format!("{:?}", read::reconcile_facts(conn, org).unwrap())));
        out.push(("the crew's repositories", format!("{:?}", read::task_repos(conn, org).unwrap())));
        // The pages' clears: what a page says it showed.
        let stamped = super::seen_guarded(conn, org, super::super::seen::Surface::Board, old_ids, now).unwrap();
        out.push(("done work clears", stamped.to_string()));
        // The Factory: the Firstmate era's source as the app serves it, and the engine's.
        out.push(("the factory data command", json(&|| serde_json::to_value(factory_data_for(conn, org, i64::MAX).unwrap().events))));
        out.push(("the engine's factory", json(&|| serde_json::to_value(super::super::engine_factory::read(conn, org, i64::MAX).unwrap()))));
        out
    }

    const OLD_MARKS: [&str; 7] = ["OLDMARK", "old-9c2e", "old-done", "oldrepo", "oldproj", "w1:p1", "oldsession"];

    /// Test 26 (AC-12): with both eras in one store and the engine Hermes, nothing the app shows names an old row, and nothing is
    /// written to the old era by showing it; switched back, the old era is there again, and the engine's rows stay. Every reader is
    /// called by the function the app uses for it. Fails if any reader names an old row while the engine is Hermes, if showing the
    /// pages changes an old table, or if switching back does not bring the old era's pages back.
    #[test]
    fn with_the_engine_hermes_no_reader_shows_an_old_row_and_switching_back_shows_them_again() {
        let r = ready();
        let org = r.store.org_id().to_string();
        two_eras(&r.store);
        let mut conn = r.store.conn();
        let at = NOW + 30_000;
        // The Firstmate era first: every reader sees its rows (so the checks below are not vacuous).
        let old_ids = ["old-9c2e".to_string(), "old-done".to_string()];
        let old_era = everything_the_app_shows(&conn, &org, at, &old_ids, TASK);
        let named = |shown: &[(&str, String)], reader: &str| shown.iter().find(|(n, _)| *n == reader).unwrap().1.clone();
        for reader in ["the crew snapshot", "the task panel (old id)", "open the PR", "focus a pane", "an order's workers", "the pane badge's words", "the crew's repositories", "the factory data command", "done work clears"] {
            assert!(OLD_MARKS.iter().any(|m| named(&old_era, reader).contains(m)) || named(&old_era, reader) == "1", "{reader} shows the old era before the switch: {}", named(&old_era, reader));
        }
        assert_eq!(named(&old_era, "the waiting count"), "2", "the old era's two open questions");
        let rows_before = old_rows(&conn);
        let counts_before = all_counts(&conn).unwrap();
        // Switch.
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, at).unwrap(), CutoverResult::done());
        let shown = everything_the_app_shows(&conn, &org, at, &old_ids, TASK);
        for (reader, text) in &shown {
            for mark in OLD_MARKS {
                assert!(!text.contains(mark), "{reader} shows an old row ({mark}) while the engine is Hermes: {text}");
            }
        }
        // The engine's own pages are there (the checks above are not satisfied by showing nothing).
        assert!(named(&shown, "the crew snapshot").contains("t_00000050") && named(&shown, "the crew snapshot").contains("Engine question"));
        assert!(named(&shown, "the task panel (engine id)").contains(TASK));
        assert_eq!(named(&shown, "the waiting count"), "1", "the engine's one open question, not the old era's");
        assert_eq!(named(&shown, "done work clears"), "0");
        assert!(named(&shown, "the engine's factory").contains(TASK));
        // Showing the pages wrote nothing to the old era, and the switch moved no count.
        assert_eq!(old_rows(&conn), rows_before, "no old row was touched by the switch or by any page");
        let old_only = |c: BTreeMap<String, i64>| -> BTreeMap<String, i64> { c.into_iter().filter(|(t, _)| !t.starts_with("engine_")).collect() };
        assert_eq!(old_only(all_counts(&conn).unwrap()), old_only(counts_before.clone()), "every table that is not the engine's");
        // The old era read for the archive line and the open items is the status view's, and says its counts.
        let v = status(&conn, &org, at).unwrap();
        assert_eq!((v.archive.tasks, v.archive.decisions, v.old_open.count), (2, 2, 1));
        // And back: the old era's pages are the old era's again, and its rows are as they were.
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, at + 1).unwrap(), CutoverResult::done());
        let back = everything_the_app_shows(&conn, &org, at + 2, &old_ids, TASK);
        for reader in ["the crew snapshot", "the task panel (old id)", "open the PR", "focus a pane", "an order's workers", "the crew's repositories", "the factory data command"] {
            assert!(OLD_MARKS.iter().any(|m| named(&back, reader).contains(m)), "{reader} shows the old era again after switching back: {}", named(&back, reader));
        }
        assert!(!named(&back, "the task panel (engine id)").contains(TASK) || named(&back, "the task panel (engine id)") == "null");
        let mut rows_after = old_rows(&conn);
        // The one change the pages themselves make to the old era: the stamp done work clears with, once the old era is shown again.
        rows_after.iter_mut().find(|(t, _)| t == "crew_tasks").unwrap().1.iter_mut().for_each(|row| row.truncate(row.len()));
        assert_eq!(rows_after.iter().find(|(t, _)| t == "crew_decisions"), rows_before.iter().find(|(t, _)| t == "crew_decisions"));
        assert_eq!(rows_after.iter().find(|(t, _)| t == "factory_events"), rows_before.iter().find(|(t, _)| t == "factory_events"));
    }

    /// The backup holds the store's one connection across count, copy and compare because the app is the store's only writer: the CLI
    /// and the cloud sync open it read-only. Fails if a file of the TypeScript side opens a database writable (and so could write
    /// between the count and the copy), or if the one reader stops opening it read-only.
    #[test]
    fn the_app_is_the_stores_only_writer_and_the_cli_opens_it_read_only() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let reader = std::fs::read_to_string(root.join("packages/store/src/sqlite-readonly.ts")).unwrap();
        assert!(reader.contains("?mode=ro") && reader.contains("readonly: true"));
        let mut opened = Vec::new();
        let mut files = Vec::new();
        for dir in ["packages/store/src", "cli/src", "packages/engine-contract/src"] {
            collect_ts(&root.join(dir), &mut files);
        }
        assert!(files.len() > 20, "the scan found the sources: {}", files.len());
        for f in &files {
            let text = std::fs::read_to_string(f).unwrap();
            if text.contains("new Database(") {
                opened.push(f.file_name().unwrap().to_string_lossy().to_string());
            }
        }
        assert_eq!(opened, ["sqlite-readonly.ts"], "the one place the TypeScript side opens the store");
    }

    fn collect_ts(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries {
            let p = e.unwrap().path();
            if p.is_dir() {
                if p.file_name().is_some_and(|n| n != "node_modules") {
                    collect_ts(&p, out);
                }
            } else if p.extension().and_then(|x| x.to_str()) == Some("ts") && !p.to_string_lossy().ends_with(".test.ts") {
                out.push(p);
            }
        }
    }

    // ---- The rehearsal (build spec section 26 D4): the whole cut-over on a scratch copy of a real store. -----------------------------

    /// Why a path may not be rehearsed on: the live store (by canonical path and by inode, so a link to it is refused too), anything inside
    /// `~/Library/Application Support`, and `~/backups`. Reads no file but their metadata.
    fn refuse_unsafe_rehearsal_path(path: &std::path::Path, home: &std::path::Path) -> Result<(), String> {
        use std::os::unix::fs::MetadataExt;
        let canon = std::fs::canonicalize(path).map_err(|e| format!("{} cannot be used: {e}", path.display()))?;
        let support = home.join("Library/Application Support");
        let live = support.join("ai.sintralabs.kinas/kinas.sqlite");
        for (name, folder) in [("~/Library/Application Support", &support), ("~/backups", &home.join("backups"))] {
            let folder = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.clone());
            if canon.starts_with(&folder) {
                return Err(format!("REFUSED: {} is inside {name}. The rehearsal runs only on a scratch copy.", canon.display()));
            }
        }
        if let (Ok(a), Ok(b)) = (std::fs::metadata(&canon), std::fs::metadata(&live)) {
            if (a.dev(), a.ino()) == (b.dev(), b.ino()) {
                return Err(format!("REFUSED: {} is the live store (same file). The rehearsal runs only on a scratch copy.", canon.display()));
            }
        }
        if canon == std::fs::canonicalize(&live).unwrap_or(live) {
            return Err(format!("REFUSED: {} is the live store. The rehearsal runs only on a scratch copy.", canon.display()));
        }
        Ok(())
    }

    /// Fails if the live store, a link to it, a symlink to it, or anything under Application Support or `~/backups` can be rehearsed on;
    /// or if an ordinary scratch file cannot.
    #[test]
    fn the_rehearsal_refuses_the_live_store_application_support_and_backups() {
        let home = tempfile::tempdir().unwrap();
        let support = home.path().join("Library/Application Support/ai.sintralabs.kinas");
        std::fs::create_dir_all(&support).unwrap();
        let live = support.join("kinas.sqlite");
        std::fs::write(&live, b"the live store").unwrap();
        std::fs::create_dir_all(home.path().join("backups/kinas/2026-12-08-x")).unwrap();
        let in_backups = home.path().join("backups/kinas/2026-12-08-x/kinas.sqlite");
        std::fs::write(&in_backups, b"a backup").unwrap();
        std::fs::write(support.join("other.sqlite"), b"other").unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let copy = scratch.path().join("kinas.sqlite");
        std::fs::write(&copy, b"a copy").unwrap();
        let hard = scratch.path().join("hard.sqlite");
        std::fs::hard_link(&live, &hard).unwrap();
        let soft = scratch.path().join("soft.sqlite");
        std::os::unix::fs::symlink(&live, &soft).unwrap();
        let check = |p: &std::path::Path| refuse_unsafe_rehearsal_path(p, home.path());
        for (what, path) in [("the live store", &live), ("a hard link to it (same inode)", &hard), ("a symlink to it", &soft), ("another file in Application Support", &support.join("other.sqlite")), ("a backup", &in_backups)] {
            let e = check(path).expect_err(what);
            assert!(e.starts_with("REFUSED"), "{what}: {e}");
        }
        assert!(check(&home.path().join("Library/Application Support")).is_err(), "the folder itself");
        assert!(check(&scratch.path().join("nothing-here")).unwrap_err().contains("cannot be used"), "a path that does not exist");
        assert_eq!(check(&copy), Ok(()));
        assert_eq!(check(scratch.path()), Ok(()), "a scratch folder (the output's)");
    }

    /// A store as it stood at schema 11, made by the real migrations 0001 to 0011 alone and given the Firstmate era's rows in every table,
    /// in `dir`: the shape of the captain's, without being it.
    fn synthetic_v11_store(dir: &std::path::Path) {
        let mut conn = Connection::open(dir.join(crate::store::DB_FILE)).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)").unwrap();
        for (version, sql) in crate::store::MIGRATIONS.iter().filter(|(v, _)| *v <= 11) {
            let tx = conn.transaction().unwrap();
            tx.execute_batch(sql).unwrap();
            tx.execute("INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)", params![version]).unwrap();
            tx.commit().unwrap();
        }
        let old_only: String = crate::store::tests::SEED_EVERY_TABLE_V13.split(';').filter(|st| !st.contains("engine_") && !st.trim().is_empty()).map(|st| format!("{st};")).collect();
        conn.execute_batch(&old_only).unwrap();
        // More than one row where it matters, and the old era's open work, as a real store holds it.
        conn.execute_batch(
            "INSERT INTO crew_tasks (org_id, id, title, kind, snapshot_generated, first_seen_at, last_seen_at, state) VALUES ('org-1', 'fm-open-1', 'A task still open', 'ship', 'g', 2, 3, 'working');
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('org-1', 'fm-open-1', 'k2', 'blocked', 'A question', 3);
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('org-1', 'fm-open-1', 'p', 'merged', 99);",
        )
        .unwrap();
        let rows: i64 = conn.query_row("SELECT count(*) FROM crew_tasks", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 2);
    }

    /// Every table that is not the engine's, row by row, value by value.
    fn old_tables_dump(conn: &Connection) -> BTreeMap<String, Vec<Vec<rusqlite::types::Value>>> {
        old_counts(conn)
            .unwrap()
            .keys()
            .map(|table| {
                let mut stmt = conn.prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid")).unwrap();
                let width = stmt.column_count();
                let rows = stmt.query_map([], |r| (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>()).unwrap().map(Result::unwrap).collect();
                (table.clone(), rows)
            })
            .collect()
    }

    /// The whole cut-over on a copy of a store, as the captain's rehearsal runs it: opens the copy with the new build (the migrations run
    /// on its data), seeds one fake merged first task in the copy only, takes the backup into a scratch root, records the steps,
    /// switches, compares every table, shows every reader, switches back and compares again. Panics on the first thing that is not as
    /// the design says. Returns the counts it recorded, as the text of `rehearsal-counts.txt`.
    fn rehearse(copy: &std::path::Path, out: &std::path::Path, home: &std::path::Path) -> String {
        for p in [copy, out] {
            if let Err(e) = refuse_unsafe_rehearsal_path(p, home) {
                panic!("{e}");
            }
        }
        assert_eq!(copy.file_name().and_then(|n| n.to_str()), Some("kinas.sqlite"), "the copy is a file called kinas.sqlite");
        // The first look at the copy ignores a journal (it is opened immutable), so a copy with one beside it would be read stale.
        for side in ["kinas.sqlite-wal", "kinas.sqlite-shm"] {
            let f = copy.with_file_name(side);
            assert!(!f.exists() || std::fs::metadata(&f).unwrap().len() == 0, "{} sits beside the copy: make the copy a single file (sqlite3 .backup writes one)", f.display());
        }
        assert!(out.is_dir(), "the output folder exists");
        assert!(!out.join("rehearsal-counts.txt").exists(), "an earlier proof is never overwritten");
        let mut text = String::new();
        let mut note = |line: String| {
            text.push_str(&line);
            text.push('\n');
        };
        // 1. The copy as it is, before the new build touches it: every object's text and every table's count, read without writing.
        let (schema_before, counts_before) = {
            let c = open_backup(copy).unwrap();
            let integrity: String = c.query_row("PRAGMA integrity_check", [], |r| r.get(0)).unwrap();
            assert_eq!(integrity, "ok", "the copy is a sound store to begin with");
            let objects: Vec<(String, String, String, Option<String>)> = c
                .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap()
                .map(Result::unwrap)
                .collect();
            (objects, all_counts(&c).unwrap())
        };
        let version_before: i64 = open_backup(copy).unwrap().query_row("SELECT MAX(version) FROM schema_migrations", [], |r| r.get(0)).unwrap();
        // 2. The new build opens it: migrations 0012 to 0015 run on real data.
        let store = Store::open(copy.parent().unwrap()).unwrap();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        let objects_after: Vec<(String, String, String, Option<String>)> = conn
            .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        for before in &schema_before {
            assert!(objects_after.contains(before), "{} {} is not byte-identical after the migrations", before.0, before.1);
        }
        let added: Vec<&str> = objects_after.iter().filter(|o| !schema_before.contains(o)).map(|o| o.1.as_str()).collect();
        assert!(added.iter().all(|n| n.starts_with("engine_") || *n == "sqlite_sequence" || n.starts_with("sqlite_autoindex_engine_")), "the migrations added something that is not the engine's: {added:?}");
        let migrations_added = crate::store::MIGRATIONS.iter().filter(|(v, _)| *v > version_before).count() as i64;
        let counts_migrated = all_counts(&conn).unwrap();
        note(format!("# Rehearsal of the cut-over on a scratch copy (schema version {version_before} before; the app's {})", crate::store::MIGRATIONS.last().unwrap().0));
        note("## 1. The migrations on the copy's own data: every table that existed, rows before and after".into());
        for (table, rows) in &counts_before {
            let after = counts_migrated.get(table).copied();
            let expected = if table == "schema_migrations" { rows + migrations_added } else { *rows };
            assert_eq!(after, Some(expected), "{table}: {rows} rows before the migrations, {after:?} after");
            note(format!("{table}\t{rows}\t{}", after.unwrap()));
        }
        note(format!("schema text of {} pre-existing tables and indexes: byte-identical. New by the migrations: {}", schema_before.len(), added.join(", ")));
        // 3. The fake merged task, in the copy only, and the backup into a scratch root.
        crate::place::save_engine(&conn, &org, "engine@203.0.113.25", "lab").unwrap();
        seed_first_task(&conn, &org, TASK);
        let root = out.join("scratch-backups");
        assert_eq!(backup_store(&conn, store.path(), &root, &org, NOW + 1).unwrap(), CutoverResult::done());
        // 4. The trial, with every table counted around it.
        let at = NOW + 30_000;
        let dump_before = old_tables_dump(&conn);
        let before = all_counts(&conn).unwrap();
        let old_ids: Vec<String> = {
            let mut ids = std::collections::BTreeSet::new();
            for sql in ["SELECT id FROM crew_tasks", "SELECT task_id FROM crew_decisions", "SELECT task_id FROM crew_events", "SELECT task_id FROM crew_ledger", "SELECT task_id FROM factory_events", "SELECT task_id FROM crew_workers", "SELECT task_id FROM crew_answers"] {
                ids.extend(conn.prepare(sql).unwrap().query_map([], |r| r.get::<_, String>(0)).unwrap().map(Result::unwrap));
            }
            ids.into_iter().collect()
        };
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, at).unwrap(), CutoverResult::done());
        let after_trial = all_counts(&conn).unwrap();
        // 5. Every reader, with none of the old era's rows in it.
        let shown = everything_the_app_shows(&conn, &org, at, &old_ids, TASK);
        for (reader, out_text) in &shown {
            // (An id shorter than four characters could be a stray piece of an engine row's text, not a mark of the old era.)
            for id in old_ids.iter().filter(|id| id.len() >= 4) {
                assert!(!out_text.contains(id.as_str()), "{reader} shows the old task {id} while the engine is Hermes");
            }
        }
        let snapshot = shown.iter().find(|(n, _)| *n == "the crew snapshot").unwrap().1.clone();
        let snapshot: serde_json::Value = serde_json::from_str(&snapshot).unwrap();
        assert!(snapshot["tasks"].as_array().unwrap().iter().all(|t| t["engine"].is_object()), "every task on the board is the engine's");
        assert!(snapshot["decisions"].as_array().unwrap().iter().all(|d| d["task_id"].as_str().unwrap().starts_with("t_")), "every decision is the engine's");
        assert_eq!(shown.iter().find(|(n, _)| *n == "the factory data command").unwrap().1, "[]");
        let v = status(&conn, &org, at).unwrap();
        // 6. Rule 14 in the trial, and the cut-over.
        engine_read(&conn, &org, at + 1_000, "e100");
        assert_eq!(record_first_task(&conn, &org, TASK, at + 1_001).unwrap(), CutoverResult::done());
        engine_read(&conn, &org, at + 2_000, "e200");
        assert_eq!(record_reboot_check(&conn, &org, at + 2_001).unwrap(), CutoverResult::done());
        assert_eq!(finish_cutover(&mut conn, &org, at + 2_002).unwrap(), CutoverResult::done());
        let after_cut_over = all_counts(&conn).unwrap();
        // 7. And back.
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, at + 3_000).unwrap(), CutoverResult::done());
        let after_back = all_counts(&conn).unwrap();
        note("## 2. The trial, the cut-over and the way back: every table's rows before the trial, after it, after the cut-over, after switching back".into());
        for (table, b) in &before {
            let (t, c, k) = (after_trial[table], after_cut_over[table], after_back[table]);
            note(format!("{table}\t{b}\t{t}\t{c}\t{k}"));
            if !table.starts_with("engine_") {
                assert_eq!((*b, *b, *b), (t, c, k), "{table}: its count moved across the steps or back");
            }
        }
        assert_eq!(
            [before["engine_cutover_steps"], after_trial["engine_cutover_steps"], after_cut_over["engine_cutover_steps"], after_back["engine_cutover_steps"]],
            [1, 2, 5, 6],
            "backup; trial; first task, restart check, cut-over; switched back"
        );
        // `reader_status` is each reader's own bookkeeping, which the engine's collector writes (the crew's row) while the engine is in use:
        // its count is proved above, and its rows are the one thing here that may differ.
        let without_readers = |mut d: BTreeMap<String, Vec<Vec<rusqlite::types::Value>>>| {
            d.remove("reader_status");
            d
        };
        assert_eq!(without_readers(old_tables_dump(&conn)), without_readers(dump_before), "every row of every other old table is as it was after the round trip");
        let back = everything_the_app_shows(&conn, &org, at + 3_001, &old_ids, TASK);
        assert!(old_ids.iter().any(|id| back.iter().find(|(n, _)| *n == "the crew snapshot").unwrap().1.contains(id.as_str())), "switched back, the old era's pages show it again");
        note(format!("readers shown with the engine on Hermes, none naming an old row: {}", shown.iter().map(|(n, _)| *n).collect::<Vec<_>>().join("; ")));
        note(format!("archive line: {} tasks, {} decisions, {} factory weeks; old open tasks: {}", v.archive.tasks, v.archive.decisions, v.archive.factory_weeks, v.old_open.count));
        note(format!("the backup: {} (counts equal, listed in backup.counts)", v.steps.backup.unwrap().reference.unwrap()));
        text
    }

    /// The rehearsal, proved on a store of this crate's own making: schema 11, from the real migrations, with the old era in every
    /// table. Fails if the migrations change an old table, if the switch or the way back moves a count, if a reader shows an old row, or
    /// if the old era does not come back.
    #[test]
    fn the_rehearsal_runs_clean_on_a_synthetic_store_at_schema_11() {
        let scratch = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let dir = scratch.path().join("store");
        std::fs::create_dir_all(&dir).unwrap();
        synthetic_v11_store(&dir);
        let out = scratch.path().join("out");
        std::fs::create_dir_all(&out).unwrap();
        let text = rehearse(&dir.join("kinas.sqlite"), &out, home.path());
        assert!(text.contains("byte-identical") && text.contains("crew_tasks\t2\t2") && text.contains("none naming an old row"), "{text}");
        assert!(text.lines().any(|l| l.starts_with("crew_decisions\t2\t2\t2\t2") && l.matches('\t').count() == 4), "{text}");
    }

    /// The rehearsal refuses, with its own sentence, to run on a path that is the live store: a test of the refusal, run through the
    /// same entry as the real one.
    #[test]
    #[should_panic(expected = "REFUSED")]
    fn the_rehearsal_panics_on_the_live_store() {
        let home = tempfile::tempdir().unwrap();
        let support = home.path().join("Library/Application Support/ai.sintralabs.kinas");
        std::fs::create_dir_all(&support).unwrap();
        std::fs::write(support.join("kinas.sqlite"), b"x").unwrap();
        let out = tempfile::tempdir().unwrap();
        rehearse(&support.join("kinas.sqlite"), out.path(), home.path());
    }

    /// THE REHEARSAL on a real store's scratch copy. Run by the captain's side only, never on the live store and never on a path the
    /// refusal above names:
    ///
    ///   KINAS_REHEARSAL_STORE=<a scratch copy, a file called kinas.sqlite> KINAS_REHEARSAL_OUT=<a scratch folder> \
    ///     cargo test --lib crew::engine_cutover::tests::the_rehearsal_on_a_scratch_copy -- --ignored --nocapture
    ///
    /// It opens the copy with this build (the migrations run on its data), and writes `rehearsal-counts.txt` in the output folder.
    #[test]
    #[ignore = "runs only on a scratch copy named by KINAS_REHEARSAL_STORE"]
    fn the_rehearsal_on_a_scratch_copy() {
        let copy = std::env::var_os("KINAS_REHEARSAL_STORE").expect("KINAS_REHEARSAL_STORE names a scratch copy of a store (a file called kinas.sqlite)");
        let out = std::env::var_os("KINAS_REHEARSAL_OUT").expect("KINAS_REHEARSAL_OUT names a scratch folder for rehearsal-counts.txt");
        let home = std::env::var_os("HOME").expect("HOME");
        let text = rehearse(std::path::Path::new(&copy), std::path::Path::new(&out), std::path::Path::new(&home));
        write_new(&std::path::Path::new(&out).join("rehearsal-counts.txt"), &text).unwrap();
        println!("{text}");
    }

    /// Each table on the grow-only list, taken alone: a row gone since the backup is a refusal that names it. Fails if one of the seven is
    /// left off the list or is not compared.
    #[test]
    fn a_row_gone_from_any_grow_only_table_refuses_the_switch_and_names_it() {
        let seeds: [(&str, &str); 7] = [
            ("crew_tasks", "INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at) VALUES ('ORG', 'gone-1', 'ship', 'g', 1, 1)"),
            ("crew_events", "INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('ORG', 'old-9c2e', 1, 'word', 'x')"),
            ("crew_decisions", "INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('ORG', 'old-9c2e', 'k9', 'blocked', 'q', 1)"),
            ("crew_answers", "INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('ORG', 'r9', 'old-9c2e', 'old-9c2e@k@2', 'answer', 'mac', 'delivered')"),
            ("crew_ledger", "INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('ORG', 'old-9c2e', 'dispatched', 1, '')"),
            ("factory_events", "INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('ORG', 'old-9c2e', 'p', 'merged', 7)"),
            ("focus_spans", "INSERT INTO focus_spans (org_id, start, end) VALUES ('ORG', 1, 2)"),
        ];
        assert_eq!(seeds.iter().map(|(t, _)| *t).collect::<Vec<_>>(), GROW_ONLY.iter().map(|(t, _)| *t).collect::<Vec<_>>(), "every listed table is tried");
        for (table, insert) in seeds {
            let (_d, store) = open();
            let root = tempfile::tempdir().unwrap();
            let org = store.org_id().to_string();
            let mut conn = store.conn();
            crate::place::save_engine(&conn, &org, "engine@203.0.113.25", "lab").unwrap();
            seed_old_era(&conn, &org);
            exec(&conn, &insert.replace("ORG", &org));
            backup_store(&conn, store.path(), root.path(), &org, NOW + 1).unwrap();
            assert!(switch(&mut conn, &org, Engine::Hermes, NOW + 30_000).is_ok());
            exec(&conn, "UPDATE engine_state SET engine = 'firstmate'");
            exec(&conn, &format!("DELETE FROM {table}"));
            let (reason, why) = refused(switch(&mut conn, &org, Engine::Hermes, NOW + 30_001));
            assert_eq!(reason, "backup-shrunk", "{table}: {why}");
            assert!(why.contains(table), "{table}: {why}");
        }
    }

    /// A copy whose own pages are damaged is not recorded, even if its rows could be counted. Fails if the copy's own check is not run.
    #[test]
    fn a_copy_that_fails_its_own_integrity_check_is_not_recorded() {
        let (_d, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        let conn = store.conn();
        // A copy whose header claims five free pages it does not have: every table counts as it should, the file is not sound.
        let damage = |conn: &Connection, target: &std::path::Path| -> rusqlite::Result<()> {
            vacuum_into(conn, target)?;
            use std::io::{Seek, Write};
            let mut f = std::fs::OpenOptions::new().write(true).open(target).unwrap();
            f.seek(std::io::SeekFrom::Start(36)).unwrap();
            f.write_all(&5u32.to_be_bytes()).unwrap();
            Ok(())
        };
        let (reason, why) = refused(backup_with(&conn, store.path(), root.path(), &org, NOW, damage));
        assert_eq!(reason, "backup-unverified");
        assert!(why.contains("its own check said"), "it is the integrity check that refused it, not a count: {why}");
        assert_eq!(steps(&conn), 0);
    }

    /// Nothing on the Mac writes a delivered Approve to `engine_answers` yet, so on a real store the approval is known from what the
    /// Mac does hold: the ready-to-merge decision closed, and the lab's word and event that the task merged. Fails if that is not
    /// accepted (the switch could never be reached), if the basis is not named in the step, or if a decision still open, a task with no
    /// merged event, another kind of decision or a key that is not a commit's is taken for an approval.
    #[test]
    fn with_no_recorded_approve_a_closed_ready_decision_and_the_merged_word_are_the_approval() {
        let setup = |spoil: &str| {
            let (_d, store) = open();
            let org = store.org_id().to_string();
            {
                let conn = store.conn();
                engine_read(&conn, &org, NOW, "e100");
                seed_first_task(&conn, &org, TASK);
                exec(&conn, "DELETE FROM engine_answers");
                exec(&conn, &format!("INSERT INTO engine_events (org_id, task_id, project, word, at) VALUES ('{org}', '{TASK}', 'scratch-repo', 'merged', 9)"));
                exec(&conn, spoil);
            }
            (_d, store, org)
        };
        let (_d, store, org) = setup("SELECT 1");
        let conn = store.conn();
        assert_eq!(record_first_task(&conn, &org, TASK, NOW).unwrap(), CutoverResult::done());
        let detail: serde_json::Value = serde_json::from_str(latest_step(&conn, &org, "first-real-task").unwrap().unwrap().detail.as_deref().unwrap()).unwrap();
        assert_eq!((&detail["approval"], &detail["approved_commit"]), (&serde_json::json!("decision-closed-and-merged"), &serde_json::json!(SHA)));
        drop(conn);
        for (what, spoil) in [
            ("a decision still open", "UPDATE engine_decisions SET closed_at = NULL"),
            ("no merged event", "DELETE FROM engine_events"),
            ("not a ready pull request", "UPDATE engine_decisions SET verb = 'question'"),
            ("a key that is not a commit's", "UPDATE engine_decisions SET key = 'ready-57'"),
            ("no decision at all", "DELETE FROM engine_decisions"),
        ] {
            let (_d, store, org) = setup(spoil);
            let conn = store.conn();
            assert_eq!(refused(record_first_task(&conn, &org, TASK, NOW)).0, "no-approval", "{what}");
            assert_eq!(steps(&conn), 0, "{what}");
        }
    }

    /// The commands the page calls are the ones the app's invoke handler names, and the Factory page's source is the guarded twin: the
    /// unguarded `factory_data` is not in the handler, so the webview cannot reach the old log while the engine is Hermes. Read from the
    /// source (nothing here runs the app). Fails if a command of the cut-over is left out of the handler, if the old Factory command is
    /// registered again, or if the page's `getFactory` calls another command than the twin.
    #[test]
    fn the_invoke_handler_names_the_cutovers_commands_and_the_guarded_factory_twin_only() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let lib = std::fs::read_to_string(root.join("src/lib.rs")).unwrap();
        let handler = &lib[lib.find("generate_handler![").expect("the handler")..];
        let handler = &handler[..handler.find("])").unwrap()];
        for name in ["crew_cutover_status", "crew_backup_store", "crew_record_first_task", "crew_record_reboot_check", "crew_set_engine", "crew_finish_cutover", "crew_save_engine_address", "crew_factory_data"] {
            assert!(handler.lines().any(|l| l.trim() == format!("crew::engine_cutover::{name},")), "{name} is not in the invoke handler");
        }
        assert!(!handler.lines().any(|l| l.trim().ends_with("factory::factory_data,")), "the unguarded Factory command is registered");
        let api = std::fs::read_to_string(root.join("../src/api.ts")).unwrap();
        let get_factory = api.lines().find(|l| l.starts_with("export const getFactory")).expect("getFactory");
        assert!(get_factory.contains("\"crew_factory_data\""), "{get_factory}");
        // Every command the page's cut-over calls exists in the handler.
        for command in ["crew_cutover_status", "crew_backup_store", "crew_record_first_task", "crew_record_reboot_check", "crew_set_engine", "crew_finish_cutover"] {
            assert!(api.contains(&format!("\"{command}\"")), "api.ts never calls {command}");
        }
        // The control: the line check would see the old command if it were put back.
        assert!("            crew::factory::factory_data,".trim().ends_with("factory::factory_data,"));
    }

    /// A trial started again after a way back, with no cut-over made, is still a trial: the engine row exists then, and starting the
    /// trial must not set the cut-over time. Fails if a trial on an existing row sets it.
    #[test]
    fn a_second_trial_on_an_existing_row_is_still_a_trial() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 30_000).unwrap(), CutoverResult::done());
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, NOW + 30_001).unwrap(), CutoverResult::done());
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 30_002).unwrap(), CutoverResult::done());
        assert_eq!(engine_row(&conn, &org).1, None);
        let v = status(&conn, &org, NOW + 30_003).unwrap();
        assert_eq!((v.stage, v.cut_over_at), ("trial", None));
        assert_eq!(step_kinds(&conn), ["backup", "trial-started", "switched-back", "trial-started"]);
    }

    fn settings_text(conn: &Connection) -> Vec<(String, String)> {
        conn.prepare("SELECT key, value FROM settings WHERE key IN ('engine_target', 'engine_label') ORDER BY key").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    /// Fails if a valid pair is not saved and read back (in the view too, and nowhere else in the store), if the same pair again is not
    /// `already`, or if a different valid pair does not replace it.
    #[test]
    fn an_engine_address_is_saved_read_back_and_the_same_pair_is_already() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        assert_eq!(status(&conn, &org, NOW).unwrap().engine_address, None);
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.25", "lab").unwrap(), CutoverResult::done());
        assert_eq!(status(&conn, &org, NOW).unwrap().engine_address, Some(EngineAddress { target: "engine@203.0.113.25".into(), label: "lab".into() }));
        assert_eq!(crate::place::engine_place(&conn, &org), Some(("engine@203.0.113.25".into(), "lab".into())));
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.25", "lab").unwrap(), CutoverResult::already());
        // One part different is a change, not `already`.
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.25", "lab-2").unwrap(), CutoverResult::done());
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.26", "lab-2").unwrap(), CutoverResult::done());
        assert_eq!(crate::place::engine_place(&conn, &org), Some(("engine@203.0.113.26".into(), "lab-2".into())));
        let json = serde_json::to_value(status(&conn, &org, NOW).unwrap()).unwrap();
        assert_eq!(json["engine_address"], serde_json::json!({"target": "engine@203.0.113.26", "label": "lab-2"}));
    }

    /// Fails if a target or label the place refuses is saved, if the refusal is not `bad-address` with the place's own sentence for that
    /// part, or if any refusal writes anything (a good target beside a bad label included: the pair goes together or not at all).
    #[test]
    fn a_bad_target_or_label_is_refused_in_the_places_words_and_writes_nothing() {
        let (_d, store) = open();
        let org = store.org_id().to_string();
        let conn = store.conn();
        save_address(&conn, &org, "engine@203.0.113.25", "lab").unwrap();
        let kept = settings_text(&conn);
        let before = all_counts(&conn).unwrap();
        for target in ["", "-oProxyCommand=x", "a b", "a;b", "$(x)", "h:2222", "u@", &"a".repeat(254)] {
            let (reason, why) = refused(save_address(&conn, &org, target, "lab"));
            assert_eq!((reason.as_str(), why), ("bad-address", crate::place::valid_target(target).unwrap_err().to_string()), "{target:?}");
        }
        for label in ["", "LAB", "-a", "a b", "a_b", &"a".repeat(33)] {
            let (reason, why) = refused(save_address(&conn, &org, "engine@203.0.113.99", label));
            assert_eq!((reason.as_str(), why), ("bad-address", crate::place::valid_label(label).unwrap_err().to_string()), "{label:?}");
        }
        assert_eq!(settings_text(&conn), kept, "the saved pair is untouched, even by a good target with a bad label");
        assert_eq!(all_counts(&conn).unwrap(), before);
    }

    /// Fails if the address can change while the Hermes engine is in use (even to a valid pair, or to the same one), or if the refusal
    /// writes anything; and if it can still change after switching back.
    #[test]
    fn the_address_cannot_move_under_a_running_trial() {
        let r = ready();
        let org = r.store.org_id().to_string();
        let mut conn = r.store.conn();
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 30_000).unwrap(), CutoverResult::done());
        let kept = settings_text(&conn);
        for (t, l) in [("engine@203.0.113.99", "other"), ("engine@203.0.113.25", "lab"), ("-bad", "x")] {
            let (reason, why) = refused(save_address(&conn, &org, t, l));
            assert_eq!(reason, "on-trial", "{t}");
            assert_eq!(why, "Switch back to the first mate before changing the engine's address.");
        }
        assert_eq!(settings_text(&conn), kept);
        assert_eq!(switch(&mut conn, &org, Engine::Firstmate, NOW + 30_001).unwrap(), CutoverResult::done());
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.99", "other").unwrap(), CutoverResult::done());
    }

    /// Fails if the trial's `no-address` does not clear once an address is saved: the one path in a release build to the trial.
    #[test]
    fn the_trials_no_address_clears_after_saving_one() {
        let (_d, store) = open();
        let root = tempfile::tempdir().unwrap();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        backup_store(&conn, store.path(), root.path(), &org, NOW + 1).unwrap();
        assert_eq!(refused(switch(&mut conn, &org, Engine::Hermes, NOW + 2)).0, "no-address");
        assert_eq!(status(&conn, &org, NOW + 2).unwrap().can_switch.reason.as_deref(), Some("no-address"));
        assert_eq!(save_address(&conn, &org, "engine@203.0.113.25", "lab").unwrap(), CutoverResult::done());
        assert!(status(&conn, &org, NOW + 3).unwrap().can_switch.ok);
        assert_eq!(switch(&mut conn, &org, Engine::Hermes, NOW + 3).unwrap(), CutoverResult::done());
    }
}
