//! The one door to the VPS (ADR 0024; build spec §6.1, §11.2): the only code in the app that runs `ssh`. Always
//! `/usr/bin/ssh` with a fixed argv — batch mode, connect and keepalive limits, a control socket under Kinas's data
//! directory — then `--`, the validated target, and the constant remote command `.local/bin/kinas companion rpc`. The
//! request travels as one JSON document on the child's stdin (`proc::run_fed`); nothing a source, a setting or the
//! captain wrote is ever part of a shell string. What comes back is one JSON reply, at most 8 MiB.
//!
//! A failure is reported as one of a few fixed reasons, never ssh's own words: they name hosts, users and paths
//! (ADR 0007). Callers never hold the store guard across `call` (ADR 0005); it can take up to `RPC_LIMIT`.
//!
//! The control socket: macOS caps a socket path at 104 bytes, and `<data dir>/ssh/<40-hex %C>` plus ssh's temporary
//! suffix is longer, so ssh runs with that folder as its working directory and `ControlPath=%C`, a relative name.

use crate::place::valid_target;
use crate::proc::{self, Exit, Ran, Run};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub(crate) const RPC_LIMIT: Duration = Duration::from_secs(20);
/// Setup's `install` (slice 4): a download, a clone or an npm install on the VPS takes minutes, not seconds.
pub(crate) const INSTALL_LIMIT: Duration = Duration::from_secs(300);
/// An answer (slice 6.2): the companion waits up to 20 s for another answer's lock, then takes a fresh snapshot (20 s),
/// a hold's check (5 s) and the note (10 s).
pub(crate) const ANSWER_LIMIT: Duration = Duration::from_secs(60);
pub(crate) const RPC_CAP: usize = 8 * 1024 * 1024;
/// Run in the login directory, so the path needs no `~`: `kinas` as setup installs it.
pub(crate) const REMOTE_COMMAND: [&str; 3] = [".local/bin/kinas", "companion", "rpc"];
const SSH: &str = "/usr/bin/ssh";

/// Why the VPS could not be read, in words fit for the screen. Never a host, a user or a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Unreachable {
    HostKeyChanged,
    LoginRefused,
    TimedOut,
    NotReachable,
    CompanionMissing,
    CompanionRefused,
    CompanionFailed,
    ReplyTooLarge,
    BadReply,
}

impl Unreachable {
    pub fn words(self, label: &str) -> String {
        let why = match self {
            Unreachable::HostKeyChanged => "host key changed",
            Unreachable::LoginRefused => "login refused",
            Unreachable::TimedOut => "timed out",
            Unreachable::NotReachable => "not reachable",
            Unreachable::CompanionMissing => "Kinas is not installed there",
            Unreachable::CompanionRefused => "Kinas there refused the request",
            Unreachable::CompanionFailed => "Kinas there could not answer",
            Unreachable::ReplyTooLarge => "the answer was too large",
            Unreachable::BadReply => "the answer could not be read",
        };
        format!("can't reach {label}: {why}")
    }

    /// The reason a stored code names, for the status bar's tooltip.
    pub fn from_code(code: &str) -> Option<Unreachable> {
        [
            Unreachable::HostKeyChanged,
            Unreachable::LoginRefused,
            Unreachable::TimedOut,
            Unreachable::NotReachable,
            Unreachable::CompanionMissing,
            Unreachable::CompanionRefused,
            Unreachable::CompanionFailed,
            Unreachable::ReplyTooLarge,
            Unreachable::BadReply,
        ]
        .into_iter()
        .find(|u| u.code() == code)
    }

    /// The short word the log carries.
    pub fn code(self) -> &'static str {
        match self {
            Unreachable::HostKeyChanged => "host-key",
            Unreachable::LoginRefused => "login",
            Unreachable::TimedOut => "timeout",
            Unreachable::NotReachable => "unreachable",
            Unreachable::CompanionMissing => "missing",
            Unreachable::CompanionRefused => "refused",
            Unreachable::CompanionFailed => "failed",
            Unreachable::ReplyTooLarge => "too-large",
            Unreachable::BadReply => "bad-reply",
        }
    }
}

/// The companion's cursor over what the Mac has already taken: the ledger's bytes and the factory's events. Opaque to
/// the Mac, which keeps it and hands it back.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Cursor {
    pub epoch: String,
    pub offset: u64,
    pub events: u64,
}

/// One request; the verbs of build spec §11.2, added as their slices land (`refresh` and the rest from slice 2).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "verb", rename_all = "kebab-case")]
pub(crate) enum Request {
    Hello,
    Bundle { cursor: Option<Cursor> },
    /// The Hermes engine's `kinas-crew.v1` reading (ADR 0035) and the events after the cursor. Only for an address the Mac
    /// takes to be the engine's: the Firstmate companion does not know this verb and refuses it.
    Reading { cursor: Option<Cursor> },
    /// A task's feed from the Hermes engine's runner: at most 200 lines after `after`, the count of lines this Mac already
    /// holds (None is a first read). A live read: the Mac stores nothing of it.
    WorkerLog { task: String, after: Option<u64> },
    /// The captain's Approve of a ready pull request on the Hermes engine (ADR 0036). The kind (`approve`) and the origin (`mac`)
    /// are fixed words on the wire, never parameters. `request_id` makes a resend after a lost reply the same request.
    Decide(DecideBody),
    /// The captain's answer to a worker's question on the Hermes engine (ADR 0033, 0036): the same verb as Approve with `kind`
    /// `answer` and the words. The origin (`mac`) is a fixed word. The page's `request_id` is re-sent unchanged after a failure.
    #[serde(rename = "decide")]
    DecideAnswer(DecideAnswerBody),
    /// The captain's Deny of a ready pull request on the Hermes engine (build spec §22 D2): the same verb with `kind` `deny` and the
    /// note as `words`, in the same body as an answer's. The origin (`mac`) is a fixed word; the request id and the note go out
    /// unchanged.
    #[serde(rename = "decide")]
    DecideDeny(DecideAnswerBody),
    /// A new task for the Hermes engine's board (PRD rule 18: never queued on this Mac). `request_id` is the page's, made once
    /// per task the captain typed and re-sent unchanged after a door failure: the companion and Hermes keep one task for it.
    SubmitTask(SubmitBody),
    /// Switch a project on or off the Hermes engine's allow-list. `confirm` is the fixed word `true`, never a parameter.
    SetAllowlist(AllowlistBody),
    /// Make a local model the Hermes engine's default (build spec §24 D4). `confirm` is the fixed word `true`, never a parameter;
    /// `request_id` makes a resend after a lost reply the same request (the companion keeps one change for it).
    SetDefaultModel(DefaultModelBody),
    /// A reading on the VPS now (Refresh readings), before the bundle that carries it.
    Refresh,
    /// Herdr's view of `default` and its focused pane's foreground, read now (slice 3): the chrome and an order's pane.
    View,
    /// The launcher, on the VPS (slice 3): focus the first mate, or start it with exactly its program.
    LaunchFirstMate,
    /// Focus a workspace Herdr has on the VPS: a worker's pane, the palette's choice.
    Focus { workspace: String },
    /// Open in the terminal: a Mac folder's twin under the VPS's projects folder, by its relative path and label.
    OpenWorkspace { folder: String, label: String },
    /// The captain's answer (slice 6, ADR 0033): the line the first mate reads, delivered as a note in Firstmate's inbox
    /// while its question is still open there. `request_id` makes a resend after a lost reply the same note.
    Answer { task: String, key: String, words: String, request_id: String, from: Origin },
    /// Pairing a phone (slice 8.1): the companion mints a code, tells the cloud store its hash, and answers with it once.
    PairStart,
    /// The paired phones, by name and times.
    Phones,
    /// Settings' Send a test notification (slice 9.2): the cloud store pushes to every phone that has allowed them.
    TestNotification,
    /// Remove one phone by the id `Phones` gave: its token stops working.
    Unpair { id: String },
    /// When this Mac's window had focus (slice 11.2): `[start, end]` in milliseconds, at most 500, for "While you were away".
    FocusReport { spans: Vec<(i64, i64)> },
    /// Setup (slice 4, §17 2026-11-25 #4): one item, each the captain's click. `folder` and `repo` only for `clone`,
    /// `adopt` only for Herdr's service; an absent one is left out of the JSON, as the companion's validator wants.
    Install {
        item: InstallItem,
        #[serde(skip_serializing_if = "Option::is_none")]
        folder: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        repo: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        adopt: Option<bool>,
        /// The workers' sandbox only (ADR 0027): restart Herdr's server, the captain's second click.
        #[serde(skip_serializing_if = "Option::is_none")]
        restart: Option<bool>,
    },
}

/// The body of an Approve, an Escalate or a Retry on the wire: no words. `kind` and `from` are fixed words, not fields a caller can
/// set: the only ways to make one are `Request::decide`, `Request::decide_escalate` and `Request::decide_retry`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct DecideBody {
    task: String,
    key: String,
    kind: &'static str,
    request_id: String,
    from: &'static str,
}

/// The body of an answer or a Deny on the wire. `kind` and `from` are fixed words, not fields a caller can set: the only ways to
/// make one are `Request::decide_answer` and `Request::decide_deny`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct DecideAnswerBody {
    task: String,
    key: String,
    kind: &'static str,
    words: String,
    request_id: String,
    from: &'static str,
}

/// The body of a submit on the wire: a project, the captain's words and the page's request id, nothing else.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct SubmitBody {
    project: String,
    words: String,
    request_id: String,
}

/// The body of an allow-list change on the wire. `confirm` is a fixed word, not a field a caller can set: the only way to
/// make one is `Request::set_allowlist`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct AllowlistBody {
    project: String,
    on: bool,
    confirm: bool,
}

/// The body of a default-model change on the wire. `confirm` is a fixed word, not a field a caller can set: the only way to make
/// one is `Request::set_default_model`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct DefaultModelBody {
    id: String,
    confirm: bool,
    request_id: String,
}

impl Request {
    /// The captain's Approve of a ready pull request (ADR 0036), from this Mac.
    pub(crate) fn decide(task: String, key: String, request_id: String) -> Request {
        Request::Decide(DecideBody { task, key, kind: "approve", request_id, from: "mac" })
    }

    /// A task typed by the captain, for the Hermes engine's board. The request id is the page's, passed on untouched.
    pub(crate) fn submit_task(project: String, words: String, request_id: String) -> Request {
        Request::SubmitTask(SubmitBody { project, words, request_id })
    }

    /// The captain's answer to a worker's question (ADR 0033), from this Mac. The words and the request id are the page's, passed
    /// on untouched.
    pub(crate) fn decide_answer(task: String, key: String, words: String, request_id: String) -> Request {
        Request::DecideAnswer(DecideAnswerBody { task, key, kind: "answer", words, request_id, from: "mac" })
    }

    /// The captain's Deny of a ready pull request, from this Mac: a correction with a note. The note and the request id are the
    /// page's, passed on untouched.
    pub(crate) fn decide_deny(task: String, key: String, words: String, request_id: String) -> Request {
        Request::DecideDeny(DecideAnswerBody { task, key, kind: "deny", words, request_id, from: "mac" })
    }

    /// The captain's Escalate of a held card to the cloud lane, from this Mac. Nothing is said to the worker: no words.
    pub(crate) fn decide_escalate(task: String, key: String, request_id: String) -> Request {
        Request::Decide(DecideBody { task, key, kind: "escalate", request_id, from: "mac" })
    }

    /// The captain's Retry of a held card, from this Mac. Nothing is said to the worker: no words.
    pub(crate) fn decide_retry(task: String, key: String, request_id: String) -> Request {
        Request::Decide(DecideBody { task, key, kind: "retry", request_id, from: "mac" })
    }

    /// A project switched on or off the Hermes engine's allow-list.
    pub(crate) fn set_allowlist(project: String, on: bool) -> Request {
        Request::SetAllowlist(AllowlistBody { project, on, confirm: true })
    }

    /// A local model made the Hermes engine's default, confirmed by the captain. The id is a registry id and the request id is the
    /// page's, both passed on untouched.
    pub(crate) fn set_default_model(id: String, request_id: String) -> Request {
        Request::SetDefaultModel(DefaultModelBody { id, confirm: true, request_id })
    }
}

/// Where an answer was given: this Mac through the door; the phone's come through the cloud store (slice 10).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Mac,
    Phone,
}

/// What setup installs on the VPS, as the companion names it (`cli/src/companion/setup.ts` INSTALL_ITEMS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InstallItem {
    Herdr,
    HerdrService,
    Firstmate,
    RelayRule,
    RelayInstruction,
    WorkerSandbox,
    PermissionMode,
    CrewTools,
    CompanionService,
    Clone,
}

impl Request {
    pub fn name(&self) -> &'static str {
        match self {
            Request::Hello => "hello",
            Request::Bundle { .. } => "bundle",
            Request::Reading { .. } => "reading",
            Request::WorkerLog { .. } => "worker-log",
            Request::Decide(_) | Request::DecideAnswer(_) | Request::DecideDeny(_) => "decide",
            Request::SubmitTask(_) => "submit-task",
            Request::SetAllowlist(_) => "set-allowlist",
            Request::SetDefaultModel(_) => "set-default-model",
            Request::Refresh => "refresh",
            Request::View => "view",
            Request::LaunchFirstMate => "launch-first-mate",
            Request::Focus { .. } => "focus",
            Request::OpenWorkspace { .. } => "open-workspace",
            Request::Answer { .. } => "answer",
            Request::PairStart => "pair-start",
            Request::Phones => "phones",
            Request::TestNotification => "test-notification",
            Request::Unpair { .. } => "unpair",
            Request::FocusReport { .. } => "focus-report",
            Request::Install { .. } => "install",
        }
    }

    /// How long the door waits for this one: `install` may download, clone or run npm; `answer` checks, then writes.
    pub fn limit(&self) -> Duration {
        match self {
            Request::Install { .. } => INSTALL_LIMIT,
            Request::Answer { .. } => ANSWER_LIMIT,
            _ => RPC_LIMIT,
        }
    }
}

/// `/usr/bin/ssh`, or in a debug build `KINAS_E2E_SSH` when it is an absolute path: a stub that takes the same argv
/// and stdin and runs the companion locally (README, Environment variables).
pub(crate) fn ssh_program() -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var("KINAS_E2E_SSH").ok().filter(|p| p.starts_with('/')) {
        return PathBuf::from(p);
    }
    PathBuf::from(SSH)
}

/// The whole argv after the program. Pure: the test holds it to this exact shape.
pub(crate) fn argv(target: &str) -> Vec<String> {
    let mut a: Vec<String> = [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=2",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPath=%C",
        "-o",
        "ControlPersist=60",
        "--",
        target,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(REMOTE_COMMAND.iter().map(|s| s.to_string()));
    a
}

/// The folder the control socket lives in, made private if it is new; `None` when it cannot be made, and then ssh runs
/// from `/` with no shared connection worth having (`%C` there cannot be created, and ssh carries on without it).
pub(crate) fn control_dir(data_dir: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let dir = data_dir.join("ssh");
    if !dir.exists() {
        std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    }
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    // SAFETY: getuid has no preconditions.
    let me = unsafe { libc::getuid() };
    if !meta.is_dir() || meta.uid() != me || meta.permissions().mode() & 0o077 != 0 {
        return None;
    }
    Some(dir)
}

/// The reason for a failed run, from ssh's exit and its first and last stderr lines (which are never logged).
pub(crate) fn reason(exit: Exit, first_err: Option<&str>, last_err: Option<&str>) -> Unreachable {
    let said = |needle: &str| [first_err, last_err].iter().flatten().any(|l| l.contains(needle));
    if exit == Exit::TimedOut {
        return Unreachable::TimedOut;
    }
    if said("REMOTE HOST IDENTIFICATION HAS CHANGED") || said("Host key verification failed") {
        return Unreachable::HostKeyChanged;
    }
    if said("Permission denied") {
        return Unreachable::LoginRefused;
    }
    if said("timed out") {
        return Unreachable::TimedOut;
    }
    match exit {
        Exit::Code(127) => Unreachable::CompanionMissing,
        Exit::Code(126) => Unreachable::CompanionMissing,
        Exit::Code(2) => Unreachable::CompanionRefused,
        Exit::Code(255) | Exit::Signal => Unreachable::NotReachable,
        _ if said("No such file or directory") || said("command not found") => Unreachable::CompanionMissing,
        _ => Unreachable::CompanionFailed,
    }
}

/// One request, one reply. The runner is passed in so a test can stand in for ssh.
pub(crate) fn call_with(
    target: &str,
    request: &Request,
    cwd: Option<&Path>,
    runner: impl FnOnce(&Run, &[u8]) -> Result<(Ran, bool), String>,
) -> Result<serde_json::Value, Unreachable> {
    valid_target(target).map_err(|_| Unreachable::NotReachable)?;
    let program = ssh_program();
    let args = argv(target);
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut input = serde_json::to_vec(request).map_err(|_| Unreachable::BadReply)?;
    input.push(b'\n');
    let run = Run { program: &program, args: &args, cwd: Some(cwd.unwrap_or(Path::new("/"))), set: &[], limit: request.limit() };
    let (ran, cut) = runner(&run, &input).map_err(|_| Unreachable::NotReachable)?;
    if cut {
        return Err(Unreachable::ReplyTooLarge);
    }
    if !ran.ok() {
        return Err(reason(ran.exit, ran.first_err.as_deref(), ran.last_err.as_deref()));
    }
    serde_json::from_str(ran.stdout.trim()).map_err(|_| Unreachable::BadReply)
}

/// `call_with` through `proc::run_fed`, logging the verb, the outcome and the time only.
pub(crate) fn call(target: &str, data_dir: &Path, request: &Request) -> Result<serde_json::Value, Unreachable> {
    let started = Instant::now();
    let dir = control_dir(data_dir);
    let out = call_with(target, request, dir.as_deref(), |run, input| proc::run_fed(run, input, RPC_CAP));
    let ms = started.elapsed().as_millis();
    match &out {
        Ok(_) => log::info!("remote: {} ok in {ms} ms", request.name()),
        Err(why) => log::info!("remote: {} failed ({}) in {ms} ms", request.name(), why.code()),
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn ran(exit: Exit, stdout: &str, first: Option<&str>, last: Option<&str>) -> Ran {
        Ran { exit, stdout: stdout.into(), first_err: first.map(str::to_string), last_err: last.map(str::to_string) }
    }

    #[test]
    fn argv_is_fixed() {
        assert_eq!(
            argv("captain@203.0.113.24"),
            [
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=10",
                "-o",
                "ServerAliveCountMax=2",
                "-o",
                "ControlMaster=auto",
                "-o",
                "ControlPath=%C",
                "-o",
                "ControlPersist=60",
                "--",
                "captain@203.0.113.24",
                ".local/bin/kinas",
                "companion",
                "rpc"
            ]
        );
    }

    /// Slice 11.2: the spans travel as pairs in the request's JSON, which the companion's validator reads.
    #[test]
    fn a_focus_report_is_a_list_of_pairs() {
        let json = serde_json::to_string(&Request::FocusReport { spans: vec![(1_795_600_000_000, 1_795_600_060_000), (5, 5)] }).unwrap();
        assert_eq!(json, "{\"verb\":\"focus-report\",\"spans\":[[1795600000000,1795600060000],[5,5]]}");
        assert_eq!(Request::FocusReport { spans: vec![] }.name(), "focus-report");
    }

    #[test]
    fn request_is_stdin_json_never_argv() {
        let seen = RefCell::new((Vec::<String>::new(), Vec::<u8>::new(), None::<PathBuf>));
        let reply = call_with("vps-1", &Request::Bundle { cursor: Some(Cursor { epoch: "e1".into(), offset: 42, events: 7 }) }, Some(Path::new("/tmp")), |run, input| {
            *seen.borrow_mut() = (run.args.iter().map(|s| s.to_string()).collect(), input.to_vec(), run.cwd.map(Path::to_path_buf));
            Ok((ran(Exit::Code(0), "{\"v\":1}\n", None, None), false))
        })
        .unwrap();
        assert_eq!(reply, serde_json::json!({"v": 1}));
        let (args, input, cwd) = seen.into_inner();
        assert_eq!(&args[args.len() - 4..], ["vps-1", ".local/bin/kinas", "companion", "rpc"]);
        assert!(!args.iter().any(|a| a.contains("bundle") || a.contains("e1")), "{args:?}");
        assert_eq!(String::from_utf8(input).unwrap(), "{\"verb\":\"bundle\",\"cursor\":{\"epoch\":\"e1\",\"offset\":42,\"events\":7}}\n");
        assert_eq!(cwd.as_deref(), Some(Path::new("/tmp")));
    }

    /// ADR 0035: the engine's reading is asked as the companion's validator takes it, on stdin and never in argv, and waits as long as a bundle.
    #[test]
    fn a_reading_request_is_the_companion_s_shape_and_waits_as_a_bundle_does() {
        let json = |r: &Request| serde_json::to_string(r).unwrap();
        assert_eq!(json(&Request::Reading { cursor: None }), r#"{"verb":"reading","cursor":null}"#);
        let cursor = Request::Reading { cursor: Some(Cursor { epoch: "e1".into(), offset: 42, events: 0 }) };
        assert_eq!(json(&cursor), r#"{"verb":"reading","cursor":{"epoch":"e1","offset":42,"events":0}}"#);
        assert_eq!(cursor.name(), "reading");
        assert_eq!(cursor.limit(), Request::Bundle { cursor: None }.limit());
        assert_eq!(cursor.limit(), RPC_LIMIT);
        // The door itself is the same for either address.
        assert_eq!(argv("engine@203.0.113.25")[..16], argv("captain@203.0.113.24")[..16]);
        assert_eq!(argv("engine@203.0.113.25")[17..], argv("captain@203.0.113.24")[17..]);
    }

    /// The worker feed is asked as the companion's validator takes it, on stdin, and waits as a reading does.
    #[test]
    fn a_worker_log_request_is_the_companion_s_shape_and_waits_as_a_reading_does() {
        let json = |r: &Request| serde_json::to_string(r).unwrap();
        let first = Request::WorkerLog { task: "t_0a1b2c3d".into(), after: None };
        assert_eq!(json(&first), r#"{"verb":"worker-log","task":"t_0a1b2c3d","after":null}"#);
        let next = Request::WorkerLog { task: "t_0a1b2c3d".into(), after: Some(42) };
        assert_eq!(json(&next), r#"{"verb":"worker-log","task":"t_0a1b2c3d","after":42}"#);
        assert_eq!(next.name(), "worker-log");
        assert_eq!(next.limit(), Request::Reading { cursor: None }.limit());
        assert_eq!(next.limit(), RPC_LIMIT);
    }

    /// ADR 0036: Approve is asked as the companion's validator takes it, field for field, with `kind` and `from` fixed.
    #[test]
    fn a_decide_request_is_exactly_the_companion_s_shape() {
        let key = format!("ready-{}", "0123456789abcdef0123456789abcdef01234567");
        let r = Request::decide("t_0a1b2c3d".into(), key.clone(), "mac-1796590000000-0a1b2c3d".into());
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"verb":"decide","task":"t_0a1b2c3d","key":"ready-0123456789abcdef0123456789abcdef01234567","kind":"approve","request_id":"mac-1796590000000-0a1b2c3d","from":"mac"}"#
        );
        assert_eq!(r.name(), "decide");
        assert_eq!(r.limit(), RPC_LIMIT);
        // Nothing the caller passes can change `kind` or `from`: they are not parameters.
        let v: serde_json::Value = serde_json::to_value(&r).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 6);
        assert_eq!((&v["kind"], &v["from"]), (&serde_json::json!("approve"), &serde_json::json!("mac")));
    }

    /// Slice 8: the captain's answer to a worker's question is `decide` with `kind: "answer"`; `kind` and `from` are fixed words.
    #[test]
    fn a_decide_answer_request_is_exactly_the_companion_s_shape() {
        let r = Request::decide_answer("t_0a1b2c3d".into(), "b4-1796590000".into(), "Yes — use the \"new\" one\nthanks".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"verb":"decide","task":"t_0a1b2c3d","key":"b4-1796590000","kind":"answer","words":"Yes — use the \"new\" one\nthanks","request_id":"mac-1796590000000-0-0a1b","from":"mac"}"#
        );
        assert_eq!(r.name(), "decide");
        assert_eq!(r.limit(), RPC_LIMIT);
        let v: serde_json::Value = serde_json::to_value(&r).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 7);
        assert_eq!((&v["kind"], &v["from"]), (&serde_json::json!("answer"), &serde_json::json!("mac")));
        // The words and the request id go out as they came in, on every call.
        let again = Request::decide_answer("t_0a1b2c3d".into(), "b4-1796590000".into(), "  a \u{a0}b\r\n ".into(), "mac-1796590000000-0-0a1b".into());
        let v = serde_json::to_value(&again).unwrap();
        assert_eq!((v["words"].as_str(), v["request_id"].as_str()), (Some("  a \u{a0}b\r\n "), Some("mac-1796590000000-0-0a1b")));
        // An Approve is still an Approve: `kind` approve, no words.
        let a = serde_json::to_value(Request::decide("t_0a1b2c3d".into(), "ready-x".into(), "r".into())).unwrap();
        assert_eq!((a["kind"].as_str(), a.get("words")), (Some("approve"), None));
    }

    /// Slice 9: the captain's Deny of a ready pull request is `decide` with `kind: "deny"` and the note as `words`; `kind` and
    /// `from` are fixed words, and the note and the request id go out exactly as they came in.
    #[test]
    fn a_decide_deny_request_is_exactly_the_companion_s_shape() {
        let key = format!("ready-{}", "0123456789abcdef0123456789abcdef01234567");
        let r = Request::decide_deny("t_0a1b2c3d".into(), key.clone(), "Add a test for the \"empty\" case\nthanks".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"verb":"decide","task":"t_0a1b2c3d","key":"ready-0123456789abcdef0123456789abcdef01234567","kind":"deny","words":"Add a test for the \"empty\" case\nthanks","request_id":"mac-1796590000000-0-0a1b","from":"mac"}"#
        );
        assert_eq!(r.name(), "decide");
        assert_eq!(r.limit(), RPC_LIMIT);
        let v: serde_json::Value = serde_json::to_value(&r).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 7);
        assert_eq!((&v["kind"], &v["from"]), (&serde_json::json!("deny"), &serde_json::json!("mac")));
        let again = Request::decide_deny("t_0a1b2c3d".into(), key, "  a \u{a0}b\r\n ".into(), "Mac-1796590000000-0-A".into());
        let v = serde_json::to_value(&again).unwrap();
        assert_eq!((v["words"].as_str(), v["request_id"].as_str()), (Some("  a \u{a0}b\r\n "), Some("Mac-1796590000000-0-A")));
        // A deny is not an answer: the same fields, the other kind.
        let a = serde_json::to_value(Request::decide_answer("t_0a1b2c3d".into(), "b4-1796590000".into(), "w".into(), "r".into())).unwrap();
        assert_eq!(a["kind"].as_str(), Some("answer"));
    }

    /// Slice 9: Escalate and Retry of a held card are `decide` with the kind and no `words` key at all; `kind` and `from` are
    /// fixed words, not parameters.
    #[test]
    fn a_decide_escalate_and_a_decide_retry_request_are_exactly_the_companion_s_shape() {
        let e = Request::decide_escalate("t_0a1b2c3d".into(), "b4-1796590000".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"verb":"decide","task":"t_0a1b2c3d","key":"b4-1796590000","kind":"escalate","request_id":"mac-1796590000000-0-0a1b","from":"mac"}"#
        );
        let r = Request::decide_retry("t_0a1b2c3d".into(), "b4-1796590000".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"verb":"decide","task":"t_0a1b2c3d","key":"b4-1796590000","kind":"retry","request_id":"mac-1796590000000-0-0a1b","from":"mac"}"#
        );
        for (req, kind) in [(&e, "escalate"), (&r, "retry")] {
            assert_eq!((req.name(), req.limit()), ("decide", RPC_LIMIT));
            let v = serde_json::to_value(req).unwrap();
            assert_eq!(v.as_object().unwrap().len(), 6);
            assert_eq!((v["kind"].as_str(), v["from"].as_str(), v.get("words")), (Some(kind), Some("mac"), None));
        }
    }

    /// Slice 7: a submit is asked as the companion's validator takes it: a project, the words and the request id, nothing else.
    #[test]
    fn a_submit_request_is_exactly_the_companion_s_shape() {
        let r = Request::submit_task("kinas".into(), "Add a dark mode — \"soon\"\nplease".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"verb":"submit-task","project":"kinas","words":"Add a dark mode — \"soon\"\nplease","request_id":"mac-1796590000000-0-0a1b"}"#
        );
        assert_eq!(r.name(), "submit-task");
        assert_eq!(r.limit(), RPC_LIMIT);
        let v: serde_json::Value = serde_json::to_value(&r).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 4);
        // The same request id goes out as it came in, on every call.
        let again = Request::submit_task("kinas".into(), "w".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(serde_json::to_value(&again).unwrap()["request_id"], "mac-1796590000000-0-0a1b");
    }

    /// Slice 10: a default-model change is asked as the companion's validator takes it: the registry id, `confirm` fixed at `true`
    /// (never a parameter), and the page's request id passed on untouched.
    #[test]
    fn a_set_default_model_request_is_exactly_the_companion_s_shape() {
        let r = Request::set_default_model("local-b".into(), "mac-1796590000000-0-0a1b".into());
        assert_eq!(serde_json::to_string(&r).unwrap(), r#"{"verb":"set-default-model","id":"local-b","confirm":true,"request_id":"mac-1796590000000-0-0a1b"}"#);
        assert_eq!(r.name(), "set-default-model");
        assert_eq!(r.limit(), RPC_LIMIT);
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 4, "nothing else travels");
        // A quote or a newline in an id is data, never a second field.
        let odd = Request::set_default_model("a\"b\nc".into(), "r1".into());
        assert_eq!(serde_json::to_string(&odd).unwrap(), r#"{"verb":"set-default-model","id":"a\"b\nc","confirm":true,"request_id":"r1"}"#);
    }

    /// Slice 7: an allow-list change is asked as the companion's validator takes it, with `confirm` fixed at `true`.
    #[test]
    fn a_set_allowlist_request_is_exactly_the_companion_s_shape() {
        let on = Request::set_allowlist("kinas".into(), true);
        assert_eq!(serde_json::to_string(&on).unwrap(), r#"{"verb":"set-allowlist","project":"kinas","on":true,"confirm":true}"#);
        let off = Request::set_allowlist("kinas".into(), false);
        assert_eq!(serde_json::to_string(&off).unwrap(), r#"{"verb":"set-allowlist","project":"kinas","on":false,"confirm":true}"#);
        assert_eq!(on.name(), "set-allowlist");
        assert_eq!(on.limit(), RPC_LIMIT);
        let v: serde_json::Value = serde_json::to_value(&off).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 4);
        // Nothing the caller passes can make `confirm` anything but true.
        assert_eq!(v["confirm"], serde_json::json!(true));
    }

    /// Slice 3: each action is the shape the companion's validator accepts (cli/src/companion/validate.ts), word for word.
    #[test]
    fn the_actions_are_the_companion_s_shapes() {
        let json = |r: &Request| serde_json::to_string(r).unwrap();
        assert_eq!(json(&Request::View), r#"{"verb":"view"}"#);
        assert_eq!(json(&Request::LaunchFirstMate), r#"{"verb":"launch-first-mate"}"#);
        assert_eq!(json(&Request::Focus { workspace: "w3".into() }), r#"{"verb":"focus","workspace":"w3"}"#);
        assert_eq!(json(&Request::OpenWorkspace { folder: "kinas/docs".into(), label: "kinas/docs".into() }), r#"{"verb":"open-workspace","folder":"kinas/docs","label":"kinas/docs"}"#);
        assert_eq!(Request::OpenWorkspace { folder: String::new(), label: String::new() }.name(), "open-workspace");
    }

    #[test]
    fn install_is_the_companion_s_shape_and_waits_longer() {
        let json = |r: &Request| serde_json::to_string(r).unwrap();
        let plain = Request::Install { item: InstallItem::Herdr, folder: None, repo: None, adopt: None, restart: None };
        assert_eq!(json(&plain), r#"{"verb":"install","item":"herdr"}"#);
        let adopt = Request::Install { item: InstallItem::HerdrService, folder: None, repo: None, adopt: Some(true), restart: None };
        assert_eq!(json(&adopt), r#"{"verb":"install","item":"herdr-service","adopt":true}"#);
        let clone = Request::Install { item: InstallItem::Clone, folder: Some("shop".into()), repo: Some("acme/shop".into()), adopt: None, restart: None };
        assert_eq!(json(&clone), r#"{"verb":"install","item":"clone","folder":"shop","repo":"acme/shop"}"#);
        assert_eq!(json(&Request::Install { item: InstallItem::RelayRule, folder: None, repo: None, adopt: None, restart: None }), r#"{"verb":"install","item":"relay-rule"}"#);
        let restart = Request::Install { item: InstallItem::WorkerSandbox, folder: None, repo: None, adopt: None, restart: Some(true) };
        assert_eq!(json(&restart), r#"{"verb":"install","item":"worker-sandbox","restart":true}"#);
        assert_eq!(plain.name(), "install");
        assert_eq!(plain.limit(), INSTALL_LIMIT);
        assert_eq!(Request::Hello.limit(), RPC_LIMIT);
        let seen = RefCell::new(Duration::ZERO);
        let _ = call_with("captain@vps", &plain, None, |run, _| {
            *seen.borrow_mut() = run.limit;
            Ok((ran(Exit::Code(0), "{}", None, None), false))
        });
        assert_eq!(*seen.borrow(), INSTALL_LIMIT);
    }

    /// Slice 6.2: the answer as the companion's validator takes it (cli/src/companion/validate.ts), and the door waits
    /// 60 s for it: another answer's lock (20 s), the snapshot (20 s), the hold check (5 s) and the note (10 s).
    #[test]
    fn answer_is_the_companion_s_shape_and_waits_a_minute() {
        let a = Request::Answer { task: "t1".into(), key: "api-shape".into(), words: "On t1 (api-shape): Approved — go ahead.".into(), request_id: "r-1".into(), from: Origin::Mac };
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            r#"{"verb":"answer","task":"t1","key":"api-shape","words":"On t1 (api-shape): Approved — go ahead.","request_id":"r-1","from":"mac"}"#
        );
        assert_eq!(a.name(), "answer");
        assert_eq!(a.limit(), ANSWER_LIMIT);
        assert_eq!(ANSWER_LIMIT, Duration::from_secs(60));
    }

    #[test]
    fn a_bad_target_never_reaches_ssh() {
        let called = RefCell::new(false);
        let out = call_with("-oProxyCommand=x", &Request::Hello, None, |_, _| {
            *called.borrow_mut() = true;
            Ok((ran(Exit::Code(0), "{}", None, None), false))
        });
        assert_eq!(out, Err(Unreachable::NotReachable));
        assert!(!*called.borrow());
    }

    #[test]
    fn reason_cases() {
        let host_key_first = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@";
        assert_eq!(reason(Exit::Code(255), Some(host_key_first), Some("Host key verification failed.")), Unreachable::HostKeyChanged);
        assert_eq!(reason(Exit::Code(255), Some("captain@203.0.113.24: Permission denied (publickey)."), None), Unreachable::LoginRefused);
        assert_eq!(reason(Exit::Code(255), Some("ssh: connect to host 203.0.113.24 port 22: Operation timed out"), None), Unreachable::TimedOut);
        assert_eq!(reason(Exit::TimedOut, None, None), Unreachable::TimedOut);
        assert_eq!(reason(Exit::Code(255), Some("ssh: Could not resolve hostname vps-1: nodename nor servname provided"), None), Unreachable::NotReachable);
        assert_eq!(reason(Exit::Code(255), Some("kex_exchange_identification: Connection closed by remote host"), None), Unreachable::NotReachable);
        assert_eq!(reason(Exit::Code(127), Some("bash: line 1: .local/bin/kinas: No such file or directory"), None), Unreachable::CompanionMissing);
        assert_eq!(reason(Exit::Code(2), None, None), Unreachable::CompanionRefused);
        assert_eq!(reason(Exit::Code(1), None, None), Unreachable::CompanionFailed);
    }

    #[test]
    fn a_reply_over_the_cap_or_not_json_is_refused() {
        let cut = call_with("vps-1", &Request::Hello, None, |_, _| Ok((ran(Exit::Code(0), "{\"v\":", None, None), true)));
        assert_eq!(cut, Err(Unreachable::ReplyTooLarge));
        let garbage = call_with("vps-1", &Request::Hello, None, |_, _| Ok((ran(Exit::Code(0), "Welcome to Ubuntu\n{", None, None), false)));
        assert_eq!(garbage, Err(Unreachable::BadReply));
    }

    #[test]
    fn the_words_never_carry_what_ssh_said() {
        for why in [
            Unreachable::HostKeyChanged,
            Unreachable::LoginRefused,
            Unreachable::TimedOut,
            Unreachable::NotReachable,
            Unreachable::CompanionMissing,
            Unreachable::CompanionRefused,
            Unreachable::CompanionFailed,
            Unreachable::ReplyTooLarge,
            Unreachable::BadReply,
        ] {
            let w = why.words("vps-1");
            assert!(w.starts_with("can't reach vps-1: "), "{w}");
            assert!(!w.contains('/') && !w.contains('@'), "{w}");
        }
    }

    #[test]
    fn the_control_dir_is_private_and_refused_otherwise() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let dir = control_dir(data.path()).unwrap();
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(control_dir(data.path()), None, "a folder others can read is not used");
    }
}
