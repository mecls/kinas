//! The Hermes engine's writes from the Mac (slices 7, 8 and 9): a task typed by the captain, the captain's answer to a worker's
//! question, a Deny with a note, an Escalate or a Retry of a held card, and a project switched on or off the engine's allow-list. Each goes through the one door and nothing is kept here: the words are never stored and never logged
//! (only the outcome and the time), and a submit or an answer is refused at once while the engine's machine is known to be unreachable
//! (PRD rule 18), never queued on this Mac. Every command refuses before any call unless the input is well formed and the
//! engine in use is Hermes with an address, and a reply that is not the Hermes engine's own, or not exactly the shape the
//! contract fixes, is the one fixed line.

use super::engine::{clip_why, decision_key, read_decision, reason_ok, refuse, DecideOutcome, EngineDecision};
use super::engine_read::{engine_of, record_model_change, stored_default_model, Engine};
use super::remote_cmds::{reach_of, status_of, MachineState};
use super::CrewError;
use crate::readers::crew::CrewLive;
use crate::readers::runtime::ReaderControl;
use crate::readers::crew::engine::NOT_HERMES;
use crate::readers::crew::neutral::{valid_card_id, valid_model_id, valid_project};
use crate::remote::{Request, Unreachable};
use crate::store::{now_ms, Store};
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashSet;
use tauri::{AppHandle, Manager};

/// The most a task's words may be, in UTF-8 bytes.
pub(crate) const MAX_WORDS_BYTES: usize = 8192;
/// The most names an allow-list answer may carry.
pub(crate) const MAX_ALLOWLIST: usize = 100;

/// What became of a submit, as the companion said it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmitOutcome {
    Created,
    Already,
    Refused,
}

/// What `crew_submit` returns: the task's card id for `created` and `already`; the companion's kebab `reason` and one
/// sentence `why` for a refusal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Submitted {
    pub outcome: SubmitOutcome,
    pub task: Option<String>,
    pub reason: Option<String>,
    pub why: Option<String>,
}

impl Submitted {
    /// Whether the crew's pages should read again: a task now exists.
    pub(crate) fn changes_the_crew(&self) -> bool {
        matches!(self.outcome, SubmitOutcome::Created | SubmitOutcome::Already)
    }
}

/// What became of an allow-list change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AllowlistOutcome {
    Changed,
    Unchanged,
    Refused,
}

/// What `crew_set_allowlist` returns: the allow-list as the engine now holds it (empty for a refusal).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AllowlistChange {
    pub outcome: AllowlistOutcome,
    pub allowlist: Vec<String>,
    pub reason: Option<String>,
    pub why: Option<String>,
}

impl AllowlistChange {
    /// Whether the crew's pages should read again: the list changed.
    pub(crate) fn changes_the_crew(&self) -> bool {
        self.outcome == AllowlistOutcome::Changed
    }
}

/// A request id as the companion takes one: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$`.
pub(crate) fn valid_request_id(id: &str) -> bool {
    let b = id.as_bytes();
    (1..=96).contains(&b.len()) && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
}

/// The engine in use is Hermes and has an address: returns the address and its label.
fn engine_address(conn: &Connection, org: &str) -> Result<(String, String), CrewError> {
    if engine_of(conn, org) != Engine::Hermes {
        return Err(refuse("engine_not_ready", "The Hermes engine isn't the engine in use"));
    }
    crate::place::engine_place(conn, org).ok_or_else(|| refuse("no_engine_address", crate::readers::crew::engine::NO_ADDRESS))
}

fn check_project(project: &str) -> Result<(), CrewError> {
    if valid_project(project) {
        Ok(())
    } else {
        Err(refuse("bad_project", "That is not a project of the Hermes engine"))
    }
}

/// What must hold before any call to submit: the input (project, then words, then request id), then the Hermes engine and its
/// address. The input is judged before the store is read at all. Returns the address and its label.
pub(crate) fn before_the_submit(conn: &Connection, org: &str, project: &str, words: &str, request_id: &str) -> Result<(String, String), CrewError> {
    check_project(project)?;
    if words.is_empty() {
        return Err(refuse("bad_words", "Say what the task should do"));
    }
    if words.len() > MAX_WORDS_BYTES {
        return Err(refuse("bad_words", format!("A task is at most {MAX_WORDS_BYTES} bytes")));
    }
    if words.contains('\0') {
        return Err(refuse("bad_words", "A task can't hold a NUL character"));
    }
    if !valid_request_id(request_id) {
        return Err(refuse("bad_request", "That is not a request of the Hermes engine"));
    }
    engine_address(conn, org)
}

/// What must hold before any call to change the allow-list: a project name, then the Hermes engine and its address.
pub(crate) fn before_the_allowlist(conn: &Connection, org: &str, project: &str) -> Result<(String, String), CrewError> {
    check_project(project)?;
    engine_address(conn, org)
}

/// PRD rule 18: while the Mac's own record of the engine's machine (the one the status bar reads) says it is unreachable now,
/// a submit is refused here, in the door's words, and never queued. A machine that is only reconnecting, whose loop has
/// stopped, or that has not been tried yet is not known to be down: the call is made.
pub(crate) fn refuse_if_unreachable(conn: &Connection, org: &str, label: &str, failing_since: Option<i64>, now: i64) -> Result<(), CrewError> {
    let status = status_of(label, reach_of(conn, org).as_ref(), failing_since, now);
    if status.state == MachineState::Unreachable {
        return Err(refuse("unreachable", status.problem.unwrap_or_else(|| Unreachable::NotReachable.words(label))));
    }
    Ok(())
}

/// The door's answer, opened: an object with only the keys the verb's contract names, version 1, from the Hermes engine.
/// An old companion's refusal (exit 2) and anything else that is not the engine's own is the one fixed line; a door failure
/// is said in the door's words.
fn open_reply(reply: Result<serde_json::Value, Unreachable>, label: &str, allowed: &[&str]) -> Result<serde_json::Map<String, serde_json::Value>, CrewError> {
    let value = reply.map_err(|why| match why {
        Unreachable::CompanionRefused => refuse("not_hermes", NOT_HERMES),
        other => refuse("unreachable", other.words(label)),
    })?;
    let not_ours = || refuse("not_hermes", NOT_HERMES);
    let serde_json::Value::Object(o) = value else { return Err(not_ours()) };
    if o.keys().any(|k| !allowed.contains(&k.as_str())) {
        return Err(not_ours());
    }
    if o.get("v").and_then(serde_json::Value::as_u64) != Some(1) || o.get("engine").and_then(serde_json::Value::as_str) != Some("hermes") {
        return Err(not_ours());
    }
    Ok(o)
}

/// A field that is absent or a string; a present `null`, or anything else, is not ours.
fn text<'a>(o: &'a serde_json::Map<String, serde_json::Value>, key: &str) -> Result<Option<&'a str>, CrewError> {
    match o.get(key) {
        None => Ok(None),
        Some(serde_json::Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(refuse("not_hermes", NOT_HERMES)),
    }
}

/// The door's answer to a submit, strictly: `{ v: 1, engine: "hermes", outcome }` with a `task` (a card id) exactly for
/// `created` and `already`, and a `reason` and a `why` exactly for `refused`. Anything else is the one fixed line.
pub(crate) fn read_submit(reply: Result<serde_json::Value, Unreachable>, label: &str) -> Result<Submitted, CrewError> {
    let o = open_reply(reply, label, &["v", "engine", "outcome", "task", "reason", "why"])?;
    let not_ours = || refuse("not_hermes", NOT_HERMES);
    let outcome = match o.get("outcome").and_then(serde_json::Value::as_str) {
        Some("created") => SubmitOutcome::Created,
        Some("already") => SubmitOutcome::Already,
        Some("refused") => SubmitOutcome::Refused,
        _ => return Err(not_ours()),
    };
    match (outcome, text(&o, "task")?, text(&o, "reason")?, text(&o, "why")?) {
        (SubmitOutcome::Created | SubmitOutcome::Already, Some(task), None, None) if valid_card_id(task) => Ok(Submitted { outcome, task: Some(task.to_string()), reason: None, why: None }),
        (SubmitOutcome::Refused, None, Some(reason), Some(why)) if reason_ok(reason) => Ok(Submitted { outcome, task: None, reason: Some(reason.to_string()), why: Some(clip_why(why)) }),
        _ => Err(not_ours()),
    }
}

/// The allow-list a reply carries: at most 100 names, each a project name, none twice (case matters).
fn names(value: &serde_json::Value) -> Result<Vec<String>, CrewError> {
    let serde_json::Value::Array(list) = value else { return Err(refuse("not_hermes", NOT_HERMES)) };
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        match item {
            serde_json::Value::String(name) if valid_project(name) && seen.insert(name.as_str()) => out.push(name.clone()),
            _ => return Err(refuse("not_hermes", NOT_HERMES)),
        }
    }
    if out.len() > MAX_ALLOWLIST {
        return Err(refuse("not_hermes", NOT_HERMES));
    }
    Ok(out)
}

/// The door's answer to an allow-list change, strictly: `{ v: 1, engine: "hermes", outcome }` with an `allowlist` exactly for
/// `changed` and `unchanged`, and a `reason` and a `why` exactly for `refused`. Anything else is the one fixed line.
pub(crate) fn read_allowlist(reply: Result<serde_json::Value, Unreachable>, label: &str) -> Result<AllowlistChange, CrewError> {
    let o = open_reply(reply, label, &["v", "engine", "outcome", "allowlist", "reason", "why"])?;
    let not_ours = || refuse("not_hermes", NOT_HERMES);
    let outcome = match o.get("outcome").and_then(serde_json::Value::as_str) {
        Some("changed") => AllowlistOutcome::Changed,
        Some("unchanged") => AllowlistOutcome::Unchanged,
        Some("refused") => AllowlistOutcome::Refused,
        _ => return Err(not_ours()),
    };
    let list = o.get("allowlist").map(names).transpose()?;
    match (outcome, list, text(&o, "reason")?, text(&o, "why")?) {
        (AllowlistOutcome::Changed | AllowlistOutcome::Unchanged, Some(allowlist), None, None) => Ok(AllowlistChange { outcome, allowlist, reason: None, why: None }),
        (AllowlistOutcome::Refused, None, Some(reason), Some(why)) if reason_ok(reason) => Ok(AllowlistChange { outcome, allowlist: vec![], reason: Some(reason.to_string()), why: Some(clip_why(why)) }),
        _ => Err(not_ours()),
    }
}

/// A task for the Hermes engine's board: checked, then the door called with no store guard held, then the reply read.
#[allow(clippy::too_many_arguments)]
pub(crate) fn submit(
    store: &Store,
    project: &str,
    words: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<Submitted, CrewError> {
    let (target, label) = {
        let conn = store.conn();
        let (target, label) = before_the_submit(&conn, store.org_id(), project, words, request_id)?;
        refuse_if_unreachable(&conn, store.org_id(), &label, failing_since, now)?;
        (target, label)
    };
    read_submit(call(&target, &Request::submit_task(project.to_string(), words.to_string(), request_id.to_string())), &label)
}

/// A project switched on or off the engine's allow-list.
pub(crate) fn set_allowlist(store: &Store, project: &str, on: bool, call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>) -> Result<AllowlistChange, CrewError> {
    let (target, label) = {
        let conn = store.conn();
        before_the_allowlist(&conn, store.org_id(), project)?
    };
    read_allowlist(call(&target, &Request::set_allowlist(project.to_string(), on)), &label)
}

/// A task for the Hermes engine's board, typed by the captain. The page makes the request id and re-sends the same one after
/// a door failure; nothing here rewrites it. The words are never stored and never logged (only the outcome and the time), the
/// store's guard is not held across the door (ADR 0005), and a task now on the board tells the crew's pages to read again.
#[tauri::command]
pub async fn crew_submit(app: AppHandle, project: String, words: String, request_id: String) -> Result<Submitted, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let submitted = submit(&store, &project, &words, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        if submitted.changes_the_crew() {
            tell_the_crew(&app);
            // The new card shows within a few seconds: the readers take a reading now, as a changed place does.
            app.state::<ReaderControl>().refresh();
        }
        log::info!("crew: submit {:?} in {} ms", submitted.outcome, started.elapsed().as_millis());
        Ok(submitted)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the task did not finish: {e}")))?
}

/// A project switched on or off the Hermes engine's allow-list.
#[tauri::command]
pub async fn crew_set_allowlist(app: AppHandle, project: String, on: bool) -> Result<AllowlistChange, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let change = set_allowlist(&store, &project, on, |target, req| crate::remote::call(target, &data_dir, req))?;
        if change.changes_the_crew() {
            tell_the_crew(&app);
        }
        log::info!("crew: allow-list {:?} in {} ms", change.outcome, started.elapsed().as_millis());
        Ok(change)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the allow-list did not finish: {e}")))?
}

// ----- the captain's answer to a worker's question (slice 8) -----

/// A question's key on the Hermes engine: `b`, the count of its blocks, `-` and the time it was asked, as
/// `^b[0-9]{1,10}-[0-9]{1,12}$`.
pub(crate) fn answer_key(key: &str) -> bool {
    let Some((blocks, asked)) = key.strip_prefix('b').and_then(|rest| rest.split_once('-')) else { return false };
    let digits = |s: &str, most: usize| (1..=most).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    digits(blocks, 10) && digits(asked, 12)
}

/// What must hold before any call to answer: the task (a card id) and the key (a question's), then the words, then the request
/// id, judged before the store is read at all; then the Hermes engine and its address. Returns the address and its label.
pub(crate) fn before_the_answer(conn: &Connection, org: &str, task: &str, key: &str, words: &str, request_id: &str) -> Result<(String, String), CrewError> {
    if !valid_card_id(task) || !answer_key(key) {
        return Err(refuse("bad_task", "That is not a question of the Hermes engine"));
    }
    if words.is_empty() {
        return Err(refuse("bad_words", "Say what the answer is"));
    }
    if words.len() > MAX_WORDS_BYTES {
        return Err(refuse("bad_words", format!("An answer is at most {MAX_WORDS_BYTES} bytes")));
    }
    if words.contains('\0') {
        return Err(refuse("bad_words", "An answer can't hold a NUL character"));
    }
    if !valid_request_id(request_id) {
        return Err(refuse("bad_request", "That is not a request of the Hermes engine"));
    }
    engine_address(conn, org)
}

/// What the pages are told once an answer has an outcome: `(the crew changed, the readers read now)`. A delivered or an already
/// answered question leaves the Inbox, so both; a question that was no longer open is a stale item, so only the first; a
/// refusal changed nothing.
pub(crate) fn after_an_answer(outcome: DecideOutcome) -> (bool, bool) {
    match outcome {
        DecideOutcome::Delivered | DecideOutcome::Already => (true, true),
        DecideOutcome::NotOpen => (true, false),
        DecideOutcome::Refused => (false, false),
    }
}

/// The captain's answer to a worker's question: checked, refused at once while the machine is known unreachable (rule 18),
/// then the door called with no store guard held, then the reply read as Approve's is.
#[allow(clippy::too_many_arguments)]
pub(crate) fn answer(
    store: &Store,
    task: &str,
    key: &str,
    words: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let (target, label) = {
        let conn = store.conn();
        let (target, label) = before_the_answer(&conn, store.org_id(), task, key, words, request_id)?;
        refuse_if_unreachable(&conn, store.org_id(), &label, failing_since, now)?;
        (target, label)
    };
    read_decision(call(&target, &Request::decide_answer(task.to_string(), key.to_string(), words.to_string(), request_id.to_string())), &label)
}

/// The captain's answer to a worker's question on the Hermes engine. The page makes the request id and re-sends the same one
/// after a door failure; nothing here rewrites it or the words. The words are never stored and never logged (only the outcome
/// and the time), the store's guard is not held across the door (ADR 0005), and the Inbox item leaves within a few seconds.
#[tauri::command]
pub async fn crew_answer_engine(app: AppHandle, task: String, key: String, words: String, request_id: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let decision = answer(&store, &task, &key, &words, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        let (tell, refresh) = after_an_answer(decision.outcome);
        if tell {
            tell_the_crew(&app);
        }
        if refresh {
            app.state::<ReaderControl>().refresh();
        }
        log::info!("crew: answer {:?} in {} ms", decision.outcome, started.elapsed().as_millis());
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the answer did not finish: {e}")))?
}

// ----- Deny, Escalate and Retry (slice 9; build spec §22 D2, D5, D6) -----

/// A held loop card's key on the Hermes engine: `l`, the run, `-` and the second it was held, as `^l[0-9]{1,10}-[0-9]{1,12}$`.
/// Hermes refuses to unblock such a card, so nothing here can act on it.
pub(crate) fn loop_key(key: &str) -> bool {
    key.strip_prefix('l').is_some_and(|rest| answer_key(&format!("b{rest}")))
}

/// What must hold before any call to Deny: the task (a card id) and the key (a ready pull request's), then the note, then the
/// request id, judged before the store is read at all; then the Hermes engine and its address. Returns the address and its label.
pub(crate) fn before_the_deny(conn: &Connection, org: &str, task: &str, key: &str, words: &str, request_id: &str) -> Result<(String, String), CrewError> {
    if !valid_card_id(task) || !decision_key(key) {
        return Err(refuse("bad_task", "That is not a decision of the Hermes engine"));
    }
    if words.is_empty() {
        return Err(refuse("bad_words", "Say what should change"));
    }
    if words.len() > MAX_WORDS_BYTES {
        return Err(refuse("bad_words", format!("A note is at most {MAX_WORDS_BYTES} bytes")));
    }
    if words.contains('\0') {
        return Err(refuse("bad_words", "A note can't hold a NUL character"));
    }
    if !valid_request_id(request_id) {
        return Err(refuse("bad_request", "That is not a request of the Hermes engine"));
    }
    engine_address(conn, org)
}

/// What must hold before any call to Escalate or Retry: the task (a card id) and the key (a held block's: a loop card's is
/// refused in its own words), then the request id, judged before the store is read at all; then the Hermes engine and its
/// address. Returns the address and its label.
pub(crate) fn before_a_held_card_action(conn: &Connection, org: &str, task: &str, key: &str, request_id: &str) -> Result<(String, String), CrewError> {
    if !valid_card_id(task) {
        return Err(refuse("bad_task", "That is not a held card of the Hermes engine"));
    }
    if loop_key(key) {
        return Err(refuse("bad_task", "That card is held in a loop: nothing here can restart it"));
    }
    if !answer_key(key) {
        return Err(refuse("bad_task", "That is not a held card of the Hermes engine"));
    }
    if !valid_request_id(request_id) {
        return Err(refuse("bad_request", "That is not a request of the Hermes engine"));
    }
    engine_address(conn, org)
}

/// The door called for a request the caller has already judged: refused at once while the machine is known unreachable (rule 18),
/// the store's guard let go before the door is called, then the reply read as Approve's is.
fn through_the_door(
    store: &Store,
    check: impl FnOnce(&Connection, &str) -> Result<(String, String), CrewError>,
    request: Request,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let (target, label) = {
        let conn = store.conn();
        let (target, label) = check(&conn, store.org_id())?;
        refuse_if_unreachable(&conn, store.org_id(), &label, failing_since, now)?;
        (target, label)
    };
    read_decision(call(&target, &request), &label)
}

/// The captain's Deny of a ready pull request: a correction with a note. Checked, refused at once while the machine is known
/// unreachable (rule 18), then the door called with no store guard held.
#[allow(clippy::too_many_arguments)]
pub(crate) fn deny(
    store: &Store,
    task: &str,
    key: &str,
    words: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let request = Request::decide_deny(task.to_string(), key.to_string(), words.to_string(), request_id.to_string());
    through_the_door(store, |conn, org| before_the_deny(conn, org, task, key, words, request_id), request, failing_since, now, call)
}

/// The captain's Escalate of a held card to the cloud lane. No words.
pub(crate) fn escalate(
    store: &Store,
    task: &str,
    key: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let request = Request::decide_escalate(task.to_string(), key.to_string(), request_id.to_string());
    through_the_door(store, |conn, org| before_a_held_card_action(conn, org, task, key, request_id), request, failing_since, now, call)
}

/// The captain's Retry of a held card. No words.
pub(crate) fn retry(
    store: &Store,
    task: &str,
    key: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let request = Request::decide_retry(task.to_string(), key.to_string(), request_id.to_string());
    through_the_door(store, |conn, org| before_a_held_card_action(conn, org, task, key, request_id), request, failing_since, now, call)
}

/// What the pages are told after a Deny, an Escalate or a Retry has an outcome: as after an answer (a delivery or an old one
/// changes the crew and reads at once, a stale item changes the crew, a refusal changes nothing), and the outcome and the time
/// are logged, never the note.
fn tell_after(app: &AppHandle, outcome: DecideOutcome, what: &str, started: std::time::Instant) {
    let (tell, refresh) = after_an_answer(outcome);
    if tell {
        tell_the_crew(app);
    }
    if refresh {
        app.state::<ReaderControl>().refresh();
    }
    log::info!("crew: {what} {:?} in {} ms", outcome, started.elapsed().as_millis());
}

/// The captain's Deny of a ready pull request on the Hermes engine: a correction with a note. The page makes the request id and
/// re-sends the same one after a door failure; nothing here rewrites it or the note. The note is never stored and never logged,
/// the store's guard is not held across the door (ADR 0005), and the Inbox item leaves within a few seconds.
#[tauri::command]
pub async fn crew_deny_engine(app: AppHandle, task: String, key: String, words: String, request_id: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let decision = deny(&store, &task, &key, &words, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        tell_after(&app, decision.outcome, "deny", started);
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the deny did not finish: {e}")))?
}

/// The captain's Escalate of a held card on the Hermes engine: the cloud lane, for a project on the allow-list. The page makes the
/// request id and re-sends the same one after a door failure.
#[tauri::command]
pub async fn crew_escalate_engine(app: AppHandle, task: String, key: String, request_id: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let decision = escalate(&store, &task, &key, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        tell_after(&app, decision.outcome, "escalate", started);
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the escalation did not finish: {e}")))?
}

/// The captain's Retry of a held card on the Hermes engine. The page makes the request id and re-sends the same one after a door
/// failure.
#[tauri::command]
pub async fn crew_retry_engine(app: AppHandle, task: String, key: String, request_id: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let decision = retry(&store, &task, &key, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        tell_after(&app, decision.outcome, "retry", started);
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the retry did not finish: {e}")))?
}

// ----- the default model (slice 10; build spec §24 D4, D5) -----

/// What must hold before any call to change the default model: a model's registry id, then the request id, judged before the store
/// is read at all; then the Hermes engine and its address. Returns the address and its label.
pub(crate) fn before_the_default_model(conn: &Connection, org: &str, id: &str, request_id: &str) -> Result<(String, String), CrewError> {
    if !valid_model_id(id) {
        return Err(refuse("bad_model", "That is not a model of the Hermes engine"));
    }
    if !valid_request_id(request_id) {
        return Err(refuse("bad_request", "That is not a request of the Hermes engine"));
    }
    engine_address(conn, org)
}

/// The door's answer to a default-model change: the decision reader's shape, with the outcomes this verb has. `not_open` is not one
/// of them (nothing here is open or closed), so it is not the engine's own; and an `already` that says no sentence is given the
/// fixed one, since the verb's contract does not make the companion write it.
pub(crate) fn read_default_model(reply: Result<serde_json::Value, Unreachable>, label: &str) -> Result<EngineDecision, CrewError> {
    let reply = reply.map(|mut value| {
        if let Some(o) = value.as_object_mut().filter(|o| o.get("outcome").and_then(serde_json::Value::as_str) == Some("already") && !o.contains_key("why")) {
            o.insert("why".into(), "That model is already the default.".into());
        }
        value
    });
    let decision = read_decision(reply, label)?;
    if decision.outcome == DecideOutcome::NotOpen {
        return Err(refuse("not_hermes", NOT_HERMES));
    }
    Ok(decision)
}

/// A local model made the engine's default: checked, refused at once while the machine is known unreachable (rule 18), then the door
/// called with no store guard held. Only when the door says `delivered` does the Mac record the change (`engine_model_changes`),
/// with `from` the default of the last header this Mac held, read before the call so that a reading taken in between cannot move it.
/// An `already`, a refusal and every failure record nothing.
pub(crate) fn set_default_model(
    store: &Store,
    id: &str,
    request_id: &str,
    failing_since: Option<i64>,
    now: i64,
    call: impl FnOnce(&str, &Request) -> Result<serde_json::Value, Unreachable>,
) -> Result<EngineDecision, CrewError> {
    let (target, label, from) = {
        let conn = store.conn();
        let (target, label) = before_the_default_model(&conn, store.org_id(), id, request_id)?;
        refuse_if_unreachable(&conn, store.org_id(), &label, failing_since, now)?;
        (target, label, stored_default_model(&conn, store.org_id()))
    };
    let decision = read_default_model(call(&target, &Request::set_default_model(id.to_string(), request_id.to_string())), &label)?;
    if decision.outcome == DecideOutcome::Delivered {
        // The change was made on the lab whether or not this note is kept: a failure to keep it is logged, never turned into a failed change.
        if let Err(e) = record_model_change(&store.conn(), store.org_id(), from.as_deref(), id, now) {
            log::error!("crew: the default model changed but the Mac could not record it: {e}");
        }
    }
    Ok(decision)
}

/// What the pages are told once a default-model change has an outcome: `(the crew changed, the readers read now)`. Only a delivered
/// change moves the header (its latest change), and the readers read now so that the new default shows within seconds.
pub(crate) fn after_a_default_model(outcome: DecideOutcome) -> (bool, bool) {
    match outcome {
        DecideOutcome::Delivered => (true, true),
        DecideOutcome::Already | DecideOutcome::NotOpen | DecideOutcome::Refused => (false, false),
    }
}

/// A local model made the Hermes engine's default. The page makes the request id and re-sends the same one after a door failure;
/// nothing here rewrites it. The store's guard is not held across the door (ADR 0005), and a running task is never changed.
#[tauri::command]
pub async fn crew_set_default_model(app: AppHandle, id: String, request_id: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let failing_since = app.state::<CrewLive>().remote_failing_since();
        let started = std::time::Instant::now();
        let store = app.state::<Store>();
        let decision = set_default_model(&store, &id, &request_id, failing_since, now_ms(), |target, req| crate::remote::call(target, &data_dir, req))?;
        let (tell, refresh) = after_a_default_model(decision.outcome);
        if tell {
            tell_the_crew(&app);
        }
        if refresh {
            app.state::<ReaderControl>().refresh();
        }
        log::info!("crew: default model {:?} in {} ms", decision.outcome, started.elapsed().as_millis());
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the default model change did not finish: {e}")))?
}

fn tell_the_crew(app: &AppHandle) {
    use tauri::Emitter;
    let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
    crate::tray::refresh(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crew::engine_read::set_engine;
    use crate::readers::crew::bundle::{self, CompanionInfo};
    use serde_json::{json, Value};
    use std::cell::RefCell;

    const TASK: &str = "t_0a1b2c3d";
    const ID: &str = "mac-1796590000000-0-0a1b";
    const NOW: i64 = 1_796_590_000_000;

    fn open() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        set_engine(&store.conn(), store.org_id(), Engine::Hermes).unwrap();
        crate::place::save_engine(&store.conn(), store.org_id(), "engine@203.0.113.25", "lab").unwrap();
        (dir, store)
    }

    /// A store on the Firstmate engine, with an address, so only the engine can be what refuses.
    fn firstmate() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        crate::place::save_engine(&store.conn(), store.org_id(), "engine@203.0.113.25", "lab").unwrap();
        (dir, store)
    }

    /// A store on the Hermes engine with no address.
    fn bare() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        set_engine(&store.conn(), store.org_id(), Engine::Hermes).unwrap();
        (dir, store)
    }

    /// The fake door: what was asked (the target and the request line, exactly as it would travel), and one canned answer.
    struct Door {
        asked: RefCell<Vec<(String, String)>>,
        reply: Result<Value, Unreachable>,
    }

    impl Door {
        fn says(reply: Value) -> Door {
            Door { asked: RefCell::new(vec![]), reply: Ok(reply) }
        }
        fn fails(why: Unreachable) -> Door {
            Door { asked: RefCell::new(vec![]), reply: Err(why) }
        }
        fn call(&self, target: &str, req: &Request) -> Result<Value, Unreachable> {
            self.asked.borrow_mut().push((target.to_string(), serde_json::to_string(req).unwrap()));
            self.reply.clone()
        }
        fn times(&self) -> usize {
            self.asked.borrow().len()
        }
    }

    fn code<T: std::fmt::Debug>(r: Result<T, CrewError>) -> (&'static str, String) {
        let e = r.unwrap_err();
        (e.code, e.message)
    }

    fn try_submit(store: &Store, project: &str, words: &str, id: &str, door: &Door) -> Result<Submitted, CrewError> {
        submit(store, project, words, id, None, NOW, |t, r| door.call(t, r))
    }

    fn try_allowlist(store: &Store, project: &str, on: bool, door: &Door) -> Result<AllowlistChange, CrewError> {
        set_allowlist(store, project, on, |t, r| door.call(t, r))
    }

    // ----- the request id -----

    /// Fails if a request id the companion would refuse can start a call, or one it takes is turned away.
    #[test]
    fn a_request_id_is_the_companion_s_pattern_exactly() {
        for good in ["a", "0", "mac-1796590000000-0-0a1b", "A.b_c:d-e", &"a".repeat(96), "9----", "x:y"] {
            assert!(valid_request_id(good), "{good:?}");
        }
        let too_long = "a".repeat(97);
        for bad in ["", "-a", ".a", "_a", ":a", " a", "a b", "a/b", "a\n", "a\0", "é", "aé", "a\u{7f}", "a+b", "a@b", "a;b", too_long.as_str(), "\na"] {
            assert!(!valid_request_id(bad), "{bad:?}");
        }
    }

    // ----- before any call -----

    /// Fails if a call can start with a project that is not a project name, words that are empty, too long or holding a NUL,
    /// or a request id the companion would refuse: each is its own code, and the door is never touched.
    #[test]
    fn a_submit_refuses_bad_input_before_any_call() {
        let (_d, store) = open();
        let door = Door::says(json!({}));
        let long_project = "a".repeat(101);
        for bad in ["", "..", "a/b", "-x", "a b", ".hidden", "a\n", long_project.as_str()] {
            assert_eq!(code(try_submit(&store, bad, "words", ID, &door)).0, "bad_project", "{bad:?}");
        }
        let eight_k = "a".repeat(8192);
        let multi_ok = "é".repeat(4096); // 8192 bytes in 4096 characters
        let multi_over = "é".repeat(4097); // 8194 bytes
        let over = "a".repeat(8193);
        for bad in ["", over.as_str(), multi_over.as_str(), "a\0b", "\0"] {
            assert_eq!(code(try_submit(&store, "kinas", bad, ID, &door)).0, "bad_words", "{:?}", bad.len());
        }
        let long_id = "a".repeat(97);
        for bad in ["", "-a", "a b", "a/b", "a\n", long_id.as_str()] {
            assert_eq!(code(try_submit(&store, "kinas", "words", bad, &door)).0, "bad_request", "{bad:?}");
        }
        assert_eq!(door.times(), 0, "no call was made");
        // The limits themselves are allowed: 8192 bytes, in one byte or two a character.
        let ok = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK}));
        for words in [eight_k.as_str(), multi_ok.as_str(), "a", " ", "line one\nline two\ttabbed", "emoji 😀"] {
            assert!(try_submit(&store, "kinas", words, ID, &ok).is_ok(), "{:?}", words.len());
        }
        assert_eq!(ok.times(), 6);
    }

    /// Fails if the checks run in another order: the input is judged first with no store read at all (a store that would
    /// refuse for its engine says the input's code), then the engine, then its address, and only then what the door is.
    #[test]
    fn a_submit_checks_the_input_then_the_engine_then_the_address() {
        let door = Door::says(json!({}));
        let (_f, fm) = firstmate();
        let (_b, bare) = bare();
        for store in [&fm, &bare] {
            assert_eq!(code(try_submit(store, "a/b", "words", ID, &door)).0, "bad_project");
            assert_eq!(code(try_submit(store, "kinas", "", ID, &door)).0, "bad_words");
            assert_eq!(code(try_submit(store, "kinas", "words", "", &door)).0, "bad_request");
        }
        // Project before words before request id.
        let (_o, open) = open();
        assert_eq!(code(try_submit(&open, "a/b", "", "", &door)).0, "bad_project");
        assert_eq!(code(try_submit(&open, "kinas", "", "", &door)).0, "bad_words");
        // The Firstmate engine is refused whatever the address, and says so in its own words.
        let (c, m) = code(try_submit(&fm, "kinas", "words", ID, &door));
        assert_eq!((c, m.as_str()), ("engine_not_ready", "The Hermes engine isn't the engine in use"));
        // Hermes with no address says so and never falls back to the other machine.
        let (c, m) = code(try_submit(&bare, "kinas", "words", ID, &door));
        assert_eq!((c, m.as_str()), ("no_engine_address", crate::readers::crew::engine::NO_ADDRESS));
        assert_eq!(door.times(), 0);
    }

    /// Fails if the target the call goes to is not the engine's own address.
    #[test]
    fn the_call_goes_to_the_engines_address() {
        let (_d, store) = open();
        let door = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK}));
        try_submit(&store, "kinas", "words", ID, &door).unwrap();
        try_allowlist(&store, "kinas", true, &Door::says(json!({"v": 1, "engine": "hermes", "outcome": "changed", "allowlist": ["kinas"]}))).unwrap();
        assert_eq!(door.asked.borrow()[0].0, "engine@203.0.113.25");
    }

    fn info() -> CompanionInfo {
        CompanionInfo { version: "1.0.0".into(), heartbeat_at: NOW }
    }

    /// Fails if a submit is sent while the Mac's own record says the engine's machine is unreachable now, or is held back
    /// while it is only reconnecting, running, or not yet tried: in each refusal the door is never touched.
    #[test]
    fn a_submit_is_refused_at_once_while_the_machine_is_known_unreachable() {
        let door_says = json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK});
        let ask = |setup: &dyn Fn(&Connection, &str), failing_since: Option<i64>| {
            let (_d, store) = open();
            setup(&store.conn(), store.org_id());
            let door = Door::says(door_says.clone());
            let r = submit(&store, "kinas", "words", ID, failing_since, NOW, |t, q| door.call(t, q));
            (r, door.times())
        };
        // Never reached, and failing: unreachable.
        let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap(), None);
        let (c, m) = code(r);
        assert_eq!((c, m.as_str(), calls), ("unreachable", "can't reach lab: timed out", 0));
        // Reached once, long ago, failing for a while: unreachable, in the door's words for why.
        let long_down = |c: &Connection, org: &str| {
            bundle::remember(c, org, "lab", NOW - 600_000, Ok(&info())).unwrap();
            bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::LoginRefused)).unwrap();
        };
        let (r, calls) = ask(&long_down, Some(NOW - 90_000));
        assert_eq!((code(r), calls), (("unreachable", "can't reach lab: login refused".to_string()), 0));
        // The same, after a restart forgot when it began: the last attempt stands in, and that is recent after a success.
        let (r, calls) = ask(&long_down, None);
        assert!(r.is_ok() && calls == 1, "a failure one second old after a success is a blip");
        // A blip after a success is only reconnecting: the call is made.
        let (r, calls) = ask(&long_down, Some(NOW - 5_000));
        assert!(r.is_ok() && calls == 1);
        // 30 seconds exactly is no longer a blip.
        let (r, calls) = ask(&long_down, Some(NOW - 30_000));
        assert_eq!((code(r).0, calls), ("unreachable", 0));
        let (r, calls) = ask(&long_down, Some(NOW - 29_999));
        assert!(r.is_ok() && calls == 1);
        // The door works and the loop is running, or has stopped: still reachable, the call is made.
        let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW, Ok(&info())).unwrap(), None);
        assert!(r.is_ok() && calls == 1);
        let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW, Ok(&CompanionInfo { heartbeat_at: NOW - 120_000, ..info() })).unwrap(), None);
        assert!(r.is_ok() && calls == 1, "a loop that stopped is not a machine that is down");
        // Nothing tried yet: the call is made.
        let (r, calls) = ask(&|_, _| {}, None);
        assert!(r.is_ok() && calls == 1);
        // A code this Kinas does not know still refuses, and still says something.
        let (r, calls) = ask(&|c, org| { c.execute("INSERT INTO vps_reachability (org_id, label, last_attempt_at, reason) VALUES (?1, 'lab', ?2, 'new-code')", rusqlite::params![org, NOW - 1_000]).unwrap(); }, None);
        let (c, m) = code(r);
        assert_eq!((c, m.as_str(), calls), ("unreachable", "can't reach lab: not reachable", 0));
    }

    /// Fails if the allow-list is held back by what a submit is held back by: only a submit is refused at once.
    #[test]
    fn an_allowlist_change_is_not_held_back_by_the_machine_being_unreachable() {
        let (_d, store) = open();
        bundle::remember(&store.conn(), store.org_id(), "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap();
        let door = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "unchanged", "allowlist": []}));
        assert!(try_allowlist(&store, "kinas", false, &door).is_ok());
        assert_eq!(door.times(), 1);
    }

    /// Fails if an allow-list call can start with a project that is not a project name, or without the Hermes engine and its
    /// address, or if those are checked in another order.
    #[test]
    fn an_allowlist_change_refuses_before_any_call() {
        let door = Door::says(json!({}));
        let (_o, open) = open();
        let (_f, fm) = firstmate();
        let (_b, bare) = bare();
        let long = "a".repeat(101);
        for bad in ["", "..", "a/b", "-x", "a b", ".hidden", "a\n", long.as_str()] {
            for store in [&open, &fm, &bare] {
                assert_eq!(code(try_allowlist(store, bad, true, &door)).0, "bad_project", "{bad:?}");
            }
        }
        let (c, m) = code(try_allowlist(&fm, "kinas", true, &door));
        assert_eq!((c, m.as_str()), ("engine_not_ready", "The Hermes engine isn't the engine in use"));
        let (c, m) = code(try_allowlist(&bare, "kinas", false, &door));
        assert_eq!((c, m.as_str()), ("no_engine_address", crate::readers::crew::engine::NO_ADDRESS));
        assert_eq!(door.times(), 0);
        for name in ["a", "A_1", "_x", "a.b-c", &"a".repeat(100)] {
            let ok = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "changed", "allowlist": [name]}));
            assert!(try_allowlist(&open, name, true, &ok).is_ok(), "{name}");
        }
    }

    /// Fails if the store's guard is still held while the door is called (ADR 0005): a reader on another thread must be able to
    /// take it from inside the call.
    #[test]
    fn the_store_is_free_while_the_door_is_called() {
        let (_d, store) = open();
        let store = std::sync::Arc::new(store);
        let free = |store: &std::sync::Arc<Store>| {
            let (tx, rx) = std::sync::mpsc::channel();
            let other = store.clone();
            std::thread::spawn(move || {
                drop(other.conn());
                let _ = tx.send(());
            });
            rx.recv_timeout(std::time::Duration::from_secs(2)).is_ok()
        };
        let seen = std::cell::Cell::new(None);
        submit(&store, "kinas", "words", ID, None, NOW, |_, _| {
            seen.set(Some(free(&store)));
            Ok(json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK}))
        })
        .unwrap();
        assert_eq!(seen.get(), Some(true), "a submit holds the store while it waits for the door");
        seen.set(None);
        set_allowlist(&store, "kinas", true, |_, _| {
            seen.set(Some(free(&store)));
            Ok(json!({"v": 1, "engine": "hermes", "outcome": "changed", "allowlist": []}))
        })
        .unwrap();
        assert_eq!(seen.get(), Some(true), "an allow-list change holds the store while it waits for the door");
    }

    // ----- what goes out -----

    /// Fails if the request id is rewritten, the words are touched, or what is asked differs from one call to the next: the
    /// page makes the id and re-sends the same one after a door failure.
    #[test]
    fn the_same_request_id_goes_out_unchanged_every_time() {
        let (_d, store) = open();
        let words = "  keep my spaces — and my\nnewlines  ";
        let down = Door::fails(Unreachable::TimedOut);
        let first = code(try_submit(&store, "kinas", words, ID, &down));
        assert_eq!(first.0, "unreachable");
        let up = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK}));
        try_submit(&store, "kinas", words, ID, &up).unwrap();
        let again = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "already", "task": TASK}));
        try_submit(&store, "kinas", words, ID, &again).unwrap();
        let line = |d: &Door| d.asked.borrow()[0].1.clone();
        assert_eq!(line(&down), line(&up));
        assert_eq!(line(&up), line(&again));
        assert_eq!(line(&up), format!("{{\"verb\":\"submit-task\",\"project\":\"kinas\",\"words\":{},\"request_id\":\"{ID}\"}}", serde_json::to_string(words).unwrap()));
    }

    /// Fails if a project switch is sent with another project, another direction, or without its confirm.
    #[test]
    fn an_allowlist_request_carries_the_project_the_direction_and_the_confirm() {
        let (_d, store) = open();
        for on in [true, false] {
            let door = Door::says(json!({"v": 1, "engine": "hermes", "outcome": "changed", "allowlist": []}));
            try_allowlist(&store, "kinas", on, &door).unwrap();
            assert_eq!(door.asked.borrow()[0].1, format!("{{\"verb\":\"set-allowlist\",\"project\":\"kinas\",\"on\":{on},\"confirm\":true}}"));
        }
    }

    // ----- what comes back: submit -----

    fn created(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "created", "task": TASK});
        edit(&mut v);
        v
    }

    fn already(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "already", "task": TASK});
        edit(&mut v);
        v
    }

    fn refused(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "refused", "reason": "project-not-allowed", "why": "That project is not on the allow-list."});
        edit(&mut v);
        v
    }

    fn read(v: Value) -> Result<Submitted, CrewError> {
        read_submit(Ok(v), "lab")
    }

    /// Fails if a good reply is changed on its way to the page, or the page gets keys other than the four, or a missing one.
    #[test]
    fn each_good_submit_reply_is_passed_on_as_the_pages_outcome() {
        assert_eq!(read(created(|_| {})).unwrap(), Submitted { outcome: SubmitOutcome::Created, task: Some(TASK.into()), reason: None, why: None });
        assert_eq!(read(already(|_| {})).unwrap(), Submitted { outcome: SubmitOutcome::Already, task: Some(TASK.into()), reason: None, why: None });
        assert_eq!(
            read(refused(|_| {})).unwrap(),
            Submitted { outcome: SubmitOutcome::Refused, task: None, reason: Some("project-not-allowed".into()), why: Some("That project is not on the allow-list.".into()) }
        );
        assert_eq!(serde_json::to_value(read(created(|_| {})).unwrap()).unwrap(), json!({"outcome": "created", "task": TASK, "reason": null, "why": null}));
        assert_eq!(serde_json::to_value(read(already(|_| {})).unwrap()).unwrap(), json!({"outcome": "already", "task": TASK, "reason": null, "why": null}));
        assert_eq!(
            serde_json::to_value(read(refused(|_| {})).unwrap()).unwrap(),
            json!({"outcome": "refused", "task": null, "reason": "project-not-allowed", "why": "That project is not on the allow-list."})
        );
        // A reason is 1 to 40 of a-z and `-`.
        for reason in ["a", "no-room", &"a".repeat(40), "-", "a-"] {
            assert!(read(refused(|v| v["reason"] = json!(reason))).is_ok(), "{reason}");
        }
        // The largest card id the contract allows, and the smallest.
        for task in ["t_00000000", "t_ffffffff", "t_09afaf09"] {
            assert_eq!(read(created(|v| v["task"] = json!(task))).unwrap().task.as_deref(), Some(task));
        }
    }

    /// Fails if a reply that is not exactly the contract's shape is let through to the page.
    #[test]
    fn a_submit_reply_that_is_not_exactly_the_shape_is_the_one_fixed_line() {
        let bad: Vec<(&str, Value)> = vec![
            ("an extra field", created(|v| v["surprise"] = json!(1))),
            ("an extra field on refused", refused(|v| v["surprise"] = json!(1))),
            ("a missing task on created", created(|v| { v.as_object_mut().unwrap().remove("task"); })),
            ("a null task on created", created(|v| v["task"] = Value::Null)),
            ("a missing task on already", already(|v| { v.as_object_mut().unwrap().remove("task"); })),
            ("a task on refused", refused(|v| v["task"] = json!(TASK))),
            ("a null task on refused", refused(|v| v["task"] = Value::Null)),
            ("a reason on created", created(|v| v["reason"] = json!("no-room"))),
            ("a null reason on created", created(|v| v["reason"] = Value::Null)),
            ("a why on created", created(|v| v["why"] = json!("w"))),
            ("a reason on already", already(|v| v["reason"] = json!("no-room"))),
            ("a why on already", already(|v| v["why"] = json!("w"))),
            ("a missing reason on refused", refused(|v| { v.as_object_mut().unwrap().remove("reason"); })),
            ("a null reason on refused", refused(|v| v["reason"] = Value::Null)),
            ("a missing why on refused", refused(|v| { v.as_object_mut().unwrap().remove("why"); })),
            ("a null why on refused", refused(|v| v["why"] = Value::Null)),
            ("a reason with capitals", refused(|v| v["reason"] = json!("No-Room"))),
            ("a reason with a space", refused(|v| v["reason"] = json!("no room"))),
            ("a reason with an underscore", refused(|v| v["reason"] = json!("no_room"))),
            ("a reason with a digit", refused(|v| v["reason"] = json!("no-room2"))),
            ("an empty reason", refused(|v| v["reason"] = json!(""))),
            ("a reason of 41 characters", refused(|v| v["reason"] = json!("a".repeat(41)))),
            ("a reason that is a number", refused(|v| v["reason"] = json!(3))),
            ("a why that is a number", refused(|v| v["why"] = json!(3))),
            ("a why that is a list", refused(|v| v["why"] = json!(["w"]))),
            ("a task that is a number", created(|v| v["task"] = json!(3))),
            ("a task in capitals", created(|v| v["task"] = json!("t_0A1B2C3D"))),
            ("a task too short", created(|v| v["task"] = json!("t_0a1b2c3"))),
            ("a task too long", created(|v| v["task"] = json!("t_0a1b2c3de"))),
            ("a task with a newline", created(|v| v["task"] = json!("t_0a1b2c3d\n"))),
            ("a task that is a path", created(|v| v["task"] = json!("../state"))),
            ("a task that is a Firstmate id", created(|v| v["task"] = json!("live-9c2e"))),
            ("an empty task", created(|v| v["task"] = json!(""))),
            ("another engine", created(|v| v["engine"] = json!("firstmate"))),
            ("no engine", created(|v| { v.as_object_mut().unwrap().remove("engine"); })),
            ("an engine that is not a string", created(|v| v["engine"] = json!(1))),
            ("another version", created(|v| v["v"] = json!(2))),
            ("version zero", created(|v| v["v"] = json!(0))),
            ("a version that is a float", created(|v| v["v"] = json!(1.0))),
            ("a version that is a string", created(|v| v["v"] = json!("1"))),
            ("no version", created(|v| { v.as_object_mut().unwrap().remove("v"); })),
            ("an outcome outside the list", created(|v| v["outcome"] = json!("accepted"))),
            ("an outcome of another verb", created(|v| v["outcome"] = json!("changed"))),
            ("an outcome of decide", created(|v| v["outcome"] = json!("delivered"))),
            ("an outcome in capitals", created(|v| v["outcome"] = json!("Created"))),
            ("an outcome that is not a string", created(|v| v["outcome"] = json!(1))),
            ("a missing outcome", created(|v| { v.as_object_mut().unwrap().remove("outcome"); })),
            ("an allow-list on a submit", created(|v| v["allowlist"] = json!([]))),
            ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
            ("submit-unavailable", json!({"v": 1, "error": "submit-unavailable"})),
            ("submit-failed", json!({"v": 1, "error": "submit-failed"})),
            ("an empty object", json!({})),
            ("not an object", json!([1])),
            ("null", Value::Null),
        ];
        for (name, v) in bad {
            let e = read(v).unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{name}");
        }
    }

    /// Fails if a long sentence is passed on whole or cut inside a character, or a short one touched.
    #[test]
    fn a_long_why_is_clipped_to_240_characters_never_inside_one() {
        let at = |why: String| read(refused(|v| v["why"] = json!(why))).unwrap().why.unwrap();
        assert_eq!(at("é".repeat(241)), "é".repeat(240));
        assert_eq!(at("a".repeat(241)), "a".repeat(240));
        assert_eq!(at("a".repeat(240)), "a".repeat(240));
        assert_eq!(at("a".repeat(239)), "a".repeat(239));
        assert_eq!(at("😀".repeat(500)).chars().count(), 240);
        assert_eq!(at("short".into()), "short");
    }

    /// Fails if a door failure is described in ssh's words, or the companion's exit codes are taken for an answer.
    #[test]
    fn a_door_that_fails_on_a_submit_is_said_in_the_doors_words() {
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let e = read_submit(Err(why), "lab").unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("unreachable", why.words("lab").as_str()));
        }
        // An old companion, or a machine that is not the engine, refuses with exit 2.
        let e = read_submit(Err(Unreachable::CompanionRefused), "lab").unwrap_err();
        assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES));
        // Through the whole chain too: a failing door is `unreachable`, and says nothing of the words.
        let (_d, store) = open();
        let (c, m) = code(try_submit(&store, "kinas", "private words", ID, &Door::fails(Unreachable::TimedOut)));
        assert_eq!((c, m.as_str()), ("unreachable", "can't reach lab: timed out"));
        assert!(!m.contains("private"));
    }

    // ----- what comes back: the allow-list -----

    fn changed(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "changed", "allowlist": ["kinas", "miraside"]});
        edit(&mut v);
        v
    }

    fn unchanged(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "unchanged", "allowlist": ["kinas"]});
        edit(&mut v);
        v
    }

    fn list_refused(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "refused", "reason": "not-a-project", "why": "Hermes has no such project."});
        edit(&mut v);
        v
    }

    fn read_list(v: Value) -> Result<AllowlistChange, CrewError> {
        read_allowlist(Ok(v), "lab")
    }

    /// Fails if a good reply is changed on its way to the page, or the allow-list is reordered or lost.
    #[test]
    fn each_good_allowlist_reply_is_passed_on_as_the_pages_outcome() {
        assert_eq!(
            read_list(changed(|_| {})).unwrap(),
            AllowlistChange { outcome: AllowlistOutcome::Changed, allowlist: vec!["kinas".into(), "miraside".into()], reason: None, why: None }
        );
        assert_eq!(
            read_list(unchanged(|_| {})).unwrap(),
            AllowlistChange { outcome: AllowlistOutcome::Unchanged, allowlist: vec!["kinas".into()], reason: None, why: None }
        );
        assert_eq!(
            read_list(list_refused(|_| {})).unwrap(),
            AllowlistChange { outcome: AllowlistOutcome::Refused, allowlist: vec![], reason: Some("not-a-project".into()), why: Some("Hermes has no such project.".into()) }
        );
        assert_eq!(serde_json::to_value(read_list(changed(|_| {})).unwrap()).unwrap(), json!({"outcome": "changed", "allowlist": ["kinas", "miraside"], "reason": null, "why": null}));
        assert_eq!(serde_json::to_value(read_list(unchanged(|v| v["allowlist"] = json!([]))).unwrap()).unwrap(), json!({"outcome": "unchanged", "allowlist": [], "reason": null, "why": null}));
        assert_eq!(
            serde_json::to_value(read_list(list_refused(|_| {})).unwrap()).unwrap(),
            json!({"outcome": "refused", "allowlist": [], "reason": "not-a-project", "why": "Hermes has no such project."})
        );
        // An empty list is an answer, a full one of 100 is the most, and a name differing in case is another name.
        assert_eq!(read_list(changed(|v| v["allowlist"] = json!([]))).unwrap().allowlist, Vec::<String>::new());
        let hundred: Vec<String> = (0..100).map(|n| format!("p{n}")).collect();
        assert_eq!(read_list(changed(|v| v["allowlist"] = json!(hundred))).unwrap().allowlist, hundred);
        assert_eq!(read_list(changed(|v| v["allowlist"] = json!(["Kinas", "kinas"]))).unwrap().allowlist.len(), 2);
        // A refusal's words are the companion's, clipped as a submit's are.
        assert_eq!(read_list(list_refused(|v| v["why"] = json!("é".repeat(300)))).unwrap().why.unwrap().chars().count(), 240);
    }

    /// Fails if an allow-list reply that is not exactly the contract's shape is let through to the page.
    #[test]
    fn an_allowlist_reply_that_is_not_exactly_the_shape_is_the_one_fixed_line() {
        let hundred_and_one: Vec<String> = (0..101).map(|n| format!("p{n}")).collect();
        let bad: Vec<(&str, Value)> = vec![
            ("an extra field", changed(|v| v["surprise"] = json!(1))),
            ("a task on an allow-list reply", changed(|v| v["task"] = json!(TASK))),
            ("101 names", changed(|v| v["allowlist"] = json!(hundred_and_one))),
            ("a duplicate name", changed(|v| v["allowlist"] = json!(["kinas", "miraside", "kinas"]))),
            ("a name that is a path", changed(|v| v["allowlist"] = json!(["a/b"]))),
            ("a name that is empty", changed(|v| v["allowlist"] = json!([""]))),
            ("a name that starts with a dash", changed(|v| v["allowlist"] = json!(["-x"]))),
            ("a name that is two dots", changed(|v| v["allowlist"] = json!([".."]))),
            ("a name with a space", changed(|v| v["allowlist"] = json!(["a b"]))),
            ("a name of 101 characters", changed(|v| v["allowlist"] = json!(["a".repeat(101)]))),
            ("a name with a newline", changed(|v| v["allowlist"] = json!(["kinas\n"]))),
            ("a name that is a number", changed(|v| v["allowlist"] = json!([3]))),
            ("a name that is null", changed(|v| v["allowlist"] = json!([null]))),
            ("an allow-list that is a string", changed(|v| v["allowlist"] = json!("kinas"))),
            ("an allow-list that is an object", changed(|v| v["allowlist"] = json!({"kinas": true}))),
            ("a null allow-list on changed", changed(|v| v["allowlist"] = Value::Null)),
            ("a missing allow-list on changed", changed(|v| { v.as_object_mut().unwrap().remove("allowlist"); })),
            ("a missing allow-list on unchanged", unchanged(|v| { v.as_object_mut().unwrap().remove("allowlist"); })),
            ("an allow-list on refused", list_refused(|v| v["allowlist"] = json!([]))),
            ("a null allow-list on refused", list_refused(|v| v["allowlist"] = Value::Null)),
            ("a reason on changed", changed(|v| v["reason"] = json!("no-room"))),
            ("a why on changed", changed(|v| v["why"] = json!("w"))),
            ("a reason on unchanged", unchanged(|v| v["reason"] = json!("no-room"))),
            ("a why on unchanged", unchanged(|v| v["why"] = json!("w"))),
            ("a missing reason on refused", list_refused(|v| { v.as_object_mut().unwrap().remove("reason"); })),
            ("a missing why on refused", list_refused(|v| { v.as_object_mut().unwrap().remove("why"); })),
            ("a null why on refused", list_refused(|v| v["why"] = Value::Null)),
            ("a reason with capitals", list_refused(|v| v["reason"] = json!("Not-A-Project"))),
            ("an empty reason", list_refused(|v| v["reason"] = json!(""))),
            ("a reason of 41 characters", list_refused(|v| v["reason"] = json!("a".repeat(41)))),
            ("a reason that is a number", list_refused(|v| v["reason"] = json!(3))),
            ("a why that is a number", list_refused(|v| v["why"] = json!(3))),
            ("another engine", changed(|v| v["engine"] = json!("firstmate"))),
            ("no engine", changed(|v| { v.as_object_mut().unwrap().remove("engine"); })),
            ("another version", changed(|v| v["v"] = json!(2))),
            ("a version that is a float", changed(|v| v["v"] = json!(1.0))),
            ("an outcome outside the list", changed(|v| v["outcome"] = json!("set"))),
            ("an outcome of a submit", changed(|v| v["outcome"] = json!("created"))),
            ("an outcome in capitals", changed(|v| v["outcome"] = json!("Changed"))),
            ("an outcome that is not a string", changed(|v| v["outcome"] = json!(true))),
            ("a missing outcome", changed(|v| { v.as_object_mut().unwrap().remove("outcome"); })),
            ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
            ("allowlist-unavailable", json!({"v": 1, "error": "allowlist-unavailable"})),
            ("allowlist-failed", json!({"v": 1, "error": "allowlist-failed"})),
            ("not an object", json!([1])),
            ("null", Value::Null),
        ];
        for (name, v) in bad {
            let e = read_list(v).unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{name}");
        }
        let hundred: Vec<String> = (0..100).map(|n| format!("p{n}")).collect();
        assert!(read_list(changed(|v| v["allowlist"] = json!(hundred))).is_ok(), "100 names are the most");
    }

    /// Fails if a door failure on an allow-list change is described in ssh's words, or an old companion is taken for an answer.
    #[test]
    fn a_door_that_fails_on_an_allowlist_change_is_said_in_the_doors_words() {
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let e = read_allowlist(Err(why), "lab").unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("unreachable", why.words("lab").as_str()));
        }
        let e = read_allowlist(Err(Unreachable::CompanionRefused), "lab").unwrap_err();
        assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES));
    }

    // ----- the captain's answer (slice 8) -----

    const KEY: &str = "b4-1796590000";
    const NOT_A_QUESTION: &str = "That is not a question of the Hermes engine";

    fn try_answer(store: &Store, task: &str, key: &str, words: &str, id: &str, door: &Door) -> Result<EngineDecision, CrewError> {
        answer(store, task, key, words, id, None, NOW, |t, r| door.call(t, r))
    }

    fn delivered(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "delivered"});
        edit(&mut v);
        v
    }

    fn answered() -> Door {
        Door::says(delivered(|_| {}))
    }

    /// Fails if a key that is not a Hermes question's (`b`, the block count, `-`, the time) can start a call.
    #[test]
    fn only_b_digits_dash_digits_is_a_question_key() {
        for good in ["b4-1796590000", "b0-0", "b1-1", "b1234567890-123456789012", "b4-179659000000"] {
            assert!(answer_key(good), "{good:?}");
        }
        let ready = format!("ready-{}", "0123456789abcdef0123456789abcdef01234567");
        for bad in [
            ready.as_str(), "", "b", "b4", "b4-", "b-1", "B4-1", "b4-1\n", "\nb4-1", " b4-1", "b4-1 ", "b4_1", "b4--1", "b4-1-2", "bx-1", "b4-x", "b4-1a",
            "b12345678901-1", "b4-1234567890123", "b١-1", "b4-١", "b+4-1", "b4-+1", "b4-1\0", "57", "api-shape", "t_0a1b2c3d",
        ] {
            assert!(!answer_key(bad), "{bad:?}");
        }
    }

    /// Fails if a call can start with a task that is not a card id, a key that is not a question's, words that are empty, too long
    /// or holding a NUL, or a request id the companion would refuse; each says so in its own words, and the door is never touched.
    #[test]
    fn an_answer_refuses_bad_input_before_any_call() {
        let (_d, store) = open();
        let door = answered();
        for bad in ["", "t_0A1B2C3D", "../x", "t_0a1b2c3", "t_0a1b2c3de", "t_0a1b2c3d\n", "live-9c2e", "t_0a1b2c3g"] {
            let (c, m) = code(try_answer(&store, bad, KEY, "words", ID, &door));
            assert_eq!((c, m.as_str()), ("bad_task", NOT_A_QUESTION), "{bad:?}");
        }
        let ready = format!("ready-{}", "0123456789abcdef0123456789abcdef01234567");
        for bad in [ready.as_str(), "", "b", "b4", "b4-", "b-1", "B4-1", "b4-1\n", "b12345678901-1", "b4-1234567890123"] {
            let (c, m) = code(try_answer(&store, TASK, bad, "words", ID, &door));
            assert_eq!((c, m.as_str()), ("bad_task", NOT_A_QUESTION), "{bad:?}");
        }
        let multi_over = "é".repeat(4097); // 8194 bytes in 4097 characters
        let over = "a".repeat(8193);
        let (c, m) = code(try_answer(&store, TASK, KEY, "", ID, &door));
        assert_eq!((c, m.as_str()), ("bad_words", "Say what the answer is"));
        for bad in [over.as_str(), multi_over.as_str()] {
            let (c, m) = code(try_answer(&store, TASK, KEY, bad, ID, &door));
            assert_eq!((c, m.as_str()), ("bad_words", "An answer is at most 8192 bytes"), "{}", bad.len());
        }
        for bad in ["a\0b", "\0", "ends\0"] {
            let (c, m) = code(try_answer(&store, TASK, KEY, bad, ID, &door));
            assert_eq!((c, m.as_str()), ("bad_words", "An answer can't hold a NUL character"), "{bad:?}");
        }
        let long_id = "a".repeat(97);
        for bad in ["", "-a", ".a", "a b", "a/b", "a\n", "é", long_id.as_str()] {
            let (c, m) = code(try_answer(&store, TASK, KEY, "words", bad, &door));
            assert_eq!((c, m.as_str()), ("bad_request", "That is not a request of the Hermes engine"), "{bad:?}");
        }
        assert_eq!(door.times(), 0, "no call was made");
        // The limits themselves are allowed: 8192 bytes, in one byte or two a character, and anything but a NUL.
        let ok = answered();
        let eight_k = "a".repeat(8192);
        let multi_ok = "é".repeat(4096);
        for words in [eight_k.as_str(), multi_ok.as_str(), "a", " ", "line one\nline two\ttabbed\r\n", "emoji 😀", "bell \u{7} esc \u{1b} del \u{7f}"] {
            assert!(try_answer(&store, TASK, KEY, words, ID, &ok).is_ok(), "{:?}", words.len());
        }
        assert_eq!(ok.times(), 7);
    }

    /// Fails if the checks run in another order: the input is judged first with no store read at all (a store that would
    /// refuse for its engine says the input's code), then the engine, then its address, then whether the machine is known down.
    #[test]
    fn an_answer_checks_the_input_then_the_engine_then_the_address() {
        let door = answered();
        let (_f, fm) = firstmate();
        let (_b, bare) = bare();
        for store in [&fm, &bare] {
            assert_eq!(code(try_answer(store, "nope", KEY, "words", ID, &door)).0, "bad_task");
            assert_eq!(code(try_answer(store, TASK, "b4", "words", ID, &door)).0, "bad_task");
            assert_eq!(code(try_answer(store, TASK, KEY, "", ID, &door)).0, "bad_words");
            assert_eq!(code(try_answer(store, TASK, KEY, "words", "", &door)).0, "bad_request");
        }
        // Task and key before words before request id.
        let (_o, open) = open();
        assert_eq!(code(try_answer(&open, "nope", "b4", "", "", &door)).0, "bad_task");
        assert_eq!(code(try_answer(&open, TASK, "b4", "", "", &door)).0, "bad_task");
        assert_eq!(code(try_answer(&open, TASK, KEY, "", "", &door)).0, "bad_words");
        assert_eq!(code(try_answer(&open, TASK, KEY, "a\0", "-", &door)).0, "bad_words");
        // The Firstmate engine is refused whatever the address, and says so in its own words.
        let (c, m) = code(try_answer(&fm, TASK, KEY, "words", ID, &door));
        assert_eq!((c, m.as_str()), ("engine_not_ready", "The Hermes engine isn't the engine in use"));
        // Hermes with no address says so and never falls back to the other machine.
        let (c, m) = code(try_answer(&bare, TASK, KEY, "words", ID, &door));
        assert_eq!((c, m.as_str()), ("no_engine_address", crate::readers::crew::engine::NO_ADDRESS));
        // A machine known down is judged after the engine and the address: no engine, no address say so first.
        for store in [&fm, &bare] {
            bundle::remember(&store.conn(), store.org_id(), "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap();
        }
        assert_eq!(code(try_answer(&fm, TASK, KEY, "words", ID, &door)).0, "engine_not_ready");
        assert_eq!(code(try_answer(&bare, TASK, KEY, "words", ID, &door)).0, "no_engine_address");
        assert_eq!(door.times(), 0);
    }

    /// Fails if the target the call goes to is not the engine's own address.
    #[test]
    fn an_answer_goes_to_the_engines_address() {
        let (_d, store) = open();
        let door = answered();
        try_answer(&store, TASK, KEY, "words", ID, &door).unwrap();
        assert_eq!(door.asked.borrow()[0].0, "engine@203.0.113.25");
    }

    /// PRD rule 18 / ADR 0033: an answer is refused at once, in the door's words, while the Mac's own record says the machine is
    /// unreachable now, and is never held on this Mac; while it is only reconnecting, running or not yet tried, the call is made.
    #[test]
    fn an_answer_is_refused_at_once_while_the_machine_is_known_unreachable() {
        let ask = |setup: &dyn Fn(&Connection, &str), failing_since: Option<i64>| {
            let (_d, store) = open();
            setup(&store.conn(), store.org_id());
            let door = answered();
            let r = answer(&store, TASK, KEY, "words", ID, failing_since, NOW, |t, q| door.call(t, q));
            (r, door.times())
        };
        let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap(), None);
        let (c, m) = code(r);
        assert_eq!((c, m.as_str(), calls), ("unreachable", "can't reach lab: timed out", 0));
        let long_down = |c: &Connection, org: &str| {
            bundle::remember(c, org, "lab", NOW - 600_000, Ok(&info())).unwrap();
            bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::LoginRefused)).unwrap();
        };
        let (r, calls) = ask(&long_down, Some(NOW - 90_000));
        assert_eq!((code(r), calls), (("unreachable", "can't reach lab: login refused".to_string()), 0));
        let (r, calls) = ask(&long_down, Some(NOW - 5_000));
        assert!(r.is_ok() && calls == 1, "a blip after a success is only reconnecting");
        let (r, calls) = ask(&long_down, Some(NOW - 30_000));
        assert_eq!((code(r).0, calls), ("unreachable", 0));
        let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW, Ok(&info())).unwrap(), None);
        assert!(r.is_ok() && calls == 1);
        let (r, calls) = ask(&|_, _| {}, None);
        assert!(r.is_ok() && calls == 1, "nothing tried yet: the call is made");
        // The refusal never says the words.
        let (_d, store) = open();
        bundle::remember(&store.conn(), store.org_id(), "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap();
        let door = answered();
        let (_, m) = code(answer(&store, TASK, KEY, "private words", ID, None, NOW, |t, q| door.call(t, q)));
        assert!(!m.contains("private"));
    }

    /// Fails if the store's guard is still held while the door is called (ADR 0005).
    #[test]
    fn the_store_is_free_while_an_answer_waits_for_the_door() {
        let (_d, store) = open();
        let store = std::sync::Arc::new(store);
        let seen = std::cell::Cell::new(None);
        answer(&store, TASK, KEY, "words", ID, None, NOW, |_, _| {
            let (tx, rx) = std::sync::mpsc::channel();
            let other = store.clone();
            std::thread::spawn(move || {
                drop(other.conn());
                let _ = tx.send(());
            });
            seen.set(Some(rx.recv_timeout(std::time::Duration::from_secs(2)).is_ok()));
            Ok(delivered(|_| {}))
        })
        .unwrap();
        assert_eq!(seen.get(), Some(true), "an answer holds the store while it waits for the door");
    }

    /// Fails if the request id is rewritten, the words are touched, or what is asked differs from one call to the next: the
    /// page makes the id and re-sends the same one after a door failure, with the same words, byte for byte.
    #[test]
    fn the_same_request_id_and_the_same_words_go_out_unchanged_every_time() {
        let (_d, store) = open();
        let words = "  keep my spaces — and my\nnewlines\r\n\u{a0}nbsp \t tab \"quoted\" \\ back 😀  ";
        let down = Door::fails(Unreachable::TimedOut);
        assert_eq!(code(try_answer(&store, TASK, KEY, words, ID, &down)).0, "unreachable");
        let up = answered();
        try_answer(&store, TASK, KEY, words, ID, &up).unwrap();
        let again = Door::says(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("That was answered a moment ago."); }));
        try_answer(&store, TASK, KEY, words, ID, &again).unwrap();
        let line = |d: &Door| d.asked.borrow()[0].1.clone();
        assert_eq!(line(&down), line(&up));
        assert_eq!(line(&up), line(&again));
        let expected = format!("{{\"verb\":\"decide\",\"task\":\"{TASK}\",\"key\":\"{KEY}\",\"kind\":\"answer\",\"words\":{},\"request_id\":\"{ID}\",\"from\":\"mac\"}}", serde_json::to_string(words).unwrap());
        assert_eq!(line(&up), expected);
        let sent: Value = serde_json::from_str(&line(&up)).unwrap();
        assert_eq!(sent["words"].as_str(), Some(words), "the words survive byte for byte");
        // A request id with capitals, dots, underscores and colons is the page's too, and goes out as it came.
        for id in ["Mac-1796590000000-A.B_c:D", "A", "ABC-DEF", "9Z"] {
            let door = answered();
            try_answer(&store, TASK, KEY, "words", id, &door).unwrap();
            let sent: Value = serde_json::from_str(&door.asked.borrow()[0].1).unwrap();
            assert_eq!(sent["request_id"].as_str(), Some(id), "{id}");
        }
    }

    fn read_answer(v: Value) -> Result<EngineDecision, CrewError> {
        let (_d, store) = open();
        answer(&store, TASK, KEY, "words", ID, None, NOW, |_, _| Ok(v))
    }

    /// Fails if a good reply is changed on its way to the page, or the page gets keys other than the three, or a missing one.
    #[test]
    fn each_good_answer_reply_is_passed_on_as_the_pages_outcome() {
        let d = |v: Value| read_answer(v).unwrap();
        assert_eq!(d(delivered(|_| {})), EngineDecision { outcome: DecideOutcome::Delivered, reason: None, why: None });
        assert_eq!(
            d(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("That was answered a moment ago."); })),
            EngineDecision { outcome: DecideOutcome::Already, reason: None, why: Some("That was answered a moment ago.".into()) }
        );
        assert_eq!(
            d(delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("That question is not open any more."); })),
            EngineDecision { outcome: DecideOutcome::NotOpen, reason: None, why: Some("That question is not open any more.".into()) }
        );
        assert_eq!(
            d(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("not-a-question"); v["why"] = json!("That card is not waiting for an answer."); })),
            EngineDecision { outcome: DecideOutcome::Refused, reason: Some("not-a-question".into()), why: Some("That card is not waiting for an answer.".into()) }
        );
        assert_eq!(serde_json::to_value(d(delivered(|_| {}))).unwrap(), json!({"outcome": "delivered", "reason": null, "why": null}));
        assert_eq!(
            serde_json::to_value(d(delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); }))).unwrap(),
            json!({"outcome": "not_open", "reason": null, "why": "w"})
        );
        assert_eq!(
            serde_json::to_value(d(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("no-room"); v["why"] = json!("w"); }))).unwrap(),
            json!({"outcome": "refused", "reason": "no-room", "why": "w"})
        );
        // A refusal's sentence is clipped to 240 characters, never inside one.
        let long = d(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("a"); v["why"] = json!("é".repeat(300)); }));
        assert_eq!(long.why.unwrap().chars().count(), 240);
    }

    /// Fails if a reply that is not exactly the shape is let through to the page (the battery of Approve's, for an answer).
    #[test]
    fn an_answer_reply_that_is_not_exactly_the_shape_is_the_one_fixed_line() {
        let refused = |f: &dyn Fn(&mut Value)| {
            delivered(|v| {
                v["outcome"] = json!("refused");
                v["reason"] = json!("not-a-question");
                v["why"] = json!("That card is not waiting for an answer.");
                f(v);
            })
        };
        let bad: Vec<(&str, Value)> = vec![
            ("an extra field", delivered(|v| v["surprise"] = json!(1))),
            ("a task on delivered", delivered(|v| v["task"] = json!(TASK))),
            ("a missing reason on refused", refused(&|v| { v.as_object_mut().unwrap().remove("reason"); })),
            ("a null reason on refused", refused(&|v| v["reason"] = Value::Null)),
            ("a missing why on refused", refused(&|v| { v.as_object_mut().unwrap().remove("why"); })),
            ("a reason on delivered", delivered(|v| v["reason"] = json!("not-a-question"))),
            ("a null reason on delivered", delivered(|v| v["reason"] = Value::Null)),
            ("a reason on already", delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("w"); v["reason"] = json!("x"); })),
            ("a reason on not_open", delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); v["reason"] = json!("x"); })),
            ("a why on delivered", delivered(|v| v["why"] = json!("w"))),
            ("no why on already", delivered(|v| v["outcome"] = json!("already"))),
            ("no why on not_open", delivered(|v| v["outcome"] = json!("not_open"))),
            ("a reason with capitals", refused(&|v| v["reason"] = json!("Not-A-Question"))),
            ("a reason with a space", refused(&|v| v["reason"] = json!("not a question"))),
            ("a reason with an underscore", refused(&|v| v["reason"] = json!("not_a_question"))),
            ("an empty reason", refused(&|v| v["reason"] = json!(""))),
            ("a reason of 41 characters", refused(&|v| v["reason"] = json!("a".repeat(41)))),
            ("a reason that is a number", refused(&|v| v["reason"] = json!(3))),
            ("a why that is a number", refused(&|v| v["why"] = json!(3))),
            ("a null why on refused", refused(&|v| v["why"] = Value::Null)),
            ("another engine", delivered(|v| v["engine"] = json!("firstmate"))),
            ("no engine", delivered(|v| { v.as_object_mut().unwrap().remove("engine"); })),
            ("another version", delivered(|v| v["v"] = json!(2))),
            ("no version", delivered(|v| { v.as_object_mut().unwrap().remove("v"); })),
            ("an outcome outside the list", delivered(|v| v["outcome"] = json!("answered"))),
            ("an outcome of submit", delivered(|v| v["outcome"] = json!("created"))),
            ("an outcome in capitals", delivered(|v| v["outcome"] = json!("Delivered"))),
            ("an outcome that is not a string", delivered(|v| v["outcome"] = json!(1))),
            ("a missing outcome", delivered(|v| { v.as_object_mut().unwrap().remove("outcome"); })),
            ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
            ("decide-unavailable", json!({"v": 1, "error": "decide-unavailable"})),
            ("decide-failed", json!({"v": 1, "error": "decide-failed"})),
            ("an empty object", json!({})),
            ("not an object", json!([1])),
            ("null", Value::Null),
        ];
        for (name, v) in bad {
            let e = read_answer(v).unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{name}");
        }
        let (_d, store) = open();
        let door = Door::fails(Unreachable::CompanionRefused);
        let (c, m) = code(try_answer(&store, TASK, KEY, "words", ID, &door));
        assert_eq!((c, m.as_str()), ("not_hermes", NOT_HERMES), "an old companion's exit 2");
    }

    /// Fails if a door failure is described in ssh's words, or says anything of the words.
    #[test]
    fn a_door_that_fails_on_an_answer_is_said_in_the_doors_words() {
        let (_d, store) = open();
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let (c, m) = code(try_answer(&store, TASK, KEY, "private words", ID, &Door::fails(why)));
            assert_eq!((c, m.as_str()), ("unreachable", why.words("lab").as_str()));
            assert!(!m.contains("private"));
        }
    }

    /// Fails if the pages are told to read again after a refusal, or are not told after a delivery, an old answer or a stale
    /// question; only a delivery or an old answer (the item leaves) asks the readers for a reading now.
    #[test]
    fn what_the_pages_are_told_after_an_answer() {
        assert_eq!(after_an_answer(DecideOutcome::Delivered), (true, true));
        assert_eq!(after_an_answer(DecideOutcome::Already), (true, true));
        assert_eq!(after_an_answer(DecideOutcome::NotOpen), (true, false));
        assert_eq!(after_an_answer(DecideOutcome::Refused), (false, false));
    }

    // ----- Deny, Escalate and Retry (slice 9) -----

    const READY: &str = "ready-0123456789abcdef0123456789abcdef01234567";
    const NOT_A_DECISION: &str = "That is not a decision of the Hermes engine";
    const NOT_A_HELD_CARD: &str = "That is not a held card of the Hermes engine";
    const LOOPED: &str = "That card is held in a loop: nothing here can restart it";

    #[derive(Clone, Copy, Debug)]
    enum Verb {
        Deny,
        Escalate,
        Retry,
    }
    const VERBS: [Verb; 3] = [Verb::Deny, Verb::Escalate, Verb::Retry];

    impl Verb {
        /// The key this verb acts on: a ready pull request's for Deny, a held block's for the other two.
        fn key(self) -> &'static str {
            match self {
                Verb::Deny => READY,
                _ => KEY,
            }
        }
        fn kind(self) -> &'static str {
            match self {
                Verb::Deny => "deny",
                Verb::Escalate => "escalate",
                Verb::Retry => "retry",
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn verb_with(store: &Store, verb: Verb, task: &str, key: &str, words: &str, id: &str, failing_since: Option<i64>, call: impl FnOnce(&str, &Request) -> Result<Value, Unreachable>) -> Result<EngineDecision, CrewError> {
        match verb {
            Verb::Deny => deny(store, task, key, words, id, failing_since, NOW, call),
            Verb::Escalate => escalate(store, task, key, id, failing_since, NOW, call),
            Verb::Retry => retry(store, task, key, id, failing_since, NOW, call),
        }
    }

    fn try_verb(store: &Store, verb: Verb, task: &str, key: &str, words: &str, id: &str, door: &Door) -> Result<EngineDecision, CrewError> {
        verb_with(store, verb, task, key, words, id, None, |t, r| door.call(t, r))
    }

    fn try_good(store: &Store, verb: Verb, door: &Door) -> Result<EngineDecision, CrewError> {
        try_verb(store, verb, TASK, verb.key(), "a note", ID, door)
    }

    /// Fails if a loop key (`l`, a count, `-`, a time) is not told from a block key, or anything else is taken for one.
    #[test]
    fn only_l_digits_dash_digits_is_a_loop_key() {
        for good in ["l4-1796590000", "l0-0", "l1234567890-123456789012"] {
            assert!(loop_key(good), "{good:?}");
            assert!(!answer_key(good), "a loop key is never a block key: {good:?}");
        }
        for bad in [KEY, READY, "", "l", "l4", "l4-", "l-1", "L4-1", "l4-1\n", " l4-1", "l4_1", "l4-1-2", "lx-1", "l12345678901-1", "l4-1234567890123", "l\u{661}-1"] {
            assert!(!loop_key(bad), "{bad:?}");
        }
    }

    /// Fails if a Deny can start a call with a task that is not a card id, a key that is not a ready pull request's (a block
    /// key and a loop key included), a note that is empty, too long or holding a NUL, or a request id the companion would refuse;
    /// each says so in its own words and the door is never touched.
    #[test]
    fn a_deny_refuses_bad_input_before_any_call() {
        let (_d, store) = open();
        let door = answered();
        for bad in ["", "t_0A1B2C3D", "../x", "t_0a1b2c3", "t_0a1b2c3de", "t_0a1b2c3d\n", "live-9c2e", "t_0a1b2c3g"] {
            let (c, m) = code(try_verb(&store, Verb::Deny, bad, READY, "note", ID, &door));
            assert_eq!((c, m.as_str()), ("bad_task", NOT_A_DECISION), "{bad:?}");
        }
        for bad in [
            KEY, "b4-1796590000", "l4-1796590000", "", "ready-", "57", "ready-0123456789abcdef0123456789abcdef0123456", "ready-0123456789abcdef0123456789abcdef012345678",
            "ready-0123456789ABCDEF0123456789abcdef01234567", "ready-0123456789abcdef0123456789abcdef01234567\n", " ready-0123456789abcdef0123456789abcdef01234567",
        ] {
            let (c, m) = code(try_verb(&store, Verb::Deny, TASK, bad, "note", ID, &door));
            assert_eq!((c, m.as_str()), ("bad_task", NOT_A_DECISION), "{bad:?}");
        }
        let multi_over = "é".repeat(4097); // 8194 bytes in 4097 characters
        let over = "a".repeat(8193);
        let (c, m) = code(try_verb(&store, Verb::Deny, TASK, READY, "", ID, &door));
        assert_eq!((c, m.as_str()), ("bad_words", "Say what should change"));
        for bad in [over.as_str(), multi_over.as_str()] {
            let (c, m) = code(try_verb(&store, Verb::Deny, TASK, READY, bad, ID, &door));
            assert_eq!((c, m.as_str()), ("bad_words", "A note is at most 8192 bytes"), "{}", bad.len());
        }
        for bad in ["a\0b", "\0", "ends\0"] {
            let (c, m) = code(try_verb(&store, Verb::Deny, TASK, READY, bad, ID, &door));
            assert_eq!((c, m.as_str()), ("bad_words", "A note can't hold a NUL character"), "{bad:?}");
        }
        let long_id = "a".repeat(97);
        for bad in ["", "-a", ".a", "a b", "a/b", "a\n", "é", long_id.as_str()] {
            let (c, m) = code(try_verb(&store, Verb::Deny, TASK, READY, "note", bad, &door));
            assert_eq!((c, m.as_str()), ("bad_request", "That is not a request of the Hermes engine"), "{bad:?}");
        }
        assert_eq!(door.times(), 0, "no call was made");
        // The limits themselves are allowed, exactly as an answer's are.
        let ok = answered();
        let eight_k = "a".repeat(8192);
        let multi_ok = "é".repeat(4096);
        for words in [eight_k.as_str(), multi_ok.as_str(), "a", " ", "line one\nline two\ttabbed\r\n", "emoji 😀"] {
            assert!(try_verb(&store, Verb::Deny, TASK, READY, words, ID, &ok).is_ok(), "{:?}", words.len());
        }
        assert_eq!(ok.times(), 6);
    }

    /// Fails if Escalate or Retry can start a call with a task that is not a card id, a key that is not a held block's (a ready
    /// key, a malformed key, a loop key), or a request id the companion would refuse; a loop key is refused in its own words
    /// (Hermes refuses unblock on those cards), and the door is never touched.
    #[test]
    fn escalate_and_retry_refuse_bad_input_before_any_call() {
        let (_d, store) = open();
        let door = answered();
        for verb in [Verb::Escalate, Verb::Retry] {
            for bad in ["", "t_0A1B2C3D", "../x", "t_0a1b2c3", "t_0a1b2c3de", "t_0a1b2c3d\n", "live-9c2e", "t_0a1b2c3g"] {
                let (c, m) = code(try_verb(&store, verb, bad, KEY, "", ID, &door));
                assert_eq!((c, m.as_str()), ("bad_task", NOT_A_HELD_CARD), "{verb:?} {bad:?}");
            }
            for bad in [READY, "", "b", "b4", "b4-", "b-1", "B4-1", "b4-1\n", "b12345678901-1", "b4-1234567890123", "57", "t_0a1b2c3d"] {
                let (c, m) = code(try_verb(&store, verb, TASK, bad, "", ID, &door));
                assert_eq!((c, m.as_str()), ("bad_task", NOT_A_HELD_CARD), "{verb:?} {bad:?}");
            }
            for loop_key in ["l4-1796590000", "l0-0", "l1234567890-123456789012"] {
                let (c, m) = code(try_verb(&store, verb, TASK, loop_key, "", ID, &door));
                assert_eq!((c, m.as_str()), ("bad_task", LOOPED), "{verb:?} {loop_key:?}");
            }
            let long_id = "a".repeat(97);
            for bad in ["", "-a", ".a", "a b", "a/b", "a\n", "é", long_id.as_str()] {
                let (c, m) = code(try_verb(&store, verb, TASK, KEY, "", bad, &door));
                assert_eq!((c, m.as_str()), ("bad_request", "That is not a request of the Hermes engine"), "{verb:?} {bad:?}");
            }
        }
        assert_eq!(door.times(), 0, "no call was made");
        for verb in [Verb::Escalate, Verb::Retry] {
            let ok = answered();
            assert!(try_verb(&store, verb, TASK, "b1234567890-123456789012", "", ID, &ok).is_ok());
            assert!(try_verb(&store, verb, TASK, "b0-0", "", ID, &ok).is_ok());
            assert_eq!(ok.times(), 2);
        }
    }

    /// Fails if the checks run in another order: the input first with no store read at all, then the engine, then its address,
    /// then whether the machine is known down. For Deny the key then the note then the request id; for the others the key then
    /// the request id.
    #[test]
    fn deny_escalate_and_retry_check_the_input_then_the_engine_then_the_address() {
        let door = answered();
        let (_f, fm) = firstmate();
        let (_b, bare) = bare();
        let (_o, open) = open();
        for verb in VERBS {
            for store in [&fm, &bare] {
                assert_eq!(code(try_verb(store, verb, "nope", verb.key(), "note", ID, &door)).0, "bad_task", "{verb:?}");
                assert_eq!(code(try_verb(store, verb, TASK, "b4", "note", ID, &door)).0, "bad_task", "{verb:?}");
                assert_eq!(code(try_verb(store, verb, TASK, verb.key(), "note", "", &door)).0, "bad_request", "{verb:?}");
            }
            // Task and key before the request id.
            assert_eq!(code(try_verb(&open, verb, "nope", "x", "", "", &door)).0, "bad_task", "{verb:?}");
            assert_eq!(code(try_verb(&open, verb, TASK, "x", "", "", &door)).0, "bad_task", "{verb:?}");
            // The Firstmate engine is refused whatever the address, and says so in its own words.
            let (c, m) = code(try_verb(&fm, verb, TASK, verb.key(), "note", ID, &door));
            assert_eq!((c, m.as_str()), ("engine_not_ready", "The Hermes engine isn't the engine in use"), "{verb:?}");
            // Hermes with no address says so and never falls back to the other machine.
            let (c, m) = code(try_verb(&bare, verb, TASK, verb.key(), "note", ID, &door));
            assert_eq!((c, m.as_str()), ("no_engine_address", crate::readers::crew::engine::NO_ADDRESS), "{verb:?}");
        }
        // Deny's note is judged after the key and before the request id.
        assert_eq!(code(try_verb(&open, Verb::Deny, "nope", "x", "", "", &door)).0, "bad_task");
        assert_eq!(code(try_verb(&open, Verb::Deny, TASK, READY, "", "", &door)).0, "bad_words");
        assert_eq!(code(try_verb(&open, Verb::Deny, TASK, READY, "a\0", "-", &door)).0, "bad_words");
        assert_eq!(code(try_verb(&open, Verb::Deny, TASK, READY, "note", "-", &door)).0, "bad_request");
        // A machine known down is judged after the engine and the address.
        for store in [&fm, &bare] {
            bundle::remember(&store.conn(), store.org_id(), "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap();
        }
        for verb in VERBS {
            assert_eq!(code(try_verb(&fm, verb, TASK, verb.key(), "note", ID, &door)).0, "engine_not_ready", "{verb:?}");
            assert_eq!(code(try_verb(&bare, verb, TASK, verb.key(), "note", ID, &door)).0, "no_engine_address", "{verb:?}");
        }
        assert_eq!(door.times(), 0);
    }

    /// Fails if the target the call goes to is not the engine's own address.
    #[test]
    fn deny_escalate_and_retry_go_to_the_engines_address() {
        for verb in VERBS {
            let (_d, store) = open();
            let door = answered();
            try_good(&store, verb, &door).unwrap();
            assert_eq!(door.asked.borrow()[0].0, "engine@203.0.113.25", "{verb:?}");
        }
    }

    /// PRD rule 18: each of the three is refused at once, in the door's words, while the Mac's own record says the machine is
    /// unreachable now, and never held on this Mac; while it is only reconnecting, running or not yet tried, the call is made.
    #[test]
    fn deny_escalate_and_retry_are_refused_at_once_while_the_machine_is_known_unreachable() {
        for verb in VERBS {
            let ask = |setup: &dyn Fn(&Connection, &str), failing_since: Option<i64>| {
                let (_d, store) = open();
                setup(&store.conn(), store.org_id());
                let door = answered();
                let r = verb_with(&store, verb, TASK, verb.key(), "private words", ID, failing_since, |t, q| door.call(t, q));
                (r, door.times())
            };
            let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap(), None);
            let (c, m) = code(r);
            assert_eq!((c, m.as_str(), calls), ("unreachable", "can't reach lab: timed out", 0), "{verb:?}");
            assert!(!m.contains("private"));
            let long_down = |c: &Connection, org: &str| {
                bundle::remember(c, org, "lab", NOW - 600_000, Ok(&info())).unwrap();
                bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::LoginRefused)).unwrap();
            };
            let (r, calls) = ask(&long_down, Some(NOW - 90_000));
            assert_eq!((code(r), calls), (("unreachable", "can't reach lab: login refused".to_string()), 0), "{verb:?}");
            let (r, calls) = ask(&long_down, Some(NOW - 5_000));
            assert!(r.is_ok() && calls == 1, "{verb:?}: a blip after a success is only reconnecting");
            let (r, calls) = ask(&|c, org| bundle::remember(c, org, "lab", NOW, Ok(&info())).unwrap(), None);
            assert!(r.is_ok() && calls == 1, "{verb:?}");
            let (r, calls) = ask(&|_, _| {}, None);
            assert!(r.is_ok() && calls == 1, "{verb:?}: nothing tried yet: the call is made");
        }
    }

    /// Fails if the store's guard is still held while the door is called (ADR 0005).
    #[test]
    fn the_store_is_free_while_deny_escalate_and_retry_wait_for_the_door() {
        for verb in VERBS {
            let (_d, store) = open();
            let store = std::sync::Arc::new(store);
            let seen = std::cell::Cell::new(None);
            verb_with(&store, verb, TASK, verb.key(), "note", ID, None, |_, _| {
                let (tx, rx) = std::sync::mpsc::channel();
                let other = store.clone();
                std::thread::spawn(move || {
                    drop(other.conn());
                    let _ = tx.send(());
                });
                seen.set(Some(rx.recv_timeout(std::time::Duration::from_secs(2)).is_ok()));
                Ok(delivered(|_| {}))
            })
            .unwrap();
            assert_eq!(seen.get(), Some(true), "{verb:?} holds the store while it waits for the door");
        }
    }

    /// Fails if the exact line on the wire is not the golden one, or differs from one call to the next: the request id is the
    /// page's and the note goes out byte for byte, after a door failure and after a delivery alike.
    #[test]
    fn the_wire_line_of_each_is_the_golden_one_and_the_same_every_time() {
        let (_d, store) = open();
        let words = "  keep my spaces — and my\nnewlines\r\n\u{a0}nbsp \t tab \"quoted\" \\ back 😀  ";
        let line = |d: &Door| d.asked.borrow()[0].1.clone();
        for verb in VERBS {
            let down = Door::fails(Unreachable::TimedOut);
            assert_eq!(code(try_verb(&store, verb, TASK, verb.key(), words, ID, &down)).0, "unreachable");
            let up = answered();
            try_verb(&store, verb, TASK, verb.key(), words, ID, &up).unwrap();
            let again = Door::says(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("That was done a moment ago."); }));
            try_verb(&store, verb, TASK, verb.key(), words, ID, &again).unwrap();
            assert_eq!(line(&down), line(&up), "{verb:?}");
            assert_eq!(line(&up), line(&again), "{verb:?}");
            let expected = match verb {
                Verb::Deny => format!("{{\"verb\":\"decide\",\"task\":\"{TASK}\",\"key\":\"{READY}\",\"kind\":\"deny\",\"words\":{},\"request_id\":\"{ID}\",\"from\":\"mac\"}}", serde_json::to_string(words).unwrap()),
                _ => format!("{{\"verb\":\"decide\",\"task\":\"{TASK}\",\"key\":\"{KEY}\",\"kind\":\"{}\",\"request_id\":\"{ID}\",\"from\":\"mac\"}}", verb.kind()),
            };
            assert_eq!(line(&up), expected, "{verb:?}");
            let sent: Value = serde_json::from_str(&line(&up)).unwrap();
            match verb {
                Verb::Deny => assert_eq!(sent["words"].as_str(), Some(words), "the note survives byte for byte"),
                _ => assert!(sent.get("words").is_none(), "{verb:?} says nothing to the worker"),
            }
            assert_eq!((up.times(), again.times(), down.times()), (1, 1, 1), "{verb:?}: one call each");
            // A request id with capitals, dots, underscores and colons is the page's too, and goes out as it came.
            for id in ["Mac-1796590000000-A.B_c:D", "A", "ABC-DEF", "9Z"] {
                let door = answered();
                try_verb(&store, verb, TASK, verb.key(), "note", id, &door).unwrap();
                let sent: Value = serde_json::from_str(&line(&door)).unwrap();
                assert_eq!(sent["request_id"].as_str(), Some(id), "{verb:?} {id}");
            }
        }
    }

    /// Fails if a good reply is changed on its way to the page, or a reply that is not exactly the shape is let through, for
    /// each of the three (the battery of an answer's, with the same reader).
    #[test]
    fn deny_escalate_and_retry_read_the_reply_as_an_answer_does() {
        for verb in VERBS {
            let read = |v: Value| {
                let (_d, store) = open();
                verb_with(&store, verb, TASK, verb.key(), "note", ID, None, |_, _| Ok(v))
            };
            assert_eq!(read(delivered(|_| {})).unwrap(), EngineDecision { outcome: DecideOutcome::Delivered, reason: None, why: None });
            assert_eq!(
                read(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("Done a moment ago."); })).unwrap(),
                EngineDecision { outcome: DecideOutcome::Already, reason: None, why: Some("Done a moment ago.".into()) }
            );
            assert_eq!(
                read(delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("That card is not held any more."); })).unwrap(),
                EngineDecision { outcome: DecideOutcome::NotOpen, reason: None, why: Some("That card is not held any more.".into()) }
            );
            assert_eq!(
                read(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("not-allowed"); v["why"] = json!("That project may not use the cloud."); })).unwrap(),
                EngineDecision { outcome: DecideOutcome::Refused, reason: Some("not-allowed".into()), why: Some("That project may not use the cloud.".into()) }
            );
            let long = read(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("a"); v["why"] = json!("é".repeat(300)); })).unwrap();
            assert_eq!(long.why.unwrap().chars().count(), 240);
            for (name, v) in [
                ("an extra field", delivered(|v| v["surprise"] = json!(1))),
                ("a reason on delivered", delivered(|v| v["reason"] = json!("x"))),
                ("a why on delivered", delivered(|v| v["why"] = json!("w"))),
                ("no why on already", delivered(|v| v["outcome"] = json!("already"))),
                ("a refusal with no reason", delivered(|v| { v["outcome"] = json!("refused"); v["why"] = json!("w"); })),
                ("a reason with capitals", delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("No"); v["why"] = json!("w"); })),
                ("another engine", delivered(|v| v["engine"] = json!("firstmate"))),
                ("another version", delivered(|v| v["v"] = json!(2))),
                ("an outcome outside the list", delivered(|v| v["outcome"] = json!("denied"))),
                ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
                ("not an object", json!([1])),
                ("null", Value::Null),
            ] {
                let e = read(v).unwrap_err();
                assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{verb:?} {name}");
            }
            let (_d, store) = open();
            let (c, m) = code(try_verb(&store, verb, TASK, verb.key(), "note", ID, &Door::fails(Unreachable::CompanionRefused)));
            assert_eq!((c, m.as_str()), ("not_hermes", NOT_HERMES), "{verb:?}: an old companion's exit 2");
            for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
                let (c, m) = code(try_verb(&store, verb, TASK, verb.key(), "private words", ID, &Door::fails(why)));
                assert_eq!((c, m.as_str()), ("unreachable", why.words("lab").as_str()), "{verb:?}");
                assert!(!m.contains("private"));
            }
        }
    }

    // ----- the default model (slice 10) -----

    /// What the Mac recorded of default-model changes, oldest first: `(from, to, at)`.
    fn recorded(store: &Store) -> Vec<(Option<String>, String, i64)> {
        store
            .conn()
            .prepare("SELECT from_id, to_id, at FROM engine_model_changes WHERE org_id = ?1 ORDER BY id")
            .unwrap()
            .query_map([store.org_id()], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn fixture_reading() -> String {
        std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/engine/reading.full.synthetic.json")).unwrap()
    }

    /// A store on the Hermes engine that has taken the fixture reading, whose default model is `local-default`.
    fn with_header() -> (tempfile::TempDir, Store) {
        let (d, store) = open();
        apply_reading(&store, &fixture_reading());
        (d, store)
    }

    fn apply_reading(store: &Store, text: &str) {
        let reading = crate::readers::crew::neutral::parse(text).unwrap();
        let mut conn = store.conn();
        let tx = conn.transaction().unwrap();
        crate::readers::crew::neutral::apply_neutral(&tx, store.org_id(), &reading, NOW).unwrap();
        tx.commit().unwrap();
    }

    fn try_default(store: &Store, id: &str, request_id: &str, door: &Door) -> Result<EngineDecision, CrewError> {
        set_default_model(store, id, request_id, None, NOW + 7, |t, r| door.call(t, r))
    }

    /// Fails if the exact line on the wire is not the golden one, or differs from one call to the next: the id and the request id
    /// go out as they came, `confirm` is always true, and nothing else travels.
    #[test]
    fn the_default_model_wire_line_is_the_golden_one_and_the_same_every_time() {
        let (_d, store) = open();
        let down = Door::fails(Unreachable::TimedOut);
        assert_eq!(code(try_default(&store, "local-b", ID, &down)).0, "unreachable");
        let up = answered();
        try_default(&store, "local-b", ID, &up).unwrap();
        let again = Door::says(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("Done a moment ago."); }));
        try_default(&store, "local-b", ID, &again).unwrap();
        let expected = format!("{{\"verb\":\"set-default-model\",\"id\":\"local-b\",\"confirm\":true,\"request_id\":\"{ID}\"}}");
        for door in [&down, &up, &again] {
            assert_eq!(door.asked.borrow()[0].1, expected);
            assert_eq!(door.asked.borrow()[0].0, "engine@203.0.113.25", "the engine's own address");
            assert_eq!(door.times(), 1);
        }
        for request_id in ["Mac-1796590000000-A.B_c:D", "A", "9Z"] {
            let door = answered();
            try_default(&store, "m", request_id, &door).unwrap();
            let sent: Value = serde_json::from_str(&door.asked.borrow()[0].1).unwrap();
            assert_eq!((sent["request_id"].as_str(), sent["confirm"].as_bool()), (Some(request_id), Some(true)));
        }
    }

    /// Fails if a call can start with an id that is not a model's, or a request id the companion would refuse, or if the checks run
    /// in another order: the input first (no store read at all), then the engine, then its address, and the door is never touched.
    #[test]
    fn a_default_model_change_checks_the_input_then_the_engine_then_the_address() {
        let door = Door::says(json!({}));
        let (_o, open) = open();
        let long = "a".repeat(81);
        for bad in ["", "a\nb", "a\0b", "\u{7f}", long.as_str(), "\t"] {
            assert_eq!(code(try_default(&open, bad, ID, &door)).0, "bad_model", "{bad:?}");
        }
        let long_id = "a".repeat(97);
        for bad in ["", "-a", "a b", "a/b", "a\n", long_id.as_str()] {
            assert_eq!(code(try_default(&open, "local-b", bad, &door)).0, "bad_request", "{bad:?}");
        }
        assert_eq!(code(try_default(&open, "", "", &door)).0, "bad_model", "the model before the request id");
        let (_f, fm) = firstmate();
        let (_b, bare) = bare();
        for store in [&fm, &bare] {
            assert_eq!(code(try_default(store, "", ID, &door)).0, "bad_model");
            assert_eq!(code(try_default(store, "m", "", &door)).0, "bad_request");
        }
        let (c, m) = code(try_default(&fm, "local-b", ID, &door));
        assert_eq!((c, m.as_str()), ("engine_not_ready", "The Hermes engine isn't the engine in use"));
        let (c, m) = code(try_default(&bare, "local-b", ID, &door));
        assert_eq!((c, m.as_str()), ("no_engine_address", crate::readers::crew::engine::NO_ADDRESS));
        assert_eq!(door.times(), 0, "no call was made");
        // The longest id the contract allows, with characters of two bytes, is a model's.
        let ok = answered();
        for good in ["a", "local-default", "Qwen3:30b-A3B_q4.k", "é".repeat(80).as_str(), "a".repeat(80).as_str(), "has space"] {
            assert!(try_default(&open, good, ID, &ok).is_ok(), "{good:?}");
        }
    }

    /// Fails if a delivered change is not recorded exactly once with the model that was the default in the last header and the
    /// time of the call, or if anything but a delivery writes a row: not an already, a refusal, a reply that is not the
    /// engine's, an old companion, or any door failure.
    #[test]
    fn only_a_delivered_default_model_change_is_recorded() {
        let (_d, store) = with_header();
        assert!(recorded(&store).is_empty());
        let nothing_recorded = |name: &str, door: Door| {
            let _ = try_default(&store, "local-b", ID, &door);
            assert!(recorded(&store).is_empty(), "{name} wrote a row");
        };
        nothing_recorded("already", Door::says(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("That model is already the default."); })));
        nothing_recorded("already with no sentence", Door::says(delivered(|v| v["outcome"] = json!("already"))));
        for reason in ["unknown-model", "not-local", "unavailable", "no-registry", "not-confirmed"] {
            nothing_recorded(reason, Door::says(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!(reason); v["why"] = json!("A plain sentence."); })));
        }
        nothing_recorded("not_open", Door::says(delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); })));
        nothing_recorded("an extra field", Door::says(delivered(|v| v["surprise"] = json!(1))));
        nothing_recorded("another engine", Door::says(delivered(|v| v["engine"] = json!("firstmate"))));
        nothing_recorded("a reason on delivered", Door::says(delivered(|v| v["reason"] = json!("x"))));
        nothing_recorded("null", Door::says(Value::Null));
        nothing_recorded("an old companion", Door::fails(Unreachable::CompanionRefused));
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            nothing_recorded("a door failure", Door::fails(why));
        }
        // A request that was refused before any call is not recorded either.
        assert!(try_default(&store, "", ID, &answered()).is_err() && recorded(&store).is_empty());

        let d = try_default(&store, "local-b", ID, &answered()).unwrap();
        assert_eq!(d, EngineDecision { outcome: DecideOutcome::Delivered, reason: None, why: None });
        assert_eq!(recorded(&store), [(Some("local-default".to_string()), "local-b".to_string(), NOW + 7)]);
        // A second delivery is a second row: the table is a record, and the header shows the latest.
        let again = set_default_model(&store, "local-c", "mac-2", None, NOW + 9, |_, _| Ok(delivered(|_| {}))).unwrap();
        assert_eq!(again.outcome, DecideOutcome::Delivered);
        assert_eq!(recorded(&store).len(), 2);
        assert_eq!(recorded(&store)[1].1, "local-c");
    }

    /// Fails if a store that has taken no reading does not record the change with no `from`, or reads the old model from anywhere
    /// but the stored header.
    #[test]
    fn a_change_before_any_reading_has_no_from_and_a_damaged_header_is_no_header() {
        let (_d, store) = open();
        try_default(&store, "local-b", ID, &answered()).unwrap();
        assert_eq!(recorded(&store), [(None, "local-b".to_string(), NOW + 7)]);
        store.conn().execute("UPDATE engine_state SET info = 'not json', observed_at = 1", []).unwrap();
        try_default(&store, "local-c", "mac-2", &answered()).unwrap();
        assert_eq!(recorded(&store)[1], (None, "local-c".to_string(), NOW + 7));
        // A header none of whose models is marked the default also gives no `from`.
        let text = {
            let mut v: Value = serde_json::from_str(&fixture_reading()).unwrap();
            for m in v["models"].as_array_mut().unwrap() {
                m["default"] = json!(false);
            }
            v.to_string()
        };
        apply_reading(&store, &text);
        try_default(&store, "local-d", "mac-3", &answered()).unwrap();
        assert_eq!(recorded(&store)[2], (None, "local-d".to_string(), NOW + 7));
    }

    /// Fails if `from` is read after the call: a reading taken while the door waits (which already carries the new default) must
    /// not become the old one.
    #[test]
    fn from_is_the_default_before_the_call_not_after_it() {
        let (_d, store) = with_header();
        let text = {
            let mut v: Value = serde_json::from_str(&fixture_reading()).unwrap();
            v["models"][0]["default"] = json!(false);
            v["models"][1]["default"] = json!(true);
            v.to_string()
        };
        set_default_model(&store, "cloud-strong", ID, None, NOW + 7, |_, _| {
            apply_reading(&store, &text);
            Ok(delivered(|_| {}))
        })
        .unwrap();
        assert_eq!(recorded(&store), [(Some("local-default".to_string()), "cloud-strong".to_string(), NOW + 7)]);
    }

    /// Fails if the reply is not read as the companion's three outcomes: the same shapes as a decision, but `not_open` is not one of
    /// them, and the sentence of an `already` is the companion's when it gives one and a fixed one when it does not.
    #[test]
    fn the_default_model_reply_has_three_outcomes() {
        let read = |v: Value| {
            let (_d, store) = open();
            try_default(&store, "local-b", ID, &Door::says(v))
        };
        assert_eq!(read(delivered(|_| {})).unwrap(), EngineDecision { outcome: DecideOutcome::Delivered, reason: None, why: None });
        assert_eq!(
            read(delivered(|v| { v["outcome"] = json!("already"); v["why"] = json!("Already so."); })).unwrap(),
            EngineDecision { outcome: DecideOutcome::Already, reason: None, why: Some("Already so.".into()) }
        );
        assert_eq!(
            read(delivered(|v| v["outcome"] = json!("already"))).unwrap(),
            EngineDecision { outcome: DecideOutcome::Already, reason: None, why: Some("That model is already the default.".into()) }
        );
        assert_eq!(
            read(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("not-local"); v["why"] = json!("Only a local model can be the default."); })).unwrap(),
            EngineDecision { outcome: DecideOutcome::Refused, reason: Some("not-local".into()), why: Some("Only a local model can be the default.".into()) }
        );
        let long = read(delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("a"); v["why"] = json!("é".repeat(300)); })).unwrap();
        assert_eq!(long.why.unwrap().chars().count(), 240);
        for (name, v) in [
            ("not_open", delivered(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); })),
            ("a refusal with no reason", delivered(|v| { v["outcome"] = json!("refused"); v["why"] = json!("w"); })),
            ("a refusal with no sentence", delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("not-local"); })),
            ("a reason with capitals", delivered(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("Not"); v["why"] = json!("w"); })),
            ("an outcome outside the list", delivered(|v| v["outcome"] = json!("changed"))),
            ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
            ("another version", delivered(|v| v["v"] = json!(2))),
            ("not an object", json!([1])),
        ] {
            let e = read(v).unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{name}");
        }
        let (_d, store) = open();
        let (c, m) = code(try_default(&store, "local-b", ID, &Door::fails(Unreachable::CompanionRefused)));
        assert_eq!((c, m.as_str()), ("not_hermes", NOT_HERMES), "an old companion's exit 2");
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::BadReply] {
            let (c, m) = code(try_default(&store, "local-b", ID, &Door::fails(why)));
            assert_eq!((c, m.as_str()), ("unreachable", why.words("lab").as_str()));
        }
    }

    /// PRD rule 18: refused at once, in the door's words, while the Mac's own record says the machine is unreachable now, and
    /// nothing is recorded; while it is only reconnecting, running or not yet tried, the call is made.
    #[test]
    fn a_default_model_change_is_refused_at_once_while_the_machine_is_known_unreachable() {
        let ask = |setup: &dyn Fn(&Connection, &str), failing_since: Option<i64>| {
            let (_d, store) = open();
            setup(&store.conn(), store.org_id());
            let door = answered();
            let r = set_default_model(&store, "local-b", ID, failing_since, NOW, |t, q| door.call(t, q));
            (r, door.times(), recorded(&store).len())
        };
        let (r, calls, rows) = ask(&|c, org| bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::TimedOut)).unwrap(), None);
        let (c, m) = code(r);
        assert_eq!((c, m.as_str(), calls, rows), ("unreachable", "can't reach lab: timed out", 0, 0));
        let long_down = |c: &Connection, org: &str| {
            bundle::remember(c, org, "lab", NOW - 600_000, Ok(&info())).unwrap();
            bundle::remember(c, org, "lab", NOW - 1_000, Err(Unreachable::LoginRefused)).unwrap();
        };
        let (r, calls, rows) = ask(&long_down, Some(NOW - 90_000));
        assert_eq!((code(r), calls, rows), (("unreachable", "can't reach lab: login refused".to_string()), 0, 0));
        let (r, calls, rows) = ask(&long_down, Some(NOW - 5_000));
        assert!(r.is_ok() && calls == 1 && rows == 1, "a blip after a success is only reconnecting");
        let (r, calls, rows) = ask(&|_, _| {}, None);
        assert!(r.is_ok() && calls == 1 && rows == 1, "nothing tried yet: the call is made");
    }

    /// Fails if the store's guard is still held while the door is called (ADR 0005).
    #[test]
    fn the_store_is_free_while_a_default_model_change_waits_for_the_door() {
        let (_d, store) = open();
        let store = std::sync::Arc::new(store);
        let seen = std::cell::Cell::new(None);
        set_default_model(&store, "local-b", ID, None, NOW, |_, _| {
            let (tx, rx) = std::sync::mpsc::channel();
            let other = store.clone();
            std::thread::spawn(move || {
                drop(other.conn());
                let _ = tx.send(());
            });
            seen.set(Some(rx.recv_timeout(std::time::Duration::from_secs(2)).is_ok()));
            Ok(delivered(|_| {}))
        })
        .unwrap();
        assert_eq!(seen.get(), Some(true), "the store is held while the door is waited for");
    }

    /// Fails if a refusal, an old answer or a failed call is announced as a change to the crew, or a delivery is not.
    #[test]
    fn only_a_delivered_default_model_change_changes_the_crew() {
        assert_eq!(after_a_default_model(DecideOutcome::Delivered), (true, true));
        for outcome in [DecideOutcome::Already, DecideOutcome::NotOpen, DecideOutcome::Refused] {
            assert_eq!(after_a_default_model(outcome), (false, false), "{outcome:?}");
        }
    }

    // ----- telling the pages -----

    /// Fails if a refusal is announced as a change to the crew, or a created or already task is not.
    #[test]
    fn only_a_created_or_already_task_changes_the_crew() {
        let of = |outcome| Submitted { outcome, task: None, reason: None, why: None };
        assert!(of(SubmitOutcome::Created).changes_the_crew());
        assert!(of(SubmitOutcome::Already).changes_the_crew());
        assert!(!of(SubmitOutcome::Refused).changes_the_crew());
    }

    /// Fails if a refusal or an unchanged list is announced as a change to the crew, or a changed one is not.
    #[test]
    fn only_a_changed_allowlist_changes_the_crew() {
        let of = |outcome| AllowlistChange { outcome, allowlist: vec![], reason: None, why: None };
        assert!(of(AllowlistOutcome::Changed).changes_the_crew());
        assert!(!of(AllowlistOutcome::Unchanged).changes_the_crew());
        assert!(!of(AllowlistOutcome::Refused).changes_the_crew());
    }
}
