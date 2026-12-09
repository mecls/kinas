//! The crew's commands (build spec §11.2): the first mate is Firstmate, adopted (ADR 0016), and Kinas builds only the
//! bridge. Every command that touches a file, a process or the store runs off the main thread (`spawn_blocking`, the
//! `list_projects` shape); `set_crew_visible` touches memory only.

pub(crate) mod answer;
pub(crate) mod config;
pub(crate) mod engine;
pub(crate) mod engine_cutover;
pub(crate) mod engine_factory;
pub(crate) mod engine_write;
pub(crate) mod engine_read;
// Its `factory_data` command is no longer in the invoke handler: the Factory page calls the guarded twin in `engine_cutover` (this file is
// locked by the old-path guard, so the unused command stays here, unregistered).
#[allow(dead_code)]
pub(crate) mod factory;
pub(crate) mod firstmate;
pub(crate) mod focus;
pub(crate) mod home;
pub(crate) mod launch;
pub(crate) mod on_vps;
pub(crate) mod orders;
pub(crate) mod pin;
pub(crate) mod read;
pub(crate) mod remote_cmds;
pub(crate) mod repo;
pub(crate) mod seen;
pub(crate) mod setup;
pub(crate) mod tools;

use crate::readers::crew::{CrewLive, HERDR_FRESH_MS};
use crate::readers::runtime::ReaderControl;
use crate::store::{now_ms, Store};
use config::{Away, ProjectMode};
use home::PinState;
use read::CrewSnapshot;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State};
use tools::{Health, ToolState};

/// A refusal the webview shows as it is (the `ReaderError` shape).
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct CrewError {
    code: &'static str,
    /// The one line the screen shows; read outside the crew where another error type carries it (Open in the terminal).
    pub(crate) message: String,
}

impl CrewError {
    fn internal(message: impl Into<String>) -> Self {
        CrewError { code: "internal", message: message.into() }
    }
}

fn crew_home(app: &AppHandle) -> PathBuf {
    home::home_in(app.state::<ReaderControl>().data_dir())
}

/// "<tool> isn't installed — run kinas crew setup": what blocks the launch, from the health the app last probed.
fn blocked_line(h: &Health) -> Option<String> {
    tools::first_missing_required(h).map(|tool| format!("{tool} isn't installed — run kinas crew setup"))
}

/// What the Crew page's state is read from (ADR 0024): this Mac's Firstmate home, tools, lanes and Herdr, or — with the
/// agents on a VPS — the VPS's last bundle: whether Firstmate is installed there, whether the first mate's workspace is
/// in its Herdr session, and whether its lane gate is open. The tools' blocked line and the reconcile lines need setup's
/// checks there (slice 4); until then they read as off, never as this Mac's.
#[derive(Debug, PartialEq, Eq)]
struct PageFacts {
    installed: bool,
    running: bool,
    lanes_on: bool,
    blocked: Option<String>,
    reconcile: bool,
}

/// What the VPS's last bundle said: Firstmate installed, the first mate's workspace in Herdr, the lane gate open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Remote {
    installed: bool,
    running: bool,
    lanes_on: bool,
}

fn page_facts(on_vps: bool, remote: Remote, here: impl FnOnce() -> PageFacts) -> PageFacts {
    if on_vps {
        PageFacts { installed: remote.installed, running: remote.installed && remote.running, lanes_on: remote.installed && remote.lanes_on, blocked: None, reconcile: false }
    } else {
        here()
    }
}

/// The Crew page's reading: the tasks inside retention, the page's state and the collector's status. It never probes
/// the tools itself (it is read every 30 s); `blocked` comes from the health Settings or the page last asked for.
#[tauri::command]
pub async fn crew_snapshot(app: AppHandle) -> Result<CrewSnapshot, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = crew_home(&app);
        let live = app.state::<CrewLive>();
        let store = app.state::<Store>();
        // The Hermes engine has its own tables and its own read (ADR 0035); the Firstmate path below is not touched.
        {
            let conn = store.conn();
            if engine_read::engine_of(&conn, store.org_id()) == engine_read::Engine::Hermes {
                return engine_read::snapshot_view_engine(&conn, store.org_id(), now_ms(), None).map_err(|e| CrewError::internal(format!("could not read the crew: {e}")));
            }
        }
        let on_vps = matches!(crate::place::place(&store.conn(), store.org_id()), crate::place::Place::Vps { .. });
        // The file check and the collector's memory, before the guard.
        let remote = Remote { installed: live.remote_installed(), running: live.live().first_mate_there(), lanes_on: live.remote_lanes_on() };
        let PageFacts { installed, running, lanes_on, blocked, reconcile } = page_facts(on_vps, remote, || {
            let installed = home::installed(&home);
            PageFacts {
                installed,
                running: live.live().first_mate_there(),
                // The lane gate (Firstmate, current): only a cap or `auto`, never a `quota-provider`, shows free lanes.
                lanes_on: installed && matches!(config::lane_config(&home), config::LaneConfig::Cap(_) | config::LaneConfig::Auto),
                blocked: tools::cached(&home).as_ref().and_then(blocked_line),
                reconcile: true,
            }
        });
        let generated = live.generated();
        let conn = store.conn();
        let mut view = read::snapshot_view(&conn, store.org_id(), now_ms(), installed, running, generated).map_err(|e| CrewError::internal(format!("could not read the crew: {e}")))?;
        let facts = read::reconcile_facts(&conn, store.org_id()).map_err(|e| CrewError::internal(format!("could not read the crew: {e}")))?;
        view.lanes = if lanes_on { read::lanes(&conn, store.org_id()) } else { None };
        view.answers_by_note = on_vps;
        drop(conn);
        view.blocked = blocked;
        // The reconcile lines (§7): from the mirror, Herdr's last view and the last snapshot's orphans; the worktree's
        // display path is the sidebar's. Information only — never counted, nothing repaired.
        let user = user_home();
        let facts: Vec<read::ReconcileFacts> = facts
            .into_iter()
            .map(|(mut f, path)| {
                f.worktree_display = path.map(|p| crate::projects::display_of(Path::new(&p), &user));
                f
            })
            .collect();
        let live_view = live.live();
        if reconcile {
            view.reconcile = read::reconcile_lines(&facts, live_view.view.as_ref(), crate::readers::crew::attached_session().as_deref(), &live.orphans());
        }
        view.crew_repos.extend(live.project_repos());
        view.crew_repos.sort_unstable();
        view.crew_repos.dedup();
        Ok(view)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the crew reading did not finish: {e}")))?
}

/// The Crew page is on screen, or no longer is (§6.6): the collector's baseline and its Visible trigger.
#[tauri::command]
pub fn set_crew_visible(control: State<'_, ReaderControl>, visible: bool) {
    control.set_crew_visible(visible);
}

/// The launcher where the agents run: this Mac's (`launch::launch`, with this Mac's tools checked first), or the VPS's
/// through its companion (`on_vps::launch`, which applies the same rules there). Probes at most once a minute; a tool
/// the captain just installed is seen after Refresh readings.
fn launch_by_place(app: &AppHandle) -> Result<launch::Launched, CrewError> {
    if on_vps::vps(app).is_some() {
        return on_vps::launch(app);
    }
    let home = crew_home(app);
    let (health, _) = tools::health(&home, now_ms());
    launch::launch(&home, &health, &launch::Ask::None)
}

/// **Launch the first mate** and **First mate** on the Crew page, the palette's Go to the first mate, Home's Launch
/// task while the first mate runs (§11.3 Launching): the launcher, its one log line, then a fresh Herdr view so the
/// page reads as running.
#[tauri::command]
pub async fn crew_launch(app: AppHandle) -> Result<launch::Launched, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let launched = launch_by_place(&app)?;
        log::info!("crew: launched ({}) in {} ms", launched.word(), started.elapsed().as_millis());
        app.state::<ReaderControl>().crew_herdr();
        Ok(launched)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the launcher did not finish: {e}")))?
}

/// The right panel's task (§4 Task detail): the mirror's row under one guard, then — with the guard released — the
/// files it links to and the checks `gh` last listed. None when the mirror never held the id.
#[tauri::command]
pub async fn crew_task(app: AppHandle, id: String) -> Result<Option<read::CrewTaskDetail>, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = crew_home(&app);
        let detail = {
            let store = app.state::<Store>();
            let conn = store.conn();
            if engine_read::engine_of(&conn, store.org_id()) == engine_read::Engine::Hermes {
                return engine_read::task_view_engine(&conn, store.org_id(), &id).map_err(|e| CrewError::internal(format!("could not read the task: {e}")));
            }
            read::task_view(&conn, store.org_id(), &id, now_ms()).map_err(|e| CrewError::internal(format!("could not read the task: {e}")))?
        };
        let Some(mut detail) = detail else { return Ok(None) };
        let task_id = detail.task.id.clone();
        detail.brief_path = safe_id(&task_id)
            .then(|| home.join("data").join(&task_id).join("brief.md"))
            .filter(|p| p.is_file())
            .map(|p| p.display().to_string());
        detail.report_path = detail.paths.report.as_deref().filter(|_| detail.report_present).and_then(|p| under_home(&home, p)).map(|p| p.display().to_string());
        detail.worktree_display = detail.paths.worktree.as_deref().map(|w| crate::projects::display_of(Path::new(w), &user_home()));
        if let Some(url) = detail.paths.pr_url.as_deref() {
            let checks = app.state::<CrewLive>().checks_of(url);
            detail.checks = checks.into_iter().map(|(name, conclusion)| read::CheckView { name, conclusion }).collect();
        }
        Ok(Some(detail))
    })
    .await
    .map_err(|e| CrewError::internal(format!("the task did not finish reading: {e}")))?
}

/// **Open the PR** on a held item (Firstmate, current; PRD rule 8; build spec §6.4): the webview passes a task id, never
/// a URL. The URL is the one the mirror stored from Firstmate's `contributions.captain[]`, opened only when it is
/// https, through the reader's one spawn. Nothing about it is logged.
#[tauri::command]
pub async fn crew_open_pr(app: AppHandle, task_id: String) -> Result<(), CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let url = {
            let store = app.state::<Store>();
            let conn = store.conn();
            read::held_pr_url(&conn, store.org_id(), &task_id).map_err(|e| CrewError::internal(format!("could not read the task: {e}")))?
        };
        open_pr(url.as_deref(), crate::reader::open_url)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the PR did not open: {e}")))?
}

/// `crew_open_pr`'s refusals, with the opener a seam: none stored → `no_pr`; not https → `bad_url`.
pub(crate) fn open_pr(url: Option<&str>, open: impl FnOnce(&str) -> Result<(), crate::reader::OpenRefused>) -> Result<(), CrewError> {
    let Some(url) = url else { return Err(CrewError { code: "no_pr", message: "No PR recorded for this task".into() }) };
    if !url.starts_with("https://") || !crate::reader::external_url_ok(url) {
        return Err(CrewError { code: "bad_url", message: "Kinas opens only https links for a PR".into() });
    }
    open(url).map_err(|refused| match refused {
        crate::reader::OpenRefused::BadUrl => CrewError { code: "bad_url", message: "Kinas opens only https links for a PR".into() },
        crate::reader::OpenRefused::Failed(e) => CrewError { code: "open_failed", message: format!("Could not open the PR: {e}") },
    })
}

/// A Firstmate task id, safe to name a folder under `<home>/data/`: letters, digits, `.`, `_` and `-`, not starting
/// with a dot.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && !id.starts_with('.') && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A path Firstmate reported, relative to its home or absolute, only when it stays lexically inside the home.
fn under_home(home: &Path, reported: &str) -> Option<PathBuf> {
    let path = Path::new(reported);
    let path = if path.is_absolute() { path.to_path_buf() } else { home.join(path) };
    let clean = !path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::CurDir));
    (clean && path.starts_with(home)).then_some(path)
}

/// **Open its pane** on a card or in the panel (§4, §6.8, rule 22's clicks): the task's worker row — fresh, in the
/// session Kinas attaches — and its workspace focused. Never a pane found by tab label or folder, never typed into.
#[tauri::command]
pub async fn crew_focus_pane(app: AppHandle, task: String) -> Result<(), CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let worker = {
            let store = app.state::<Store>();
            let conn = store.conn();
            read::fresh_worker(&conn, store.org_id(), &task, now_ms()).map_err(|e| CrewError::internal(format!("could not read the worker: {e}")))?
        };
        let on_vps = on_vps::vps(&app).is_some();
        // The session the workers were read in: the VPS's `default`, or the one this Mac's pane attaches.
        let session = if on_vps { Some(crate::readers::crew::REMOTE_SESSION.to_string()) } else { crate::readers::crew::attached_session() };
        let workspace = worker
            .filter(|(s, _)| session.as_deref() == Some(s.as_str()))
            .and_then(|(_, workspace)| workspace)
            .ok_or_else(|| CrewError { code: "no_task", message: "That task has no pane in this session".into() })?;
        if on_vps {
            on_vps::focus(&app, &workspace)?;
        } else {
            let herdr = crate::herdr::find_herdr().ok_or_else(|| CrewError { code: "herdr_not_installed", message: crate::herdr::NOT_INSTALLED.into() })?;
            crate::herdr::workspace_focus(&herdr, &workspace).map_err(|_| CrewError { code: "herdr_not_running", message: crate::herdr::NOT_RUNNING.into() })?;
        }
        app.state::<ReaderControl>().crew_herdr();
        Ok(())
    })
    .await
    .map_err(|e| CrewError::internal(format!("the focus did not finish: {e}")))?
}

/// What a page just showed finished (done work clears, rules 4–6): each task still finished and not yet stamped for
/// that page gets its stamp. The ids are only a request — `seen::seen` checks every row. A failed stamp is the page's to
/// drop: the task then shows again at its next load, never cleared unseen. Nothing is logged.
#[tauri::command]
pub async fn crew_seen(app: AppHandle, surface: seen::Surface, ids: Vec<String>) -> Result<usize, CrewError> {
    seen::within_limit(&ids)?;
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        let conn = store.conn();
        engine_cutover::seen_guarded(&conn, store.org_id(), surface, &ids, now_ms()).map_err(|e| CrewError::internal(format!("could not mark what the page showed: {e}")))
    })
    .await
    .map_err(|e| CrewError::internal(format!("the stamp did not finish: {e}")))?
}

/// What an answer did: on this Mac, the line on the clipboard and the launcher's outcome; on a Linux machine, what
/// became of the note (slice 6.2).
#[derive(Debug, Serialize)]
pub struct AnswerResult {
    sent: Option<answer::Sent>,
    launched: Option<launch::Launched>,
}

/// Point 4's resends, for the app's life: never written down.
static RESENDS: std::sync::LazyLock<answer::Resends> = std::sync::LazyLock::new(answer::Resends::default);

/// An Inbox answer, by place. **This Mac** (§11.3 Answering; ADR 0017): the line from the open decision row onto the
/// clipboard, `copied_at` stamped and `crew_changed` said — the item reads Copied and still counts — then the launcher,
/// so the first mate's pane is where the captain pastes it. A launcher refusal is this command's rejection; the line
/// stays on the clipboard. **A Linux machine** (flow E; ADR 0033): the same line, delivered through the door as a note
/// in Firstmate's inbox while its question is still open there; the outcome's row, then `crew_changed`. A refusal that
/// keeps no row is the rejection, in the companion's words. No Firstmate script runs on this Mac, and the answer's
/// words are never logged.
#[tauri::command]
pub async fn crew_answer(app: AppHandle, task: String, key: String, kind: answer::AnswerKind, text: String) -> Result<AnswerResult, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        // The Firstmate era's answer would write `crew_answers` and speak a verb the engine's companion does not have: the
        // engine's own `decide` arrives with its slice, and until then nothing is sent and nothing is written.
        {
            let store = app.state::<Store>();
            if engine_read::engine_of(&store.conn(), store.org_id()) == engine_read::Engine::Hermes {
                return Err(CrewError { code: "engine_not_ready", message: "Answering the Hermes engine isn't built yet".into() });
            }
        }
        if let Some((target, label)) = on_vps::vps(&app) {
            let started = std::time::Instant::now();
            let data_dir = app.state::<ReaderControl>().data_dir().to_path_buf();
            let sent = {
                let store = app.state::<Store>();
                answer::deliver(&store, &label, &task, &key, kind, &text, &RESENDS, now_ms, |req| crate::remote::call(&target, &data_dir, req))?
            };
            let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
            crate::tray::refresh(&app);
            log::info!("crew: answer sent in {} ms", started.elapsed().as_millis());
            return Ok(AnswerResult { sent: Some(sent), launched: None });
        }
        let main = app.clone();
        {
            let store = app.state::<Store>();
            answer::copy(&store, &task, &key, kind, &text, now_ms(), |line| on_main(&main, line))?;
        }
        let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
        crate::tray::refresh(&app);
        log::info!("crew: answer copied");
        let started = std::time::Instant::now();
        let launched = launch_by_place(&app)?;
        log::info!("crew: launched ({}) in {} ms", launched.word(), started.elapsed().as_millis());
        app.state::<ReaderControl>().crew_herdr();
        Ok(AnswerResult { sent: None, launched: Some(launched) })
    })
    .await
    .map_err(|e| CrewError::internal(format!("the answer did not finish: {e}")))?
}

/// A line the captain finished typing in the Work pane (§11.3 An order; AC-8): cleaned, then attributed against a fresh
/// Herdr view — recorded as one `order` event on the worker's task when the focused pane is a worker's, and dropped
/// otherwise, with no row and no log line. Resolves whether it was recorded. The words are never logged.
#[tauri::command]
pub async fn crew_record_order(app: AppHandle, text: String) -> Result<bool, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(text) = orders::clean(&text) else { return Ok(false) };
        // Attributed against a view read now: this Mac's Herdr, or the VPS's through its companion (`view`).
        let view = if on_vps::vps(&app).is_some() {
            let Some((view, _)) = on_vps::view(&app) else { return Ok(false) };
            view
        } else {
            if crate::readers::crew::attached_session().is_none() {
                return Ok(false);
            }
            let Some(herdr) = crate::herdr::find_herdr() else { return Ok(false) };
            let Ok(view) = crate::herdr::api_snapshot(&herdr) else { return Ok(false) };
            view
        };
        let recorded = {
            let store = app.state::<Store>();
            let conn = store.conn();
            let workers = read::worker_panes(&conn, store.org_id()).map_err(|e| CrewError::internal(format!("could not read the workers: {e}")))?;
            let Some(task) = orders::attribute(view.focused_pane.as_deref(), &workers) else { return Ok(false) };
            crate::readers::crew::mirror::event(&conn, store.org_id(), &task, now_ms(), "order", &text, None)
                .map_err(|e| CrewError::internal(format!("could not record the order: {e}")))?;
            true
        };
        let _ = app.emit(crate::readers::runtime::CREW_CHANGED, ());
        log::info!("crew: order recorded");
        Ok(recorded)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the order did not finish: {e}")))?
}

/// What Add to crew did: started the first mate with the sentence, or — it was running — put the sentence on the
/// clipboard for the captain to paste.
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Added {
    Launched,
    Copied,
}

/// **Add to crew** on a client folder (§11.3 Add to crew; ADR 0017, §6.11): the path rechecked as a listed client
/// folder (ADR 0009); its `origin` read; a remote the sentence cannot carry refused, never escaped; a repository
/// already in the crew refused; then the launcher with the sentence as `claude`'s one argument — or, the first mate
/// already running, the sentence on the clipboard and its pane focused. Kinas types nothing into a running first mate.
#[tauri::command]
pub async fn crew_add(app: AppHandle, path: String) -> Result<Added, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        if !crate::projects::is_listed(&app, &path) {
            return Err(CrewError { code: "not_a_folder", message: "Not a client folder".into() });
        }
        let repo = repo::origin_repo(Path::new(&path)).ok_or_else(|| CrewError { code: "no_remote", message: "No GitHub remote".into() })?;
        let url = repo::github_url(&repo)
            .ok_or_else(|| CrewError { code: "bad_remote", message: "Its GitHub remote has characters the first mate's sentence cannot carry".into() })?;
        let in_crew = {
            let store = app.state::<Store>();
            let conn = store.conn();
            read::task_repos(&conn, store.org_id()).map_err(|e| CrewError::internal(format!("could not read the crew: {e}")))?
        };
        if in_crew.contains(&repo) || app.state::<CrewLive>().project_repos().contains(&repo) {
            return Err(CrewError { code: "already_in_crew", message: "Already in the crew".into() });
        }
        let sentence = repo::sentence(&url);
        // On a VPS the companion types only the first mate's program, never words from the Mac (slice 3): the first
        // mate is started or focused there, and the sentence goes on the clipboard for the captain to paste.
        let launched = if on_vps::vps(&app).is_some() {
            on_vps::launch(&app)?;
            launch::Launched::Focused
        } else {
            let home = crew_home(&app);
            let (health, _) = tools::health(&home, now_ms());
            launch::launch(&home, &health, &launch::Ask::Add(sentence.clone()))?
        };
        let added = if launched == launch::Launched::Focused {
            on_main(&app, &sentence).map_err(|e| CrewError { code: "clipboard", message: format!("Could not put the ask on the clipboard: {e}") })?;
            Added::Copied
        } else {
            Added::Launched
        };
        log::info!("crew: added ({}) in {} ms", if added == Added::Copied { "copied" } else { "launched" }, started.elapsed().as_millis());
        app.state::<ReaderControl>().crew_herdr();
        Ok(added)
    })
    .await
    .map_err(|e| CrewError::internal(format!("Add to crew did not finish: {e}")))?
}

/// `write_clipboard` on the main thread, where AppKit's pasteboard belongs, waited for from this one.
fn on_main(app: &AppHandle, line: &str) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let text = line.to_string();
    app.run_on_main_thread(move || {
        let _ = tx.send(crate::commands::write_clipboard(&text));
    })
    .map_err(|e| format!("the main thread did not take the copy: {e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(5)).map_err(|_| "the clipboard did not answer within 5 s".to_string())?
}

/// What the Work page's chrome says about the pane (§4 Work): the session, then the focused workspace's label — a
/// worker's tab label for a worker's pane — the task's word only for a worker's pane, and `claude` when Herdr reports
/// it in the foreground. From Herdr's last view, in memory; an older view asks the crew's thread for a fresh one and
/// drops the badge once it is 15 s old. Nothing is drawn from a guess.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct PaneState {
    /// The VPS's label while the pane attaches one (DESIGN.md 1.14: `vps-1 · default · shop`); None on this Mac.
    pub place: Option<String>,
    pub session: String,
    pub workspace: Option<String>,
    pub word: Option<&'static str>,
    pub profile: Option<String>,
    pub stale: bool,
}

const PANE_STALE_MS: i64 = 15_000;

#[tauri::command]
pub fn crew_pane_state(app: AppHandle) -> PaneState {
    // The place is read from the store: one indexed row, as every command that routes by place does.
    let place = on_vps::vps(&app).map(|(_, label)| label);
    let pane = crate::pty::pane_session();
    if pane.shell && place.is_none() {
        return PaneState { place: None, session: pane.session, workspace: None, word: None, profile: Some("plain shell".into()), stale: false };
    }
    let live = app.state::<CrewLive>().live();
    let now = now_ms();
    if wants_fresh_view(&live, now) {
        app.state::<ReaderControl>().crew_herdr();
    }
    let session = if place.is_some() { crate::readers::crew::REMOTE_SESSION.to_string() } else { pane.session };
    PaneState { place, ..pane_state_of(session, &live, now) }
}

/// Whether the view is old enough to ask the crew's thread for a fresh one: a gap, not a moment to reach again — a view
/// stamped in what is now the future (the wall clock stepped back) is not a recent one.
fn wants_fresh_view(live: &crate::readers::crew::LiveView, now: i64) -> bool {
    !(0..HERDR_FRESH_MS).contains(&(now - live.observed_at))
}

fn pane_state_of(session: String, live: &crate::readers::crew::LiveView, now: i64) -> PaneState {
    let stale = live.view.is_none() || !(0..=PANE_STALE_MS).contains(&(now - live.observed_at));
    let Some(view) = live.view.as_ref() else { return PaneState { place: None, session, workspace: None, word: None, profile: None, stale } };
    let focused = view.focused_pane.as_deref().and_then(|id| view.pane(id));
    let worker = focused.and_then(|p| live.worker_words.get(&p.id));
    let workspace = match (focused, worker) {
        (Some(p), Some(_)) => p.tab_label.clone(),
        (Some(p), None) => view.workspace(&p.workspace_id).map(|w| w.label.clone()),
        (None, _) => None,
    };
    let profile = match worker {
        Some((_, harness)) => harness.clone(),
        None => live.focused_foreground.iter().any(|a| a == "claude" || a.ends_with("/claude")).then(|| "claude".to_string()),
    };
    PaneState { place: None, session, workspace, word: worker.map(|(w, _)| *w).filter(|_| !stale), profile, stale }
}

/// Settings → Crew, and the Crew page's tool table (§4 Settings).
#[derive(Debug, Serialize)]
pub struct CrewSettings {
    pub pin: PinState,
    pub home_display: String,
    pub backend: Option<String>,
    pub tools: Vec<ToolState>,
    pub prereqs: Vec<ToolState>,
    pub gh_signed_in: Option<bool>,
    pub away: Option<Away>,
    pub projects: Vec<ProjectMode>,
    pub installed: bool,
    /// The same line the Crew page's Launch carries when a required tool is missing.
    pub blocked: Option<String>,
    /// Firstmate's options and which are on (Firstmate, current); None when Firstmate is not installed.
    pub options: Option<config::FirstmateOptions>,
}

#[tauri::command]
pub async fn crew_settings(app: AppHandle) -> Result<CrewSettings, CrewError> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = crew_home(&app);
        let now = now_ms();
        let installed = home::installed(&home);
        // The probes and Firstmate's scripts run with no guard held.
        let (health, fresh) = tools::health(&home, now);
        let last_status = {
            let store = app.state::<Store>();
            let conn = store.conn();
            read::lanes_status(&conn, store.org_id())
        };
        let settings = CrewSettings {
            pin: health.pin.clone(),
            home_display: crate::projects::display_of(&home, &user_home()),
            backend: home::backend(&home),
            tools: health.tools.clone(),
            prereqs: health.prereqs.clone(),
            gh_signed_in: health.gh_signed_in,
            away: if installed { config::away(&home) } else { None },
            projects: if installed { config::project_modes(&home, now) } else { Vec::new() },
            installed,
            blocked: blocked_line(&health),
            options: installed.then(|| config::options(&home, last_status.as_deref())),
        };
        if fresh {
            let store = app.state::<Store>();
            let conn = store.conn();
            let _ = crate::system::put_setting(&conn, store.org_id(), HEALTH_KEY, &health_json(&health, installed));
        }
        Ok(settings)
    })
    .await
    .map_err(|e| CrewError::internal(format!("the crew's settings did not finish: {e}")))?
}

/// What `kinas crew status` shows of the install with the app closed (§4 The CLI): the commit the app last saw and each
/// tool's version and state. Names and versions only.
const HEALTH_KEY: &str = "crew_health";

fn health_json(h: &Health, installed: bool) -> serde_json::Value {
    let at = match &h.pin {
        PinState::Pinned { short } | PinState::Moved { short, .. } => Some(short.clone()),
        PinState::Tangle { .. } | PinState::Missing => None,
    };
    serde_json::json!({
        "installed": installed,
        "at": at,
        "tools": h.tools.iter().map(|t| serde_json::json!({ "name": t.name, "version": t.installed, "ok": t.state == "installed" })).collect::<Vec<_>>(),
        "checked_at": h.checked_at,
    })
}

fn user_home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| Path::new("/").to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::herdr::{Pane, View, Workspace};
    use crate::readers::crew::LiveView;

    #[test]
    fn on_a_vps_the_page_reads_the_vps_and_never_this_mac() {
        let here = || PageFacts { installed: false, running: true, lanes_on: true, blocked: Some("herdr isn't installed".into()), reconcile: true };
        let installed = Remote { installed: true, ..Remote::default() };
        let vps = page_facts(true, installed, || panic!("this Mac's home, tools and Herdr are not read with the agents on a VPS"));
        assert_eq!(vps, PageFacts { installed: true, running: false, lanes_on: false, blocked: None, reconcile: false });
        let all = Remote { installed: true, running: true, lanes_on: true };
        assert_eq!(page_facts(true, all, || panic!("not read")), PageFacts { installed: true, running: true, lanes_on: true, blocked: None, reconcile: false });
        let gone = Remote { installed: false, running: true, lanes_on: true };
        assert_eq!(page_facts(true, gone, || panic!("not read")), PageFacts { installed: false, running: false, lanes_on: false, blocked: None, reconcile: false }, "nothing installed there reads as nothing running");
        assert!(!page_facts(true, Remote::default(), || panic!("not read")).installed, "before a bundle says so, Firstmate is not installed there");
        assert_eq!(page_facts(false, all, here), here(), "on this Mac, the VPS's last word is ignored");
    }

    fn live(focused: &str, fg: &[&str], observed_at: i64) -> LiveView {
        let ws = |id: &str, label: &str| Workspace { id: id.into(), label: label.into(), number: 1, focused: false };
        let pane = |id: &str, w: &str, tab: &str| Pane { id: id.into(), workspace_id: w.into(), tab_label: Some(tab.into()), focused: id == focused, cwd: None };
        LiveView {
            view: Some(View {
                focused_pane: Some(focused.into()),
                workspaces: vec![ws("w1", "firstmate"), ws("w2", "└ shop-9c2e · p:x"), ws("w3", "kinas")],
                panes: vec![pane("w1:p1", "w1", "1"), pane("w2:p2", "w2", "fm-shop-9c2e"), pane("w3:p1", "w3", "1")],
            }),
            focused_foreground: fg.iter().map(|s| s.to_string()).collect(),
            observed_at,
            worker_words: [("w2:p2".to_string(), ("working", Some("claude".to_string())))].into(),
        }
    }

    /// Firstmate, current (build spec §6.4, §11.4): Open the PR opens exactly the URL the mirror stored for that task,
    /// through the opener seam, and refuses a task with none and a URL that is not https.
    #[test]
    fn crew_open_pr_opens_exactly_the_stored_url() {
        use crate::readers::crew::mirror::record;
        use crate::readers::crew::snapshot::parse_fleet;
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(dir.path()).unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/firstmate-fleet-snapshot.current.synthetic.json");
        let mut fleet = parse_fleet(&std::fs::read_to_string(path).unwrap()).unwrap();
        fleet.tasks.iter_mut().find(|t| t.id == "harbor-relaunch-9c2e").unwrap().held_pr_url = Some("http://github.com/o/r/pull/5".into());
        record(&mut store.conn(), store.org_id(), &Ok(fleet), &Default::default(), 1).unwrap();
        let opened = std::cell::RefCell::new(Vec::<String>::new());
        let open = |id: &str| {
            let url = read::held_pr_url(&store.conn(), store.org_id(), id).unwrap();
            open_pr(url.as_deref(), |u| {
                opened.borrow_mut().push(u.to_string());
                Ok(())
            })
        };
        assert_eq!(open("stock-webhook-9c2e"), Ok(()));
        assert_eq!(opened.borrow().as_slice(), ["https://github.com/acme-9c2e/shop-9c2e/pull/91"]);
        assert_eq!(open("shop-receipts-9c2e").unwrap_err().code, "no_pr");
        assert_eq!(open("no-such-task").unwrap_err().code, "no_pr");
        assert_eq!(open("harbor-relaunch-9c2e").unwrap_err().code, "bad_url");
        assert_eq!(opened.borrow().len(), 1, "a refusal opens nothing");
        let failed = open_pr(Some("https://github.com/o/r/pull/1"), |_| Err(crate::reader::OpenRefused::Failed("no".into()))).unwrap_err();
        assert_eq!(failed.code, "open_failed");
    }

    #[test]
    fn the_chrome_says_only_what_is_known() {
        let now = 100_000;
        let first_mate = pane_state_of("default".into(), &live("w1:p1", &["caffeinate", "claude"], now), now);
        assert_eq!(first_mate, PaneState { place: None, session: "default".into(), workspace: Some("firstmate".into()), word: None, profile: Some("claude".into()), stale: false });
        let worker = pane_state_of("default".into(), &live("w2:p2", &["claude"], now), now);
        assert_eq!(worker, PaneState { place: None, session: "default".into(), workspace: Some("fm-shop-9c2e".into()), word: Some("working"), profile: Some("claude".into()), stale: false });
        let shell = pane_state_of("default".into(), &live("w3:p1", &["zsh"], now), now);
        assert_eq!((shell.workspace.as_deref(), shell.word, shell.profile), (Some("kinas"), None, None));
        let old = pane_state_of("default".into(), &live("w2:p2", &["claude"], now - 16_000), now);
        assert_eq!((old.word, old.stale), (None, true), "a stale view drops the badge");
        let none = pane_state_of("default".into(), &LiveView::default(), now);
        assert_eq!((none.workspace, none.stale), (None, true));
    }

    /// "The badge is gone once Herdr's view is 15 s old", and a view 5 s old asks for a fresh one — on the wall clock,
    /// which can step back. A view stamped in what is now the future is not a recent one: kept as fresh, it held the
    /// badge of a pane the captain had left, and asked Herdr nothing, until the crew's next cycle (up to 30 min in a
    /// backoff).
    #[test]
    fn a_view_stamped_in_the_future_is_stale_and_asks_again() {
        let now = 1_790_000_000_000;
        let later = now + 2 * 60 * 60_000;
        let ahead = pane_state_of("default".into(), &live("w2:p2", &["claude"], later), now);
        assert_eq!((ahead.word, ahead.stale), (None, true), "a view from the future draws no badge");
        assert!(wants_fresh_view(&live("w2:p2", &["claude"], later), now), "and asks the crew's thread for a fresh one");
        assert!(!wants_fresh_view(&live("w2:p2", &["claude"], now - HERDR_FRESH_MS + 1), now), "a recent view asks nothing");
        assert!(wants_fresh_view(&live("w2:p2", &["claude"], now - HERDR_FRESH_MS), now));
        let edge = pane_state_of("default".into(), &live("w2:p2", &["claude"], now - PANE_STALE_MS), now);
        assert_eq!((edge.word, edge.stale), (Some("working"), false), "15 s old is not yet stale");
    }

    #[test]
    fn the_panels_paths_stay_in_the_home() {
        assert!(safe_id("shop-health-9c2e") && safe_id("a.b_c"));
        for bad in ["", ".hidden", "a/b", "../x", "a b", "a\u{0}"] {
            assert!(!safe_id(bad), "{bad:?}");
        }
        let home = Path::new("/h/firstmate");
        assert_eq!(under_home(home, "data/t/report.md"), Some(PathBuf::from("/h/firstmate/data/t/report.md")));
        assert_eq!(under_home(home, "/h/firstmate/data/t/report.md"), Some(PathBuf::from("/h/firstmate/data/t/report.md")));
        assert_eq!(under_home(home, "/etc/passwd"), None);
        assert_eq!(under_home(home, "data/../../x"), None);
        assert_eq!(under_home(home, "/h/firstmate-old/x"), None, "a sibling that shares the prefix is outside");
    }

    #[test]
    fn the_stored_health_is_names_versions_and_the_short_commit() {
        let h = Health {
            tools: vec![ToolState { name: "tasks-axi", pinned: "0.2.5", installed: Some("0.2.5".into()), state: "installed", required: true }],
            prereqs: vec![],
            gh_signed_in: Some(true),
            pin: PinState::Pinned { short: "427056c".into() },
            checked_at: 7,
        };
        assert_eq!(
            health_json(&h, true),
            serde_json::json!({ "installed": true, "at": "427056c", "tools": [{ "name": "tasks-axi", "version": "0.2.5", "ok": true }], "checked_at": 7 })
        );
        assert_eq!(blocked_line(&h), None);
        let missing = Health { tools: vec![ToolState { state: "missing", installed: None, ..h.tools[0].clone() }], ..h };
        assert_eq!(blocked_line(&missing).as_deref(), Some("tasks-axi isn't installed — run kinas crew setup"));
    }
}
