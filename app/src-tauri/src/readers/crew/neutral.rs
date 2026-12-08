//! The Hermes engine's reading, `kinas-crew.v1` (ADR 0035; build spec §11.2): the one shape the engine's companion
//! publishes and the one parser the Mac has for it. This file holds the parser; `apply_neutral` (below it) is the only
//! writer of the `engine_*` tables a reading reaches.
//!
//! The parser is held equal to `packages/engine-contract/src/reading.ts` by the shared fixtures in `fixtures/engine/`:
//! both sides read every `*.synthetic.json` the manifest lists and must accept or refuse each exactly as it says. So
//! every object here is closed (`deny_unknown_fields`), every word list is the contract's, a field the engine could not
//! give is the word `unknown` (never blank, never `null`), and the coherence rules are the TypeScript ones: a task is
//! `ready` or `merged` only with its tests recorded as passed, and `passed` needs some tests passed and none failed.
//!
//! A reading that is not wholly well-formed is refused with one line and nothing is applied: the last good reading stays
//! (ADR 0004). Another `v` is refused with one line, before the shape is looked at.
//!
//! Some fields are read by nothing yet (health, models, the allow-list, the checks): the shape is the contract, and a
//! later slice reads them. They are kept so that a reading the lab got wrong is refused here too.
#![allow(dead_code)]

use serde::de::{self, Deserializer, Visitor};
use rusqlite::params;
use serde::Deserialize;
use std::fmt;
use std::ops::Deref;

/// One line saying why a reading was refused; never a path, a host or a byte of the reading beyond a short quoted value.
pub(crate) type Refused = String;

/// The version this build reads.
pub(crate) const READING_VERSION: u64 = 1;
/// The largest whole number JavaScript keeps exactly: the contract's `int` is a non-negative integer up to this.
const MAX_SAFE: u64 = (1 << 53) - 1;

// ---------------------------------------------------------------------------------------------------------------
// The contract's primitives (packages/engine-contract/src/check.ts, ids.ts).
// ---------------------------------------------------------------------------------------------------------------

/// A whole number, zero or more, at most 2^53 - 1. JSON `12.0` is the number 12 to JavaScript and so it is here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Int(pub u64);

impl<'de> Deserialize<'de> for Int {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl Visitor<'_> for V {
            type Value = Int;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a whole number, zero or more")
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Int, E> {
                if v <= MAX_SAFE {
                    Ok(Int(v))
                } else {
                    Err(E::custom("a whole number too large to be exact"))
                }
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Int, E> {
                u64::try_from(v).map_err(|_| E::custom("a whole number, zero or more, not a negative one")).and_then(|v| self.visit_u64(v))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Int, E> {
                if v.is_finite() && v.fract() == 0.0 && (0.0..=MAX_SAFE as f64).contains(&v) {
                    Ok(Int(v as u64))
                } else {
                    Err(E::custom("a whole number, zero or more"))
                }
            }
        }
        d.deserialize_any(V)
    }
}

/// A string of at most `MAX` characters (counted as JavaScript counts them: UTF-16 code units) with no control character
/// (U+0000 to U+001F, U+007F). It may be empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Text<const MAX: usize>(pub String);

fn text_ok(s: &str, max: usize) -> bool {
    s.encode_utf16().count() <= max && !s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

impl<'de, const MAX: usize> Deserialize<'de> for Text<MAX> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        if text_ok(&s, MAX) {
            Ok(Text(s))
        } else {
            Err(de::Error::custom(format!("a string of at most {MAX} characters with no control character")))
        }
    }
}

/// A model's registry id as the contract carries one (`NonEmpty<80>`): non-empty, at most 80 characters, no control character.
pub(crate) fn valid_model_id(s: &str) -> bool {
    !s.is_empty() && text_ok(s, 80)
}

/// `Text` that is not empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NonEmpty<const MAX: usize>(pub String);

impl<'de, const MAX: usize> Deserialize<'de> for NonEmpty<MAX> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        if !s.is_empty() && text_ok(&s, MAX) {
            Ok(NonEmpty(s))
        } else {
            Err(de::Error::custom(format!("a non-empty string of at most {MAX} characters with no control character")))
        }
    }
}

/// A list of at most `MAX` items.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct List<T, const MAX: usize>(pub Vec<T>);

impl<T, const MAX: usize> Deref for List<T, MAX> {
    type Target = Vec<T>;
    fn deref(&self) -> &Vec<T> {
        &self.0
    }
}

impl<'de, T: Deserialize<'de>, const MAX: usize> Deserialize<'de> for List<T, MAX> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let items = Vec::<T>::deserialize(d)?;
        if items.len() <= MAX {
            Ok(List(items))
        } else {
            Err(de::Error::custom(format!("a list of at most {MAX}")))
        }
    }
}

/// A Kanban card id: `t_` and eight lowercase hex digits.
pub(crate) fn valid_card_id(s: &str) -> bool {
    s.len() == 10 && s.starts_with("t_") && s[2..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A project name: one segment of plain characters, 1 to 100, not starting with `-` or `.`.
pub(crate) fn valid_project(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=100).contains(&b.len()) && (b[0].is_ascii_alphanumeric() || b[0] == b'_') && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// A pull request address on GitHub: https, an owner and a repository, `/pull/` and one to seven digits.
pub(crate) fn valid_pr_url(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("https://github.com/") else { return false };
    if s.len() > 200 {
        return false;
    }
    let part = |p: &str| !p.is_empty() && p.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
    let mut it = rest.split('/');
    match (it.next(), it.next(), it.next(), it.next(), it.next()) {
        (Some(owner), Some(repo), Some("pull"), Some(n), None) => part(owner) && part(repo) && (1..=7).contains(&n.len()) && n.bytes().all(|c| c.is_ascii_digit()),
        _ => false,
    }
}

macro_rules! checked_string {
    ($name:ident, $valid:path, $what:literal) => {
        #[derive(Debug, Clone, PartialEq, Eq)]
        pub(crate) struct $name(pub String);
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let s = String::deserialize(d)?;
                if $valid(&s) {
                    Ok($name(s))
                } else {
                    Err(de::Error::custom(concat!("not ", $what)))
                }
            }
        }
    };
}
checked_string!(CardId, valid_card_id, "a card id (t_ and eight hex digits)");
checked_string!(ProjectName, valid_project, "a project name");
checked_string!(PrUrl, valid_pr_url, "a GitHub pull request address");

/// The word `unknown`, and nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) enum UnknownWord {
    #[serde(rename = "unknown")]
    Unknown,
}

/// A value the engine may be unable to give: the value, or the word `unknown`. Never blank and never `null` (PRD rule 3):
/// `null` matches neither side and is refused.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub(crate) enum Known<T> {
    Unknown(UnknownWord),
    Value(T),
}

impl<T> Known<T> {
    /// The value, or None when the engine said `unknown`.
    pub(crate) fn value(&self) -> Option<&T> {
        match self {
            Known::Value(v) => Some(v),
            Known::Unknown(_) => None,
        }
    }
}

impl Known<Int> {
    pub(crate) fn number(&self) -> Option<i64> {
        self.value().map(|n| n.0 as i64)
    }
}

/// A field that must be present and may be `null`: serde would turn an absent `Option` into `None`, the contract refuses it.
fn required<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(d)
}

/// A closed word list: the enum, each word's text, and the whole list (held equal to `words.ts` by a test).
macro_rules! words {
    ($name:ident, $list:ident { $($var:ident = $s:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
        pub(crate) enum $name { $(#[serde(rename = $s)] $var),+ }
        impl $name {
            pub(crate) fn as_str(self) -> &'static str {
                match self { $(Self::$var => $s),+ }
            }
        }
        pub(crate) const $list: &[&str] = &[$($s),+];
    };
}

words!(TaskWord, TASK_WORDS {
    Queued = "queued", Planning = "planning", Working = "working", WaitingModel = "waiting-model", Testing = "testing",
    Reviewing = "reviewing", NeedsYou = "needs-you", WorkerSaysDone = "worker-says-done", Ready = "ready", Merged = "merged",
    Closed = "closed", Failed = "failed", Interrupted = "interrupted", Stuck = "stuck", Unknown = "unknown",
});
words!(TestsState, TESTS_STATES { Passed = "passed", Failed = "failed", NotRun = "not-run", Unknown = "unknown" });
words!(SecurityState, SECURITY_STATES { Passed = "passed", Failed = "failed", Flagged = "flagged", NotRun = "not-run", Unknown = "unknown" });
words!(AdvisoryState, ADVISORY_STATES { None = "none", Pending = "pending", Consistent = "consistent", Concerns = "concerns" });
words!(ModelKind, MODEL_KINDS { Local = "local", Cloud = "cloud" });
words!(Lane, LANES { Cto = "cto", PiLocal = "pi-local", PiCloud = "pi-cloud" });
words!(EscalationReason, ESCALATION_REASONS {
    CorrectionsLimit = "corrections-limit", LocalFailed = "local-failed", TooLarge = "too-large", ModelUnavailable = "model-unavailable",
    Captain = "captain",
});
words!(TokenSource, TOKEN_SOURCES { Reported = "reported", Estimated = "estimated", Unknown = "unknown" });
words!(EngineStatus, ENGINE_STATUSES { Up = "up", Degraded = "degraded", Down = "down" });
words!(WorkerStatus, WORKER_STATUSES { Claimed = "claimed", Working = "working", WaitingModel = "waiting-model", Blocked = "blocked", Finished = "finished" });
words!(DecisionKind, DECISION_KINDS { Question = "question", ReadyToMerge = "ready-to-merge", FailedNeedsYou = "failed-needs-you" });
words!(EventWord, EVENT_WORDS {
    Submitted = "submitted", Claimed = "claimed", Held = "held", Answered = "answered", TestsPassed = "tests-passed", TestsFailed = "tests-failed",
    TestsNotRun = "tests-not-run", Corrected = "corrected", Escalated = "escalated", Ready = "ready", Merged = "merged", Closed = "closed",
    Failed = "failed", Interrupted = "interrupted",
});

/// Literals the contract fixes: `name: "hermes"`, `kind: "kinas-crew"`, `v: 1`, `sandbox: "bwrap"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) enum HermesName {
    #[serde(rename = "hermes")]
    Hermes,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) enum KindLiteral {
    #[serde(rename = "kinas-crew")]
    KinasCrew,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) enum Bwrap {
    #[serde(rename = "bwrap")]
    Bwrap,
}

// ---------------------------------------------------------------------------------------------------------------
// The reading (packages/engine-contract/src/reading.ts).
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EngineCheck {
    pub id: NonEmpty<40>,
    pub ok: bool,
    #[serde(deserialize_with = "required")]
    pub why: Option<Text<200>>,
    /// The part's release, or null when the lab could not read it (present, never missing).
    #[serde(deserialize_with = "required")]
    pub version: Option<NonEmpty<40>>,
}

/// The limits the engine works under, as the lab states them: a number or the word `unknown`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EngineLimits {
    pub local_sessions: Known<Int>,
    pub corrections: Known<Int>,
    pub stuck_minutes: Known<Int>,
    pub longest_task_minutes: Known<Int>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EngineInfo {
    pub name: HermesName,
    pub version: Known<NonEmpty<40>>,
    pub pinned: bool,
    pub status: EngineStatus,
    pub login_days_left: Known<Int>,
    pub checks: List<EngineCheck, 40>,
    pub limits: EngineLimits,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PrOut {
    pub url: PrUrl,
    pub number: Int,
    pub checks_total: Int,
    pub checks_failed: Int,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TestsOut {
    pub state: TestsState,
    pub passed: Known<Int>,
    pub failed: Known<Int>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SecurityOut {
    pub state: SecurityState,
    pub findings: Known<Int>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EscalationOut {
    pub reason: Known<EscalationReason>,
    pub at: Int,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TokensOut {
    #[serde(rename = "in")]
    pub input: Known<Int>,
    pub out: Known<Int>,
    pub source: TokenSource,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TaskOut {
    pub id: CardId,
    pub project: ProjectName,
    pub title: Text<200>,
    pub word: TaskWord,
    pub lane: Lane,
    pub kind: ModelKind,
    #[serde(deserialize_with = "required")]
    pub queue_position: Option<Int>,
    #[serde(deserialize_with = "required")]
    pub wait_estimate_s: Option<Int>,
    #[serde(deserialize_with = "required")]
    pub started_at: Option<Int>,
    #[serde(deserialize_with = "required")]
    pub ended_at: Option<Int>,
    pub last_activity_at: Known<Int>,
    #[serde(deserialize_with = "required")]
    pub pr: Option<PrOut>,
    pub tests: TestsOut,
    pub security: SecurityOut,
    pub advisory: AdvisoryState,
    /// The advisory review's words: null when there are none, never missing, never empty.
    #[serde(deserialize_with = "required")]
    pub advisory_note: Option<NonEmpty<600>>,
    pub corrections: Int,
    #[serde(deserialize_with = "required")]
    pub escalation: Option<EscalationOut>,
    pub tokens: TokensOut,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkerOut {
    pub run_id: Int,
    pub task: CardId,
    pub model: Known<NonEmpty<80>>,
    pub kind: ModelKind,
    pub harness: Known<NonEmpty<80>>,
    pub sandbox: Known<Bwrap>,
    pub status: WorkerStatus,
    pub worktree: Known<NonEmpty<80>>,
    pub activity: Known<Text<300>>,
    pub started_at: Int,
    #[serde(deserialize_with = "required")]
    pub ended_at: Option<Int>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DecisionOut {
    pub task: CardId,
    pub key: NonEmpty<100>,
    pub kind: DecisionKind,
    pub summary: Text<2000>,
    pub opened_at: Int,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EventOut {
    pub task: CardId,
    pub project: ProjectName,
    pub word: EventWord,
    pub at: Int,
    #[serde(deserialize_with = "required")]
    pub value: Option<Int>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EventsChunk {
    pub epoch: NonEmpty<40>,
    pub offset: Int,
    pub items: List<EventOut, 2000>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelOut {
    pub id: NonEmpty<80>,
    pub kind: ModelKind,
    pub default: bool,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Health {
    pub ram_used_pct: Known<Int>,
    pub cpu_pct: Known<Int>,
    pub gpu: Known<NonEmpty<80>>,
    pub model_busy: Known<bool>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Companion {
    pub version: NonEmpty<40>,
    pub since: Int,
    pub heartbeat_at: Int,
}

/// The `v` of a reading: the number 1, and nothing else (another `v` is refused before this is read).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct One;

impl<'de> Deserialize<'de> for One {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        match Int::deserialize(d)? {
            Int(READING_VERSION) => Ok(One),
            _ => Err(de::Error::custom("exactly 1")),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NeutralReading {
    pub v: One,
    pub kind: KindLiteral,
    pub at: Int,
    pub companion: Companion,
    pub engine: EngineInfo,
    pub tasks: List<TaskOut, 500>,
    pub workers: List<WorkerOut, 100>,
    pub decisions: List<DecisionOut, 100>,
    pub events: EventsChunk,
    pub models: List<ModelOut, 40>,
    pub health: Health,
    pub allowlist: List<ProjectName, 100>,
}

/// A test result is coherent: `passed` means some passed and none failed; `failed` means some failed, with counts (PRD rule 4).
fn tests_incoherent(t: &TestsOut) -> Option<&'static str> {
    let (passed, failed) = (t.passed.number(), t.failed.number());
    match t.state {
        TestsState::Passed if !(passed.is_some_and(|p| p > 0) && failed == Some(0)) => Some("passed means at least one test passed and none failed"),
        TestsState::Failed if !(passed.is_some() && failed.is_some_and(|f| f > 0)) => Some("failed means at least one test failed, with counts"),
        _ => None,
    }
}

/// The rules the shape cannot say: a task is `ready` or `merged` only with its tests recorded as passed, and a test
/// result is coherent. The first breach is the refusal.
fn check_coherence(r: &NeutralReading) -> Result<(), Refused> {
    for (i, t) in r.tasks.iter().enumerate() {
        if let Some(why) = tests_incoherent(&t.tests) {
            return Err(format!("tasks[{i}].tests: {why}"));
        }
        if matches!(t.word, TaskWord::Ready | TaskWord::Merged) && t.tests.state != TestsState::Passed {
            return Err(format!("tasks[{i}].word: {} needs tests recorded as passed (a worker that says done with no tests is worker-says-done)", t.word.as_str()));
        }
    }
    Ok(())
}

/// One line, never a raw byte of the reading beyond a short quoted value.
fn one_line(s: &str) -> String {
    let flat: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    if flat.chars().count() > 240 {
        format!("{}…", flat.chars().take(240).collect::<String>())
    } else {
        flat
    }
}

/// One reading, or the one line saying why it is refused. Another version is refused before the shape is looked at, with
/// one line, and the last good reading stays (ADR 0004).
pub(crate) fn parse(text: &str) -> Result<NeutralReading, Refused> {
    parse_value(serde_json::from_str(text).map_err(|_| "the reading is not JSON".to_string())?)
}

/// `parse` over a document already read, as the envelope's `reading` arrives.
pub(crate) fn parse_value(value: serde_json::Value) -> Result<NeutralReading, Refused> {
    if let Some(v) = value.as_object().and_then(|o| o.get("v")) {
        let is_ours = v.as_f64() == Some(READING_VERSION as f64);
        if !is_ours {
            let shown = one_line(&v.to_string());
            let shown: String = if shown.chars().count() > 40 { format!("{}…", shown.chars().take(40).collect::<String>()) } else { shown };
            return Err(format!("reading version {shown} is not one this build reads (it reads version {READING_VERSION})"));
        }
    }
    let reading: NeutralReading = serde_json::from_value(value).map_err(|e| one_line(&e.to_string()))?;
    check_coherence(&reading)?;
    Ok(reading)
}

// ---------------------------------------------------------------------------------------------------------------
// Applying a reading: the only writer of the engine's tables.
// ---------------------------------------------------------------------------------------------------------------

/// What one application did, for the log line and the caller's cursor.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Applied {
    /// Where the events stream has been taken to: handed back to the companion with the next `reading`.
    pub cursor: crate::remote::Cursor,
    pub tasks: usize,
    pub runs: usize,
    pub new_events: usize,
    pub open_decisions: usize,
}

fn num(n: &Known<Int>) -> Option<i64> {
    n.number()
}

fn opt(n: &Option<Int>) -> Option<i64> {
    n.as_ref().map(|i| i.0 as i64)
}

/// A known word or string as the column holds it: the value, or NULL for `unknown`.
fn known_text<const MAX: usize>(k: &Known<NonEmpty<MAX>>) -> Option<&str> {
    k.value().map(|v| v.0.as_str())
}

/// The engine's header as the Crew page's card draws it, from one reading.
fn info_of(r: &NeutralReading) -> crate::crew::engine_read::StoredInfo {
    use crate::crew::engine_read::{CheckView, HealthView, LimitsView, ModelView, StoredInfo};
    StoredInfo {
        name: "hermes".into(),
        version: known_text(&r.engine.version).map(str::to_string),
        pinned: r.engine.pinned,
        status: r.engine.status.as_str().into(),
        login_days_left: num(&r.engine.login_days_left),
        checks: r.engine.checks.iter().map(|c| CheckView { id: c.id.0.clone(), ok: c.ok, why: c.why.as_ref().map(|w| w.0.clone()), version: c.version.as_ref().map(|v| v.0.clone()) }).collect(),
        limits: LimitsView {
            local_sessions: num(&r.engine.limits.local_sessions),
            corrections: num(&r.engine.limits.corrections),
            stuck_minutes: num(&r.engine.limits.stuck_minutes),
            longest_task_minutes: num(&r.engine.limits.longest_task_minutes),
        },
        models: r.models.iter().map(|m| ModelView { id: m.id.0.clone(), kind: m.kind.as_str().into(), default: m.default, available: m.available }).collect(),
        health: HealthView {
            ram_used_pct: num(&r.health.ram_used_pct),
            cpu_pct: num(&r.health.cpu_pct),
            gpu: known_text(&r.health.gpu).map(str::to_string),
            model_busy: r.health.model_busy.value().copied(),
        },
        allowlist: r.allowlist.iter().map(|p| p.0.clone()).collect(),
    }
}

/// Writes one reading into the `engine_*` tables, in the caller's transaction, and nothing else. It is idempotent: the same
/// reading applied again changes only the `observed_at` stamps. A task that is not in the reading any more gets `gone_at`,
/// is never deleted, and returns when it comes back; a decision is open while the reading carries it and closed when it
/// does not; an event is kept once, by its task, its word and its time. A `Known` that is `unknown` is stored as NULL,
/// never as a made-up value.
///
/// It never inserts into `engine_state`, whose default is Firstmate: that row says which engine the pages read, and only
/// the captain's switch writes it. A reading refreshes the row's engine facts (status, version, sign-in days, cursor)
/// when there is one.
///
/// A task has many runs. A worker row is one run; a task's own fields (tests, security, tokens, escalation) are the
/// state of its latest run, so they go to that run's row and an earlier attempt keeps what it had.
pub(crate) fn apply_neutral(tx: &rusqlite::Transaction, org: &str, r: &NeutralReading, now: i64) -> rusqlite::Result<Applied> {
    let reading_at = r.at.0 as i64;

    // The tasks: the definition, and the live state the lab derived.
    for t in r.tasks.iter() {
        tx.execute(
            "INSERT INTO engine_tasks (org_id, id, project, title, lane, first_seen_at, last_seen_at, gone_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
             ON CONFLICT (org_id, id) DO UPDATE SET project = excluded.project, title = excluded.title, lane = excluded.lane,
               last_seen_at = excluded.last_seen_at, gone_at = NULL",
            params![org, t.id.0, t.project.0, t.title.0, t.lane.as_str(), now, reading_at],
        )?;
        let pr = t.pr.as_ref();
        let escalation = t.escalation.as_ref();
        tx.execute(
            "INSERT INTO engine_task_state (org_id, task_id, word, lane, model_kind, queue_position, wait_estimate_s, pr_url, pr_number, pr_checks_total,
               pr_checks_failed, tests_state, tests_passed, tests_failed, security_state, security_findings, advisory, corrections, escalation_reason,
               escalation_at, tokens_in, tokens_out, tokens_source, last_activity_at, started_at, ended_at, observed_at, advisory_note)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)
             ON CONFLICT (org_id, task_id) DO UPDATE SET word = excluded.word, lane = excluded.lane, model_kind = excluded.model_kind,
               queue_position = excluded.queue_position, wait_estimate_s = excluded.wait_estimate_s, pr_url = excluded.pr_url, pr_number = excluded.pr_number,
               pr_checks_total = excluded.pr_checks_total, pr_checks_failed = excluded.pr_checks_failed, tests_state = excluded.tests_state,
               tests_passed = excluded.tests_passed, tests_failed = excluded.tests_failed, security_state = excluded.security_state,
               security_findings = excluded.security_findings, advisory = excluded.advisory, corrections = excluded.corrections,
               escalation_reason = excluded.escalation_reason, escalation_at = excluded.escalation_at, tokens_in = excluded.tokens_in,
               tokens_out = excluded.tokens_out, tokens_source = excluded.tokens_source, last_activity_at = excluded.last_activity_at,
               started_at = excluded.started_at, ended_at = excluded.ended_at, observed_at = excluded.observed_at,
               advisory_note = excluded.advisory_note",
            params![
                org,
                t.id.0,
                t.word.as_str(),
                t.lane.as_str(),
                t.kind.as_str(),
                opt(&t.queue_position),
                opt(&t.wait_estimate_s),
                pr.map(|p| p.url.0.as_str()),
                pr.map(|p| p.number.0 as i64),
                pr.map(|p| p.checks_total.0 as i64),
                pr.map(|p| p.checks_failed.0 as i64),
                t.tests.state.as_str(),
                num(&t.tests.passed),
                num(&t.tests.failed),
                t.security.state.as_str(),
                num(&t.security.findings),
                t.advisory.as_str(),
                t.corrections.0 as i64,
                escalation.and_then(|e| e.reason.value()).map(|w| w.as_str()),
                escalation.map(|e| e.at.0 as i64),
                num(&t.tokens.input),
                num(&t.tokens.out),
                t.tokens.source.as_str(),
                num(&t.last_activity_at),
                opt(&t.started_at),
                opt(&t.ended_at),
                now,
                t.advisory_note.as_ref().map(|n| n.0.as_str()),
            ],
        )?;
    }
    // A task the reading does not carry any more is gone, once, and never deleted.
    let present: std::collections::HashSet<&str> = r.tasks.iter().map(|t| t.id.0.as_str()).collect();
    let live: Vec<String> = tx
        .prepare("SELECT id FROM engine_tasks WHERE org_id = ?1 AND gone_at IS NULL")?
        .query_map(params![org], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for id in live.iter().filter(|id| !present.contains(id.as_str())) {
        tx.execute("UPDATE engine_tasks SET gone_at = ?3 WHERE org_id = ?1 AND id = ?2 AND gone_at IS NULL", params![org, id, now])?;
    }

    // The runs: a worker is one attempt at one task, and a task keeps every attempt it had.
    let mut touched: Vec<&str> = Vec::new();
    for w in r.workers.iter() {
        tx.execute(
            "INSERT INTO engine_runs (org_id, task_id, run_id, attempt, model, model_kind, harness, sandbox, worktree_name, run_status, activity, started_at, ended_at)
             VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT (org_id, task_id, run_id) DO UPDATE SET model = excluded.model, model_kind = excluded.model_kind, harness = excluded.harness,
               sandbox = excluded.sandbox, worktree_name = excluded.worktree_name, run_status = excluded.run_status, activity = excluded.activity,
               started_at = excluded.started_at, ended_at = excluded.ended_at",
            params![
                org,
                w.task.0,
                w.run_id.0 as i64,
                known_text(&w.model),
                w.kind.as_str(),
                known_text(&w.harness),
                w.sandbox.value().map(|_| "bwrap"),
                known_text(&w.worktree),
                w.status.as_str(),
                w.activity.value().map(|a| a.0.as_str()),
                w.started_at.0 as i64,
                opt(&w.ended_at),
            ],
        )?;
        touched.push(w.task.0.as_str());
    }
    // The attempt number is the run's place among the task's runs as this Mac has them; the runner's own number is not in the reading.
    for task in touched {
        tx.execute(
            "UPDATE engine_runs SET attempt = (SELECT count(*) FROM engine_runs o WHERE o.org_id = engine_runs.org_id AND o.task_id = engine_runs.task_id
               AND o.run_id <= engine_runs.run_id) WHERE org_id = ?1 AND task_id = ?2",
            params![org, task],
        )?;
    }
    // A task's own fields are its latest run's.
    for t in r.tasks.iter() {
        tx.execute(
            "UPDATE engine_runs SET tests_state = ?3, tests_passed = ?4, tests_failed = ?5, security_state = ?6, security_findings = ?7,
               tokens_in = ?8, tokens_out = ?9, tokens_source = ?10, escalation_reason = ?11
             WHERE org_id = ?1 AND task_id = ?2 AND run_id = (SELECT MAX(run_id) FROM engine_runs WHERE org_id = ?1 AND task_id = ?2)",
            params![
                org,
                t.id.0,
                t.tests.state.as_str(),
                num(&t.tests.passed),
                num(&t.tests.failed),
                t.security.state.as_str(),
                num(&t.security.findings),
                num(&t.tokens.input),
                num(&t.tokens.out),
                t.tokens.source.as_str(),
                t.escalation.as_ref().and_then(|e| e.reason.value()).map(|w| w.as_str()),
            ],
        )?;
    }

    // The decisions: open while the reading carries them, closed when it does not.
    for d in r.decisions.iter() {
        tx.execute(
            "INSERT INTO engine_decisions (org_id, task_id, key, verb, summary, opened_at, closed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)
             ON CONFLICT (org_id, task_id, key) DO UPDATE SET verb = excluded.verb, summary = excluded.summary, opened_at = excluded.opened_at, closed_at = NULL",
            params![org, d.task.0, d.key.0, d.kind.as_str(), d.summary.0, d.opened_at.0 as i64],
        )?;
    }
    let carried: std::collections::HashSet<(&str, &str)> = r.decisions.iter().map(|d| (d.task.0.as_str(), d.key.0.as_str())).collect();
    let open: Vec<(String, String)> = tx
        .prepare("SELECT task_id, key FROM engine_decisions WHERE org_id = ?1 AND closed_at IS NULL")?
        .query_map(params![org], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (task, key) in open.iter().filter(|(t, k)| !carried.contains(&(t.as_str(), k.as_str()))) {
        tx.execute("UPDATE engine_decisions SET closed_at = ?4 WHERE org_id = ?1 AND task_id = ?2 AND key = ?3 AND closed_at IS NULL", params![org, task, key, now])?;
    }

    // The events: each kept once, by what it says (task, word, time). The lab's positions can shift within one epoch, so the
    // offset is only the cursor handed back, never an identity.
    let mut new_events = 0;
    for e in r.events.items.iter() {
        new_events += tx.execute(
            "INSERT OR IGNORE INTO engine_events (org_id, task_id, project, word, at, value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![org, e.task.0, e.project.0, e.word.as_str(), e.at.0 as i64, opt(&e.value)],
        )?;
    }

    // The engine's own facts, on the row the captain's switch made; never a row of its own making.
    tx.execute(
        "UPDATE engine_state SET status = ?2, version = ?3, pinned = ?4, login_days_left = ?5, events_epoch = ?6, events_offset = ?7, observed_at = ?8, info = ?9 WHERE org_id = ?1",
        params![
            org,
            r.engine.status.as_str(),
            known_text(&r.engine.version),
            r.engine.pinned,
            num(&r.engine.login_days_left),
            r.events.epoch.0,
            r.events.offset.0 as i64,
            now,
            serde_json::to_string(&info_of(r)).unwrap_or_default()
        ],
    )?;

    Ok(Applied {
        cursor: crate::remote::Cursor { epoch: r.events.epoch.0.clone(), offset: r.events.offset.0, events: 0 },
        tasks: r.tasks.len(),
        runs: r.workers.len(),
        new_events,
        open_decisions: r.decisions.len(),
    })
}

/// Where the events stream has been taken to, for the next `reading` request; None before the first one is applied.
pub(crate) fn cursor_of(conn: &rusqlite::Connection, org: &str) -> Option<crate::remote::Cursor> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT events_epoch, events_offset FROM engine_state WHERE org_id = ?1", params![org], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?)))
        .optional()
        .ok()
        .flatten()
        .and_then(|(epoch, offset)| Some(crate::remote::Cursor { epoch: epoch?, offset: u64::try_from(offset?).ok()?, events: 0 }))
}

#[cfg(test)]
#[allow(clippy::type_complexity)] // a row read as a tuple, once, in a test
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};

    fn fixtures_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/engine")
    }

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join(name)).unwrap()
    }

    /// A reading that parses, changed by `edit`, as text.
    fn changed(edit: impl FnOnce(&mut Value)) -> String {
        let mut v: Value = serde_json::from_str(&fixture("reading.full.synthetic.json")).unwrap();
        edit(&mut v);
        v.to_string()
    }

    #[test]
    fn every_fixture_is_parsed_or_refused_as_the_manifest_says_and_the_folder_is_the_manifest() {
        let manifest: Vec<Value> = serde_json::from_str(&fixture("manifest.json")).unwrap();
        let listed: std::collections::BTreeSet<String> = manifest.iter().map(|m| m["file"].as_str().unwrap().to_string()).collect();
        let on_disk: std::collections::BTreeSet<String> = std::fs::read_dir(fixtures_dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.ends_with(".synthetic.json"))
            .collect();
        assert_eq!(on_disk, listed, "the folder's fixtures and the manifest's differ: a fixture added on one side only");
        let mut readings = 0;
        for entry in &manifest {
            if entry["kind"] != "reading" {
                continue;
            }
            readings += 1;
            let file = entry["file"].as_str().unwrap();
            let parsed = parse(&fixture(file));
            assert_eq!(parsed.is_ok(), entry["ok"].as_bool().unwrap(), "{file}: {:?}", parsed.as_ref().err());
        }
        assert!(readings >= 8, "the manifest lists the readings");
    }

    #[test]
    fn another_version_is_refused_with_exactly_one_line() {
        let why = parse(&fixture("refused.other-version.synthetic.json")).unwrap_err();
        assert!(!why.contains('\n') && !why.is_empty(), "{why:?}");
        assert!(why.contains("version"), "{why}");
        for v in [json!(2), json!("1"), json!(null), json!(0), json!([1])] {
            let text = changed(|r| r["v"] = v.clone());
            let why = parse(&text).unwrap_err();
            assert!(why.starts_with("reading version "), "{v}: {why}");
            assert!(!why.contains('\n'), "{v}: {why:?}");
        }
        // The same number written as 1.0 is the number 1 to the contract's own parser, and so it is here.
        assert!(parse(&changed(|r| r["v"] = json!(1.0))).is_ok());
    }

    #[test]
    fn a_word_list_is_the_contracts() {
        let words = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/engine-contract/src/words.ts")).unwrap();
        let list_of = |name: &str| -> Vec<String> {
            let after = words.split(&format!("export const {name} = [")).nth(1).unwrap_or_else(|| panic!("{name} is not in words.ts"));
            after.split(']').next().unwrap().split('"').skip(1).step_by(2).map(str::to_string).collect()
        };
        let ours: [(&str, &[&str]); 12] = [
            ("TASK_WORDS", TASK_WORDS),
            ("TESTS_STATES", TESTS_STATES),
            ("SECURITY_STATES", SECURITY_STATES),
            ("ADVISORY_STATES", ADVISORY_STATES),
            ("MODEL_KINDS", MODEL_KINDS),
            ("LANES", LANES),
            ("ESCALATION_REASONS", ESCALATION_REASONS),
            ("TOKEN_SOURCES", TOKEN_SOURCES),
            ("ENGINE_STATUSES", ENGINE_STATUSES),
            ("WORKER_STATUSES", WORKER_STATUSES),
            ("DECISION_KINDS", DECISION_KINDS),
            ("EVENT_WORDS", EVENT_WORDS),
        ];
        for (name, rust) in ours {
            assert_eq!(list_of(name), rust, "{name} differs from packages/engine-contract/src/words.ts");
        }
    }

    #[test]
    fn known_takes_a_value_or_the_word_unknown_and_refuses_null() {
        // A Known field the lab could not give is the word, and parses to nothing the page would draw as a number.
        let r = parse(&fixture("reading.unknowns.synthetic.json")).unwrap();
        assert_eq!(r.engine.version, Known::Unknown(UnknownWord::Unknown));
        assert_eq!(r.engine.login_days_left.number(), None);
        assert_eq!(r.health.model_busy.value(), None);
        assert!(r.tasks.iter().all(|t| t.tests.passed.value().is_none() && t.tokens.input.value().is_none()));
        // null is not the word: it is refused, wherever a Known stands.
        for path in ["/tasks/0/tests/passed", "/tasks/0/last_activity_at", "/tasks/0/tokens/in", "/tasks/0/security/findings", "/engine/login_days_left", "/engine/version", "/health/gpu", "/health/model_busy", "/workers/0/model", "/workers/0/sandbox", "/workers/0/activity"] {
            let text = changed(|r| *r.pointer_mut(path).unwrap_or_else(|| panic!("{path}")) = Value::Null);
            assert!(parse(&text).is_err(), "null at {path} was accepted");
        }
        // And a blank where a number or a word is wanted.
        for path in ["/tasks/0/title", "/workers/0/model", "/workers/0/worktree", "/decisions/0/key", "/events/epoch", "/engine/version"] {
            let blank = path == "/tasks/0/title";
            let text = changed(|r| *r.pointer_mut(path).unwrap() = json!(""));
            assert_eq!(parse(&text).is_ok(), blank, "an empty string at {path}");
        }
    }

    #[test]
    fn a_nullable_field_must_be_present_and_an_unknown_field_is_refused() {
        for (path, key) in [("/tasks/0", "pr"), ("/tasks/0", "escalation"), ("/tasks/0", "advisory_note"), ("/tasks/0", "queue_position"), ("/workers/0", "ended_at"), ("/events/items/0", "value"), ("/engine/checks/0", "why")] {
            let text = changed(|r| {
                r.pointer_mut(path).unwrap().as_object_mut().unwrap().remove(key);
            });
            assert!(parse(&text).is_err(), "{path}/{key} absent was accepted: it may be null, never missing");
        }
        for path in ["", "/tasks/0", "/tasks/0/tests", "/tasks/0/tokens", "/workers/0", "/decisions/0", "/events", "/events/items/0", "/engine", "/engine/checks/0", "/health", "/companion", "/models/0"] {
            let text = changed(|r| {
                r.pointer_mut(path).unwrap().as_object_mut().unwrap().insert("surprise".into(), json!(1));
            });
            assert!(parse(&text).is_err(), "an extra field at {path:?} was accepted");
        }
        let text = changed(|r| {
            r["tasks"][0].as_object_mut().unwrap().remove("title");
        });
        assert!(parse(&text).is_err(), "a missing field");
        assert!(parse("[]").is_err() && parse("null").is_err() && parse("not json").is_err());
    }

    #[test]
    fn a_word_outside_its_list_is_refused() {
        for (path, bad) in [("/tasks/0/word", "done"), ("/tasks/0/lane", "pi-gpu"), ("/tasks/0/kind", "remote"), ("/tasks/0/tests/state", "ok"), ("/tasks/0/advisory", "approved"), ("/tasks/0/tokens/source", "guessed"), ("/engine/status", "sleeping"), ("/workers/0/status", "idle"), ("/decisions/0/kind", "approve"), ("/events/items/0/word", "status")] {
            let text = changed(|r| *r.pointer_mut(path).unwrap() = json!(bad));
            assert!(parse(&text).is_err(), "{bad:?} at {path}");
        }
        // The closed lists include the word unknown where the contract gives it one.
        assert!(parse(&changed(|r| r["tasks"][0]["word"] = json!("unknown"))).is_ok());
        assert!(parse(&changed(|r| r["tasks"][0]["escalation"] = json!({"reason": "unknown", "at": 1}))).is_ok());
        assert!(parse(&changed(|r| r["tasks"][0]["escalation"] = json!({"reason": "bored", "at": 1}))).is_err());
    }

    #[test]
    fn ids_addresses_and_text_are_held_to_the_contracts_rules() {
        let task = |field: &str, v: Value| changed(|r| r["tasks"][0][field] = v);
        for bad in ["t_0000000", "t_000000000", "T_00000000", "t_0000000G", "x_00000000", "t_00000000\n", ""] {
            assert!(parse(&task("id", json!(bad))).is_err(), "card id {bad:?}");
        }
        for bad in ["", "-x", ".x", "a b", "a/b", "a\n", &"a".repeat(101)] {
            assert!(parse(&task("project", json!(bad))).is_err(), "project {bad:?}");
        }
        assert!(parse(&task("project", json!("a".repeat(100)))).is_ok());
        let pr = |url: &str| changed(|r| r["tasks"][5]["pr"]["url"] = json!(url));
        assert!(parse(&pr("https://github.com/example-owner/scratch-repo/pull/8")).is_ok());
        for bad in [
            "http://github.com/o/r/pull/8",
            "https://github.com/o/r/pull/12345678",
            "https://github.com/o/r/pull/",
            "https://github.com/o/r/pull/8/",
            "https://github.com/o/r/pull/8\n",
            "https://github.com/o/pull/8",
            "https://github.com/o/r/issues/8",
            "https://gitlab.com/o/r/pull/8",
            "https://github.com/o/r r/pull/8",
        ] {
            assert!(parse(&pr(bad)).is_err(), "pr url {bad:?}");
        }
        // Length is counted as JavaScript counts it, in UTF-16 units: 100 emoji are 200 units, 101 are 202.
        assert!(parse(&task("title", json!("😀".repeat(100)))).is_ok());
        assert!(parse(&task("title", json!("😀".repeat(101)))).is_err());
        assert!(parse(&task("title", json!("a".repeat(200)))).is_ok());
        assert!(parse(&task("title", json!("a".repeat(201)))).is_err());
        for c in ['\u{0}', '\u{1f}', '\u{7f}', '\n', '\t'] {
            assert!(parse(&task("title", json!(format!("a{c}b")))).is_err(), "control character {:?}", c);
        }
        assert!(parse(&task("title", json!("a b \u{80} é"))).is_ok(), "U+0080 and above are not control characters here");
    }

    /// The advisory review's note (build spec §22 D9) is `null` or non-empty text of at most 600 UTF-16 units with no control
    /// character, the contract's `nullable(nonEmpty(600))`; absent is refused (it may be null, never missing).
    #[test]
    fn the_advisory_note_is_null_or_non_empty_text_of_at_most_600_units() {
        let note = |v: Value| changed(|r| r["tasks"][7]["advisory_note"] = v);
        assert!(parse(&note(Value::Null)).is_ok());
        assert!(parse(&note(json!("x"))).is_ok());
        assert!(parse(&note(json!("a".repeat(600)))).is_ok());
        assert!(parse(&note(json!("😀".repeat(300)))).is_ok(), "300 emoji are 600 units");
        assert!(parse(&note(json!("a b \u{80} é"))).is_ok());
        for bad in [json!(""), json!("a".repeat(601)), json!("😀".repeat(301)), json!(3), json!(true), json!(["a"]), json!({"a": 1})] {
            assert!(parse(&note(bad.clone())).is_err(), "{bad}");
        }
        for c in ['\u{0}', '\u{1f}', '\u{7f}', '\n', '\t'] {
            assert!(parse(&note(json!(format!("a{c}b")))).is_err(), "control character {c:?}");
        }
        let reading = parse(&fixture("reading.full.synthetic.json")).unwrap();
        let notes: Vec<Option<&str>> = reading.tasks.iter().map(|t| t.advisory_note.as_ref().map(|n| n.0.as_str())).collect();
        assert_eq!(notes.iter().filter(|n| n.is_some()).count(), 2);
        assert_eq!(notes[7], Some("The report matches the request."));
        assert_eq!(notes[14], Some("The report says the tests passed but names no test for the new check."));
    }

    #[test]
    fn whole_numbers_are_the_contracts_int() {
        let corr = |v: Value| changed(|r| r["tasks"][0]["corrections"] = v);
        for ok in [json!(0), json!(7), json!(2.0), json!(9007199254740991u64)] {
            assert!(parse(&corr(ok.clone())).is_ok(), "{ok}");
        }
        for bad in [json!(-1), json!(1.5), json!(9007199254740992u64), json!("3"), json!(null), json!(true), json!(1e300)] {
            assert!(parse(&corr(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_test_result_must_be_coherent_and_ready_or_merged_needs_tests_passed() {
        let set = |idx: usize, tests: Value, word: Option<&str>| {
            changed(|r| {
                r["tasks"][idx]["tests"] = tests;
                if let Some(w) = word {
                    r["tasks"][idx]["word"] = json!(w);
                }
            })
        };
        // Task 7 is ready with 12 passed and 0 failed.
        assert!(parse(&set(7, json!({"state": "passed", "passed": 12, "failed": 0}), None)).is_ok());
        for bad in [
            json!({"state": "passed", "passed": 0, "failed": 0}),
            json!({"state": "passed", "passed": 12, "failed": 1}),
            json!({"state": "passed", "passed": "unknown", "failed": "unknown"}),
            json!({"state": "passed", "passed": 12, "failed": "unknown"}),
            json!({"state": "passed", "passed": "unknown", "failed": 0}),
        ] {
            assert!(parse(&set(7, bad.clone(), None)).is_err(), "{bad}");
        }
        // A failed result is whole or refused.
        assert!(parse(&set(10, json!({"state": "failed", "passed": 10, "failed": 2}), None)).is_ok());
        for bad in [json!({"state": "failed", "passed": 10, "failed": 0}), json!({"state": "failed", "passed": "unknown", "failed": 2}), json!({"state": "failed", "passed": 1, "failed": "unknown"})] {
            assert!(parse(&set(10, bad.clone(), None)).is_err(), "{bad}");
        }
        // The state that says nothing was run, or that nobody knows, carries no rule on the counts.
        assert!(parse(&set(0, json!({"state": "not-run", "passed": 3, "failed": 1}), None)).is_ok());
        // ready and merged need passed tests; a worker that says done does not.
        for word in ["ready", "merged"] {
            let why = parse(&set(0, json!({"state": "not-run", "passed": "unknown", "failed": "unknown"}), Some(word))).unwrap_err();
            assert!(why.contains(word) && why.contains("tests"), "{why}");
            assert!(parse(&set(0, json!({"state": "failed", "passed": 1, "failed": 1}), Some(word))).is_err());
        }
        assert!(parse(&set(0, json!({"state": "not-run", "passed": "unknown", "failed": "unknown"}), Some("worker-says-done"))).is_ok());
    }

    #[test]
    fn a_list_over_its_cap_is_refused() {
        let many = |n: usize| changed(|r| r["allowlist"] = json!((0..n).map(|i| format!("p{i}")).collect::<Vec<_>>()));
        assert!(parse(&many(100)).is_ok());
        assert!(parse(&many(101)).is_err());
    }

    // -----------------------------------------------------------------------------------------------------------
    // apply_neutral
    // -----------------------------------------------------------------------------------------------------------

    use crate::crew::engine_read::{set_engine, Engine};
    use crate::store::Store;
    use rusqlite::{types::Value as Sql, Connection};
    use std::collections::BTreeMap;

    type Dump = BTreeMap<String, Vec<Vec<Sql>>>;

    /// Every row of the tables `want` accepts, in rowid order, leaving out the columns named `observed_at`.
    fn dump(conn: &Connection, want: impl Fn(&str) -> bool) -> Dump {
        let names: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .filter(|n: &String| want(n))
            .collect();
        names
            .into_iter()
            .map(|n| {
                let mut stmt = conn.prepare(&format!("SELECT * FROM \"{n}\" ORDER BY rowid")).unwrap();
                let keep: Vec<usize> = (0..stmt.column_count()).filter(|i| stmt.column_name(*i).unwrap() != "observed_at").collect();
                let rows = stmt
                    .query_map([], |r| keep.iter().map(|i| r.get::<_, Sql>(*i)).collect::<rusqlite::Result<Vec<_>>>())
                    .unwrap()
                    .map(Result::unwrap)
                    .collect();
                (n, rows)
            })
            .collect()
    }

    fn engine_tables(n: &str) -> bool {
        n.starts_with("engine_")
    }

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        (dir, store)
    }

    fn apply_text(conn: &mut Connection, org: &str, text: &str, now: i64) -> Applied {
        let reading = parse(text).unwrap_or_else(|why| panic!("the test's reading is refused: {why}"));
        let tx = conn.transaction().unwrap();
        let applied = apply_neutral(&tx, org, &reading, now).unwrap();
        tx.commit().unwrap();
        applied
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// Rows in every table the engine does not own, as the Firstmate-era pages read them.
    fn seed_the_firstmate_era(conn: &Connection, org: &str) {
        conn.execute_batch(&format!(
            "INSERT INTO settings (org_id, key, value) VALUES ('{org}', 'appearance', '\"dark\"');
             INSERT INTO reader_status (org_id, reader, state, stale_after_ms, dead_after_ms) VALUES ('{org}', 'crew', 'ok', 60000, 43200000);
             INSERT INTO crew_tasks (org_id, id, kind, snapshot_generated, first_seen_at, last_seen_at, done_at) VALUES ('{org}', 'live-9c2e', 'scout', 'g', 2, 3, NULL);
             INSERT INTO crew_workers (org_id, task_id, session, pane_id, alive, observed_at) VALUES ('{org}', 'live-9c2e', 's', 'w1:p1', 1, 3);
             INSERT INTO crew_events (org_id, task_id, at, kind, text) VALUES ('{org}', 'live-9c2e', 2, 'word', 'working');
             INSERT INTO crew_decisions (org_id, task_id, key, verb, summary, opened_at) VALUES ('{org}', 'live-9c2e', 'k', 'needs-decision', 'q', 2);
             INSERT INTO crew_ledger (org_id, task_id, event, at, pr_url) VALUES ('{org}', 'live-9c2e', 'dispatched', 1, '');
             INSERT INTO crew_answers (org_id, request_id, task_id, item_key, kind, origin, outcome) VALUES ('{org}', 'r1', 'live-9c2e', 'live-9c2e@k@2', 'answer', 'mac', 'delivered');
             INSERT INTO factory_events (org_id, task_id, project, event, at) VALUES ('{org}', 'live-9c2e', 'p', 'dispatched', 4);
             INSERT INTO focus_spans (org_id, start, end) VALUES ('{org}', 1, 2);
             INSERT INTO vps_reachability (org_id, label, last_attempt_at) VALUES ('{org}', 'vps-1', 9);"
        ))
        .unwrap();
    }

    /// The reading again with `edit` applied to its JSON.
    fn full_changed(edit: impl FnOnce(&mut Value)) -> String {
        changed(edit)
    }

    /// Fails if `apply_neutral` ever writes a table the engine does not own (the captain's rule: the Firstmate era is
    /// not changed), or an engine table is written in a second pass.
    #[test]
    fn applying_a_reading_writes_only_engine_tables_and_leaves_every_other_table_as_it_was() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        seed_the_firstmate_era(&conn, &org);
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        let theirs = |n: &str| !engine_tables(n);
        let before = dump(&conn, theirs);
        assert!(before["crew_tasks"].len() == 1 && before["crew_decisions"].len() == 1 && before["vps_reachability"].len() == 1);
        let applied = apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        apply_text(&mut conn, &org, &fixture("reading.minimal.synthetic.json"), 2_000);
        assert_eq!(applied.tasks, 16);
        assert_eq!(dump(&conn, theirs), before, "a table the engine does not own changed");
        // Not even the schema moved.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks"), 16);
    }

    #[test]
    fn applying_the_same_reading_twice_changes_nothing_but_the_observed_stamps() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        let text = fixture("reading.full.synthetic.json");
        let first = apply_text(&mut conn, &org, &text, 1_000);
        let once = dump(&conn, engine_tables);
        let again = apply_text(&mut conn, &org, &text, 2_000);
        assert_eq!(dump(&conn, engine_tables), once, "a second application changed a row");
        assert_eq!(first.new_events, 3);
        assert_eq!(again.new_events, 0, "an event counted twice");
        assert_eq!(again.cursor, first.cursor);
        // What did change is the stamp, in both places that carry one.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_task_state WHERE observed_at = 2000"), 16);
        assert_eq!(count(&conn, "SELECT observed_at FROM engine_state"), 2_000);
        // And first_seen_at is the first sight, not the last.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks WHERE first_seen_at = 1000"), 16);
    }

    #[test]
    fn the_cursor_comes_back_and_an_event_is_kept_once_by_what_it_says() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        assert_eq!(cursor_of(&conn, &org), None, "no cursor before the first reading");
        let first = apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        assert_eq!(first.cursor, crate::remote::Cursor { epoch: "e1".into(), offset: 3, events: 0 });
        assert_eq!(cursor_of(&conn, &org), Some(first.cursor.clone()));
        // A later reading re-sends the last event and brings two new ones: offset 5 is the position after the last of them.
        let later = full_changed(|r| {
            r["events"]["offset"] = json!(5);
            r["events"]["items"] = json!([
                {"task": "t_000000f0", "project": "kinas", "word": "escalated", "at": 1796589000000u64, "value": null},
                {"task": "t_00000002", "project": "scratch-repo", "word": "tests-passed", "at": 1796590700000u64, "value": 14},
                {"task": "t_00000002", "project": "scratch-repo", "word": "ready", "at": 1796590800000u64, "value": null}
            ]);
        });
        let applied = apply_text(&mut conn, &org, &later, 2_000);
        assert_eq!(applied.new_events, 2);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_events"), 5);
        assert_eq!(cursor_of(&conn, &org).unwrap().offset, 5);
        // A new epoch sends the whole list again, and an older event added late shifts every position after it: an event is
        // what it says, not where it stands, so neither counts anything twice.
        let restarted = full_changed(|r| {
            r["events"]["epoch"] = json!("e2");
            r["events"]["offset"] = json!(4);
            r["events"]["items"] = json!([
                {"task": "t_00000002", "project": "scratch-repo", "word": "submitted", "at": 1796589800000u64, "value": null},
                {"task": "t_00000002", "project": "scratch-repo", "word": "submitted", "at": 1796589900000u64, "value": null},
                {"task": "t_00000002", "project": "scratch-repo", "word": "tests-passed", "at": 1796590200000u64, "value": 12},
                {"task": "t_000000f0", "project": "kinas", "word": "escalated", "at": 1796589000000u64, "value": null}
            ]);
        });
        assert_eq!(apply_text(&mut conn, &org, &restarted, 3_000).new_events, 1, "only the one that is new");
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_events"), 6);
        assert_eq!(cursor_of(&conn, &org), Some(crate::remote::Cursor { epoch: "e2".into(), offset: 4, events: 0 }));
    }

    /// Fails if a run is overwritten by the next attempt instead of kept, or if a task's fields go to a run that is not its latest.
    #[test]
    fn a_task_has_many_runs_and_its_model_tokens_and_tests_belong_to_the_run() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        // Attempt one: task 2 (t_00000002) is on run 3, and its tests failed.
        let one = full_changed(|r| {
            r["tasks"][2]["word"] = json!("failed");
            r["tasks"][2]["tests"] = json!({"state": "failed", "passed": 10, "failed": 2});
            r["tasks"][2]["tokens"] = json!({"in": 100, "out": 20, "source": "reported"});
            r["workers"][0]["model"] = json!("local-default");
        });
        apply_text(&mut conn, &org, &one, 1_000);
        // Attempt two: the runner started run 4 on the cloud, and the tests passed.
        let two = full_changed(|r| {
            r["tasks"][2]["word"] = json!("ready");
            r["tasks"][2]["tests"] = json!({"state": "passed", "passed": 12, "failed": 0});
            r["tasks"][2]["tokens"] = json!({"in": 900, "out": 70, "source": "estimated"});
            r["workers"][0]["run_id"] = json!(4);
            r["workers"][0]["model"] = json!("cloud-strong");
            r["workers"][0]["kind"] = json!("cloud");
            r["workers"][0]["status"] = json!("finished");
            r["workers"][0]["ended_at"] = json!(1796590600000u64);
        });
        apply_text(&mut conn, &org, &two, 2_000);
        let run = |id: i64| -> (i64, Option<String>, Option<String>, Option<String>, Option<i64>, Option<i64>, Option<String>) {
            conn.query_row(
                "SELECT attempt, model, model_kind, tests_state, tests_passed, tokens_in, tokens_source FROM engine_runs WHERE task_id = 't_00000002' AND run_id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .unwrap()
        };
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_runs WHERE task_id = 't_00000002'"), 2, "a task keeps every attempt");
        assert_eq!(run(3), (1, Some("local-default".into()), Some("local".into()), Some("failed".into()), Some(10), Some(100), Some("reported".into())), "the first attempt keeps what it had");
        assert_eq!(run(4), (2, Some("cloud-strong".into()), Some("cloud".into()), Some("passed".into()), Some(12), Some(900), Some("estimated".into())));
        // The live state is the latest one, and it is one row per task.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_task_state WHERE task_id = 't_00000002'"), 1);
        let word: String = conn.query_row("SELECT word FROM engine_task_state WHERE task_id = 't_00000002'", [], |r| r.get(0)).unwrap();
        assert_eq!(word, "ready");
        // A task with no worker has no run row made up for it.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_runs WHERE task_id = 't_00000000'"), 0);
    }

    #[test]
    fn a_task_the_reading_drops_is_gone_not_deleted_and_returns() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        let fewer = full_changed(|r| {
            r["tasks"].as_array_mut().unwrap().truncate(14);
            r["decisions"].as_array_mut().unwrap().truncate(1);
        });
        apply_text(&mut conn, &org, &fewer, 2_000);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks"), 16, "nothing is deleted");
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks WHERE gone_at = 2000"), 2);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_task_state"), 16, "the last state of a gone task is kept");
        apply_text(&mut conn, &org, &fewer, 3_000);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks WHERE gone_at = 2000"), 2, "gone since the first reading without it");
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 4_000);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_tasks WHERE gone_at IS NOT NULL"), 0, "a task that comes back is no longer gone");
    }

    #[test]
    fn a_decision_is_open_while_the_reading_carries_it_and_closed_when_it_does_not() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        let open = |conn: &Connection| count(conn, "SELECT count(*) FROM engine_decisions WHERE closed_at IS NULL");
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        assert_eq!(open(&conn), 2);
        let verbs: Vec<String> = conn.prepare("SELECT verb FROM engine_decisions ORDER BY task_id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert_eq!(verbs, ["question", "ready-to-merge"], "the contract's own kinds are stored");
        let answered = full_changed(|r| {
            r["decisions"].as_array_mut().unwrap().remove(0);
        });
        apply_text(&mut conn, &org, &answered, 2_000);
        assert_eq!(open(&conn), 1);
        assert_eq!(count(&conn, "SELECT closed_at FROM engine_decisions WHERE key = '57'"), 2_000);
        apply_text(&mut conn, &org, &answered, 3_000);
        assert_eq!(count(&conn, "SELECT closed_at FROM engine_decisions WHERE key = '57'"), 2_000, "closed once");
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 4_000);
        assert_eq!(open(&conn), 2, "asked again, it is open again");
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_decisions"), 2, "one row per task and key");
    }

    /// Fails if an `unknown` is stored as a value (0, "unknown", an empty string): the page draws NULL as unknown.
    #[test]
    fn an_unknown_is_stored_as_null_and_nothing_is_made_up() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        let (passed, failed, findings, tin, tout, last): (Option<i64>, Option<i64>, Option<i64>, Option<i64>, Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT tests_passed, tests_failed, security_findings, tokens_in, tokens_out, last_activity_at FROM engine_task_state WHERE task_id = 't_00000000'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!((passed, failed, findings, tin, tout, last), (None, None, None, None, None, None));
        // An escalation whose reason the lab did not say is an escalation with no reason, not one with a guessed reason.
        let (reason, at): (Option<String>, Option<i64>) = conn
            .query_row("SELECT escalation_reason, escalation_at FROM engine_task_state WHERE task_id = 't_000000f1'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((reason, at), (None, Some(1796589500000)));
        let none: Option<i64> = conn.query_row("SELECT escalation_at FROM engine_task_state WHERE task_id = 't_00000000'", [], |r| r.get(0)).unwrap();
        assert_eq!(none, None, "no escalation");
        // A worker the runner has not filled in is a run of unknowns.
        let (model, harness, sandbox, worktree, activity): (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>) = conn
            .query_row("SELECT model, harness, sandbox, worktree_name, activity FROM engine_runs WHERE run_id = 4", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap();
        assert_eq!((model, harness, sandbox, worktree, activity), (None, None, None, None, None));
        let (model, sandbox): (Option<String>, Option<String>) = conn.query_row("SELECT model, sandbox FROM engine_runs WHERE run_id = 3", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((model.as_deref(), sandbox.as_deref()), (Some("local-default"), Some("bwrap")));
    }

    /// Fails if the advisory note is not kept on the task's state, is made up where there is none, or outlives the reading that
    /// said it (the next reading's null clears it: the lab's reading is the whole truth about the task).
    #[test]
    fn the_advisory_note_is_kept_and_cleared_with_the_reading() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        set_engine(&conn, &org, Engine::Hermes).unwrap();
        let note_of = |conn: &Connection, id: &str| -> Option<String> { conn.query_row("SELECT advisory_note FROM engine_task_state WHERE task_id = ?1", [id], |r| r.get(0)).unwrap() };
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        assert_eq!(note_of(&conn, "t_00000007").as_deref(), Some("The report matches the request."));
        assert_eq!(note_of(&conn, "t_000000f0").as_deref(), Some("The report says the tests passed but names no test for the new check."));
        assert_eq!(note_of(&conn, "t_00000000"), None, "no note is NULL, not an empty string");
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_task_state WHERE advisory_note IS NOT NULL"), 2);
        // A later reading changes it, then takes it away.
        apply_text(&mut conn, &org, &full_changed(|r| r["tasks"][7]["advisory_note"] = json!("Changed.")), 2_000);
        assert_eq!(note_of(&conn, "t_00000007").as_deref(), Some("Changed."));
        apply_text(&mut conn, &org, &full_changed(|r| r["tasks"][7]["advisory_note"] = Value::Null), 3_000);
        assert_eq!(note_of(&conn, "t_00000007"), None);
        // The note is only ever the lab's: reading again without it leaves no other column changed.
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_task_state WHERE advisory_note IS NOT NULL"), 1);
    }

    /// Fails if a reading can flip the engine the pages read, or make the row that says so. `engine_state` defaults to Firstmate.
    #[test]
    fn a_reading_never_makes_or_flips_the_engine_row() {
        let (_dir, store) = store();
        let org = store.org_id().to_string();
        let mut conn = store.conn();
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 1_000);
        assert_eq!(count(&conn, "SELECT count(*) FROM engine_state"), 0, "a reading made the engine row");
        set_engine(&conn, &org, Engine::Firstmate).unwrap();
        apply_text(&mut conn, &org, &fixture("reading.full.synthetic.json"), 2_000);
        let (engine, status, version, pinned, days): (String, Option<String>, Option<String>, Option<bool>, Option<i64>) = conn
            .query_row("SELECT engine, status, version, pinned, login_days_left FROM engine_state", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap();
        assert_eq!((engine.as_str(), status.as_deref(), version.as_deref(), pinned, days), ("firstmate", Some("up"), Some("0.23.6"), Some(true), Some(22)));
    }
}
