//! The crew's read side (build spec §11.2), under one guard the caller takes: the Crew page's snapshot. Words are
//! derived here, at read time, from the mirror's columns (§7) — never stored.

use crate::readers::crew::mirror::{local_moved_of, stored_of, touches_of, LocalMoved, STORED_COLUMNS, STORED_LEN};
use crate::readers::crew::touches::Touches;
use crate::readers::crew::word::{finished, word_of, word_without_gone};
use crate::readings::ReaderView;
use crate::redact::{Reader, DEAD_AFTER_MS};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;

const DAY_MS: i64 = 86_400_000;
/// Done tasks stay on the board for 7 days after `done_at`, gone ones for 24 h after `gone_at` (§7). Rows stay forever.
const DONE_SHOWN_MS: i64 = 7 * DAY_MS;
const GONE_SHOWN_MS: i64 = DAY_MS;

#[derive(Debug, Serialize)]
pub struct CrewSnapshot {
    pub now: i64,
    pub generated: Option<String>,
    pub reader: ReaderView,
    /// "uninstalled" | "installed" | "running".
    pub page: &'static str,
    /// "<tool> isn't installed — run kinas crew setup" (from slice 2).
    pub blocked: Option<String>,
    pub tasks: Vec<TaskRow>,
    pub decisions: Vec<DecisionRow>,
    pub reconcile: Vec<String>,
    pub waiting: u32,
    pub overnight_since: i64,
    /// Every GitHub repository already in the crew — a task's, or a clone Firstmate has — for Add to crew's reason.
    pub crew_repos: Vec<String>,
    /// Free lanes (Firstmate, current): the last good lane reading, only while the captain's lane cap opens the gate;
    /// filled by the command, which reads the gate outside the guard.
    pub lanes: Option<LanesView>,
    /// With the agents on a Linux machine an answer is delivered as a note (slice 6.2), not put on the clipboard: the
    /// box's button reads Send. Filled by the command, which reads the place.
    pub answers_by_note: bool,
    /// The Hermes engine's header for the Crew page's own card (ADR 0035): None on the Firstmate path, and then absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<crate::crew::engine_read::EngineHeaderView>,
}

/// The last lane reading as the pages draw it: free and cap, auto, whether Firstmate holds dispatch and why.
#[derive(Debug, Serialize, PartialEq)]
pub struct LanesView {
    pub free: Option<u32>,
    pub cap: Option<u32>,
    pub auto: bool,
    pub held: bool,
    pub reasons: Vec<String>,
    pub at: i64,
}

/// The last good lane reading, from `settings`; None when there is none or it cannot be read.
pub(crate) fn lanes(conn: &Connection, org: &str) -> Option<LanesView> {
    let stored = crate::system::get_setting(conn, org, crate::readers::crew::mirror::CAPACITY_SETTING)?;
    let l: crate::readers::crew::capacity::Lanes = serde_json::from_value(stored).ok()?;
    Some(LanesView { free: l.free, cap: l.cap, auto: l.auto, held: !l.admit, reasons: l.reasons, at: l.at })
}

/// The last lane reading's `cap.status`, for Settings' Lane capacity row.
pub(crate) fn lanes_status(conn: &Connection, org: &str) -> Option<String> {
    let stored = crate::system::get_setting(conn, org, crate::readers::crew::mirror::CAPACITY_SETTING)?;
    stored.get("status").and_then(serde_json::Value::as_str).map(str::to_string)
}

#[derive(Debug, Serialize)]
pub struct TaskRow {
    pub id: String,
    pub title: Option<String>,
    pub repo: Option<String>,
    pub project_name: Option<String>,
    pub kind: String,
    pub word: &'static str,
    pub overnight_word: &'static str,
    pub harness: Option<String>,
    pub first_seen_at: i64,
    pub first_working_at: Option<i64>,
    pub done_at: Option<i64>,
    pub gone_at: Option<i64>,
    pub last_event_at: Option<i64>,
    pub last_event_text: Option<String>,
    pub pr: Option<PrView>,
    pub has_pane: bool,
    /// Done work clears (rules 1–2): gone, or done with no open PR. The page never derives it.
    pub finished: bool,
    /// When the Crew page's board, and Home's Overnight, first showed it finished.
    pub board_seen_at: Option<i64>,
    pub overnight_seen_at: Option<i64>,
    /// The fleet ledger's times (Firstmate, current): its first `task.dispatched`, its first `task.merged` and how it
    /// landed (`pr` or `local`). None without the ledger; the elapsed time then counts from `first_working_at`.
    pub dispatched_at: Option<i64>,
    pub merged_at: Option<i64>,
    pub merged_via: Option<String>,
    /// The review flag (the captain's (b); ADR 0027): the PR's or the branch's `.claude/` and `.mcp.json` paths, or that
    /// a reading could not be whole. None when neither found anything.
    pub review: Option<Touches>,
    /// The worktree scan (ADR 0028): the `.claude` and `.mcp.json` paths in the task's worktree on the VPS that aren't
    /// the repository's, or that the walk couldn't finish. None when the last scan found nothing, or there was none.
    pub worktree: Option<Touches>,
    /// ADR 0029: a local-only task whose clone's local default branch on the Linux machine moved since its launch.
    pub local_moved: Option<LocalMoved>,
    /// The Hermes engine's own facts for this task (ADR 0035): None for a Firstmate-era row, and then absent from the JSON.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<crate::crew::engine_read::EngineTaskView>,
}

#[derive(Debug, Serialize)]
pub struct PrView {
    pub number: u32,
    pub state: Option<String>,
    pub draft: bool,
    pub mergeable: Option<String>,
    pub checks_total: Option<u32>,
    pub checks_failed: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct DecisionRow {
    pub task_id: String,
    pub key: String,
    pub verb: String,
    pub summary: String,
    pub task_title: Option<String>,
    pub repo: Option<String>,
    pub opened_at: i64,
    pub copied_at: Option<i64>,
    /// The PR a held task names (Firstmate, current; PRD rule 8): its number, only for a `captain-hold` item and only
    /// from an https URL. The URL itself never reaches the webview: `crew_open_pr` reads it by task id.
    pub pr_number: Option<u32>,
    /// With the agents on a Linux machine (slice 6.2): the answer delivered for this opening, if one was.
    pub answered: Option<AnsweredView>,
}

/// An answer delivered as a note (`crew_answers`): where from, when (this Mac's clock), when the first mate read it, and
/// its reply. The words are not here: they are in Firstmate's inbox on the Linux machine.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct AnsweredView {
    pub from: String,
    pub at: i64,
    pub read_at: Option<i64>,
    pub reply: Option<String>,
}

/// A worker row this old no longer shows its pane's button (§7 Worker: stale after 15 s).
const WORKER_FRESH_MS: i64 = 15_000;

/// The Crew page's reading. `installed`, `running` and `generated` are known outside the guard: whether the home's
/// snapshot script exists, whether Herdr's last view has the `firstmate` workspace, and the last good snapshot's time.
pub(crate) fn snapshot_view(conn: &Connection, org: &str, now: i64, installed: bool, running: bool, generated: Option<String>) -> rusqlite::Result<CrewSnapshot> {
    // While the engine is Hermes no row of the Firstmate era is read: this is the engine's page, whoever asks (build spec section 26 D2, test 26).
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return crate::crew::engine_read::snapshot_view_engine(conn, org, now, generated);
    }
    Ok(CrewSnapshot {
        now,
        generated,
        reader: reader(conn, org)?,
        page: match (installed, running) {
            (false, _) => "uninstalled",
            (true, false) => "installed",
            (true, true) => "running",
        },
        blocked: None,
        tasks: tasks(conn, org, now)?,
        decisions: decisions(conn, org, None)?,
        reconcile: Vec::new(),
        waiting: waiting(conn, org)?,
        overnight_since: crate::crew::focus::overnight_since(&crate::crew::focus::stamps(conn, org), now),
        crew_repos: task_repos(conn, org)?,
        lanes: None,
        answers_by_note: false,
        engine: None,
    })
}

pub(crate) fn reader(conn: &Connection, org: &str) -> rusqlite::Result<ReaderView> {
    let found = conn
        .query_row(
            "SELECT state, last_attempt_at, last_success_at, last_error, stale_after_ms, dead_after_ms FROM reader_status WHERE org_id = ?1 AND reader = 'crew'",
            params![org],
            |r| {
                Ok(ReaderView {
                    reader: "crew".into(),
                    state: r.get(0)?,
                    last_attempt_at: r.get(1)?,
                    last_success_at: r.get(2)?,
                    last_error: r.get(3)?,
                    stale_after_ms: r.get(4)?,
                    dead_after_ms: r.get(5)?,
                })
            },
        )
        .optional()?;
    Ok(found.unwrap_or_else(|| ReaderView {
        reader: "crew".into(),
        state: "not_configured".into(),
        last_attempt_at: None,
        last_success_at: None,
        last_error: None,
        stale_after_ms: Reader::Crew.stale_after_ms(),
        dead_after_ms: DEAD_AFTER_MS,
    }))
}

/// A task row's columns, with the newest event that is not an order and whether a fresh worker row exists (`?4` is
/// the freshness cut-off, `?5` now: a row stamped in what is now the future — the wall clock stepped back — is not fresh).
fn task_select() -> String {
    format!(
        "SELECT id, title, repo, project_name, kind, harness, pr_number, (SELECT e.at FROM crew_events e WHERE e.org_id = t.org_id
           AND e.task_id = t.id AND e.kind != 'order' ORDER BY e.at DESC, e.id DESC LIMIT 1), (SELECT e.text FROM crew_events e
           WHERE e.org_id = t.org_id AND e.task_id = t.id AND e.kind != 'order' ORDER BY e.at DESC, e.id DESC LIMIT 1),
           {STORED_COLUMNS},
           EXISTS (SELECT 1 FROM crew_workers w WHERE w.org_id = t.org_id AND w.task_id = t.id AND w.observed_at > ?4 AND w.observed_at <= ?5),
           dispatched_at, merged_via, pr_touches, branch_touches, worktree_touches, local_moved
         FROM crew_tasks t"
    )
}

fn task_row(r: &rusqlite::Row) -> rusqlite::Result<TaskRow> {
    let stored = stored_of(r, 9)?;
    let input = stored.input();
    let pr_number: Option<u32> = r.get(6)?;
    Ok(TaskRow {
        id: r.get(0)?,
        title: r.get(1)?,
        repo: r.get(2)?,
        project_name: r.get(3)?,
        kind: r.get(4)?,
        word: word_of(&input),
        overnight_word: word_without_gone(&input),
        harness: r.get(5)?,
        first_seen_at: stored.first_seen_at,
        first_working_at: stored.first_working_at,
        done_at: stored.done_at,
        gone_at: stored.gone_at,
        last_event_at: r.get(7)?,
        last_event_text: r.get(8)?,
        pr: pr_number.map(|number| PrView {
            number,
            state: stored.pr_state.clone(),
            draft: stored.pr_draft,
            mergeable: stored.pr_mergeable.clone(),
            checks_total: stored.pr_checks_total,
            checks_failed: stored.pr_checks_failed,
        }),
        has_pane: r.get(9 + STORED_LEN)?,
        finished: finished(&input),
        board_seen_at: stored.board_seen_at,
        overnight_seen_at: stored.overnight_seen_at,
        dispatched_at: r.get(10 + STORED_LEN)?,
        merged_at: stored.merged_at,
        merged_via: r.get(11 + STORED_LEN)?,
        review: Touches::union(
            touches_of(r.get::<_, Option<String>>(12 + STORED_LEN)?.as_deref()).as_ref(),
            touches_of(r.get::<_, Option<String>>(13 + STORED_LEN)?.as_deref()).as_ref(),
        ),
        worktree: touches_of(r.get::<_, Option<String>>(14 + STORED_LEN)?.as_deref()).filter(|t| !t.clear()),
        local_moved: local_moved_of(r.get::<_, Option<String>>(15 + STORED_LEN)?.as_deref()),
        engine: None,
    })
}

/// Every task inside its retention, newest first; the board orders them itself.
fn tasks(conn: &Connection, org: &str, now: i64) -> rusqlite::Result<Vec<TaskRow>> {
    let sql = format!(
        "{} WHERE org_id = ?1 AND (gone_at IS NULL OR gone_at > ?2) AND (done_at IS NULL OR done_at > ?3) ORDER BY first_seen_at DESC, id",
        task_select()
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![org, now - GONE_SHOWN_MS, now - DONE_SHOWN_MS, now - WORKER_FRESH_MS, now], task_row)?;
    rows.collect()
}

#[derive(Debug, Serialize)]
pub struct CheckView {
    pub name: String,
    /// SUCCESS | FAILURE | PENDING | NEUTRAL | SKIPPED | …
    pub conclusion: String,
}

#[derive(Debug, Serialize)]
pub struct EventRow {
    pub at: i64,
    pub kind: String,
    pub text: String,
}

/// The right panel's task (build spec §4 Task detail): the card's row plus Firstmate's state line, the task's settings,
/// the ask as filed, the paths the panel opens, the PR's review and checks, and the timeline. Any task the mirror holds,
/// gone ones included — the panel says when it has left the snapshot.
#[derive(Debug, Serialize)]
pub struct CrewTaskDetail {
    pub task: TaskRow,
    /// Firstmate's `current_state` as it prints it: `state: working · source: pane · harness busy (fm-spawn)`.
    pub state_line: Option<String>,
    /// When Firstmate observed that state, as it wrote it (ISO 8601, UTC).
    pub state_observed_at: Option<String>,
    pub mode: Option<String>,
    pub yolo: bool,
    pub backend: Option<String>,
    /// The task's branch as Firstmate names it (Firstmate, current); None when the snapshot names none.
    pub branch: Option<String>,
    /// A held task's PR number (Firstmate, current): only while the task is held, only from an https URL.
    pub held_pr_number: Option<u32>,
    pub excerpt: Option<String>,
    /// `<home>/data/<id>/brief.md` when it exists, filled by the command after the guard.
    pub brief_path: Option<String>,
    /// The scout's report, absolute, filled by the command.
    pub report_path: Option<String>,
    pub report_present: bool,
    /// The worktree as the sidebar shows paths (`~/…`), filled by the command.
    pub worktree_display: Option<String>,
    pub worktree_present: Option<bool>,
    pub pr_review: Option<String>,
    /// Filled by the command from the collector's memory: check names are not stored.
    pub checks: Vec<CheckView>,
    /// Oldest first, orders included.
    pub events: Vec<EventRow>,
    pub decisions: Vec<DecisionRow>,
    /// What the command needs and the webview does not see.
    #[serde(skip)]
    pub paths: DetailPaths,
    /// The Hermes engine's view of the task and its runs; None for a Firstmate-era task, and then absent from the JSON.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine: Option<crate::crew::engine_read::EngineDetail>,
}

/// The stored paths behind the detail's links, resolved by the command outside the guard.
#[derive(Debug, Default)]
pub struct DetailPaths {
    pub report: Option<String>,
    pub worktree: Option<String>,
    pub pr_url: Option<String>,
}

/// One task for the panel, or None when the mirror has never held it.
pub(crate) fn task_view(conn: &Connection, org: &str, id: &str, now: i64) -> rusqlite::Result<Option<CrewTaskDetail>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return crate::crew::engine_read::task_view_engine(conn, org, id);
    }
    // `?3` is the retention bound the board uses; one task is shown whatever its age.
    let sql = format!("{} WHERE org_id = ?1 AND id = ?2", task_select());
    let Some(task) = conn.query_row(&sql, params![org, id, 0, now - WORKER_FRESH_MS, now], task_row).optional()? else { return Ok(None) };
    let text = |r: &rusqlite::Row, i: usize| r.get::<_, Option<String>>(i);
    let (state, source, detail, observed_at, mode, backend, excerpt, report, worktree, pr_review, pr_url) = conn.query_row(
        "SELECT state, state_source, state_detail, state_observed_at, mode, backend, excerpt, report_path, worktree_path,
           pr_review, pr_url FROM crew_tasks WHERE org_id = ?1 AND id = ?2",
        params![org, id],
        |r| Ok((text(r, 0)?, text(r, 1)?, text(r, 2)?, text(r, 3)?, text(r, 4)?, text(r, 5)?, text(r, 6)?, text(r, 7)?, text(r, 8)?, text(r, 9)?, text(r, 10)?)),
    )?;
    #[allow(clippy::type_complexity)]
    let (yolo, report_present, worktree_present, branch, held, held_pr_url): (bool, bool, Option<bool>, Option<String>, bool, Option<String>) = conn.query_row(
        "SELECT yolo, report_present, worktree_present, branch, captain_actionable, held_pr_url FROM crew_tasks WHERE org_id = ?1 AND id = ?2",
        params![org, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;
    let mut stmt = conn.prepare("SELECT at, kind, text FROM crew_events WHERE org_id = ?1 AND task_id = ?2 ORDER BY at, id")?;
    let mut events = stmt.query_map(params![org, id], |r| Ok(EventRow { at: r.get(0)?, kind: r.get(1)?, text: r.get(2)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    // The fleet ledger's events at their own times (Firstmate, current), merged in, oldest first; a sort that keeps
    // Kinas's own events' order where the times tie.
    events.extend(ledger_events(conn, org, id)?);
    events.sort_by_key(|e| e.at);
    Ok(Some(CrewTaskDetail {
        task,
        state_line: state.map(|s| state_line(&s, source.as_deref(), detail.as_deref())),
        state_observed_at: observed_at,
        mode,
        yolo,
        backend,
        branch,
        held_pr_number: held_pr_url.as_deref().filter(|_| held).and_then(held_pr_number),
        excerpt,
        brief_path: None,
        report_path: None,
        report_present,
        worktree_display: None,
        worktree_present,
        pr_review,
        checks: Vec::new(),
        events,
        decisions: decisions(conn, org, Some(id))?,
        paths: DetailPaths { report, worktree, pr_url },
        engine: None,
    }))
}

/// A task's kept ledger events as timeline rows: `dispatched · claude`, `PR #12 ready`, `merged · PR #12` or `landed
/// locally`, `cleaned up`. The PR's number only — its URL stays in the store.
fn ledger_events(conn: &Connection, org: &str, id: &str) -> rusqlite::Result<Vec<EventRow>> {
    let mut stmt = conn.prepare("SELECT at, event, pr_url, via, harness FROM crew_ledger WHERE org_id = ?1 AND task_id = ?2 ORDER BY at, rowid")?;
    let rows = stmt.query_map(params![org, id], |r| {
        let (at, event, pr, via, harness): (i64, String, String, Option<String>, Option<String>) = (r.get(0)?, r.get(1)?, r.get::<_, Option<String>>(2)?.unwrap_or_default(), r.get(3)?, r.get(4)?);
        let number = held_pr_number(&pr).map(|n| format!("PR #{n}"));
        let text = match event.as_str() {
            "dispatched" => harness.map_or_else(|| "dispatched".to_string(), |h| format!("dispatched · {h}")),
            "pr_ready" => number.map_or_else(|| "PR ready".to_string(), |n| format!("{n} ready")),
            "merged" if via.as_deref() == Some("local") => "landed locally".to_string(),
            "merged" => number.map_or_else(|| "merged".to_string(), |n| format!("merged · {n}")),
            _ => "cleaned up".to_string(),
        };
        Ok(EventRow { at, kind: event, text })
    })?;
    rows.collect()
}

/// `state: working · source: pane · harness busy (fm-spawn)`, the shape Firstmate prints as `current_state.raw`.
fn state_line(state: &str, source: Option<&str>, detail: Option<&str>) -> String {
    let mut line = format!("state: {state}");
    if let Some(source) = source {
        line.push_str(&format!(" · source: {source}"));
    }
    if let Some(detail) = detail {
        line.push_str(&format!(" · {detail}"));
    }
    line
}

/// The one waiting count (§6.12): open decision rows, copied or not. The Crew page, the sidebar, the Inbox and the menu
/// bar all show this number, and nothing else computes it.
pub(crate) fn waiting(conn: &Connection, org: &str) -> rusqlite::Result<u32> {
    // While the engine is Hermes the count is the engine's open decisions; the menu bar and the sidebar read this one number.
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return crate::crew::engine_read::waiting(conn, org);
    }
    conn.query_row("SELECT count(*) FROM crew_decisions WHERE org_id = ?1 AND closed_at IS NULL", params![org], |r| r.get(0))
}

/// The open decisions, newest first — every one, or one task's — with the task's title and repository.
fn decisions(conn: &Connection, org: &str, task: Option<&str>) -> rusqlite::Result<Vec<DecisionRow>> {
    let mut stmt = conn.prepare(
        "SELECT d.task_id, d.key, d.verb, d.summary, t.title, t.repo, d.opened_at, d.copied_at,
           CASE WHEN d.verb = 'captain-hold' THEN t.held_pr_url END
         FROM crew_decisions d LEFT JOIN crew_tasks t ON t.org_id = d.org_id AND t.id = d.task_id
         WHERE d.org_id = ?1 AND d.closed_at IS NULL AND (?2 IS NULL OR d.task_id = ?2)
         ORDER BY d.opened_at DESC, d.task_id, d.key",
    )?;
    let rows = stmt.query_map(params![org, task], |r| {
        Ok(DecisionRow {
            task_id: r.get(0)?,
            key: r.get(1)?,
            verb: r.get(2)?,
            summary: r.get(3)?,
            task_title: r.get(4)?,
            repo: r.get(5)?,
            opened_at: r.get(6)?,
            copied_at: r.get(7)?,
            pr_number: r.get::<_, Option<String>>(8)?.as_deref().and_then(held_pr_number),
            answered: None,
        })
    })?;
    let mut rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    for d in &mut rows {
        d.answered = answered(conn, org, &d.task_id, &d.key, d.opened_at)?;
    }
    Ok(rows)
}

/// The first answer delivered for a decision's current opening: under its task and key (the item `<task>@<key>@…`),
/// delivered at or after the row opened on this Mac. An earlier opening's answer came before it closed.
fn answered(conn: &Connection, org: &str, task: &str, key: &str, opened_at: i64) -> rusqlite::Result<Option<AnsweredView>> {
    conn.query_row(
        "SELECT origin, delivered_at, read_at, reply FROM crew_answers
         WHERE org_id = ?1 AND task_id = ?2 AND outcome = 'delivered' AND delivered_at >= ?4
           AND substr(item_key, 1, length(?3)) = ?3
         ORDER BY delivered_at, request_id LIMIT 1",
        params![org, task, format!("{task}@{key}@"), opened_at],
        |r| Ok(AnsweredView { from: r.get(0)?, at: r.get(1)?, read_at: r.get(2)?, reply: r.get(3)? }),
    )
    .optional()
}

/// A held PR's number (Firstmate, current): `https://<host>/…/pull/<n>` only — any forge's https PR, never http.
pub(crate) fn held_pr_number(url: &str) -> Option<u32> {
    let rest = url.strip_prefix("https://")?;
    let mut parts = rest.rsplit('/');
    let number = parts.next()?;
    (parts.next()? == "pull" && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then(|| number.parse().ok()).flatten()
}

/// The PR URL a task's held item names, as the mirror stored it; `crew_open_pr` opens it, the webview never sees it.
pub(crate) fn held_pr_url(conn: &Connection, org: &str, id: &str) -> rusqlite::Result<Option<String>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return crate::crew::engine_read::pr_url_of(conn, org, id);
    }
    Ok(conn
        .query_row("SELECT held_pr_url FROM crew_tasks WHERE org_id = ?1 AND id = ?2", params![org, id], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten())
}

/// What a reconcile line is made of, for one task in flight (build spec §7 Reconcile rows): derived at read time, never
/// stored, never counted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ReconcileFacts {
    pub title: String,
    pub endpoint_target: Option<String>,
    pub endpoint_exists: Option<bool>,
    pub endpoint_status: Option<String>,
    pub worktree_display: Option<String>,
    pub worktree_present: Option<bool>,
}

/// Every task in flight (not queued, done or gone), with the columns its reconcile lines read.
pub(crate) fn reconcile_facts(conn: &Connection, org: &str) -> rusqlite::Result<Vec<(ReconcileFacts, Option<String>)>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT id, title, endpoint_target, endpoint_exists, endpoint_status, worktree_path, worktree_present, {STORED_COLUMNS}
         FROM crew_tasks WHERE org_id = ?1 AND gone_at IS NULL AND done_at IS NULL ORDER BY first_seen_at, id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![org], |r| {
        let stored = stored_of(r, 7)?;
        let word = word_of(&stored.input());
        let id: String = r.get(0)?;
        let title: Option<String> = r.get(1)?;
        Ok((
            word,
            ReconcileFacts {
                title: title.unwrap_or(id),
                endpoint_target: r.get(2)?,
                endpoint_exists: r.get(3)?,
                endpoint_status: r.get(4)?,
                worktree_display: None,
                worktree_present: r.get(6)?,
            },
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let all: Vec<_> = rows.collect::<rusqlite::Result<_>>()?;
    Ok(all.into_iter().filter(|(w, _, _)| !matches!(*w, "queued" | "done" | "gone")).map(|(_, f, path)| (f, path)).collect())
}

/// The four lines of §7, in that order for each task: an endpoint Firstmate reports absent or dead; a worktree that is
/// gone; an orphan in the backlog (by id); a pane Firstmate names in the session Kinas views that a fresh Herdr view does
/// not have. A healthy task has none. Information only: nothing is repaired, nothing is counted.
pub(crate) fn reconcile_lines(tasks: &[ReconcileFacts], view: Option<&crate::herdr::View>, session: Option<&str>, orphans: &[String]) -> Vec<String> {
    let mut lines = Vec::new();
    for t in tasks {
        let target = t.endpoint_target.as_deref().unwrap_or("(none)");
        let status = t.endpoint_status.as_deref().filter(|s| matches!(*s, "absent" | "dead"));
        if t.endpoint_exists == Some(false) || status.is_some() {
            lines.push(format!("{}: Firstmate's endpoint {target} is {}", t.title, status.unwrap_or("absent")));
        }
        if t.worktree_present == Some(false) {
            lines.push(format!("{}: worktree {} is gone", t.title, t.worktree_display.as_deref().unwrap_or("(unknown)")));
        }
        if t.endpoint_exists == Some(true) && status.is_none() {
            let split = t.endpoint_target.as_deref().and_then(crate::readers::crew::snapshot::split_target);
            if let (Some((s, pane)), Some(view), Some(attached)) = (split, view, session) {
                if s == attached && view.pane(pane).is_none() {
                    lines.push(format!("{}: pane {pane} not found in Herdr", t.title));
                }
            }
        }
    }
    lines.extend(orphans.iter().map(|id| format!("{id}: in flight in the backlog but has no task record")));
    lines
}

/// Every repository a task the mirror holds names, done and gone ones too.
pub(crate) fn task_repos(conn: &Connection, org: &str) -> rusqlite::Result<Vec<String>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare("SELECT DISTINCT repo FROM crew_tasks WHERE org_id = ?1 AND repo IS NOT NULL ORDER BY repo")?;
    let rows = stmt.query_map(params![org], |r| r.get(0))?;
    rows.collect()
}

/// A task's worker row while it is fresh — never one stamped in what is now the future: (session, workspace).
pub(crate) fn fresh_worker(conn: &Connection, org: &str, task: &str, now: i64) -> rusqlite::Result<Option<(String, Option<String>)>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return Ok(None);
    }
    conn.query_row(
        "SELECT session, workspace_id FROM crew_workers WHERE org_id = ?1 AND task_id = ?2 AND observed_at > ?3 AND observed_at <= ?4",
        params![org, task, now - WORKER_FRESH_MS, now],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
}

/// Every worker's pane, for attributing an order (§6.10): the cache the collector rewrites each cycle.
pub(crate) fn worker_panes(conn: &Connection, org: &str) -> rusqlite::Result<Vec<crate::crew::orders::WorkerFacts>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare("SELECT task_id, pane_id FROM crew_workers WHERE org_id = ?1")?;
    let rows = stmt.query_map(params![org], |r| Ok(crate::crew::orders::WorkerFacts { task_id: r.get(0)?, pane_id: r.get(1)? }))?;
    rows.collect()
}

/// Each worker's pane → its task's word and harness: the chrome's badge (§4 Work), kept in memory by the collector.
pub(crate) fn worker_words(conn: &Connection, org: &str) -> rusqlite::Result<HashMap<String, (&'static str, Option<String>)>> {
    if crate::crew::engine_read::engine_of(conn, org) == crate::crew::engine_read::Engine::Hermes {
        return Ok(HashMap::new());
    }
    let sql = format!("SELECT w.pane_id, t.harness, {STORED_COLUMNS} FROM crew_workers w JOIN crew_tasks t ON t.org_id = w.org_id AND t.id = w.task_id WHERE w.org_id = ?1");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![org], |r| {
        let stored = stored_of(r, 2)?;
        Ok((r.get::<_, String>(0)?, (word_of(&stored.input()), r.get::<_, Option<String>>(1)?)))
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::readers::crew::mirror::record;
    use crate::readers::crew::snapshot::parse_fleet;
    use crate::store::Store;

    const T0: i64 = 1_790_000_000_000;

    fn cycle(store: &Store, name: &str, now: i64) {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../fixtures/crew-snapshot.{name}.synthetic.json"));
        let fleet = parse_fleet(&std::fs::read_to_string(path).unwrap());
        record(&mut store.conn(), store.org_id(), &fleet, &Default::default(), now).unwrap();
    }

    #[test]
    fn held_pr_number_only_for_https() {
        assert_eq!(held_pr_number("https://github.com/o/r/pull/12"), Some(12));
        assert_eq!(held_pr_number("https://git.example.org/o/r/pull/7"), Some(7), "any forge's https PR");
        for bad in ["http://github.com/o/r/pull/12", "https://github.com/o/r/issues/12", "https://github.com/o/r/pull/", "https://github.com/o/r/pull/12a", "pull/12", ""] {
            assert_eq!(held_pr_number(bad), None, "{bad}");
        }
    }

    /// Firstmate, current: the held item's PR number reaches the Inbox and the detail, the URL never does, and a PR a
    /// captain row names for a task that is not held is not shown (PRD rule 8).
    #[test]
    fn a_held_items_pr_is_a_number() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/firstmate-fleet-snapshot.current.synthetic.json");
        let mut fleet = parse_fleet(&std::fs::read_to_string(path).unwrap()).unwrap();
        fleet.tasks.iter_mut().find(|t| t.id == "harbor-review-9c2e").unwrap().held_pr_url = Some("https://github.com/o/r/pull/90".into());
        record(&mut store.conn(), store.org_id(), &Ok(fleet), &Default::default(), T0).unwrap();
        let view = snapshot_view(&store.conn(), store.org_id(), T0 + 1, true, true, None).unwrap();
        let held: Vec<(&str, &str, Option<u32>)> = view.decisions.iter().map(|d| (d.task_id.as_str(), d.verb.as_str(), d.pr_number)).collect();
        assert_eq!(held, [("stock-webhook-9c2e", "captain-hold", Some(91))]);
        let detail = task_view(&store.conn(), store.org_id(), "stock-webhook-9c2e", T0 + 1).unwrap().unwrap();
        assert_eq!((detail.branch.as_deref(), detail.held_pr_number), (Some("fm/stock-webhook"), Some(91)));
        let parked = task_view(&store.conn(), store.org_id(), "harbor-review-9c2e", T0 + 1).unwrap().unwrap();
        assert_eq!(parked.held_pr_number, None, "not held: its captain row's PR is not drawn");
        let json = serde_json::to_string(&view).unwrap();
        assert!(!json.contains("/pull/91"), "the URL never reaches the webview");
    }

    #[test]
    fn the_page_reads_the_mirror_inside_retention() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let view = snapshot_view(&store.conn(), store.org_id(), T0, false, false, None).unwrap();
        assert_eq!((view.page, view.tasks.len(), view.reader.state.as_str()), ("uninstalled", 0, "not_configured"));

        cycle(&store, "working", T0);
        let view = snapshot_view(&store.conn(), store.org_id(), T0 + 1, true, false, Some("g".into())).unwrap();
        assert_eq!((view.page, view.generated.as_deref(), view.reader.state.as_str()), ("installed", Some("g"), "ok"));
        let task = &view.tasks[0];
        assert_eq!((task.word, task.kind.as_str(), task.project_name.as_deref()), ("working", "ship", Some("shop-9c2e")));
        assert_eq!(task.title.as_deref(), Some("Add a health check to the shop 9c2e"));
        assert_eq!(task.last_event_text.as_deref(), Some("working"), "the newest event that is not an order");

        cycle(&store, "done", T0 + 10);
        let done = snapshot_view(&store.conn(), store.org_id(), T0 + 7 * DAY_MS, true, true, None).unwrap();
        assert_eq!(done.tasks[0].word, "done");
        assert_eq!(done.tasks[0].pr.as_ref().map(|p| p.number), Some(12));
        let later = snapshot_view(&store.conn(), store.org_id(), T0 + 10 + 7 * DAY_MS + 1, true, true, None).unwrap();
        assert!(later.tasks.is_empty(), "done is shown for 7 days");

        cycle(&store, "empty", T0 + 20);
        let gone = snapshot_view(&store.conn(), store.org_id(), T0 + 21, true, true, None).unwrap();
        assert_eq!((gone.tasks[0].word, gone.tasks[0].overnight_word), ("gone", "done"));
    }

    #[test]
    fn task_rows_carry_finished_and_the_stamps() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let org = store.org_id();
        let first = |now: i64| snapshot_view(&store.conn(), org, now, true, false, None).unwrap().tasks.remove(0);
        cycle(&store, "working", T0);
        let working = first(T0 + 1);
        assert_eq!((working.finished, working.board_seen_at, working.overnight_seen_at), (false, None, None));

        cycle(&store, "done", T0 + 10);
        store.conn().execute("UPDATE crew_tasks SET board_seen_at = ?2 WHERE org_id = ?1", params![org, T0 + 11]).unwrap();
        // A worker's pane seen just now: `has_pane` is read from its own column, after the stamps.
        store
            .conn()
            .execute("INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES (?1, ?2, 's', 'p', 1, ?3)", params![org, working.id, T0 + 12])
            .unwrap();
        let done = first(T0 + 12);
        assert_eq!((done.word, done.finished, done.board_seen_at, done.overnight_seen_at, done.has_pane), ("done", true, Some(T0 + 11), None, true));

        // Its PR read open: done, and not finished (done work clears, rule 2).
        store.conn().execute("UPDATE crew_tasks SET pr_state = 'OPEN' WHERE org_id = ?1", params![org]).unwrap();
        let open = first(T0 + 13);
        assert_eq!((open.word, open.finished), ("done", false));
    }

    /// A worker row is fresh for 15 s — on the wall clock, which can step back — and a snapshot that fails keeps the
    /// last good rows (ADR 0004). A row stamped in what is now the future is not a recent one, as the Work chrome's
    /// Herdr view is not: kept as fresh, the card and the panel offered Open its pane, and the click focused the
    /// workspace it named, for the length of the step after the crew stopped seeing that worker.
    #[test]
    fn a_worker_row_stamped_in_the_future_is_not_fresh() {
        use crate::readers::crew::mirror::{Found, Worker};
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let org = store.org_id();
        let ahead = T0 + 2 * 60 * 60_000;
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/crew-snapshot.working.synthetic.json");
        let fleet = parse_fleet(&std::fs::read_to_string(path).unwrap());
        let id = fleet.as_ref().unwrap().tasks[0].id.clone();
        let worker = Worker { task_id: id.clone(), session: "default".into(), pane_id: "w2:p2".into(), workspace_id: Some("w2-9c2e".into()), tab_label: None };
        record(&mut store.conn(), org, &fleet, &Found { workers: vec![worker], ..Found::default() }, ahead).unwrap();
        record(&mut store.conn(), org, &Err("the snapshot failed".into()), &Found::default(), T0).unwrap();
        let has_pane = |now: i64| snapshot_view(&store.conn(), org, now, true, true, None).unwrap().tasks[0].has_pane;
        let panel = |now: i64| task_view(&store.conn(), org, &id, now).unwrap().unwrap().task.has_pane;
        assert_eq!((has_pane(T0), panel(T0)), (false, false), "a worker seen two hours from now has no pane to open");
        assert_eq!(fresh_worker(&store.conn(), org, &id, T0).unwrap(), None);
        assert_eq!((has_pane(ahead), panel(ahead)), (true, true), "seen just now");
        assert_eq!(fresh_worker(&store.conn(), org, &id, ahead + WORKER_FRESH_MS - 1).unwrap(), Some(("default".into(), Some("w2-9c2e".into()))));
        assert_eq!(fresh_worker(&store.conn(), org, &id, ahead + WORKER_FRESH_MS).unwrap(), None, "15 s old is stale");
    }

    #[test]
    fn waiting_counts_open() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let conn = store.conn();
        let org = store.org_id();
        let add = |key: &str, closed: Option<i64>, copied: Option<i64>| {
            conn.execute(
                "INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at, closed_at, copied_at) VALUES (?1, 't', ?2, 'needs-decision', 's', 1, ?3, ?4)",
                params![org, key, closed, copied],
            )
            .unwrap();
        };
        assert_eq!(waiting(&conn, org).unwrap(), 0);
        add("open", None, None);
        add("copied", None, Some(5));
        add("closed", Some(9), None);
        assert_eq!(waiting(&conn, org).unwrap(), 2, "a copied row still counts; a closed one does not");
        let open = decisions(&conn, org, None).unwrap();
        assert_eq!(open.iter().map(|d| d.key.as_str()).collect::<Vec<_>>(), ["copied", "open"]);
        assert_eq!(open[0].copied_at, Some(5));
    }

    /// Slice 6.2: an open decision carries the first delivered answer of its current opening — one given since the row
    /// opened on this Mac, under its task and key — with when the first mate read it and its reply.
    #[test]
    fn a_decision_carries_its_delivered_answer() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let conn = store.conn();
        let org = store.org_id();
        conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 't1', 'k', 'needs-decision', 's', 100)", params![org]).unwrap();
        conn.execute("INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES (?1, 't1', 'k2', 'needs-decision', 's', 100)", params![org]).unwrap();
        let add = |id: &str, item: &str, outcome: &str, origin: &str, at: Option<i64>, read_at: Option<i64>, reply: Option<&str>| {
            conn.execute(
                "INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome, delivered_at, read_at, reply) VALUES (?1, ?2, 't1', ?3, 'approve', ?4, ?5, ?6, ?7, ?8)",
                params![org, id, item, origin, outcome, at, read_at, reply],
            )
            .unwrap();
        };
        assert!(decisions(&conn, org, None).unwrap().iter().all(|d| d.answered.is_none()), "none yet");
        add("before", "t1@k@10", "delivered", "mac", Some(50), Some(60), Some("old"));
        add("refused", "t1@k@90", "not_open", "mac", None, None, None);
        add("lost", "t1@k@unknown", "unreachable", "mac", None, None, None);
        add("k2-only", "t1@k2@90", "delivered", "phone", Some(140), None, None);
        add("first", "t1@k@90", "delivered", "mac", Some(150), Some(160), Some("On it-9c2e"));
        add("second", "t1@k@90", "delivered", "phone", Some(170), None, None);
        let open = decisions(&conn, org, None).unwrap();
        let of = |key: &str| open.iter().find(|d| d.key == key).unwrap().answered.clone();
        assert_eq!(of("k"), Some(AnsweredView { from: "mac".into(), at: 150, read_at: Some(160), reply: Some("On it-9c2e".into()) }));
        assert_eq!(of("k2"), Some(AnsweredView { from: "phone".into(), at: 140, read_at: None, reply: None }), "k2's own, not k's");
    }

    #[test]
    fn reconcile_lines() {
        use crate::herdr::{Pane, View};
        let healthy = ReconcileFacts {
            title: "Healthy 9c2e".into(),
            endpoint_target: Some("kinas-e2e-crew:w2:p2".into()),
            endpoint_exists: Some(true),
            endpoint_status: Some("unknown".into()),
            worktree_display: Some("~/t/1".into()),
            worktree_present: Some(true),
        };
        let view = View {
            focused_pane: None,
            workspaces: vec![],
            panes: vec![Pane { id: "w2:p2".into(), workspace_id: "w2".into(), tab_label: None, focused: false, cwd: None }],
        };
        let session = Some("kinas-e2e-crew");
        assert!(super::reconcile_lines(std::slice::from_ref(&healthy), Some(&view), session, &[]).is_empty(), "a healthy task has none");

        let dead = ReconcileFacts { title: "Dead 9c2e".into(), endpoint_status: Some("dead".into()), worktree_present: Some(false), ..healthy.clone() };
        assert_eq!(
            super::reconcile_lines(&[dead], Some(&view), session, &[]),
            ["Dead 9c2e: Firstmate's endpoint kinas-e2e-crew:w2:p2 is dead", "Dead 9c2e: worktree ~/t/1 is gone"]
        );
        let absent = ReconcileFacts { title: "Absent 9c2e".into(), endpoint_exists: Some(false), ..healthy.clone() };
        assert_eq!(super::reconcile_lines(&[absent], Some(&view), session, &[]), ["Absent 9c2e: Firstmate's endpoint kinas-e2e-crew:w2:p2 is absent"]);
        let lost = ReconcileFacts { title: "Lost 9c2e".into(), endpoint_target: Some("kinas-e2e-crew:w9:p1".into()), ..healthy.clone() };
        assert_eq!(super::reconcile_lines(std::slice::from_ref(&lost), Some(&view), session, &[]), ["Lost 9c2e: pane w9:p1 not found in Herdr"]);
        assert!(super::reconcile_lines(std::slice::from_ref(&lost), Some(&view), Some("default"), &[]).is_empty(), "another session's pane is not judged");
        assert!(super::reconcile_lines(&[lost], None, session, &[]).is_empty(), "no Herdr answer, no judgement");
        assert_eq!(super::reconcile_lines(&[], None, None, &["t-9c2e".into()]), ["t-9c2e: in flight in the backlog but has no task record"]);
    }

    #[test]
    fn a_task_for_the_panel() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        assert!(task_view(&store.conn(), store.org_id(), "shop-health-9c2e", T0).unwrap().is_none(), "never held → None");

        cycle(&store, "queued", T0);
        cycle(&store, "working", T0 + 60_000);
        let d = task_view(&store.conn(), store.org_id(), "shop-health-9c2e", T0 + 60_001).unwrap().unwrap();
        assert_eq!(d.task.word, "working");
        assert_eq!(d.state_line.as_deref(), Some("state: working · source: status-log · running the tests 9c2e"));
        assert_eq!(d.state_observed_at.as_deref(), Some("2026-09-24T09:00:00Z"));
        assert_eq!((d.mode.as_deref(), d.yolo, d.backend.as_deref()), (Some("direct-pr"), false, Some("herdr")));
        assert_eq!(d.excerpt.as_deref(), Some("Delivery: direct-pr 9c2e."));
        assert_eq!(d.worktree_present, Some(true));
        assert_eq!(d.paths.worktree.as_deref(), Some("__ROOT__/.treehouse/shop-9c2e-000000/1/shop-9c2e"));
        assert_eq!(d.paths.report.as_deref(), Some("__FM_HOME__/data/shop-health-9c2e/report.md"));
        assert!(!d.report_present);
        let kinds: Vec<&str> = d.events.iter().map(|e| e.kind.as_str()).collect();
        assert_eq!(kinds, ["word", "last_event", "state", "word"], "oldest first");

        cycle(&store, "empty", T0 + 120_000);
        let gone = task_view(&store.conn(), store.org_id(), "shop-health-9c2e", T0 + 30 * DAY_MS).unwrap().unwrap();
        assert_eq!(gone.task.word, "gone", "a task long gone still opens");
    }
}
