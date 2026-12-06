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
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| "the reading is not JSON".to_string())?;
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

#[cfg(test)]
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
        for (path, key) in [("/tasks/0", "pr"), ("/tasks/0", "escalation"), ("/tasks/0", "queue_position"), ("/workers/0", "ended_at"), ("/events/items/0", "value"), ("/engine/checks/0", "why")] {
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
}
