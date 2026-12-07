//! The Hermes engine's commands (ADR 0035, ADR 0041). Today one: a task's worker feed, a live read through the door. The
//! feed is not a table: nothing of it is stored, and each call asks the engine's companion again from the count the page
//! holds. Every command here refuses before any call unless the engine is Hermes and has an address, and a reply that is not
//! the Hermes engine's own, or not exactly the shape the contract fixes, is refused with one line.

use super::engine_read::{engine_of, Engine};
use super::CrewError;
use crate::readers::crew::engine::NOT_HERMES;
use crate::readers::runtime::ReaderControl;
use crate::remote::{self, Request, Unreachable};
use crate::store::Store;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// The most lines one answer carries, and the longest one a line's text may be here (the contract's `ActivityLine` text).
pub(crate) const MAX_LINES: usize = 200;
pub(crate) const MAX_TEXT: usize = 300;
/// The largest whole number a count may be (JavaScript's exact integers, as the contract's `int`).
const MAX_COUNT: u64 = (1 << 53) - 1;

/// What a line of a task's feed is, from the contract's closed list (`ACTIVITY_KINDS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedKind {
    Prompt,
    Tool,
    Text,
    Test,
    Note,
    Question,
    State,
}

/// One line of a task's feed as the worker panel draws it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FeedLine {
    pub at: u64,
    pub kind: FeedKind,
    pub text: String,
}

/// What `crew_worker_log` returns: the lines (oldest first), the count to ask from next time, and how many lines of the feed
/// the lab could not read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkerLog {
    pub lines: Vec<FeedLine>,
    pub next: u64,
    pub skipped: u64,
}

/// The companion's reply, exactly: `{ v: 1, engine: "hermes", task, lines, next, skipped }` and nothing else.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    v: u64,
    engine: String,
    task: String,
    lines: Vec<FeedLine>,
    next: u64,
    skipped: u64,
}

/// A Kanban card id: `t_` and eight lowercase hex digits.
fn card_id(id: &str) -> bool {
    crate::readers::crew::neutral::valid_card_id(id)
}

pub(crate) fn refuse(code: &'static str, message: impl Into<String>) -> CrewError {
    CrewError { code, message: message.into() }
}

/// What must hold before any call: a card id, a sane count, the Hermes engine and its address. Returns the address.
pub(crate) fn before_the_call(conn: &Connection, org: &str, task: &str, after: Option<u64>) -> Result<(String, String), CrewError> {
    if !card_id(task) {
        return Err(refuse("bad_task", "That is not a task of the Hermes engine"));
    }
    if after.is_some_and(|n| n > MAX_COUNT) {
        return Err(refuse("bad_task", "That is not a place in the feed"));
    }
    if engine_of(conn, org) != Engine::Hermes {
        return Err(refuse("engine_not_ready", "The Hermes engine isn't the engine in use"));
    }
    crate::place::engine_place(conn, org).ok_or_else(|| refuse("no_engine_address", crate::readers::crew::engine::NO_ADDRESS))
}

/// The door's answer as the page gets it: strict, as the Hermes engine's own, for this task, at most 200 lines, each text
/// clipped to 300 characters. Anything else is the one fixed line, and nothing of the reply is passed on.
pub(crate) fn read_reply(task: &str, reply: Result<serde_json::Value, Unreachable>, label: &str) -> Result<WorkerLog, CrewError> {
    let value = reply.map_err(|why| match why {
        // An old companion answers an unknown verb with a refusal and exit 2.
        Unreachable::CompanionRefused => refuse("not_hermes", NOT_HERMES),
        other => refuse("unreachable", other.words(label)),
    })?;
    let not_ours = || refuse("not_hermes", NOT_HERMES);
    let parsed: Reply = serde_json::from_value(value).map_err(|_| not_ours())?;
    if parsed.v != 1 || parsed.engine != "hermes" || parsed.task != task || parsed.lines.len() > MAX_LINES || parsed.next > MAX_COUNT || parsed.skipped > MAX_COUNT {
        return Err(not_ours());
    }
    let lines = parsed
        .lines
        .into_iter()
        .map(|mut l| {
            if l.text.chars().count() > MAX_TEXT {
                l.text = l.text.chars().take(MAX_TEXT).collect();
            }
            l
        })
        .collect();
    Ok(WorkerLog { lines, next: parsed.next, skipped: parsed.skipped })
}

/// A task's feed from the Hermes engine's runner, from the count the page holds (`None` is a first read): live, never stored.
#[tauri::command]
pub async fn crew_worker_log(app: AppHandle, task: String, after: Option<u64>) -> Result<WorkerLog, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        // The store's guard is not held across the door (ADR 0005).
        let (target, label) = {
            let store = app.state::<Store>();
            let conn = store.conn();
            before_the_call(&conn, store.org_id(), &task, after)?
        };
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let reply = remote::call(&target, &data_dir, &Request::WorkerLog { task: task.clone(), after });
        read_reply(&task, reply, &label)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the feed did not finish: {e}")))?
}

// ---------------------------------------------------------------------------------------------------------------
// The captain's Approve (ADR 0036).
// ---------------------------------------------------------------------------------------------------------------

/// What became of an Approve, as the companion said it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DecideOutcome {
    Delivered,
    Already,
    NotOpen,
    Refused,
}

/// What `crew_decide` returns. `reason` is the companion's kebab word, only for a refusal; `why` is its one sentence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineDecision {
    pub outcome: DecideOutcome,
    pub reason: Option<String>,
    pub why: Option<String>,
}

/// A decision key of a ready pull request: `ready-` and the 40 lowercase hex digits of the commit it was tested at, exactly.
pub(crate) fn decision_key(key: &str) -> bool {
    key.strip_prefix("ready-").is_some_and(|hex| hex.len() == 40 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// What must hold before any call: a card id, a decision key, then the Hermes engine and its address. Returns the address.
pub(crate) fn before_the_decision(conn: &Connection, org: &str, task: &str, key: &str) -> Result<(String, String), CrewError> {
    if !card_id(task) || !decision_key(key) {
        return Err(refuse("bad_task", "That is not a decision of the Hermes engine"));
    }
    if engine_of(conn, org) != Engine::Hermes {
        return Err(refuse("engine_not_ready", "The Hermes engine isn't the engine in use"));
    }
    crate::place::engine_place(conn, org).ok_or_else(|| refuse("no_engine_address", crate::readers::crew::engine::NO_ADDRESS))
}

/// The process's own count of request ids made: one more each call, so no two ids of one run can be the same whatever the
/// clock and the random tail do. (The companion takes a repeated id for the same request, so a repeat would skip an Approve.)
static REQUEST_COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn next_counter() -> u64 {
    REQUEST_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// `mac-<unix ms>-<count in hex>-<4 hex>`: at most 4 + 20 + 16 + 4 + 3 characters, inside the companion's pattern.
pub(crate) fn make_request_id(ms: i64, counter: u64, tail: &str) -> String {
    format!("mac-{ms}-{counter:x}-{tail}")
}

/// A request id for one call. The count makes it unique within a run; the time and the random tail keep it apart from the
/// ids of an earlier run (the count starts again at zero).
pub(crate) fn new_request_id() -> String {
    let random = uuid::Uuid::now_v7().simple().to_string();
    make_request_id(crate::store::now_ms(), next_counter(), &random[random.len() - 4..])
}

pub(crate) const MAX_WHY: usize = 240;
const MAX_REASON: usize = 40;

/// A refusal's reason as the contract fixes it: one to forty characters of `a-z` and `-`.
pub(crate) fn reason_ok(r: &str) -> bool {
    (1..=MAX_REASON).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

/// A refusal's sentence, clipped to 240 characters (never inside one).
pub(crate) fn clip_why(w: &str) -> String {
    w.chars().take(MAX_WHY).collect()
}

/// The door's answer to `decide`, strictly: exactly `{ v: 1, engine: "hermes", outcome }` with a `reason` exactly when the
/// outcome is `refused` and a `why` for everything but `delivered`. Anything else is the one fixed line.
pub(crate) fn read_decision(reply: Result<serde_json::Value, Unreachable>, label: &str) -> Result<EngineDecision, CrewError> {
    let value = reply.map_err(|why| match why {
        // An old companion, or a machine that is not the engine, refuses with exit 2.
        Unreachable::CompanionRefused => refuse("not_hermes", NOT_HERMES),
        other => refuse("unreachable", other.words(label)),
    })?;
    let not_ours = || refuse("not_hermes", NOT_HERMES);
    let serde_json::Value::Object(o) = value else { return Err(not_ours()) };
    if o.keys().any(|k| !matches!(k.as_str(), "v" | "engine" | "outcome" | "reason" | "why")) {
        return Err(not_ours());
    }
    if o.get("v").and_then(serde_json::Value::as_u64) != Some(1) || o.get("engine").and_then(serde_json::Value::as_str) != Some("hermes") {
        return Err(not_ours());
    }
    let outcome = match o.get("outcome").and_then(serde_json::Value::as_str) {
        Some("delivered") => DecideOutcome::Delivered,
        Some("already") => DecideOutcome::Already,
        Some("not_open") => DecideOutcome::NotOpen,
        Some("refused") => DecideOutcome::Refused,
        _ => return Err(not_ours()),
    };
    let text = |key: &str| -> Result<Option<&str>, CrewError> {
        match o.get(key) {
            None => Ok(None),
            Some(serde_json::Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(not_ours()),
        }
    };
    let (reason, why) = (text("reason")?, text("why")?);
    match (outcome, reason, why) {
        (DecideOutcome::Delivered, None, None) => {}
        (DecideOutcome::Already | DecideOutcome::NotOpen, None, Some(_)) => {}
        (DecideOutcome::Refused, Some(r), Some(_)) if reason_ok(r) => {}
        _ => return Err(not_ours()),
    }
    Ok(EngineDecision { outcome, reason: reason.map(str::to_string), why: why.map(clip_why) })
}

impl EngineDecision {
    /// Whether the crew's pages should read again: something was delivered, or was already.
    pub(crate) fn changes_the_crew(&self) -> bool {
        matches!(self.outcome, DecideOutcome::Delivered | DecideOutcome::Already)
    }
}

/// The captain's Approve of a ready pull request on the Hermes engine (ADR 0036). Approve only: an answer and a deny come
/// with their own slices. The request id is made here, per call; the store's guard is not held across the door (ADR 0005).
#[tauri::command]
pub async fn crew_decide(app: AppHandle, task: String, key: String) -> Result<EngineDecision, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (target, label) = {
            let store = app.state::<Store>();
            let conn = store.conn();
            before_the_decision(&conn, store.org_id(), &task, &key)?
        };
        let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
        let started = std::time::Instant::now();
        let reply = remote::call(&target, &data_dir, &Request::decide(task, key, new_request_id()));
        let decision = read_decision(reply, &label)?;
        if decision.changes_the_crew() {
            use tauri::Emitter;
            let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
            crate::tray::refresh(&app);
        }
        log::info!("crew: approve {:?} in {} ms", decision.outcome, started.elapsed().as_millis());
        Ok(decision)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the approval did not finish: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const TASK: &str = "t_0a1b2c3d";

    fn reply(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "task": TASK, "next": 2, "skipped": 0,
            "lines": [{"at": 1796590000001u64, "kind": "tool", "text": "ran the tests"}, {"at": 1796590000002u64, "kind": "state", "text": "waiting"}]});
        edit(&mut v);
        v
    }

    fn code(r: Result<WorkerLog, CrewError>) -> (&'static str, String) {
        let e = r.unwrap_err();
        (e.code, e.message)
    }

    /// Fails if a good reply is changed, reordered or loses its count.
    #[test]
    fn a_good_reply_is_passed_on_as_it_is() {
        let log = read_reply(TASK, Ok(reply(|_| {})), "lab").unwrap();
        assert_eq!(log.next, 2);
        assert_eq!(log.skipped, 0);
        assert_eq!(log.lines[0], FeedLine { at: 1796590000001, kind: FeedKind::Tool, text: "ran the tests".into() });
        assert_eq!(serde_json::to_value(&log).unwrap(), json!({"lines": [{"at": 1796590000001u64, "kind": "tool", "text": "ran the tests"}, {"at": 1796590000002u64, "kind": "state", "text": "waiting"}], "next": 2, "skipped": 0}));
        // Every kind of the contract is one the reply may carry; an empty feed is an answer.
        for kind in ["prompt", "tool", "text", "test", "note", "question", "state"] {
            assert!(read_reply(TASK, Ok(reply(|v| v["lines"][0]["kind"] = json!(kind))), "lab").is_ok(), "{kind}");
        }
        assert_eq!(read_reply(TASK, Ok(reply(|v| { v["lines"] = json!([]); v["next"] = json!(0); })), "lab").unwrap().lines.len(), 0);
    }

    /// Fails if an unknown field, a kind outside the list or a wrong type is let through to the page.
    #[test]
    fn a_reply_that_is_not_exactly_the_shape_is_refused_with_the_one_fixed_line() {
        let bad: Vec<(&str, Value)> = vec![
            ("an extra field", reply(|v| v["surprise"] = json!(1))),
            ("an extra field on a line", reply(|v| v["lines"][0]["surprise"] = json!(1))),
            ("a kind outside the list", reply(|v| v["lines"][0]["kind"] = json!("shout"))),
            ("a kind in capitals", reply(|v| v["lines"][0]["kind"] = json!("Tool"))),
            ("a missing line field", reply(|v| { v["lines"][0].as_object_mut().unwrap().remove("text"); })),
            ("a missing next", reply(|v| { v.as_object_mut().unwrap().remove("next"); })),
            ("a null next", reply(|v| v["next"] = Value::Null)),
            ("a negative count", reply(|v| v["skipped"] = json!(-1))),
            ("a text that is a number", reply(|v| v["lines"][0]["text"] = json!(3))),
            ("another version", reply(|v| v["v"] = json!(2))),
            ("another task", reply(|v| v["task"] = json!("t_ffffffff"))),
            ("201 lines", reply(|v| v["lines"] = json!(vec![json!({"at": 1, "kind": "text", "text": "x"}); 201]))),
            ("a count too large to be exact", reply(|v| v["next"] = json!(9007199254740992u64))),
            ("not an object", json!([1])),
        ];
        for (name, v) in bad {
            assert_eq!(code(read_reply(TASK, Ok(v), "lab")), ("not_hermes", NOT_HERMES.to_string()), "{name}");
        }
        assert!(read_reply(TASK, Ok(reply(|v| v["lines"] = json!(vec![json!({"at": 1, "kind": "text", "text": "x"}); 200]))), "lab").is_ok(), "200 lines are the most");
    }

    /// Fails if another engine's answer, an error or an old companion's refusal is taken for a feed.
    #[test]
    fn an_address_that_is_not_the_hermes_engine_is_the_one_fixed_line() {
        let others: Vec<(&str, Result<Value, Unreachable>)> = vec![
            ("an old companion's refusal", Err(Unreachable::CompanionRefused)),
            ("another engine", Ok(reply(|v| v["engine"] = json!("firstmate")))),
            ("no engine", Ok(reply(|v| { v.as_object_mut().unwrap().remove("engine"); }))),
            ("an error reply", Ok(json!({"v": 1, "error": "refused", "why": "no such verb"}))),
            ("an ambiguous machine", Ok(reply(|v| v["engine"] = json!("ambiguous")))),
        ];
        for (name, r) in others {
            assert_eq!(code(read_reply(TASK, r, "lab")), ("not_hermes", NOT_HERMES.to_string()), "{name}");
        }
    }

    /// Fails if a door failure is described in ssh's words, or its code is not `unreachable`.
    #[test]
    fn a_door_that_fails_is_said_in_the_doors_words() {
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let (c, m) = code(read_reply(TASK, Err(why), "lab"));
            assert_eq!((c, m.as_str()), ("unreachable", why.words("lab").as_str()));
        }
    }

    /// Fails if a long line is passed on whole, or cut inside a character.
    #[test]
    fn a_long_text_is_clipped_to_300_characters() {
        let long = "é".repeat(450);
        let log = read_reply(TASK, Ok(reply(|v| v["lines"][0]["text"] = json!(long))), "lab").unwrap();
        assert_eq!(log.lines[0].text.chars().count(), 300);
        assert_eq!(log.lines[0].text, "é".repeat(300));
        assert_eq!(log.lines[1].text, "waiting", "a short one is left alone");
        let exact = "a".repeat(300);
        assert_eq!(read_reply(TASK, Ok(reply(|v| v["lines"][0]["text"] = json!(exact.clone()))), "lab").unwrap().lines[0].text, exact);
    }

    fn hermes(store: &Store, address: bool) {
        use crate::crew::engine_read::set_engine;
        set_engine(&store.conn(), store.org_id(), Engine::Hermes).unwrap();
        if address {
            crate::place::save_engine(&store.conn(), store.org_id(), "engine@203.0.113.25", "lab").unwrap();
        }
    }

    /// Fails if a call can start without a card id, without the Hermes engine, or without its address.
    #[test]
    fn the_command_refuses_before_any_call() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let ask = |task: &str, after: Option<u64>| {
            let conn = store.conn();
            before_the_call(&conn, store.org_id(), task, after).map_err(|e| e.code)
        };
        // The Firstmate engine, whatever the address.
        assert_eq!(ask(TASK, None), Err("engine_not_ready"));
        crate::place::save_engine(&store.conn(), store.org_id(), "engine@203.0.113.25", "lab").unwrap();
        assert_eq!(ask(TASK, None), Err("engine_not_ready"));
        // Hermes with no address says so and never falls back to the other machine.
        let other = tempfile::tempdir().unwrap();
        let bare = Store::open(other.path()).unwrap();
        hermes(&bare, false);
        assert_eq!(before_the_call(&bare.conn(), bare.org_id(), TASK, None).map_err(|e| e.code), Err("no_engine_address"));
        // Hermes with an address: the card id and the count are checked first, then the address comes back.
        hermes(&store, true);
        assert_eq!(ask(TASK, None), Ok(("engine@203.0.113.25".to_string(), "lab".to_string())));
        assert_eq!(ask(TASK, Some(0)).map(|_| ()), Ok(()));
        assert_eq!(ask(TASK, Some(1 << 53)), Err("bad_task"));
        for bad in ["", "t_0a1b2c3", "t_0a1b2c3de", "t_0A1B2C3D", "T_0a1b2c3d", "t_0a1b2c3g", "../state", "t_../../etc", "t_0a1b2c3d\n", "t_0a1b2c3d ", "live-9c2e"] {
            assert_eq!(ask(bad, None), Err("bad_task"), "{bad:?}");
        }
        // A bad id is refused before the engine is even looked at.
        assert_eq!(before_the_call(&bare.conn(), bare.org_id(), "nope", None).map_err(|e| e.code), Err("bad_task"));
    }

    // ----- The captain's Approve -----

    const KEY: &str = "ready-0123456789abcdef0123456789abcdef01234567";

    fn ok_reply(edit: impl FnOnce(&mut Value)) -> Value {
        let mut v = json!({"v": 1, "engine": "hermes", "outcome": "delivered"});
        edit(&mut v);
        v
    }

    /// Fails if a key that is not a ready pull request's can start a call.
    #[test]
    fn only_a_ready_key_with_a_full_commit_id_is_a_decision_key() {
        assert!(decision_key(KEY));
        let bad = [
            "", "ready", "ready-", "57", "failed", "ready-0123456789abcdef0123456789abcdef0123456", "ready-0123456789abcdef0123456789abcdef012345678",
            "ready-0123456789ABCDEF0123456789abcdef01234567", "ready-0123456789abcdef0123456789abcdef01234567\n", " ready-0123456789abcdef0123456789abcdef01234567",
            "Ready-0123456789abcdef0123456789abcdef01234567", "ready_0123456789abcdef0123456789abcdef01234567", "ready-0123456789abcdef0123456789abcdef0123456g",
            "ready-0123456789abcdef0123456789abcdef01234567-x",
        ];
        for k in bad {
            assert!(!decision_key(k), "{k:?}");
        }
    }

    /// Fails if a call can start without a card id, a decision key, the Hermes engine or its address, or checks them in another order.
    #[test]
    fn approve_refuses_before_any_call() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let ask = |task: &str, key: &str| {
            let conn = store.conn();
            before_the_decision(&conn, store.org_id(), task, key).map_err(|e| (e.code, e.message))
        };
        crate::place::save_engine(&store.conn(), store.org_id(), "engine@203.0.113.25", "lab").unwrap();
        assert_eq!(ask(TASK, KEY).map_err(|e| e.0), Err("engine_not_ready"), "the Firstmate engine, whatever the address");
        let bare = tempfile::tempdir().unwrap();
        let bare = Store::open(bare.path()).unwrap();
        hermes(&bare, false);
        assert_eq!(before_the_decision(&bare.conn(), bare.org_id(), TASK, KEY).map_err(|e| e.code), Err("no_engine_address"));
        hermes(&store, true);
        assert_eq!(ask(TASK, KEY), Ok(("engine@203.0.113.25".to_string(), "lab".to_string())));
        for bad in ["", "t_0a1b2c3", "t_0A1B2C3D", "../state", "t_0a1b2c3d\n", "live-9c2e", KEY] {
            assert_eq!(ask(bad, KEY).map_err(|e| e.0), Err("bad_task"), "task {bad:?}");
        }
        let (code, message) = ask(TASK, "ready").unwrap_err();
        assert_eq!((code, message.as_str()), ("bad_task", "That is not a decision of the Hermes engine"));
        for bad in ["", "ready-", "57", "failed", "ready-0123456789abcdef0123456789abcdef0123456", "ready-0123456789abcdef0123456789abcdef012345678", "ready-0123456789ABCDEF0123456789abcdef01234567", "ready-0123456789abcdef0123456789abcdef01234567\n"] {
            assert_eq!(ask(TASK, bad).map_err(|e| e.0), Err("bad_task"), "key {bad:?}");
        }
        // A bad id or key is refused before the engine is even looked at.
        assert_eq!(before_the_decision(&bare.conn(), bare.org_id(), "nope", KEY).map_err(|e| e.code), Err("bad_task"));
        assert_eq!(before_the_decision(&bare.conn(), bare.org_id(), TASK, "57").map_err(|e| e.code), Err("bad_task"));
    }

    /// Fails if a good reply is changed, or the four outcomes are not the page's words.
    #[test]
    fn each_good_reply_is_passed_on_as_the_pages_outcome() {
        let d = |v: Value| read_decision(Ok(v), "lab").unwrap();
        assert_eq!(d(ok_reply(|_| {})), EngineDecision { outcome: DecideOutcome::Delivered, reason: None, why: None });
        assert_eq!(d(ok_reply(|v| { v["outcome"] = json!("already"); v["why"] = json!("It was approved a moment ago."); })), EngineDecision { outcome: DecideOutcome::Already, reason: None, why: Some("It was approved a moment ago.".into()) });
        assert_eq!(d(ok_reply(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("That pull request is not waiting."); })), EngineDecision { outcome: DecideOutcome::NotOpen, reason: None, why: Some("That pull request is not waiting.".into()) });
        assert_eq!(
            d(ok_reply(|v| { v["outcome"] = json!("refused"); v["reason"] = json!("tests-not-run"); v["why"] = json!("Its tests were not run."); })),
            EngineDecision { outcome: DecideOutcome::Refused, reason: Some("tests-not-run".into()), why: Some("Its tests were not run.".into()) }
        );
        // The JSON the page receives: snake_case words and nulls, never missing keys.
        assert_eq!(serde_json::to_value(d(ok_reply(|_| {}))).unwrap(), json!({"outcome": "delivered", "reason": null, "why": null}));
        assert_eq!(
            serde_json::to_value(d(ok_reply(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); }))).unwrap(),
            json!({"outcome": "not_open", "reason": null, "why": "w"})
        );
        // A reason is 1 to 40 of a-z and `-`.
        for reason in ["a", "tests-not-run", &"a".repeat(40)] {
            assert!(read_decision(Ok(ok_reply(|v| { v["outcome"] = json!("refused"); v["reason"] = json!(reason); v["why"] = json!("w"); })), "lab").is_ok(), "{reason}");
        }
    }

    /// Fails if a reply that is not exactly the shape is let through to the page.
    #[test]
    fn a_reply_that_is_not_exactly_the_shape_is_the_one_fixed_line() {
        let refused = |f: &dyn Fn(&mut Value)| {
            ok_reply(|v| {
                v["outcome"] = json!("refused");
                v["reason"] = json!("tests-not-run");
                v["why"] = json!("Its tests were not run.");
                f(v);
            })
        };
        let bad: Vec<(&str, Value)> = vec![
            ("an extra field", ok_reply(|v| v["surprise"] = json!(1))),
            ("a missing reason on refused", refused(&|v| { v.as_object_mut().unwrap().remove("reason"); })),
            ("a null reason on refused", refused(&|v| v["reason"] = Value::Null)),
            ("a missing why on refused", refused(&|v| { v.as_object_mut().unwrap().remove("why"); })),
            ("a reason on delivered", ok_reply(|v| v["reason"] = json!("tests-not-run"))),
            ("a null reason on delivered", ok_reply(|v| v["reason"] = Value::Null)),
            ("a reason on already", ok_reply(|v| { v["outcome"] = json!("already"); v["why"] = json!("w"); v["reason"] = json!("x"); })),
            ("a reason on not_open", ok_reply(|v| { v["outcome"] = json!("not_open"); v["why"] = json!("w"); v["reason"] = json!("x"); })),
            ("a why on delivered", ok_reply(|v| v["why"] = json!("w"))),
            ("no why on already", ok_reply(|v| v["outcome"] = json!("already"))),
            ("no why on not_open", ok_reply(|v| v["outcome"] = json!("not_open"))),
            ("a reason with capitals", refused(&|v| v["reason"] = json!("Tests-Not-Run"))),
            ("a reason with a space", refused(&|v| v["reason"] = json!("tests not run"))),
            ("a reason with an underscore", refused(&|v| v["reason"] = json!("tests_not_run"))),
            ("an empty reason", refused(&|v| v["reason"] = json!(""))),
            ("a reason of 41 characters", refused(&|v| v["reason"] = json!("a".repeat(41)))),
            ("a reason that is a number", refused(&|v| v["reason"] = json!(3))),
            ("a why that is a number", refused(&|v| v["why"] = json!(3))),
            ("a null why on refused", refused(&|v| v["why"] = Value::Null)),
            ("another engine", ok_reply(|v| v["engine"] = json!("firstmate"))),
            ("no engine", ok_reply(|v| { v.as_object_mut().unwrap().remove("engine"); })),
            ("another version", ok_reply(|v| v["v"] = json!(2))),
            ("an outcome outside the list", ok_reply(|v| v["outcome"] = json!("approved"))),
            ("an outcome in capitals", ok_reply(|v| v["outcome"] = json!("Delivered"))),
            ("an outcome that is not a string", ok_reply(|v| v["outcome"] = json!(1))),
            ("a missing outcome", ok_reply(|v| { v.as_object_mut().unwrap().remove("outcome"); })),
            ("an error reply", json!({"v": 1, "error": "refused", "why": "no such verb"})),
            ("decide-unavailable", json!({"v": 1, "error": "decide-unavailable"})),
            ("decide-failed", json!({"v": 1, "error": "decide-failed"})),
            ("not an object", json!([1])),
        ];
        for (name, v) in bad {
            let e = read_decision(Ok(v), "lab").unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "{name}");
        }
        let e = read_decision(Err(Unreachable::CompanionRefused), "lab").unwrap_err();
        assert_eq!((e.code, e.message.as_str()), ("not_hermes", NOT_HERMES), "an old companion's exit 2");
    }

    /// Fails if a door failure is described in ssh's words, or the companion's exit 1 is taken for an answer.
    #[test]
    fn a_door_that_fails_on_an_approve_is_said_in_the_doors_words() {
        for why in [Unreachable::TimedOut, Unreachable::NotReachable, Unreachable::HostKeyChanged, Unreachable::LoginRefused, Unreachable::CompanionMissing, Unreachable::CompanionFailed, Unreachable::ReplyTooLarge, Unreachable::BadReply] {
            let e = read_decision(Err(why), "lab").unwrap_err();
            assert_eq!((e.code, e.message.as_str()), ("unreachable", why.words("lab").as_str()));
        }
    }

    /// Fails if a long why is passed on whole, cut inside a character, or a short one touched.
    #[test]
    fn a_long_why_is_clipped_to_240_characters_never_inside_one() {
        let at = |why: String| read_decision(Ok(ok_reply(|v| { v["outcome"] = json!("already"); v["why"] = json!(why); })), "lab").unwrap().why.unwrap();
        assert_eq!(at("é".repeat(241)), "é".repeat(240));
        assert_eq!(at("a".repeat(241)), "a".repeat(240));
        assert_eq!(at("a".repeat(240)), "a".repeat(240));
        assert_eq!(at("😀".repeat(500)).chars().count(), 240);
        assert_eq!(at("short".into()), "short");
    }

    fn id_pattern(id: &str) -> bool {
        let b = id.as_bytes();
        (1..=96).contains(&b.len()) && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b':' | b'-'))
    }

    /// Fails if a request id is not made per call, is not the pattern the companion accepts, or has the wrong parts.
    #[test]
    fn request_ids_are_distinct_and_always_the_pattern() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..1000 {
            let id = new_request_id();
            assert!(id_pattern(&id), "{id}");
            let parts: Vec<&str> = id.split('-').collect();
            assert_eq!(parts.len(), 4, "{id}");
            assert_eq!(parts[0], "mac");
            assert!(parts[1].len() == 13 && parts[1].bytes().all(|c| c.is_ascii_digit()), "{id}");
            assert!(!parts[2].is_empty() && parts[2].bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)), "{id}");
            assert!(parts[3].len() == 4 && parts[3].bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)), "{id}");
            assert!(seen.insert(id.clone()), "{id} came twice");
        }
    }

    /// Fails if two calls in the same millisecond with the same random tail can share an id: the companion takes a repeated id
    /// for the same request, and an Approve would be skipped.
    #[test]
    fn the_same_millisecond_and_the_same_random_tail_still_give_distinct_ids() {
        let ids: Vec<String> = (0..10_000u64).map(|n| make_request_id(1796590000000, n, "0a1b")).collect();
        let distinct: std::collections::HashSet<&String> = ids.iter().collect();
        assert_eq!(distinct.len(), ids.len());
        assert_eq!(make_request_id(1796590000000, 255, "0a1b"), "mac-1796590000000-ff-0a1b");
        assert_eq!(make_request_id(1796590000000, 0, "0a1b"), "mac-1796590000000-0-0a1b");
        assert!(ids.iter().all(|id| id_pattern(id)));
        // The largest counter still fits the pattern's length.
        assert!(id_pattern(&make_request_id(i64::MAX, u64::MAX, "ffff")));
        // And the process's own counter never repeats a value, whatever the clock and the tail do.
        let counters: std::collections::HashSet<u64> = (0..5000).map(|_| next_counter()).collect();
        assert_eq!(counters.len(), 5000);
    }

    /// Fails if the process's counter is shared by nothing: ids made from many threads at once must all differ.
    #[test]
    fn ids_made_on_many_threads_at_once_are_all_distinct() {
        let handles: Vec<_> = (0..8).map(|_| std::thread::spawn(|| (0..500).map(|_| new_request_id()).collect::<Vec<_>>())).collect();
        let all: Vec<String> = handles.into_iter().flat_map(|h| h.join().unwrap()).collect();
        assert_eq!(all.iter().collect::<std::collections::HashSet<_>>().len(), 4000);
    }

    /// Fails if a refusal or a missing change is announced as a change to the crew, or a change is not.
    #[test]
    fn only_a_delivered_or_already_approve_changes_the_crew() {
        let of = |outcome| EngineDecision { outcome, reason: None, why: None };
        assert!(of(DecideOutcome::Delivered).changes_the_crew());
        assert!(of(DecideOutcome::Already).changes_the_crew());
        assert!(!of(DecideOutcome::NotOpen).changes_the_crew());
        assert!(!of(DecideOutcome::Refused).changes_the_crew());
    }
}
