//! Tree changes (`tasks/tree-changes/prd.md`): what changed on disk under a file tree since the tree was first shown,
//! as A, M and D marks. One record per watched root, in memory only: nothing here is stored, and nothing here logs a
//! path or a byte of a file (rule 26, ADR 0007).
//!
//! The watch is recursive on the root's real path. Its callback only filters names and sends on a channel; a named
//! thread debounces the events into bursts and applies each one, touching the disk with no guard held and taking the
//! state's guard only to update the marks (ADR 0005). A second thread takes the baseline (`baseline.rs`) while the
//! watch already runs: bursts that arrive first wait in the record, and go back through the burst thread once the
//! baseline is in, so one thread applies every burst, in order.
//!
//! Tree changes clear on push (`tasks/tree-changes-push/prd.md`): a mark goes once its text is on the branch's remote.
//! Each repository's upstream is resolved and kept in the state; a watch on its shared git folder, filtered to the
//! refs, re-resolves it when a push (or a fetch) moves them, and hands every root in that repository an Upstream
//! message on the same channel its bursts come through — so the root's one thread applies bursts and push checks
//! alike, in order, and the baseline can change after it is installed without a second lock rule (architecture 1).

pub mod baseline;
pub mod compare;
pub mod crew;
pub mod diff;
pub mod git;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::access::{self, Kind};
use super::{checked, listable_file, off_main, ReaderError, ReaderState};
use baseline::{BaseEntry, BaseText, Baseline, Head, NoCopy, Rebase, Stat};
use compare::{Now, Tag};
use git::Git;

/// Emitted with a root's whole summary after every burst that names something the tree lists.
pub const TREE_CHANGED: &str = "tree_changed";
/// The reader's live reload waits the same (`watch.rs`): an editor's save is several events in a few milliseconds.
pub const DEBOUNCE: Duration = Duration::from_millis(75);
/// A burst that never goes quiet — an agent appending to a log every 50 ms — is still handed over this often, so it
/// cannot hold back a mark elsewhere past rule 7's second.
pub const BURST_CEILING: Duration = Duration::from_millis(500);
/// Every copy of every watched root, together (rule 20): 17 times the whole projects folder, measured 2026-09-23.
pub const COPY_BUDGET_BYTES: u64 = 64 * 1024 * 1024;
/// How long ↻ waits for the root's thread before it answers `busy` (tree changes clear on push, Journey E): two git
/// timeouts, so a ↻ behind a slow repository still lands, and one behind a rescan of a huge root does not hang.
pub const REFRESH_WAIT: Duration = Duration::from_secs(20);

pub type Millis = i64;

/// What reaches a root's thread: a path an event named (the root itself for a rescan, as `heard` says), word that the
/// upstream of one of its repositories moved, or a ↻ waiting for its answer.
#[derive(Debug)]
pub enum Heard {
    Path(PathBuf),
    Upstream(PathBuf),
    Refresh(Sender<Result<TreeChanges, ReaderError>>),
}

/// What the root's thread is handed: a debounced burst of paths, or a message on its own (`debounce_heard`).
#[derive(Debug)]
pub enum Handed {
    Burst(BTreeSet<PathBuf>),
    Upstream(PathBuf),
    Refresh(Sender<Result<TreeChanges, ReaderError>>),
}

/// What a repository's checked-out branch has on its remote, as this Mac's refs say (PRD rules 1–3). Kinas never
/// fetches: a push made elsewhere is seen at the next fetch here.
#[derive(Clone, Debug)]
pub enum Upstream {
    /// `@{upstream}`, or else `refs/remotes/origin/<branch>`: its commit, and every regular file in it with its blob.
    At { commit: String, blobs: Arc<BTreeMap<PathBuf, String>> },
    /// On a branch with neither, in a repository with a remote: its first push is still to come.
    Waiting,
    /// A detached HEAD, or no remote at all: nothing here will be pushed.
    CannotPush,
    /// Git failed or timed out: nothing is judged pushed, and nothing "cannot push" (Gate 2).
    Unknown,
}

impl Upstream {
    /// The same answer: the same kind, and for `At` the same commit. The blobs follow from the commit.
    fn same(&self, other: &Upstream) -> bool {
        match (self, other) {
            (Upstream::At { commit: a, .. }, Upstream::At { commit: b, .. }) => a == b,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }
}

/// A repository some baseline found: its shared git folder, and its upstream as last resolved.
struct Repo {
    common: PathBuf,
    upstream: Upstream,
}

/// The watch on one shared git folder, held only to keep it alive: dropping it ends its thread.
struct RefWatch {
    #[allow(dead_code)]
    watcher: RecommendedWatcher,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Mark {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ChangeEntry {
    pub path: String,
    pub kind: Kind,
    pub mark: Mark,
    /// Since when this path counts: the tree's first showing, or the push that last made it its starting point.
    pub since_ms: Millis,
    /// A push would clear it: git does not ignore it, and its repository can push (PRD rule 13, ", not pushed").
    pub waits: bool,
    /// The file's added and removed lines against its baseline, as its Diff counts them (the interface polish, rule
    /// 36). None for a folder, and for a file Kinas could not count — `lines_why` says why.
    pub lines: Option<LineCounts>,
    pub lines_why: Option<&'static str>,
}

/// A changed file's line counts (the interface polish, rule 36): "+N" and "−N" in its tree row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct LineCounts {
    pub added: u32,
    pub removed: u32,
}

/// A marked file's counts, or why it has none, in words for its tooltip.
type Counted = Result<LineCounts, &'static str>;

/// A folder that existed at both moments, with changes beneath it (rule 10).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FolderRollup {
    pub path: String,
    pub count: u32,
    pub strongest: Mark,
    /// The earliest "since" among what it counts.
    pub since_ms: Millis,
}

/// One root's whole summary: the answer to a watch and the payload of every `tree_changed`. Whole, not a delta, so a
/// missed event can never leave a tree wrong until the next refresh.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TreeChanges {
    /// The root's real path: the webview keys its trees by it.
    pub root: String,
    /// The caption's "since": the earliest among the marks, or the baseline's moment when there are none.
    pub since_ms: Millis,
    /// False when the watch could not start: the tree works as today, without marks.
    pub watching: bool,
    /// The baseline has been taken. Before it, bursts wait and nothing is marked.
    pub ready: bool,
    /// Changed entries under the root, an added or deleted folder counting once.
    pub total: u32,
    pub entries: Vec<ChangeEntry>,
    pub folders: Vec<FolderRollup>,
    /// Folders whose direct children this burst judged, so an expanded one can re-list.
    pub touched: Vec<String>,
    /// What the first mate's crew has changed in its own checkouts and not pushed, mapped onto this tree (crew marks).
    pub crew: Vec<crew::CrewEntry>,
    pub crew_folders: Vec<FolderRollup>,
    pub crew_total: u32,
}

struct Record {
    root: PathBuf,
    since_ms: Millis,
    /// Unique across the window: a new one at every refresh, so a baseline thread started before it installs nothing.
    generation: u64,
    watching: bool,
    baseline: Option<Arc<Baseline>>,
    /// Paths named by bursts before the baseline was in. A file here when its turn to be copied comes gets no copy.
    queued: BTreeSet<PathBuf>,
    marks: BTreeMap<PathBuf, Tag>,
    /// Each marked file's line counts, taken when its mark was settled (rule 36). Read only for a path still marked.
    lines: BTreeMap<PathBuf, Counted>,
    /// Held only to keep the watch alive. Dropping the record drops it and `feed`, the channel's two senders, which
    /// ends the burst thread.
    #[allow(dead_code)]
    watcher: Option<RecommendedWatcher>,
    /// The burst thread's channel: the queued paths once the baseline is in, and the Upstream messages.
    feed: Option<Sender<Heard>>,
    copy_bytes: u64,
    /// Each repository top of the root paired with a crew project, by `owner/name` (crew marks, PRD rule 2).
    crew_repos: Vec<(PathBuf, String)>,
    /// The crew's view of this root: installed by a crew project's thread, never by ↻, a burst or a reset.
    crew: crew::CrewView,
}

impl Record {
    fn new(root: PathBuf, since_ms: Millis, generation: u64) -> Self {
        Record { root, since_ms, generation, watching: true, baseline: None, queued: BTreeSet::new(), marks: BTreeMap::new(), lines: BTreeMap::new(), watcher: None, feed: None, copy_bytes: 0, crew_repos: Vec::new(), crew: crew::CrewView::default() }
    }
}

#[derive(Default)]
pub struct Changes {
    roots: HashMap<PathBuf, Record>,
    /// Every record's `copy_bytes`, against `COPY_BUDGET_BYTES`.
    budget_used: u64,
    /// The last generation handed out. Never reset — not even by a reload, whose old threads may still be running.
    last_generation: u64,
    /// Every repository a baseline found, by its top.
    repos: HashMap<PathBuf, Repo>,
    /// One watch per shared git folder, however many roots and worktrees use it.
    refs: HashMap<PathBuf, RefWatch>,
    /// The crew projects some root pairs with, by `owner/name` (crew marks).
    crew: HashMap<String, crew::CrewProject>,
    /// The watch on `<home>/projects/`, started with the first pairing.
    crew_home: Option<RecommendedWatcher>,
}

impl Changes {
    fn next_generation(&mut self) -> u64 {
        self.last_generation += 1;
        self.last_generation
    }
}

#[derive(Default)]
pub struct ChangesState(Mutex<Changes>);

impl ChangesState {
    fn lock(&self) -> MutexGuard<'_, Changes> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// The root's summary. Whether a mark waits for a push is said here, from its repository's upstream as it is now: the
/// first push of a branch, or a remote removed, changes it without the path changing.
fn summary(record: &Record, repos: &HashMap<PathBuf, Repo>, touched: Vec<PathBuf>) -> TreeChanges {
    let since_of = |path: &Path| record.baseline.as_ref().map_or(record.since_ms, |b| b.since_of(path, record.since_ms));
    let waits = |path: &Path, tag: &Tag| !tag.ignored && record.baseline.as_ref().and_then(|b| b.repo_of(path)).and_then(|r| repos.get(&r.top)).is_some_and(|repo| !matches!(repo.upstream, Upstream::CannotPush));
    let (folders, total) = compare::rollups(&record.root, &record.marks, &since_of);
    let entries: Vec<ChangeEntry> = record
        .marks
        .iter()
        .map(|(path, tag)| {
            let counted = (tag.kind == Kind::File).then(|| record.lines.get(path).copied()).flatten();
            ChangeEntry {
                path: path.display().to_string(),
                kind: tag.kind,
                mark: tag.mark,
                since_ms: since_of(path),
                waits: waits(path, tag),
                lines: counted.and_then(Result::ok),
                lines_why: counted.and_then(Result::err),
            }
        })
        .collect();
    TreeChanges {
        root: record.root.display().to_string(),
        since_ms: entries.iter().map(|e| e.since_ms).min().unwrap_or(record.since_ms),
        watching: record.watching,
        ready: record.baseline.is_some(),
        total,
        entries,
        folders,
        touched: touched.iter().map(|p| p.display().to_string()).collect(),
        crew: record.crew.entries.clone(),
        crew_folders: record.crew.folders.clone(),
        crew_total: record.crew.total,
    }
}

/// Starts following a folder's tree, or answers with the record it already has: the first showing is the baseline
/// (rule 1), so a second tree on the same root — the sidebar's and a pin's — shares the first one's marks and time.
#[tauri::command]
pub async fn tree_changes_watch(app: AppHandle, root: String) -> Result<TreeChanges, ReaderError> {
    off_main(move || {
        let real = checked_dir(&app, &root)?;
        match register(&app.state::<ChangesState>(), &real, crate::store::now_ms()) {
            (answer, None) => Ok(answer),
            (first, Some(generation)) => Ok(follow(&app, &real, generation, first)),
        }
    })
    .await
}

/// Refresh (tree changes clear on push, PRD rule 9): every mark under the root is judged again, on the root's own
/// thread — what is pushed and what no push will clear go, what waits for a push stays — and only when nothing is left
/// does the root start again from now, as before. Other roots keep theirs. A root whose watch had failed has no thread,
/// and tries to start its watch again (tree changes PRD §3). Refused for a root not watched: nothing else starts a
/// watch but a tree being shown.
#[tauri::command]
pub async fn tree_changes_refresh(app: AppHandle, root: String) -> Result<TreeChanges, ReaderError> {
    off_main(move || {
        let real = checked_dir(&app, &root)?;
        let state = app.state::<ChangesState>();
        let feed = state.lock().roots.get(&real).map(|r| r.feed.clone());
        let Some(feed) = feed else {
            return Err(not_watched(&real));
        };
        let Some(feed) = feed else {
            let Some((answer, generation, retry)) = reset(&state, &real, crate::store::now_ms()) else {
                return Err(not_watched(&real));
            };
            if retry {
                return Ok(follow(&app, &real, generation, answer));
            }
            spawn_baseline(&app, &real, generation, Git::find());
            return Ok(answer);
        };
        let (tx, rx) = mpsc::channel();
        if feed.send(Heard::Refresh(tx)).is_err() {
            return Err(not_watched(&real));
        }
        rx.recv_timeout(REFRESH_WAIT).unwrap_or_else(|_| Err(ReaderError::new("busy", "Kinas is still checking this folder — try ↻ again")))
    })
    .await
}

fn not_watched(real: &Path) -> ReaderError {
    ReaderError::new("not_watched", format!("Kinas is not following changes in {}", real.display()))
}

/// The Changes view of one changed file (rules 20–25): its text now against its text at the baseline. It answers only
/// for a path a watched root marks — itself, or anything inside a folder marked added — under a root the reader may
/// still read (ADR 0009); nothing else is a door to a file. A file Kinas kept no text for is refused with the reason,
/// never guessed at (rule 23).
#[tauri::command]
pub async fn tree_changes_diff(app: AppHandle, path: String) -> Result<diff::DiffView, ReaderError> {
    off_main(move || {
        let path = super::absolute(&path)?;
        let projects = crate::paths::projects_root_of(&app.state::<crate::store::Store>());
        // Cloned, so the reader's guard is never held with this module's (ADR 0005).
        let allowed = app.state::<ReaderState>().lock().allowed.clone();
        let permitted = |root: &Path| access::permitted(root, &projects, &allowed);
        diff_view(&app.state::<ChangesState>(), &path, &permitted, Git::find().as_ref(), &projects, &super::home(), diff::DIFF_DEADLINE)
    })
    .await
}

/// The text of a deleted file at its tree's baseline, and its name, for Download (rule 22). Only for a path a
/// watched, still readable root marks deleted: the record is this door's only source, as it is the diff's.
pub(crate) fn deleted_baseline(app: &AppHandle, path: &str) -> Result<(String, Vec<u8>), ReaderError> {
    let path = super::absolute(path)?;
    let projects = crate::paths::projects_root_of(&app.state::<crate::store::Store>());
    let allowed = app.state::<ReaderState>().lock().allowed.clone();
    let permitted = |root: &Path| access::permitted(root, &projects, &allowed);
    let (_, mark, bytes) = old_text(&app.state::<ChangesState>(), &path, &permitted, Git::find().as_ref())?;
    if mark != Mark::Deleted {
        return Err(ReaderError::new("not_deleted", "This file is still there: download it as it is"));
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "copy".into());
    Ok((name, bytes))
}

/// What a marked file said at its root's baseline — the kept copy, or HEAD's blob read back — with the baseline's
/// time and the mark: empty for a file the tree did not have then, a refusal with the reason where Kinas kept no
/// text (rule 23). Only for a path a watched root marks, under a root the reader may still read (ADR 0009).
fn old_text(state: &ChangesState, path: &Path, permitted: &dyn Fn(&Path) -> bool, git: Option<&Git>) -> Result<(Millis, Mark, Vec<u8>), ReaderError> {
    let (_, since_ms, mark, baseline) = changed_file(state, path)
        .filter(|(root, ..)| permitted(root))
        .ok_or_else(|| ReaderError::new("not_watched", "Kinas is not following changes to this file"))?;
    let bytes = match baseline.entries.get(path).map(|b| &b.text) {
        // Not in the tree at the baseline: every line is new.
        None | Some(BaseText::NotText) => Vec::new(),
        Some(BaseText::Copy(bytes)) => bytes.to_vec(),
        // No further than the reader's ceiling (R10), as a copy is never taken past it: rule 23 says so instead.
        Some(BaseText::Blob { head, .. }) => match git.map(|g| g.blob_head(&head.repo, &head.commit, path, access::MAX_TEXT_BYTES as usize)) {
            Some(Ok((bytes, false))) => bytes,
            Some(Ok((_, true))) => return Err(no_copy(since_ms, NoCopy::TooLarge, mark)),
            _ => return Err(no_baseline(since_ms, "git could not read it back")),
        },
        Some(BaseText::NoCopy(reason)) => return Err(no_copy(since_ms, *reason, mark)),
    };
    Ok((since_ms, mark, bytes))
}

/// `tree_changes_diff` without Tauri: the record's half under the guard, the disk's without it.
fn diff_view(state: &ChangesState, path: &Path, permitted: &dyn Fn(&Path) -> bool, git: Option<&Git>, projects: &Path, home: &Path, deadline: std::time::Duration) -> Result<diff::DiffView, ReaderError> {
    let (since_ms, mark, bytes) = old_text(state, path, permitted, git)?;
    let before = String::from_utf8_lossy(&bytes).into_owned();
    let after = if mark == Mark::Deleted { String::new() } else { access::read_text(path).map_err(|d| ReaderError::denied(&d, path))?.text };
    let (rows, folds, added, removed) = diff::diff(&before, &after, deadline).map_err(|t| {
        ReaderError::new("too_many_changes", format!("Too many changes to show — {} lines then, {} now", diff::grouped(t.before_lines), diff::grouped(t.after_lines)))
    })?;
    Ok(diff::DiffView {
        path: path.display().to_string(),
        display_path: access::display_path(path, projects, home),
        root: access::real_root(projects).display().to_string(),
        ext: access::ext_of(path),
        since_ms,
        mark,
        added,
        removed,
        rows,
        folds,
        baseline_text: (mark == Mark::Deleted).then_some(before),
        crew: None,
    })
}

/// Whether a path the webview names can be one of a tree's own (ADR 0009): no `.` or `..` anywhere — "inside a folder
/// marked added" is judged lexically, and `research/../../elsewhere/x` would pass it and read outside the root — and no
/// symlink in it, which the tree never lists (rule 6) and which would read wherever it points: not the path itself, and
/// not a folder above it, so its parent must be its own real path. A path that is gone (a D mark) still has a parent.
fn tree_path(path: &Path) -> bool {
    // On the bytes, not `components()`, which drops an interior `.` before it can be seen.
    use std::os::unix::ffi::OsStrExt;
    if path.as_os_str().as_bytes().split(|b| *b == b'/').any(|part| part == b"." || part == b"..") {
        return false;
    }
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return false;
    }
    path.parent().is_some_and(|parent| std::fs::canonicalize(parent).is_ok_and(|real| real == parent))
}

/// The deepest watched root that marks `path` — itself, or a folder above it marked added — with the path's own
/// "since", its mark, and the baseline to read its old text from.
fn changed_file(state: &ChangesState, path: &Path) -> Option<(PathBuf, Millis, Mark, Arc<Baseline>)> {
    if !tree_path(path) {
        return None;
    }
    let changes = state.lock();
    changes
        .roots
        .values()
        .filter(|r| path.starts_with(&r.root) && path != r.root)
        .filter_map(|r| {
            let baseline = r.baseline.clone()?;
            let own = r.marks.get(path).map(|t| t.mark);
            let inside_added = || path.ancestors().skip(1).take_while(|a| *a != r.root).any(|a| matches!(r.marks.get(a), Some(Tag { mark: Mark::Added, .. })));
            let mark = own.or_else(|| inside_added().then_some(Mark::Added))?;
            Some((r.root.clone(), baseline.since_of(path, r.since_ms), mark, baseline))
        })
        .max_by_key(|(root, ..)| root.components().count())
}

/// The baseline as local HH:MM, as the webview's captions say it.
fn clock(ms: Millis) -> String {
    jiff::Timestamp::from_millisecond(ms).map(|t| t.to_zoned(jiff::tz::TimeZone::system()).strftime("%H:%M").to_string()).unwrap_or_default()
}

/// Rule 23's line, with its reason.
fn no_baseline(since_ms: Millis, reason: &str) -> ReaderError {
    ReaderError::new("no_baseline", format!("Kinas kept no copy of this file from {}, so there is nothing to compare — {reason}", clock(since_ms)))
}

fn no_copy(since_ms: Millis, reason: NoCopy, mark: Mark) -> ReaderError {
    match reason {
        NoCopy::Image if mark == Mark::Deleted => ReaderError::new("no_baseline", "This image was deleted; Kinas keeps no copy of images"),
        NoCopy::Image => ReaderError::new("no_baseline", "Kinas keeps no copy of images, so there is nothing to compare"),
        NoCopy::Budget => no_baseline(since_ms, "the folder holds more text than Kinas keeps"),
        NoCopy::TooLarge => no_baseline(since_ms, "it is larger than 4 MB"),
        NoCopy::ChangedDuringCopy => no_baseline(since_ms, "it changed while Kinas was taking its copies"),
        NoCopy::Unreadable => no_baseline(since_ms, "it could not be read then"),
    }
}

/// `PageLoadEvent::Started` on the main webview — a reload (rule 17): every record, watch and copy goes, as if no
/// folder had ever been shown. The records are dropped after the guard is released: stopping a watch is not free.
pub fn on_page_load(app: &AppHandle) {
    if let Some(state) = app.try_state::<ChangesState>() {
        drop(drop_all(&state));
    }
}

/// A root the reader may read (ADR 0009), as a folder.
fn checked_dir(app: &AppHandle, root: &str) -> Result<PathBuf, ReaderError> {
    let projects = crate::paths::projects_root_of(&app.state::<crate::store::Store>());
    let (real, kind) = checked(&app.state::<ReaderState>(), &projects, root)?;
    if kind != Kind::Dir {
        return Err(ReaderError::new("not_dir", format!("Not a folder: {}", real.display())));
    }
    Ok(real)
}

/// The root's record, made on its first showing. Answers its summary, and — when this call made it — its generation,
/// for the caller to start its watch. In before the watch starts, so a second call racing this one starts nothing.
fn register(state: &ChangesState, real: &Path, now: Millis) -> (TreeChanges, Option<u64>) {
    let mut changes = state.lock();
    if let Some(record) = changes.roots.get(real) {
        return (summary(record, &changes.repos, Vec::new()), None);
    }
    let generation = changes.next_generation();
    let record = Record::new(real.to_path_buf(), now, generation);
    let first = summary(&record, &changes.repos, Vec::new());
    changes.roots.insert(real.to_path_buf(), record);
    (first, Some(generation))
}

/// Refresh's half under the guard: the record back to empty, with a new generation and "since". Answers the empty
/// summary, the generation, and whether the watch has to be started again — it failed, or `follow` has not installed
/// it yet, and the new generation will refuse the one it is starting; None for a root not watched.
fn reset(state: &ChangesState, real: &Path, now: Millis) -> Option<(TreeChanges, u64, bool)> {
    let mut changes = state.lock();
    let generation = changes.next_generation();
    let Changes { roots, budget_used, repos, .. } = &mut *changes;
    let record = roots.get_mut(real)?;
    *budget_used = budget_used.saturating_sub(record.copy_bytes);
    record.generation = generation;
    record.since_ms = now;
    record.baseline = None;
    record.queued.clear();
    record.marks.clear();
    record.copy_bytes = 0;
    Some((summary(record, repos, Vec::new()), generation, record.feed.is_none()))
}

/// What a reload drops: every record, refs watch and crew project, dropped by the caller with no guard held.
type Dropped = (HashMap<PathBuf, Record>, HashMap<PathBuf, RefWatch>, HashMap<String, crew::CrewProject>, Option<RecommendedWatcher>);

/// Every record, refs watch and crew project out of the state, the repositories forgotten, the budget back to nothing.
/// The caller drops them, with no guard held.
fn drop_all(state: &ChangesState) -> Dropped {
    let mut changes = state.lock();
    changes.budget_used = 0;
    changes.repos.clear();
    (std::mem::take(&mut changes.roots), std::mem::take(&mut changes.refs), std::mem::take(&mut changes.crew), changes.crew_home.take())
}

/// The watch, the burst thread and the baseline thread, for a record that has none: its first showing, or a refresh
/// after a watch that failed. Answers the record's summary as it then stands — or `fallback`, when a reload or a
/// refresh took the record meanwhile.
fn follow(app: &AppHandle, real: &Path, generation: u64, fallback: TreeChanges) -> TreeChanges {
    // Found once per watch; None on a machine without git, or in an e2e launch that says so.
    let git = Git::find();
    let (feed, rx) = mpsc::channel::<Heard>();
    let burst_app = app.clone();
    let burst_root = real.to_path_buf();
    let burst_git = git.clone();
    let started = start(real, feed.clone(), rx, move |handed| {
        let state = burst_app.state::<ChangesState>();
        let summary = match handed {
            Handed::Burst(paths) => apply_burst(&state, &burst_root, burst_git.as_ref(), paths, crate::store::now_ms()),
            Handed::Upstream(top) => apply_upstream(&state, &burst_root, burst_git.as_ref(), &top, crate::store::now_ms()),
            Handed::Refresh(reply) => {
                let answer = match refresh_marks(&state, &burst_root, burst_git.as_ref(), crate::store::now_ms()) {
                    Some(Refreshed::Kept(summary)) => Ok(summary),
                    Some(Refreshed::Emptied { answer, generation }) => {
                        spawn_baseline(&burst_app, &burst_root, generation, burst_git.clone());
                        Ok(answer)
                    }
                    None => Err(not_watched(&burst_root)),
                };
                // A repository ↻ found since the baseline gets its refs watched too.
                for common in commons_of(&state, &burst_root) {
                    ensure_ref_watch(&burst_app, &common);
                }
                let _ = reply.send(answer);
                None
            }
        };
        if let Some(summary) = summary {
            let _ = burst_app.emit(TREE_CHANGED, summary);
        }
    });

    let (answer, failed) = {
        let state = app.state::<ChangesState>();
        let mut changes = state.lock();
        let Changes { roots, repos, .. } = &mut *changes;
        // Gone already, or refreshed: whatever took it owns it now. This watcher drops here.
        let Some(record) = roots.get_mut(real).filter(|r| r.generation == generation) else {
            return fallback;
        };
        let failed = match started {
            Ok(watcher) => {
                record.watching = true;
                record.watcher = Some(watcher);
                record.feed = Some(feed);
                None
            }
            Err(e) => {
                record.watching = false;
                Some(e)
            }
        };
        (summary(record, repos, Vec::new()), failed)
    };
    match failed {
        // The kind only: notify's own message names the path.
        Some(e) => log::warn!("tree changes: could not watch a folder ({})", error_kind(&e)),
        None => spawn_baseline(app, real, generation, git),
    }
    answer
}

fn spawn_baseline(app: &AppHandle, real: &Path, generation: u64, git: Option<Git>) {
    let app = app.clone();
    let root = real.to_path_buf();
    if let Err(e) = std::thread::Builder::new().name("tree-changes-baseline".into()).spawn(move || take_baseline(&app, root, generation, git.as_ref())) {
        log::error!("tree changes: could not start the baseline thread: {e}");
    }
}

/// The recursive watch and its burst thread. The callback does no disk work (rule 28): it drops what the tree could
/// never list — `.git`, `node_modules`, a build folder — so a build streaming into `target/` never delays a burst.
fn start(root: &Path, tx: Sender<Heard>, rx: Receiver<Heard>, on_handed: impl FnMut(Handed) + Send + 'static) -> notify::Result<RecommendedWatcher> {
    // A debug build started with KINAS_E2E_WATCH_FAIL=1 refuses every watch, so the e2e can see the tree say so.
    #[cfg(debug_assertions)]
    if std::env::var("KINAS_E2E_WATCH_FAIL").as_deref() == Ok("1") {
        return Err(notify::Error::generic("refused for the e2e"));
    }
    let filter_root = root.to_path_buf();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            for path in heard(&filter_root, event) {
                let _ = tx.send(Heard::Path(path));
            }
        }
    })?;
    watcher.watch(root, RecursiveMode::Recursive)?;
    std::thread::Builder::new()
        .name("tree-changes-burst".into())
        .spawn(move || debounce_heard(&rx, DEBOUNCE, BURST_CEILING, on_handed))
        .map_err(notify::Error::io)?;
    Ok(watcher)
}

/// What the watch passes on from one event: the paths the tree could list — and the root itself when FSEvents says it
/// dropped events (notify's rescan flag), which asks the burst to look at everything again (`apply_burst`). The root
/// is never passed on for an event of its own: `listable_path` refuses it.
fn heard(root: &Path, event: notify::Event) -> Vec<PathBuf> {
    let rescan = event.need_rescan();
    let mut paths: Vec<PathBuf> = event.paths.into_iter().filter(|p| compare::listable_path(root, p)).collect();
    if rescan {
        paths.push(root.to_path_buf());
    }
    paths
}

/// A notify error by its kind alone: its Display names the paths it is about (ADR 0007).
pub(crate) fn error_kind(e: &notify::Error) -> &'static str {
    match e.kind {
        notify::ErrorKind::Generic(_) => "generic",
        notify::ErrorKind::Io(_) => "io",
        notify::ErrorKind::PathNotFound => "path not found",
        notify::ErrorKind::WatchNotFound => "watch not found",
        notify::ErrorKind::InvalidConfig(_) => "invalid config",
        notify::ErrorKind::MaxFilesWatch => "watch limit",
    }
}

/// The baseline thread: the walk and the copies with no guard held, then one guard to install them.
fn take_baseline(app: &AppHandle, root: PathBuf, generation: u64, git: Option<&Git>) {
    let state = app.state::<ChangesState>();
    let left = COPY_BUDGET_BYTES.saturating_sub(state.lock().budget_used);
    let started = Instant::now();
    let taken = baseline::take(&root, git, left, &|p| state.lock().roots.get(&root).is_some_and(|r| r.queued.contains(p)));
    let (copies, bytes) = (taken.entries.values().filter(|e| matches!(e.text, BaseText::Copy(_))).count(), taken.copy_bytes);
    let upstreams = git.map(|g| upstreams_of(&state, &taken, g)).unwrap_or_default();
    let commons: Vec<PathBuf> = taken.repos.iter().map(|r| r.common.clone()).collect();
    let Some((summary, queued, feed)) = install_baseline(&state, &root, generation, taken, upstreams) else {
        return;
    };
    for common in commons {
        ensure_ref_watch(app, &common);
    }
    // Counts and a duration, never a path.
    log::info!("tree changes: baseline taken in {} ms, {copies} copies, {bytes} bytes", started.elapsed().as_millis());
    if let Some(feed) = feed {
        for path in queued {
            let _ = feed.send(Heard::Path(path));
        }
    }
    let _ = app.emit(TREE_CHANGED, summary);
    // Crew marks: the root's repositories paired with the crew's clones, and their view given.
    crew::attach(app, &root);
}

/// Installs a taken baseline, trimmed to what the window's budget still holds — another root may have installed its
/// own since this one's copies started. Returns the summary to emit, and the queued paths with the channel they go
/// back through; None when the root is no longer watched, or was refreshed after this baseline began.
///
/// Its repositories join the state with the upstreams resolved for them, unless another baseline already brought them:
/// then the refs thread keeps that one current, and it is at least as new as these.
fn install_baseline(state: &ChangesState, root: &Path, generation: u64, mut taken: Baseline, mut upstreams: HashMap<PathBuf, Upstream>) -> Option<(TreeChanges, BTreeSet<PathBuf>, Option<Sender<Heard>>)> {
    let mut changes = state.lock();
    let left = COPY_BUDGET_BYTES.saturating_sub(changes.budget_used);
    let Changes { roots, budget_used, repos, .. } = &mut *changes;
    let record = roots.get_mut(root).filter(|r| r.generation == generation)?;
    for found in &taken.repos {
        repos.entry(found.top.clone()).or_insert_with(|| Repo { common: found.common.clone(), upstream: upstreams.remove(&found.top).unwrap_or(Upstream::Unknown) });
    }
    taken.trim_to(left);
    *budget_used += taken.copy_bytes;
    record.copy_bytes = taken.copy_bytes;
    record.baseline = Some(Arc::new(taken));
    let queued = std::mem::take(&mut record.queued);
    Some((summary(record, repos, Vec::new()), queued, record.feed.clone()))
}

/// Each repository of a baseline just taken, resolved — from the state's answer when another root already knows it, so
/// an unmoved upstream's blobs are not read again.
fn upstreams_of(state: &ChangesState, taken: &Baseline, git: &Git) -> HashMap<PathBuf, Upstream> {
    taken
        .repos
        .iter()
        .map(|r| {
            let before = state.lock().repos.get(&r.top).map(|known| known.upstream.clone());
            (r.top.clone(), resolve(git, &r.top, before.as_ref()))
        })
        .collect()
}

/// PRD rule 1, in its order: the branch (none: a detached HEAD cannot push), then `@{upstream}`, then
/// `refs/remotes/origin/<branch>`; with neither, a repository with a remote waits for its first push and one without
/// cannot push. The upstream's files are read once per commit: an unmoved one keeps `before`'s. Any failure: Unknown.
fn resolve(git: &Git, top: &Path, before: Option<&Upstream>) -> Upstream {
    let branch = match git.branch(top) {
        Ok(Some(branch)) => branch,
        Ok(None) => return Upstream::CannotPush,
        Err(_) => return Upstream::Unknown,
    };
    let commit = match git.commit_of(top, "@{upstream}") {
        Ok(Some(commit)) => Some(commit),
        Ok(None) => match git.commit_of(top, &format!("refs/remotes/origin/{branch}")) {
            Ok(commit) => commit,
            Err(_) => return Upstream::Unknown,
        },
        Err(_) => return Upstream::Unknown,
    };
    let Some(commit) = commit else {
        return match git.has_remote(top) {
            Ok(true) => Upstream::Waiting,
            Ok(false) => Upstream::CannotPush,
            Err(_) => Upstream::Unknown,
        };
    };
    if let Some(Upstream::At { commit: had, blobs }) = before {
        if *had == commit {
            return Upstream::At { commit, blobs: blobs.clone() };
        }
    }
    match git.tree_blobs(top, &commit) {
        Ok(blobs) => Upstream::At { commit, blobs: Arc::new(blobs.into_iter().collect()) },
        Err(_) => Upstream::Unknown,
    }
}

/// Installs a repository's newly resolved upstream when it differs from the one held, and answers the channels of
/// the roots whose baseline holds that repository, to be told with no guard held. None: unchanged, nobody to tell.
fn note_upstream(state: &ChangesState, top: &Path, upstream: Upstream) -> Option<Vec<Sender<Heard>>> {
    let mut changes = state.lock();
    let repo = changes.repos.get_mut(top)?;
    if repo.upstream.same(&upstream) {
        return None;
    }
    repo.upstream = upstream;
    Some(changes.roots.values().filter(|r| r.baseline.as_ref().is_some_and(|b| b.repos.iter().any(|x| x.top == top))).filter_map(|r| r.feed.clone()).collect())
}

/// A repository ↻ found (or found again), with its upstream resolved just now: a new one joins the state; a known one
/// is noted as the refs thread would. Answers who to tell.
fn know_repo(state: &ChangesState, found: &baseline::RepoAt, upstream: Upstream) -> Vec<Sender<Heard>> {
    {
        let mut changes = state.lock();
        if !changes.repos.contains_key(&found.top) {
            changes.repos.insert(found.top.clone(), Repo { common: found.common.clone(), upstream });
            return Vec::new();
        }
    }
    note_upstream(state, &found.top, upstream).unwrap_or_default()
}

/// The shared git folders of a root's repositories, as its baseline has them.
fn commons_of(state: &ChangesState, root: &Path) -> Vec<PathBuf> {
    state.lock().roots.get(root).and_then(|r| r.baseline.clone()).map(|b| b.repos.iter().map(|r| r.common.clone()).collect()).unwrap_or_default()
}

/// Whether an event under a shared git folder can move an upstream: a remote-tracking ref, `packed-refs` (where `git
/// pack-refs` moves them), a HEAD (a checkout changes which branch's upstream applies) or `config` (where
/// `--set-upstream-to` writes). Everything else — objects, the index, logs, local branches — is dropped before the
/// channel, so a commit or a `git gc` does not wake the refs thread for nothing.
fn ref_path(common: &Path, path: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(common) else {
        return false;
    };
    rel.starts_with("refs/remotes")
        || [Path::new("packed-refs"), Path::new("HEAD"), Path::new("config")].contains(&rel)
        || (rel.starts_with("worktrees") && rel.components().count() == 3 && rel.file_name().is_some_and(|n| n == "HEAD"))
}

/// The watch on a shared git folder and its `tree-changes-refs` thread, started once however many roots and worktrees
/// use it. The root's own watch drops `.git`, and a root below its repository's top, or a worktree, never sees the
/// refs at all (architecture 4). A watch that cannot start is logged by its kind: marks then clear at a ↻ or a burst.
fn ensure_ref_watch(app: &AppHandle, common: &Path) {
    let state = app.state::<ChangesState>();
    if state.lock().refs.contains_key(common) {
        return;
    }
    // A debug build started with KINAS_E2E_WATCH_FAIL=1 refuses this watch too, as it refuses a root's.
    #[cfg(debug_assertions)]
    if std::env::var("KINAS_E2E_WATCH_FAIL").as_deref() == Ok("1") {
        log::warn!("tree changes: could not watch a repository's refs (generic)");
        return;
    }
    let (tx, rx) = mpsc::channel::<PathBuf>();
    let filter = common.to_path_buf();
    let watched = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            // Dropped events: any of them may have been a ref.
            if event.need_rescan() {
                let _ = tx.send(filter.clone());
            }
            for path in event.paths.into_iter().filter(|p| ref_path(&filter, p)) {
                let _ = tx.send(path);
            }
        }
    })
    .and_then(|mut watcher| watcher.watch(common, RecursiveMode::Recursive).map(|()| watcher));
    let watcher = match watched {
        Ok(watcher) => watcher,
        Err(e) => {
            log::warn!("tree changes: could not watch a repository's refs ({})", error_kind(&e));
            return;
        }
    };
    let thread_app = app.clone();
    let thread_common = common.to_path_buf();
    let spawned = std::thread::Builder::new().name("tree-changes-refs".into()).spawn(move || {
        let git = Git::find();
        debounce_paths(&rx, DEBOUNCE, BURST_CEILING, |_| on_refs(&thread_app.state::<ChangesState>(), &thread_common, git.as_ref()));
    });
    if let Err(e) = spawned {
        log::error!("tree changes: could not start the refs thread: {e}");
        return;
    }
    // Two baselines on one repository may both have started one: the second gives its own back, outside the guard.
    let spare = {
        let mut changes = state.lock();
        if changes.refs.contains_key(common) {
            Some(watcher)
        } else {
            changes.refs.insert(common.to_path_buf(), RefWatch { watcher });
            None
        }
    };
    drop(spare);
}

/// The refs thread's work after a debounced burst: every repository on this shared git folder resolved again, with no
/// guard held, and each root of one whose upstream moved told so, on its own channel.
fn on_refs(state: &ChangesState, common: &Path, git: Option<&Git>) {
    let Some(git) = git else { return };
    let tops: Vec<(PathBuf, Upstream)> = state.lock().repos.iter().filter(|(_, r)| r.common == common).map(|(top, r)| (top.clone(), r.upstream.clone())).collect();
    for (top, before) in tops {
        let upstream = resolve(git, &top, Some(&before));
        for feed in note_upstream(state, &top, upstream).unwrap_or_default() {
            let _ = feed.send(Heard::Upstream(top.clone()));
        }
    }
}

/// An Upstream message for one root (PRD rules 4 and 6): its marks in that repository checked against the upstream now.
/// Each one pushed loses its mark, and its baseline becomes the upstream's text from `now`. Returns the summary to emit
/// whenever the root has marks there — a moved upstream may change whether they wait for a push even when none is
/// cleared — or None. The baseline is cloned, rebaselined and installed whole, after checking a full reset did not
/// replace it meanwhile.
fn apply_upstream(state: &ChangesState, root: &Path, git: Option<&Git>, top: &Path, now: Millis) -> Option<TreeChanges> {
    let (baseline, marked, upstreams) = {
        let changes = state.lock();
        let record = changes.roots.get(root)?;
        let baseline = record.baseline.clone()?;
        let upstream = changes.repos.get(top)?.upstream.clone();
        let marked: BTreeMap<PathBuf, Tag> = record.marks.iter().filter(|(p, _)| baseline.repo_of(p).is_some_and(|r| r.top == top)).map(|(p, &t)| (p.clone(), t)).collect();
        (baseline, marked, HashMap::from([(top.to_path_buf(), upstream)]))
    };
    if marked.is_empty() {
        return None;
    }
    let started = Instant::now();
    let judged = marked.iter().map(|(p, t)| (p.clone(), Some((t.kind, t.mark)))).collect();
    let settled = settle(&baseline, &marked, judged, git, &upstreams, now);
    let cleared = marked.keys().filter(|p| matches!(settled.marks.get(*p), Some(None))).count();
    let summary = install_settled(state, root, &baseline, settled, false)?;
    if cleared > 0 {
        // Counts and a duration, never a path.
        log::info!("tree changes: a push cleared {cleared} marks in {} ms", started.elapsed().as_millis());
    }
    Some(summary)
}

/// Paths with what was judged of each: a mark, or None for none.
type Judged = BTreeMap<PathBuf, Option<(Kind, Mark)>>;

/// What settling judged paths decided (architecture 5): a new baseline when something was rebaselined, and every
/// path's mark as the record will keep it (None: no mark).
struct Settled {
    next: Option<Baseline>,
    marks: BTreeMap<PathBuf, Option<Tag>>,
    /// Each marked file's counts against the baseline the marks were settled on (rule 36).
    lines: BTreeMap<PathBuf, Counted>,
}

/// The one check (architecture 5), with no guard held. Every path judged marked that its repository's upstream holds
/// as it is now is rebaselined to it and unmarked (PRD rules 2, 4, 6 and 8) — so a pull's text, already on the remote,
/// never marks. Every mark left learns whether git ignores its path: carried from `before` for one marked already,
/// asked of git once per repository for the rest.
fn settle(baseline: &Baseline, before: &BTreeMap<PathBuf, Tag>, mut judged: Judged, git: Option<&Git>, upstreams: &HashMap<PathBuf, Upstream>, now: Millis) -> Settled {
    let mut next: Option<Baseline> = None;
    if let Some(git) = git {
        let mut by_top: BTreeMap<PathBuf, BTreeMap<PathBuf, (Kind, Mark)>> = BTreeMap::new();
        for (path, mark) in &judged {
            if let (Some(mark), Some(repo)) = (mark, baseline.repo_of(path)) {
                by_top.entry(repo.top.clone()).or_default().insert(path.clone(), *mark);
            }
        }
        for (top, candidates) in by_top {
            let Some(Upstream::At { commit, blobs }) = upstreams.get(&top) else { continue };
            let head = Arc::new(Head { repo: top.clone(), commit: commit.clone() });
            if let Some((settled, decided)) = settle_pushed(git, &top, &head, blobs, next.as_ref().unwrap_or(baseline), candidates, now) {
                next = Some(settled);
                judged.extend(decided);
            }
        }
    }
    let marks = tags(judged, before, next.as_ref().unwrap_or(baseline), git);
    // Counted after the marks are decided, against the baseline they were settled on: counting never decides a mark.
    let against = next.as_ref().unwrap_or(baseline);
    let lines = marks
        .iter()
        .filter_map(|(path, tag)| tag.filter(|t| t.kind == Kind::File).map(|t| (path.clone(), counts_for(against, path, t.mark, git, diff::COUNT_DEADLINE))))
        .collect();
    Settled { next, marks, lines }
}

/// A marked file's added and removed lines (rule 36), as its Diff would count them: an added file is all additions, a
/// deleted one all removals, a modified one its text now against its text at the baseline. Within `deadline`; a file
/// Kinas kept no text for, one over the reader's 4 MB, one that is not text, or one too slow to count has none, and
/// says why.
fn counts_for(baseline: &Baseline, path: &Path, mark: Mark, git: Option<&Git>, deadline: std::time::Duration) -> Counted {
    let before = match mark {
        Mark::Added => Vec::new(),
        Mark::Modified | Mark::Deleted => match baseline.entries.get(path).map(|b| &b.text) {
            Some(BaseText::Copy(bytes)) => bytes.to_vec(),
            Some(BaseText::Blob { head, .. }) => match git.map(|g| g.blob_head(&head.repo, &head.commit, path, access::MAX_TEXT_BYTES as usize)) {
                Some(Ok((bytes, false))) => bytes,
                Some(Ok((_, true))) => return Err("over 4 MB"),
                _ => return Err("git could not read its text then"),
            },
            Some(BaseText::NoCopy(NoCopy::Image)) => return Err("an image"),
            Some(BaseText::NoCopy(NoCopy::TooLarge)) => return Err("over 4 MB"),
            Some(BaseText::NoCopy(NoCopy::Budget)) => return Err("no copy kept: the folder holds more text than Kinas keeps"),
            Some(BaseText::NoCopy(_)) => return Err("no copy kept"),
            None | Some(BaseText::NotText) => return Err("not text"),
        },
    };
    let after = match mark {
        Mark::Deleted => String::new(),
        Mark::Added | Mark::Modified => match access::read_text(path) {
            Ok(text) => text.text,
            Err(access::Denied::TooLarge(_)) => return Err("over 4 MB"),
            Err(_) => return Err("not text"),
        },
    };
    match diff::count(&String::from_utf8_lossy(&before), &after, deadline) {
        Some((added, removed)) => Ok(LineCounts { added, removed }),
        None => Err("too many changes to count in time"),
    }
}

/// Each judged mark as the record keeps it. Whether git ignores the path is carried from `before` when it was marked
/// already, and asked of git — once per repository — for the new ones. Outside any repository, with no git, or when
/// git does not answer, nothing is ignored: it reads as waiting for a push, M when unsure.
fn tags(judged: Judged, before: &BTreeMap<PathBuf, Tag>, baseline: &Baseline, git: Option<&Git>) -> BTreeMap<PathBuf, Option<Tag>> {
    // Per repository: the new marks' files, and their folders — asked apart, a folder with its trailing slash.
    let mut ask: BTreeMap<PathBuf, (Vec<PathBuf>, Vec<PathBuf>)> = BTreeMap::new();
    for (path, mark) in &judged {
        if let (Some((kind, _)), false) = (mark, before.contains_key(path)) {
            if let Some(repo) = baseline.repo_of(path) {
                let (files, folders) = ask.entry(repo.top.clone()).or_default();
                if *kind == Kind::Dir { folders } else { files }.push(path.clone());
            }
        }
    }
    let mut ignored = HashSet::new();
    if let Some(git) = git {
        for (top, (files, folders)) in ask {
            ignored.extend(git.ignored(&top, &files, &folders).unwrap_or_default());
        }
    }
    judged
        .into_iter()
        .map(|(path, mark)| {
            let tag = mark.map(|(kind, mark)| Tag { kind, mark, ignored: before.get(&path).map_or_else(|| ignored.contains(&path), |t| t.ignored) });
            (path, tag)
        })
        .collect()
}

/// Installs what `settle` decided, if the root still has the baseline it started from: the marks (pruned under a
/// marked folder), and the new baseline with its copies counted against the budget. Answers the summary to emit.
/// `from_disk`: a burst, after which every folder it judged re-lists — the disk changed there, marked or not (a pulled
/// file is a new row with no mark). Otherwise only the folders of paths whose mark changed.
fn install_settled(state: &ChangesState, root: &Path, from: &Arc<Baseline>, settled: Settled, from_disk: bool) -> Option<TreeChanges> {
    let mut changes = state.lock();
    let Changes { roots, budget_used, repos, .. } = &mut *changes;
    // Judged against a baseline a refresh has since replaced: the new one will judge these paths itself.
    let record = roots.get_mut(root).filter(|r| r.baseline.as_ref().is_some_and(|b| Arc::ptr_eq(b, from)))?;
    let touched: BTreeSet<PathBuf> = settled.marks.iter().filter(|(p, tag)| from_disk || record.marks.get(*p) != tag.as_ref()).filter_map(|(p, _)| p.parent().map(Path::to_path_buf)).collect();
    // Counts belong to a mark (rule 36): set with it, recounted whenever it is settled again, gone when it goes.
    for (path, tag) in settled.marks {
        match tag {
            Some(tag) => {
                record.marks.insert(path.clone(), tag);
                match settled.lines.get(&path) {
                    Some(counted) => record.lines.insert(path, *counted),
                    None => record.lines.remove(&path),
                };
            }
            None => {
                record.marks.remove(&path);
                record.lines.remove(&path);
            }
        }
    }
    let before_pruning = record.marks.clone();
    record.marks.retain(|p, _| !compare::under_marked_folder(root, p, &before_pruning));
    let Record { marks, lines, .. } = &mut *record;
    lines.retain(|p, _| marks.contains_key(p));
    if let Some(next) = settled.next {
        *budget_used = budget_used.saturating_sub(record.copy_bytes) + next.copy_bytes;
        record.copy_bytes = next.copy_bytes;
        record.baseline = Some(Arc::new(next));
    }
    Some(summary(record, repos, touched.into_iter().collect()))
}

/// What ↻ did with a root: kept the marks that wait for a push, or — none left — reset it to start again from now.
enum Refreshed {
    Kept(TreeChanges),
    Emptied { answer: TreeChanges, generation: u64 },
}

/// ↻ on the root's thread (PRD rule 9). With nothing marked, or no baseline yet, it resets as ↻ always did. Otherwise
/// it looks for the root's repositories again (one made or cloned under it since is found now) and resolves each one's
/// upstream, in case a push went unseen; settles every mark; then clears each one no push will clear — ignored, outside
/// any repository, or in one that cannot push — making its path as it is now the starting point. When nothing is left,
/// the root resets, so what follows counts from now as before.
fn refresh_marks(state: &ChangesState, root: &Path, git: Option<&Git>, now: Millis) -> Option<Refreshed> {
    let snapshot = {
        let changes = state.lock();
        let record = changes.roots.get(root)?;
        record.baseline.clone().map(|b| (b, record.marks.clone()))
    };
    let Some((baseline, before)) = snapshot.filter(|(_, marks)| !marks.is_empty()) else {
        return reset_fully(state, root, now, before_count_of(state, root), Instant::now());
    };
    let started = Instant::now();
    let mut base = (*baseline).clone();
    if let Some(g) = git {
        base.repos = baseline::find_repos(root, &baseline::walk(root).repo_tops, g);
        for found in &base.repos {
            let known = state.lock().repos.get(&found.top).map(|r| r.upstream.clone());
            let upstream = resolve(g, &found.top, known.as_ref());
            for feed in know_repo(state, found, upstream) {
                let _ = feed.send(Heard::Upstream(found.top.clone()));
            }
        }
    }
    let (upstreams, budget_left) = {
        let changes = state.lock();
        let upstreams: HashMap<PathBuf, Upstream> = base.repos.iter().filter_map(|r| changes.repos.get(&r.top).map(|known| (r.top.clone(), known.upstream.clone()))).collect();
        (upstreams, COPY_BUDGET_BYTES.saturating_sub(changes.budget_used))
    };
    let judged = before.iter().map(|(p, t)| (p.clone(), Some((t.kind, t.mark)))).collect();
    let mut settled = settle(&base, &before, judged, git, &upstreams, now);
    let mut next = settled.next.take().unwrap_or(base);
    let never: Vec<PathBuf> = settled.marks.iter().filter(|(path, tag)| tag.is_some_and(|t| no_push_clears(path, &t, &next, &upstreams))).map(|(path, _)| path.clone()).collect();
    let mut taken = 0;
    for path in never {
        taken += keep_as_now(&mut next, &path, budget_left.saturating_sub(taken), now);
        settled.marks.insert(path, None);
    }
    let left = settled.marks.values().filter(|t| t.is_some()).count();
    if left == 0 {
        return reset_fully(state, root, now, before.len(), started);
    }
    settled.next = Some(next);
    let summary = install_settled(state, root, &baseline, settled, false)?;
    // Counts and a duration, never a path.
    log::info!("tree changes: a refresh cleared {} marks, {} left, in {} ms", before.len().saturating_sub(summary.entries.len()), summary.entries.len(), started.elapsed().as_millis());
    Some(Refreshed::Kept(summary))
}

fn before_count_of(state: &ChangesState, root: &Path) -> usize {
    state.lock().roots.get(root).map_or(0, |r| r.marks.len())
}

/// ↻ with nothing left to keep: the root starts again from now, as ↻ always did.
fn reset_fully(state: &ChangesState, root: &Path, now: Millis, cleared: usize, started: Instant) -> Option<Refreshed> {
    let (answer, generation, _) = reset(state, root, now)?;
    log::info!("tree changes: a refresh cleared {cleared} marks, 0 left, in {} ms", started.elapsed().as_millis());
    Some(Refreshed::Emptied { answer, generation })
}

/// Whether no push will ever clear this mark (PRD rule 9): git ignores it, no repository holds it, or its repository
/// cannot push. An upstream git could not read (`Unknown`) keeps the mark: M when unsure.
fn no_push_clears(path: &Path, tag: &Tag, baseline: &Baseline, upstreams: &HashMap<PathBuf, Upstream>) -> bool {
    tag.ignored || baseline.repo_of(path).is_none_or(|r| matches!(upstreams.get(&r.top), Some(Upstream::CannotPush)))
}

/// ↻'s rebaseline of a path no push will clear: the path as it is now becomes its starting point — a file's text copied
/// within what the budget has left, a folder and everything the tree lists in it, or a tombstone for what is gone.
/// Answers the bytes of the copies taken.
fn keep_as_now(next: &mut Baseline, path: &Path, budget_left: u64, now: Millis) -> u64 {
    let mut taken = 0;
    let mut keep_file = |next: &mut Baseline, file: &Path, stat: Stat| {
        let text = baseline::copy(file, stat, budget_left.saturating_sub(taken), &|_| false);
        if let BaseText::Copy(bytes) = &text {
            taken += bytes.len() as u64;
        }
        next.rebase(file, Rebase::Kept { stat, text }, now);
    };
    match Stat::of(path) {
        None => {
            next.rebase(path, Rebase::Gone, now);
        }
        Some(stat) if stat.kind == Kind::Dir => {
            next.rebase(path, Rebase::Folder { stat }, now);
            for (inside, stat) in baseline::walk(path).entries {
                if stat.kind == Kind::Dir {
                    next.rebase(&inside, Rebase::Folder { stat }, now);
                } else {
                    keep_file(next, &inside, stat);
                }
            }
        }
        Some(stat) => keep_file(next, path, stat),
    }
    taken
}

/// PRD rules 2 and 6: each candidate of one repository that its upstream holds as it is now is rebaselined to it,
/// from `now`. An added folder the upstream holds has what is inside judged path by path, and those settled in turn,
/// down to the last folder — each folder walked once, since once rebaselined it has an entry and is no longer a mark.
/// Answers the new baseline and every path whose mark it decided (None: no mark now), with no guard held; None when
/// the upstream holds none of the candidates, so nothing is cloned.
fn settle_pushed(git: &Git, top: &Path, head: &Arc<Head>, blobs: &BTreeMap<PathBuf, String>, baseline: &Baseline, mut candidates: BTreeMap<PathBuf, (Kind, Mark)>, now: Millis) -> Option<(Baseline, Judged)> {
    let first = pushed_rebases(git, top, head, blobs, &candidates);
    if first.is_empty() {
        return None;
    }
    let mut next = baseline.clone();
    let mut judged = BTreeMap::new();
    let mut rebases = first;
    loop {
        let folders: Vec<PathBuf> = rebases.iter().filter(|(_, r)| matches!(r, Rebase::Folder { .. })).map(|(p, _)| p.clone()).collect();
        for (path, rebase) in rebases {
            next.rebase(&path, rebase, now);
            judged.insert(path, None);
        }
        let mut inside = BTreeMap::new();
        for folder in folders {
            for (path, _) in baseline::walk(&folder).entries {
                // Inside an added folder nothing had a baseline: one with an entry now was settled already.
                if next.entries.contains_key(&path) {
                    continue;
                }
                let mark = judge(&next, &path, &HashMap::new(), Some(git));
                // A repository of its own inside the folder answers for its files when its own upstream moves.
                if let Some(mark) = mark.filter(|_| next.repo_of(&path).is_some_and(|r| r.top == top)) {
                    inside.insert(path.clone(), mark);
                }
                judged.insert(path, mark);
            }
        }
        candidates = inside;
        if candidates.is_empty() {
            break;
        }
        rebases = pushed_rebases(git, top, head, blobs, &candidates);
    }
    Some((next, judged))
}

/// Which candidates of one repository its upstream holds as they are now (PRD rule 2), each with what its baseline
/// becomes: a file the upstream's blob, a folder its own entry, a deletion a tombstone. One `hash-object` answers for
/// every file; a repository that does not answer clears no file.
fn pushed_rebases(git: &Git, top: &Path, head: &Arc<Head>, blobs: &BTreeMap<PathBuf, String>, candidates: &BTreeMap<PathBuf, (Kind, Mark)>) -> Vec<(PathBuf, Rebase)> {
    let mut rebases = Vec::new();
    let mut files = Vec::new();
    for path in candidates.keys() {
        match Stat::of(path) {
            None if compare::pushed(Now::Absent, None, path, blobs) => rebases.push((path.clone(), Rebase::Gone)),
            Some(stat) if stat.kind == Kind::Dir && compare::pushed(Now::Dir, None, path, blobs) => rebases.push((path.clone(), Rebase::Folder { stat })),
            Some(stat) if stat.kind == Kind::File && blobs.contains_key(path) => files.push((path.clone(), stat)),
            _ => {}
        }
    }
    if !files.is_empty() {
        let paths: Vec<PathBuf> = files.iter().map(|(p, _)| p.clone()).collect();
        if let Ok(hashes) = git.hash_objects(top, &paths) {
            rebases.extend(
                files
                    .into_iter()
                    .zip(hashes)
                    .filter(|((path, _), hash)| compare::pushed(Now::File { listable: true }, Some(hash.as_str()), path, blobs))
                    .map(|((path, stat), blob)| (path, Rebase::Pushed { head: head.clone(), blob, stat })),
            );
        }
    }
    rebases.sort_by(|a, b| a.0.cmp(&b.0));
    rebases
}

/// One burst for one root. Returns the summary to emit, or None when the root is no longer watched, its baseline is
/// not in yet (the paths wait for it), or nothing in the burst is something the tree lists.
///
/// A burst that names the root itself is a rescan: events were dropped, so nobody can say which paths changed, and
/// every path is judged — each the baseline had, each the walk finds now, and each already marked.
fn apply_burst(state: &ChangesState, root: &Path, git: Option<&Git>, paths: BTreeSet<PathBuf>, now: Millis) -> Option<TreeChanges> {
    let rescan = paths.contains(root);
    let mut paths: BTreeSet<PathBuf> = paths.into_iter().filter(|p| compare::listable_path(root, p)).collect();
    if paths.is_empty() && !rescan {
        return None;
    }
    let (baseline, before, upstreams) = {
        let mut changes = state.lock();
        let Changes { roots, repos, .. } = &mut *changes;
        let record = roots.get_mut(root)?;
        let Some(baseline) = record.baseline.clone() else {
            // The rescan waits with the paths, and goes back through the burst thread with them.
            record.queued.extend(paths);
            if rescan {
                record.queued.insert(root.to_path_buf());
            }
            return None;
        };
        let before: BTreeMap<PathBuf, Tag> = if rescan {
            record.marks.clone()
        } else {
            paths.iter().filter_map(|p| record.marks.get(p).map(|&m| (p.clone(), m))).collect()
        };
        let upstreams: HashMap<PathBuf, Upstream> = baseline.repos.iter().filter_map(|r| repos.get(&r.top).map(|known| (r.top.clone(), known.upstream.clone()))).collect();
        (baseline, before, upstreams)
    };

    // The disk, with no guard held.
    let started = Instant::now();
    if rescan {
        paths.extend(baseline.entries.keys().cloned());
        paths.extend(baseline::walk_root(root).entries.into_iter().map(|(p, _)| p));
        paths.extend(before.keys().cloned());
    }
    let judged_before = before.iter().map(|(p, t)| (p.clone(), (t.kind, t.mark))).collect();
    let judged = judge_all(&baseline, git, &paths, &judged_before);
    if rescan {
        // Counts and a duration, never a path.
        log::info!("tree changes: rescanned {} entries in {} ms", judged.len(), started.elapsed().as_millis());
    }
    let settled = settle(&baseline, &before, judged, git, &upstreams, now);
    install_settled(state, root, &baseline, settled, true)
}

/// Every path of a burst, judged against the baseline. A folder whose own mark changed — it appeared, vanished or came
/// back — has everything beneath it judged too: its mark stood for them, or stops standing for them. A folder's mark
/// needs no hash, so that is settled first; then one `hash-object` per repository answers for every clean-tracked file.
fn judge_all(baseline: &Baseline, git: Option<&Git>, paths: &BTreeSet<PathBuf>, before: &BTreeMap<PathBuf, (Kind, Mark)>) -> BTreeMap<PathBuf, Option<(Kind, Mark)>> {
    let mut all = paths.clone();
    for path in paths {
        let dir_then = baseline.entries.get(path).is_some_and(|b| b.stat.kind == Kind::Dir);
        let dir_now = Stat::of(path).is_some_and(|s| s.kind == Kind::Dir);
        if !(dir_then || dir_now) || before.get(path).copied() == judge(baseline, path, &HashMap::new(), git) {
            continue;
        }
        all.extend(baseline.beneath(path).map(|(p, _)| p.clone()));
        if dir_now {
            all.extend(baseline::walk(path).entries.into_iter().map(|(p, _)| p));
        }
    }
    let hashes = git.map(|g| blob_hashes(baseline, g, &all)).unwrap_or_default();
    all.into_iter().map(|path| {
        let mark = judge(baseline, &path, &hashes, git);
        (path, mark)
    }).collect()
}

/// `git hash-object` of each clean-tracked file present now, one call per repository. A repository that does not
/// answer leaves its files unhashed, and they read as changed: M when unsure (rule 3).
fn blob_hashes(baseline: &Baseline, git: &Git, paths: &BTreeSet<PathBuf>) -> HashMap<PathBuf, String> {
    let mut by_repo: HashMap<&Path, Vec<PathBuf>> = HashMap::new();
    for path in paths {
        if let Some(BaseEntry { text: BaseText::Blob { head, .. }, .. }) = baseline.entries.get(path) {
            if Stat::of(path).is_some_and(|s| s.kind == Kind::File) {
                by_repo.entry(head.repo.as_path()).or_default().push(path.clone());
            }
        }
    }
    let mut hashes = HashMap::new();
    for (repo, files) in by_repo {
        if let Ok(ids) = git.hash_objects(repo, &files) {
            hashes.extend(files.into_iter().zip(ids));
        }
    }
    hashes
}

/// What one path is marked now. A stat, the tree's filter for a file, and a read for a file whose copy decides.
fn judge(baseline: &Baseline, path: &Path, hashes: &HashMap<PathBuf, String>, git: Option<&Git>) -> Option<(Kind, Mark)> {
    let base = baseline.entries.get(path);
    let stat = Stat::of(path);
    let now = match stat {
        None => Now::Absent,
        Some(s) if s.kind == Kind::Dir => Now::Dir,
        Some(_) => Now::File { listable: listable_file(path) },
    };
    // A file that matched HEAD was never read, so what it was is judged now (rule 5, Gate 2): by its head if it is
    // still here, by its blob's head if it is gone. One that proves a binary was never a row.
    let base = match (base, now) {
        (Some(BaseEntry { text: BaseText::Blob { .. }, .. }), Now::File { listable: false }) => None,
        (Some(BaseEntry { text: BaseText::Blob { head, .. }, .. }), Now::Absent) if !blob_listed(git, head, path) => None,
        _ => base,
    };
    let same = match (base, stat, now) {
        (Some(base), Some(stat), Now::File { listable: true }) if base.stat.kind == Kind::File && base.listed() => same_text(base, stat, path, hashes),
        _ => false,
    };
    compare::mark_of(base, now, same)
}

/// Whether a deleted clean-tracked file was one the tree listed, by its blob's head. (An image is never a blob: it
/// has no copy of any kind.) With no git to ask, it counts as listed — a D when unsure, as an M is. Only the head is
/// read: the tree's own filter reads no more of a file on disk.
fn blob_listed(git: Option<&Git>, head: &baseline::Head, path: &Path) -> bool {
    let Some(git) = git else { return true };
    git.blob_head(&head.repo, &head.commit, path, access::SNIFF_BYTES).map_or(true, |(bytes, _)| access::sniff(&bytes) == access::Content::Text)
}

/// Rule 3's "the same text": byte-equal to the copy, or hashing to HEAD's blob. With neither, the same size and
/// modification time (Gate 2) — and never for a file that changed while its copy was being taken: Kinas cannot tell,
/// and M is safer than silence.
fn same_text(base: &BaseEntry, now: Stat, path: &Path, hashes: &HashMap<PathBuf, String>) -> bool {
    match &base.text {
        BaseText::Copy(bytes) => now.size == bytes.len() as u64 && std::fs::read(path).is_ok_and(|read| read[..] == bytes[..]),
        BaseText::Blob { blob, .. } => hashes.get(path) == Some(blob),
        BaseText::NoCopy(NoCopy::ChangedDuringCopy) => false,
        BaseText::NoCopy(_) | BaseText::NotText => now.size == base.stat.size && now.mtime_ms == base.stat.mtime_ms,
    }
}

/// Collects paths until `quiet` passes with none, then hands the set over — or sooner, once the burst has been open
/// for `ceiling`. Returns when every sender is gone.
pub fn debounce_paths(rx: &Receiver<PathBuf>, quiet: Duration, ceiling: Duration, mut fire: impl FnMut(BTreeSet<PathBuf>)) {
    while let Ok(first) = rx.recv() {
        let opened = Instant::now();
        let mut burst = BTreeSet::from([first]);
        loop {
            let left = ceiling.saturating_sub(opened.elapsed());
            if left.is_zero() {
                break;
            }
            match rx.recv_timeout(quiet.min(left)) {
                Ok(path) => {
                    burst.insert(path);
                }
                Err(_) => break,
            }
        }
        fire(burst);
    }
}

/// `debounce_paths` for a root's channel: paths are collected into a burst as there; any other message closes the open
/// burst, which is handed over first, and is then handed over on its own — so what arrived first is applied first.
pub fn debounce_heard(rx: &Receiver<Heard>, quiet: Duration, ceiling: Duration, mut fire: impl FnMut(Handed)) {
    let mut next: Option<Heard> = None;
    loop {
        let first = match next.take() {
            Some(heard) => heard,
            None => match rx.recv() {
                Ok(heard) => heard,
                Err(_) => return,
            },
        };
        let first = match first {
            Heard::Path(path) => path,
            Heard::Upstream(top) => {
                fire(Handed::Upstream(top));
                continue;
            }
            Heard::Refresh(reply) => {
                fire(Handed::Refresh(reply));
                continue;
            }
        };
        let opened = Instant::now();
        let mut burst = BTreeSet::from([first]);
        loop {
            let left = ceiling.saturating_sub(opened.elapsed());
            if left.is_zero() {
                break;
            }
            match rx.recv_timeout(quiet.min(left)) {
                Ok(Heard::Path(path)) => {
                    burst.insert(path);
                }
                Ok(other) => {
                    next = Some(other);
                    break;
                }
                Err(_) => break,
            }
        }
        fire(Handed::Burst(burst));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread::sleep;

    type Fired = Arc<Mutex<Vec<BTreeSet<PathBuf>>>>;

    fn collector() -> (Fired, impl FnMut(BTreeSet<PathBuf>) + Send + 'static) {
        let fired = Arc::new(Mutex::new(Vec::new()));
        let sink = fired.clone();
        (fired, move |set| sink.lock().unwrap().push(set))
    }

    #[test]
    fn debounce_paths_collects_a_burst_into_one_set() {
        let (tx, rx) = mpsc::channel();
        let (fired, fire) = collector();
        let thread = std::thread::spawn(move || debounce_paths(&rx, Duration::from_millis(75), Duration::from_secs(5), fire));

        for name in ["a.md", "b.md", "c.md", "a.md"] {
            tx.send(PathBuf::from(name)).unwrap();
            sleep(Duration::from_millis(20));
        }
        sleep(Duration::from_millis(250));
        assert_eq!(*fired.lock().unwrap(), vec![BTreeSet::from(["a.md", "b.md", "c.md"].map(PathBuf::from))]);

        tx.send(PathBuf::from("d.md")).unwrap();
        sleep(Duration::from_millis(250));
        assert_eq!(fired.lock().unwrap().len(), 2);
        assert_eq!(fired.lock().unwrap()[1], BTreeSet::from([PathBuf::from("d.md")]));

        drop(tx);
        thread.join().unwrap();
    }

    #[test]
    fn a_stream_that_never_goes_quiet_is_handed_over_at_the_ceiling() {
        let (tx, rx) = mpsc::channel();
        let (fired, fire) = collector();
        let thread = std::thread::spawn(move || debounce_paths(&rx, Duration::from_millis(75), Duration::from_millis(150), fire));

        // One event every 20 ms for 600 ms: never 75 ms quiet, so only the ceiling can hand a burst over.
        let stream_ends = Instant::now() + Duration::from_millis(600);
        let mut sent = BTreeSet::new();
        let mut n = 0;
        while Instant::now() < stream_ends {
            let path = PathBuf::from(format!("log-{n}.md"));
            tx.send(path.clone()).unwrap();
            sent.insert(path);
            n += 1;
            sleep(Duration::from_millis(20));
        }
        let during = fired.lock().unwrap().len();
        drop(tx);
        thread.join().unwrap();

        assert!(during >= 2, "{during} bursts handed over while the stream ran; the ceiling allows none to wait past 150 ms");
        let delivered: BTreeSet<PathBuf> = fired.lock().unwrap().iter().flatten().cloned().collect();
        assert_eq!(delivered, sent, "every path arrives in exactly one burst or another");
    }

    /// A root with these files, watched, its baseline taken and installed — everything but the watch itself.
    fn watched(files: &[(&str, &[u8])], budget: u64) -> (tempfile::TempDir, PathBuf, ChangesState) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for (name, bytes) in files {
            let path = root.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));
        install_baseline(&state, &root, 0, baseline::take(&root, None, budget, &|_| false), HashMap::new()).unwrap();
        (dir, root, state)
    }

    fn burst(state: &ChangesState, root: &Path, names: &[&str]) -> TreeChanges {
        apply_burst(state, root, None, names.iter().map(|n| root.join(n)).collect(), 2_000).expect("a summary to emit")
    }

    fn marked(summary: &TreeChanges, root: &Path) -> Vec<String> {
        summary.entries.iter().map(|e| format!("{} {}", serde_json::to_value(e.mark).unwrap().as_str().unwrap(), Path::new(&e.path).strip_prefix(root).unwrap().display())).collect()
    }

    #[test]
    fn hidden_names_and_skipped_folders_never_mark() {
        let (_dir, root, state) = watched(&[("README.md", b"# Read me\n"), (".git/index", b"DIRC"), ("docs/photo.bin", b"\x00\x01")], 1024);
        std::fs::write(root.join(".git/index"), "DIRC2").unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("node_modules/x.md"), "# x").unwrap();
        std::fs::write(root.join(".hidden.md"), "# hidden").unwrap();
        std::fs::write(root.join("docs/photo.bin"), b"\x00\x01\x02").unwrap();
        std::fs::write(root.join("docs/new.bin"), b"\x00\x09").unwrap();

        let answer = apply_burst(&state, &root, None, [".git/index", "node_modules/x.md", ".hidden.md", "docs/photo.bin", "docs/new.bin"].iter().map(|n| root.join(n)).collect(), 2_000);
        let (total, entries) = answer.map(|s| (s.total, s.entries)).unwrap_or_default();
        assert_eq!((total, entries), (0, vec![]));
    }

    #[test]
    fn a_save_is_m_a_new_file_is_a_and_the_whole_summary_says_so() {
        let (_dir, root, state) = watched(&[("docs/overview.md", b"# Overview\n")], 1024);
        std::fs::write(root.join("docs/overview.md"), "# Overview\n\nA new line.\n").unwrap();
        std::fs::write(root.join("docs/new-note.md"), "# New\n").unwrap();

        let answer = burst(&state, &root, &["docs/overview.md", "docs/new-note.md"]);
        assert_eq!(marked(&answer, &root), ["A docs/new-note.md", "M docs/overview.md"]);
        assert_eq!((answer.root.as_str(), answer.since_ms, answer.watching, answer.ready, answer.total), (root.to_str().unwrap(), 1_000, true, true, 2));
        assert_eq!(answer.folders, [FolderRollup { path: root.join("docs").display().to_string(), count: 2, strongest: Mark::Modified, since_ms: 1_000 }]);
        assert_eq!(answer.touched, [root.join("docs").display().to_string()]);

        // A root no longer watched answers nothing, so nothing is emitted for it.
        assert_eq!(apply_burst(&ChangesState::default(), &root, None, BTreeSet::from([root.join("docs/overview.md")]), 2_000), None);
    }

    #[test]
    fn an_edited_then_restored_file_has_no_mark() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 1024);
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        assert_eq!(marked(&burst(&state, &root, &["a.md"]), &root), ["M a.md"]);
        std::fs::write(root.join("a.md"), "# A\n").unwrap();
        let answer = burst(&state, &root, &["a.md"]);
        assert_eq!((answer.total, marked(&answer, &root)), (0, vec![]));
    }

    #[test]
    fn made_and_removed_in_between_is_no_row() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 1024);
        std::fs::write(root.join("brief.md"), "# Brief\n").unwrap();
        assert_eq!(marked(&burst(&state, &root, &["brief.md"]), &root), ["A brief.md"]);
        std::fs::remove_file(root.join("brief.md")).unwrap();
        assert_eq!(burst(&state, &root, &["brief.md"]).entries, vec![]);
    }

    #[test]
    fn a_rename_is_a_deletion_and_an_addition() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 1024);
        std::fs::rename(root.join("a.md"), root.join("b.md")).unwrap();
        assert_eq!(marked(&burst(&state, &root, &["a.md", "b.md"]), &root), ["D a.md", "A b.md"]);
    }

    #[test]
    fn a_touch_marks_a_file_without_a_copy() {
        // A budget of nothing: no copy, so size and modification time decide.
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 0);
        let file = std::fs::File::options().write(true).open(root.join("a.md")).unwrap();
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(5)).unwrap();
        assert_eq!(marked(&burst(&state, &root, &["a.md"]), &root), ["M a.md"]);
    }

    /// Each marked path's counts as the summary says them: "A docs/x.md +2", "D a.md -3", "M b.md +1 -1", "M c.md (why)".
    fn counted(summary: &TreeChanges, root: &Path) -> Vec<String> {
        summary
            .entries
            .iter()
            .map(|e| {
                let name = Path::new(&e.path).strip_prefix(root).unwrap().display().to_string();
                let letter = serde_json::to_value(e.mark).unwrap().as_str().unwrap().to_string();
                match (e.lines, e.lines_why) {
                    (Some(c), None) => format!("{letter} {name} +{} -{}", c.added, c.removed),
                    (None, Some(why)) => format!("{letter} {name} ({why})"),
                    (None, None) => format!("{letter} {name}"),
                    (Some(_), Some(_)) => panic!("counts and a reason both"),
                }
            })
            .collect()
    }

    #[test]
    fn counts_follow_marks() {
        let (_dir, root, state) = watched(&[("a.md", b"one\ntwo\nthree\n"), ("b.md", b"keep\nold\n")], 1024);
        std::fs::remove_file(root.join("a.md")).unwrap();
        std::fs::write(root.join("b.md"), "keep\nnew\nmore\n").unwrap();
        std::fs::write(root.join("c.md"), "x\ny\n").unwrap();
        // A: lines now; D: lines then; M: the Diff's own count.
        assert_eq!(counted(&burst(&state, &root, &["a.md", "b.md", "c.md"]), &root), ["D a.md +0 -3", "M b.md +2 -1", "A c.md +2 -0"]);
        // Saved again, the count follows the text.
        std::fs::write(root.join("b.md"), "keep\nnew\n").unwrap();
        assert!(counted(&burst(&state, &root, &["b.md"]), &root).contains(&"M b.md +1 -1".to_string()));
        // The mark cleared: its counts go with it.
        std::fs::write(root.join("b.md"), "keep\nold\n").unwrap();
        let answer = burst(&state, &root, &["b.md"]);
        assert!(!counted(&answer, &root).iter().any(|e| e.contains("b.md")));
        assert!(!state.lock().roots[&root].lines.contains_key(&root.join("b.md")));
    }

    #[test]
    fn counts_past_deadline_leave_the_mark() {
        let (_dir, root, _state) = watched(&[("a.md", b"one\n")], 1024);
        let baseline = baseline::take(&root, None, 1024, &|_| false);
        std::fs::write(root.join("a.md"), "one\ntwo\n").unwrap();
        // A zero deadline: no counts, said so — and the mark is the judge's, which counting never touches.
        assert_eq!(counts_for(&baseline, &root.join("a.md"), Mark::Modified, None, Duration::ZERO), Err("too many changes to count in time"));
        assert_eq!(counts_for(&baseline, &root.join("a.md"), Mark::Modified, None, diff::COUNT_DEADLINE), Ok(LineCounts { added: 1, removed: 0 }));
    }

    #[test]
    fn no_copy_no_counts() {
        let big = vec![b'x'; access::MAX_TEXT_BYTES as usize + 10];
        // An image, a file over 4 MB, and one past the copy budget: each keeps its mark and says why it has no counts.
        let (_dir, root, state) = watched(&[("photo.png", b"\x89PNG\r\n"), ("big.md", &big), ("a.md", b"# A\n")], 0);
        std::fs::write(root.join("photo.png"), b"\x89PNG\r\n2").unwrap();
        std::fs::write(root.join("big.md"), [&big[..], b"y"].concat()).unwrap();
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        let answer = burst(&state, &root, &["photo.png", "big.md", "a.md"]);
        assert_eq!(
            counted(&answer, &root),
            ["M a.md (no copy kept: the folder holds more text than Kinas keeps)", "M big.md (over 4 MB)", "M photo.png (an image)"]
        );
        // A folder's roll-up is never counted: only file entries carry counts.
        assert!(answer.entries.iter().filter(|e| e.kind == Kind::Dir).all(|e| e.lines.is_none() && e.lines_why.is_none()));
    }

    #[test]
    fn a_new_folder_counts_once() {
        let (_dir, root, state) = watched(&[("README.md", b"# R\n")], 1024);
        let names: Vec<String> = (0..10).map(|i| format!("research/note-{i}.md")).collect();
        for name in &names {
            std::fs::create_dir_all(root.join("research")).unwrap();
            std::fs::write(root.join(name), "# note\n").unwrap();
        }
        let mut all: Vec<&str> = names.iter().map(String::as_str).collect();
        all.push("research");
        let answer = burst(&state, &root, &all);
        assert_eq!((answer.total, marked(&answer, &root)), (1, vec!["A research".to_string()]));
        assert_eq!(answer.folders, vec![]);
    }

    #[test]
    fn a_deleted_folder_subsumes_its_marks_and_comes_back_with_them() {
        let (_dir, root, state) = watched(&[("docs/overview.md", b"# Overview\n"), ("docs/old.md", b"# Old\n")], 1024);
        std::fs::write(root.join("docs/overview.md"), "# Overview, edited\n").unwrap();
        assert_eq!(marked(&burst(&state, &root, &["docs/overview.md"]), &root), ["M docs/overview.md"]);

        // Moved away whole: FSEvents names the folder, and the folder's D stands for everything in it.
        let away = tempfile::tempdir().unwrap();
        std::fs::rename(root.join("docs"), away.path().join("docs")).unwrap();
        let answer = burst(&state, &root, &["docs"]);
        assert_eq!((answer.total, marked(&answer, &root)), (1, vec!["D docs".to_string()]));

        // And back, with one file fewer: its own M returns, and the file it lost is D.
        std::fs::remove_file(away.path().join("docs/old.md")).unwrap();
        std::fs::rename(away.path().join("docs"), root.join("docs")).unwrap();
        let answer = burst(&state, &root, &["docs"]);
        assert_eq!(marked(&answer, &root), ["D docs/old.md", "M docs/overview.md"]);
        assert_eq!(answer.folders, [FolderRollup { path: root.join("docs").display().to_string(), count: 2, strongest: Mark::Deleted, since_ms: 1_000 }]);
        assert!(answer.touched.contains(&root.join("docs").display().to_string()), "the folder re-lists: {:?}", answer.touched);
    }

    #[test]
    fn bursts_before_the_baseline_wait_for_it_and_their_files_get_no_copy() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("busy.md"), "# before\n").unwrap();
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));

        assert_eq!(apply_burst(&state, &root, None, BTreeSet::from([root.join("busy.md")]), 2_000), None);
        let taken = baseline::take(&root, None, 1024, &|p| state.lock().roots.get(&root).is_some_and(|r| r.queued.contains(p)));
        assert_eq!(taken.entries[&root.join("busy.md")].text, BaseText::NoCopy(NoCopy::ChangedDuringCopy));
        let (ready, queued, _) = install_baseline(&state, &root, 0, taken, HashMap::new()).unwrap();
        assert!(ready.ready);
        assert_eq!(queued, BTreeSet::from([root.join("busy.md")]));
        // Applied now, the file that changed around its copy is M: Kinas cannot tell, so it says modified.
        assert_eq!(marked(&apply_burst(&state, &root, None, queued, 2_000).unwrap(), &root), ["M busy.md"]);
    }

    #[test]
    fn the_watch_passes_on_listable_paths_and_the_root_for_a_rescan() {
        let root = Path::new("/p/kinas");
        let event = notify::Event::new(notify::EventKind::Any).add_path(root.join("a.md")).add_path(root.join("node_modules/x.md")).add_path(root.to_path_buf());
        assert_eq!(heard(root, event), [root.join("a.md")], "the root is never passed on for an event of its own");
        // FSEvents dropped events: notify's rescan flag, on an event that names nothing.
        let dropped = notify::Event::new(notify::EventKind::Other).set_flag(notify::event::Flag::Rescan);
        assert_eq!(heard(root, dropped), [root.to_path_buf()]);
    }

    #[test]
    fn a_rescan_judges_every_path_without_being_told_which() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n"), ("docs/b.md", b"# B\n"), ("docs/c.md", b"# C\n")], 1024);
        // Marked A by a burst that named it, then removed while events were being dropped: its A has to go as well.
        std::fs::write(root.join("brief.md"), "# Brief\n").unwrap();
        assert_eq!(marked(&burst(&state, &root, &["brief.md"]), &root), ["A brief.md"]);
        std::fs::remove_file(root.join("brief.md")).unwrap();
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        std::fs::remove_file(root.join("docs/b.md")).unwrap();
        std::fs::write(root.join("docs/new.md"), "# New\n").unwrap();

        let answer = apply_burst(&state, &root, None, BTreeSet::from([root.clone()]), 2_000).expect("a summary to emit");
        assert_eq!(marked(&answer, &root), ["M a.md", "D docs/b.md", "A docs/new.md"]);
        assert!(answer.touched.contains(&root.join("docs").display().to_string()), "the folder re-lists: {:?}", answer.touched);
        // Nothing changed since: a second rescan says the same.
        assert_eq!(apply_burst(&state, &root, None, BTreeSet::from([root.clone()]), 2_000).unwrap().entries, answer.entries);
    }

    #[test]
    fn a_rescan_before_the_baseline_waits_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a.md"), "# A\n").unwrap();
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));

        assert_eq!(apply_burst(&state, &root, None, BTreeSet::from([root.clone()]), 2_000), None);
        let (_, queued, _) = install_baseline(&state, &root, 0, baseline::take(&root, None, 1024, &|_| false), HashMap::new()).unwrap();
        assert_eq!(queued, BTreeSet::from([root.clone()]), "the rescan goes back through the burst thread with the paths");
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        assert_eq!(marked(&apply_burst(&state, &root, None, queued, 2_000).unwrap(), &root), ["M a.md"]);
    }

    #[test]
    fn a_symlink_made_after_the_baseline_makes_no_mark_even_on_a_rescan() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 1024);
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.md"), "# Outside\n").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), root.join("link.md")).unwrap();
        assert_eq!(burst(&state, &root, &["link", "link.md"]).entries, vec![]);
        // The rescan walks the whole root, and not through a link either (rule 6).
        assert_eq!(apply_burst(&state, &root, None, BTreeSet::from([root.clone()]), 2_000).unwrap().entries, vec![]);
    }

    #[test]
    fn the_window_budget_is_shared_and_a_late_baseline_gives_back_what_no_longer_fits() {
        let (_dir, _root, state) = watched(&[("a.md", &[b'a'; 100])], 1024);
        assert_eq!(state.lock().budget_used, 100);
        let other = tempfile::tempdir().unwrap();
        let other_root = other.path().canonicalize().unwrap();
        std::fs::write(other_root.join("b.md"), [b'b'; 100]).unwrap();
        state.lock().roots.insert(other_root.clone(), Record::new(other_root.clone(), 2_000, 0));
        let taken = baseline::take(&other_root, None, 1024, &|_| false);
        // As if the budget had been 150 when the second baseline was installed.
        state.lock().budget_used = COPY_BUDGET_BYTES - 50;
        install_baseline(&state, &other_root, 0, taken, HashMap::new()).unwrap();
        let changes = state.lock();
        let record = &changes.roots[&other_root];
        assert_eq!(record.copy_bytes, 0);
        assert_eq!(record.baseline.as_ref().unwrap().entries[&other_root.join("b.md")].text, BaseText::NoCopy(NoCopy::Budget));
        assert_eq!(changes.budget_used, COPY_BUDGET_BYTES - 50);
    }

    #[test]
    fn watch_twice_keeps_the_first_baseline() {
        let state = ChangesState::default();
        let root = Path::new("/p/kinas");
        let (first, made) = register(&state, root, 1_000);
        assert!(made.is_some(), "the first showing makes the record");
        let (second, again) = register(&state, root, 5_000);
        assert_eq!((again, second.since_ms), (None, 1_000), "a second tree on the root shares the first one's time");
        assert_eq!(first, second);
        // Another root is its own record, with its own time.
        assert_eq!(register(&state, Path::new("/p/kinas/tasks"), 6_000).0.since_ms, 6_000);
    }

    #[test]
    fn a_refresh_clears_one_root_and_gives_its_copies_back() {
        let (_dir, root, state) = watched(&[("a.md", &[b'a'; 100])], 1024);
        let (_other_dir, other, _) = watched(&[("b.md", b"# b\n")], 1024);
        state.lock().roots.insert(other.clone(), Record::new(other.clone(), 2_000, 7));
        std::fs::write(root.join("a.md"), "# edited\n").unwrap();
        std::fs::remove_file(root.join("a.md")).unwrap();
        std::fs::write(root.join("new.md"), "# new\n").unwrap();
        assert_eq!(burst(&state, &root, &["a.md", "new.md"]).total, 2);
        assert_eq!(state.lock().budget_used, 100);

        // The watch is up: the refresh resets the record without starting it again.
        let (feed, _rx) = mpsc::channel();
        state.lock().roots.get_mut(&root).unwrap().feed = Some(feed);
        let (answer, generation, retry) = reset(&state, &root, 9_000).expect("a watched root");
        assert_eq!((answer.since_ms, answer.ready, answer.total, answer.entries.len(), retry), (9_000, false, 0, 0, false));
        assert_eq!(state.lock().budget_used, 0);
        assert_eq!(state.lock().roots[&other].since_ms, 2_000, "the other root is untouched");
        // A burst now waits for the new baseline, which does not know a.md: new.md is part of the new "before".
        assert_eq!(apply_burst(&state, &root, None, BTreeSet::from([root.join("new.md")]), 2_000), None);
        let retaken = baseline::take(&root, None, 1024, &|p| state.lock().roots.get(&root).is_some_and(|r| r.queued.contains(p)));
        let (ready, queued, _) = install_baseline(&state, &root, generation, retaken, HashMap::new()).unwrap();
        assert_eq!((ready.ready, ready.total), (true, 0));
        let after = apply_burst(&state, &root, None, queued, 2_000).unwrap();
        assert_eq!(marked(&after, &root), ["M new.md"], "written around its copy, so modified: Kinas cannot tell");

        assert_eq!(reset(&state, Path::new("/p/never-shown"), 9_000), None);
    }

    #[test]
    fn a_refresh_during_a_baseline_discards_the_old_thread() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a.md"), [b'a'; 100]).unwrap();
        let state = ChangesState::default();
        let (_, first) = register(&state, &root, 1_000);
        // The first baseline is still being taken when the refresh comes.
        let slow = baseline::take(&root, None, 1024, &|_| false);
        let (_, second, _) = reset(&state, &root, 2_000).unwrap();
        assert!(install_baseline(&state, &root, first.unwrap(), slow, HashMap::new()).is_none(), "the old thread installs nothing");
        {
            let changes = state.lock();
            assert_eq!((changes.budget_used, changes.roots[&root].baseline.is_none()), (0, true));
        }
        let fresh = baseline::take(&root, None, 1024, &|_| false);
        assert!(install_baseline(&state, &root, second, fresh, HashMap::new()).unwrap().0.ready);
        assert_eq!(state.lock().budget_used, 100);
    }

    /// ↻ pressed between a tree's first showing and its watch coming up: the record is in (`register`) and `follow` is
    /// still starting the watcher, so the root has no channel to hand the refresh to. The refresh resets the record,
    /// and the watcher `follow` then installs is refused by the generation check — so unless the refresh starts the
    /// watch again, the root reads "watching" and hears nothing until a reload.
    #[test]
    fn a_refresh_before_the_watch_is_up_starts_it() {
        let state = ChangesState::default();
        let root = Path::new("/p/kinas");
        assert!(register(&state, root, 1_000).1.is_some());
        let (_, _, retry) = reset(&state, root, 2_000).expect("a watched root");
        assert!(retry, "no watch is up yet: the refresh starts it");
        // The watch up: a refresh goes through its thread, and a reset for an emptied tree starts nothing.
        let (tx, _rx) = mpsc::channel();
        state.lock().roots.get_mut(root).unwrap().feed = Some(tx);
        assert!(!reset(&state, root, 3_000).unwrap().2);
        // The watch failed: it is tried again, as before.
        let mut changes = state.lock();
        let record = changes.roots.get_mut(root).unwrap();
        record.feed = None;
        record.watching = false;
        drop(changes);
        assert!(reset(&state, root, 4_000).unwrap().2);
    }

    #[test]
    fn a_refresh_makes_the_text_as_it_is_the_starting_point() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n")], 1024);
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        let old = state.lock().roots[&root].baseline.clone().unwrap();
        let (_, generation, _) = reset(&state, &root, 2_000).unwrap();
        install_baseline(&state, &root, generation, baseline::take(&root, None, 1024, &|_| false), HashMap::new()).unwrap();
        // As if this burst had judged against the old baseline while the refresh ran.
        let judged = judge_all(&old, None, &BTreeSet::from([root.join("a.md")]), &BTreeMap::new());
        assert_eq!(judged[&root.join("a.md")], Some((Kind::File, Mark::Modified)));
        assert_eq!(burst(&state, &root, &["a.md"]).total, 0, "against the new baseline the edit is the starting point");
    }

    #[test]
    fn page_load_drops_every_record() {
        let (_dir, root, state) = watched(&[("a.md", &[b'a'; 100])], 1024);
        register(&state, Path::new("/p/other"), 2_000);
        let before = state.lock().last_generation;
        assert!(before > 0);
        state.lock().repos.insert(PathBuf::from("/p/repo"), Repo { common: PathBuf::from("/p/repo/.git"), upstream: Upstream::Waiting });
        state.lock().crew.insert("kinas-test/shop".into(), crew::CrewProject::new());
        let (dropped, refs, crews, _home) = drop_all(&state);
        assert_eq!(dropped.len(), 2);
        assert!(dropped.contains_key(&root));
        assert!(refs.is_empty());
        assert_eq!(crews.len(), 1, "the crew projects go too");
        let changes = state.lock();
        assert_eq!((changes.roots.len(), changes.budget_used, changes.last_generation), (0, 0, before), "generations keep counting across a reload");
        assert!(changes.repos.is_empty() && changes.refs.is_empty() && changes.crew.is_empty(), "the repositories, their refs watches and the crew go with the records");
    }

    /// A root registered, with no baseline yet.
    pub(crate) fn watched_root(root: &Path) -> ChangesState {
        let state = ChangesState::default();
        state.lock().roots.insert(root.to_path_buf(), Record::new(root.to_path_buf(), 1_000, 0));
        state
    }

    /// As `watched`, but the root is a git repository with these files committed, and git answers for them.
    fn watched_repo(files: &[(&str, &[u8])]) -> (tempfile::TempDir, PathBuf, ChangesState, Git) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        git::tests::repo_with(&root, files);
        let g = Git::find().expect("git is installed");
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));
        install_with_git(&state, &root, &g);
        (dir, root, state, g)
    }

    /// A baseline taken with git and installed with its repositories' upstreams, as the baseline thread does.
    pub(crate) fn install_with_git(state: &ChangesState, root: &Path, g: &Git) {
        let taken = baseline::take(root, Some(g), 1024, &|_| false);
        let upstreams = upstreams_of(state, &taken, g);
        install_baseline(state, root, 0, taken, upstreams).unwrap();
    }

    fn git_burst(state: &ChangesState, root: &Path, g: &Git, names: &[&str]) -> TreeChanges {
        apply_burst(state, root, Some(g), names.iter().map(|n| root.join(n)).collect(), 2_000).expect("a summary to emit")
    }

    #[test]
    fn saving_a_clean_tracked_file_unchanged_makes_no_mark() {
        let (_dir, root, state, g) = watched_repo(&[("README.md", b"# Read me\n")]);
        assert!(matches!(state.lock().roots[&root].baseline.as_ref().unwrap().entries[&root.join("README.md")].text, BaseText::Blob { .. }));
        // The same bytes, a new modification time: git says it is the blob it was.
        std::fs::write(root.join("README.md"), "# Read me\n").unwrap();
        assert_eq!(git_burst(&state, &root, &g, &["README.md"]).entries, vec![]);
        std::fs::write(root.join("README.md"), "# Read me\n\nA line.\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md"]), &root), ["M README.md"]);
        std::fs::write(root.join("README.md"), "# Read me\n").unwrap();
        assert_eq!(git_burst(&state, &root, &g, &["README.md"]).entries, vec![]);
    }

    #[test]
    fn a_clean_tracked_binary_is_judged_when_it_changes_and_never_marks() {
        let (_dir, root, state, g) = watched_repo(&[("tool.bin", b"\x00\x01\x02"), ("notes.md", b"# Notes\n"), ("logo.png", b"\x89PNG\r\n")]);
        std::fs::write(root.join("tool.bin"), b"\x00\x01\x02\x03").unwrap();
        assert_eq!(git_burst(&state, &root, &g, &["tool.bin"]).entries, vec![]);
        std::fs::remove_file(root.join("tool.bin")).unwrap();
        assert_eq!(git_burst(&state, &root, &g, &["tool.bin"]).entries, vec![]);
        // Its text neighbour and an image, deleted, are rows the tree had: each is a D.
        std::fs::remove_file(root.join("notes.md")).unwrap();
        std::fs::remove_file(root.join("logo.png")).unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["notes.md", "logo.png"]), &root), ["D logo.png", "D notes.md"]);
    }

    /// A deleted clean-tracked file is judged by its blob's head (rule 5): text, a D; a binary, no row. The whole blob was
    /// read for those 4 KiB — a committed video's gigabytes, held in memory — and a blob whose stream outlasted git's
    /// 10 s (a big one, a slow share) failed, so it counted as listed: a D on a binary the tree never had. Here git
    /// streams a binary head and then keeps going, as such a blob does.
    #[test]
    fn a_deleted_blob_is_judged_by_its_head_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("git");
        std::fs::write(&fake, "#!/bin/sh\nhead -c 8192 /dev/zero\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let g = Git::at(fake);
        let head = Head { repo: dir.path().to_path_buf(), commit: "c0ffee".into() };
        let started = Instant::now();
        assert!(!blob_listed(Some(&g), &head, &dir.path().join("demo-9c2e.mov")), "a binary head: never a row");
        assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
    }

    /// The reader shows no text over its 4 MB ceiling (R10), and a deleted file's baseline is no exception (rules 22 and
    /// 23): an untracked one over it had no copy and said so, but a clean-tracked one was read back from git whole and
    /// drawn — a 30 MB export's every line as a row, and all of its text, through IPC to a webview that froze on it.
    /// Read no further than the ceiling, and refused with rule 23's words.
    #[test]
    fn a_deleted_tracked_file_over_the_reader_s_ceiling_is_refused_not_drawn() {
        // Diffing 4 MB takes what the machine gives it: a long deadline, so load cannot fail what this test is about.
        const LONG: std::time::Duration = std::time::Duration::from_secs(60);
        // Long lines, so the one at the ceiling is a few thousand rows to diff, not half a million.
        let line = format!("{}\n", "row,9c2e,".repeat(113));
        let big: Vec<u8> = line.bytes().cycle().take(access::MAX_TEXT_BYTES as usize + 1).collect();
        let (_dir, root, state, g) = watched_repo(&[("data/export.csv", &big), ("notes.md", b"# Notes\n")]);
        std::fs::remove_file(root.join("data/export.csv")).unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["data/export.csv"]), &root), ["D data/export.csv"]);
        let refused = view_within(&state, &root.join("data/export.csv"), Some(&g), LONG).unwrap_err();
        assert_eq!(refused.code, "no_baseline");
        assert_eq!(refused.message.rsplit(" — ").next(), Some("it is larger than 4 MB"));
        // One at the ceiling still draws.
        let (_dir, root, state, g) = watched_repo(&[("data/export.csv", &big[..access::MAX_TEXT_BYTES as usize])]);
        std::fs::remove_file(root.join("data/export.csv")).unwrap();
        git_burst(&state, &root, &g, &["data/export.csv"]);
        assert!(view_within(&state, &root.join("data/export.csv"), Some(&g), LONG).is_ok());
    }

    #[test]
    fn a_nested_repository_answers_for_its_own_files_in_a_burst() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        git::tests::repo_with(&root, &[(".gitignore", b"inner/\n"), ("outer.md", b"# Outer\n")]);
        let inner = root.join("inner");
        std::fs::create_dir(&inner).unwrap();
        git::tests::repo_with(&inner, &[("inside.md", b"# Inside\n")]);
        let g = Git::find().expect("git is installed");
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));
        install_with_git(&state, &root, &g);

        // Saved unchanged, the inner repository's own blob says it is what it was; changed, it is M.
        std::fs::write(inner.join("inside.md"), "# Inside\n").unwrap();
        assert_eq!(git_burst(&state, &root, &g, &["inner/inside.md"]).entries, vec![]);
        std::fs::write(inner.join("inside.md"), "# Inside, edited\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["inner/inside.md"]), &root), ["M inner/inside.md"]);
    }

    const EVERYWHERE: &dyn Fn(&Path) -> bool = &|_| true;

    fn view(state: &ChangesState, path: &Path, git: Option<&Git>) -> Result<diff::DiffView, ReaderError> {
        view_within(state, path, git, diff::DIFF_DEADLINE)
    }

    /// `view` with the diff's deadline named: a test that diffs megabytes gives itself a long one, so a busy machine
    /// cannot turn its 500 ms into a failure (the app's own deadline is not what such a test is about).
    fn view_within(state: &ChangesState, path: &Path, git: Option<&Git>, deadline: std::time::Duration) -> Result<diff::DiffView, ReaderError> {
        diff_view(state, path, EVERYWHERE, git, Path::new("/nowhere"), Path::new("/nowhere"), deadline)
    }

    fn rows(view: &diff::DiffView) -> Vec<String> {
        view.rows.iter().map(|r| format!("{:?} {}", r.kind, r.text)).collect()
    }

    #[test]
    fn diff_refuses_a_path_in_no_record() {
        let (_dir, root, state) = watched(&[("a.md", b"# A\n"), ("b.md", b"# B\n")], 1024);
        std::fs::write(root.join("a.md"), "# A, edited\n").unwrap();
        burst(&state, &root, &["a.md"]);
        // Unmarked, outside every root, or under a root the reader may no longer read: no door.
        for path in [root.join("b.md"), PathBuf::from("/etc/hosts"), root.clone()] {
            assert_eq!(view(&state, &path, None).unwrap_err().code, "not_watched", "{}", path.display());
        }
        let refused = diff_view(&state, &root.join("a.md"), &|_| false, None, Path::new("/"), Path::new("/"), diff::DIFF_DEADLINE).unwrap_err();
        assert_eq!(refused.code, "not_watched");
        assert!(view(&state, &root.join("a.md"), None).is_ok());
    }

    #[test]
    fn a_modified_file_diffs_against_its_copy() {
        let (_dir, root, state) = watched(&[("notes.md", b"# Notes\n\nOne.\n")], 1024);
        std::fs::write(root.join("notes.md"), "# Notes\n\nOne.\nTwo.\n").unwrap();
        burst(&state, &root, &["notes.md"]);
        let v = view(&state, &root.join("notes.md"), None).unwrap();
        assert_eq!((v.mark, v.added, v.removed, v.since_ms, v.ext.as_str(), v.baseline_text.is_none()), (Mark::Modified, 1, 0, 1_000, "md", true));
        assert_eq!(rows(&v), ["Context # Notes", "Context ", "Context One.", "Add Two."]);
    }

    #[test]
    fn a_file_inside_an_added_folder_is_all_additions() {
        let (_dir, root, state) = watched(&[("README.md", b"# R\n")], 1024);
        std::fs::create_dir(root.join("research")).unwrap();
        std::fs::write(root.join("research/idea.md"), "# Idea\n\nNew.\n").unwrap();
        burst(&state, &root, &["research", "research/idea.md"]);
        let v = view(&state, &root.join("research/idea.md"), None).unwrap();
        assert_eq!((v.mark, v.added, v.removed), (Mark::Added, 3, 0));
    }

    /// ADR 0009: the record is the diff's only door, and "inside a folder marked added" is judged lexically. A path that
    /// reaches that door through `..`, or a symlink planted inside the added folder, would read a file outside the
    /// root — so neither is a door, and no byte of either is read.
    #[test]
    fn a_path_that_leaves_the_root_through_an_added_folder_is_no_door() {
        let (_dir, root, state) = watched(&[("README.md", b"# R\n")], 1024);
        let outside = tempfile::tempdir().unwrap();
        let outside = outside.path().canonicalize().unwrap();
        std::fs::write(outside.join("secret-9c2e.md"), "# Secret\n").unwrap();
        std::fs::create_dir(root.join("research")).unwrap();
        std::fs::write(root.join("research/idea.md"), "# Idea\n").unwrap();
        std::os::unix::fs::symlink(outside.join("secret-9c2e.md"), root.join("research/link.md")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("research/elsewhere")).unwrap();
        burst(&state, &root, &["research", "research/idea.md", "research/link.md", "research/elsewhere"]);
        assert!(view(&state, &root.join("research/idea.md"), None).is_ok(), "the added folder's own file is a door");

        // Both temp folders share a parent, so `research/../../<outside>/secret-9c2e.md` is the secret's real path.
        let dotted = root.join("research").join("..").join("..").join(outside.file_name().unwrap()).join("secret-9c2e.md");
        assert_eq!(std::fs::read_to_string(&dotted).unwrap(), "# Secret\n", "the dotted path does reach the secret");
        let through_link = root.join("research/elsewhere/secret-9c2e.md");
        assert_eq!(std::fs::read_to_string(&through_link).unwrap(), "# Secret\n", "the linked folder does reach the secret");
        for path in [dotted, root.join("research/link.md"), through_link, root.join("research/./idea.md")] {
            let refused = view(&state, &path, None).expect_err(&format!("{} was a door", path.display()));
            assert_eq!(refused.code, "not_watched", "{}", path.display());
            assert!(deleted_baseline_of(&state, &path).is_err(), "{}", path.display());
        }
    }

    /// `deleted_baseline` without Tauri: the same door as the diff's, for Download.
    fn deleted_baseline_of(state: &ChangesState, path: &Path) -> Result<(Millis, Mark, Vec<u8>), ReaderError> {
        old_text(state, path, EVERYWHERE, None)
    }

    #[test]
    fn a_deleted_file_is_all_removals_and_carries_its_old_text() {
        let (_dir, root, state) = watched(&[("old.md", b"# Old\n\nGone.\n")], 1024);
        std::fs::remove_file(root.join("old.md")).unwrap();
        burst(&state, &root, &["old.md"]);
        let v = view(&state, &root.join("old.md"), None).unwrap();
        assert_eq!((v.mark, v.added, v.removed), (Mark::Deleted, 0, 3));
        assert_eq!(v.baseline_text.as_deref(), Some("# Old\n\nGone.\n"));
    }

    #[test]
    fn a_deleted_file_s_old_text_is_the_record_s_and_only_for_a_deletion() {
        let (_dir, root, state) = watched(&[("old.md", b"# Old\n\nGone.\n"), ("kept.md", b"# Kept\n")], 1024);
        std::fs::remove_file(root.join("old.md")).unwrap();
        std::fs::write(root.join("kept.md"), "# Kept, edited\n").unwrap();
        burst(&state, &root, &["old.md", "kept.md"]);
        assert_eq!(old_text(&state, &root.join("old.md"), EVERYWHERE, None).unwrap(), (1_000, Mark::Deleted, b"# Old\n\nGone.\n".to_vec()));
        assert_eq!(old_text(&state, &root.join("kept.md"), EVERYWHERE, None).unwrap().1, Mark::Modified);
        assert_eq!(old_text(&state, &root.join("old.md"), &|_| false, None).unwrap_err().code, "not_watched");
    }

    #[test]
    fn no_copy_gives_the_reason_never_a_diff() {
        let (_dir, root, state) = watched(&[("big.md", b"# Too much for the budget\n")], 0);
        std::fs::write(root.join("big.md"), "# Changed\n").unwrap();
        assert_eq!(marked(&burst(&state, &root, &["big.md"]), &root), ["M big.md"]);
        let refused = view(&state, &root.join("big.md"), None).unwrap_err();
        assert_eq!(refused.code, "no_baseline");
        assert!(refused.message.starts_with("Kinas kept no copy of this file from "), "{}", refused.message);
        assert!(refused.message.ends_with(", so there is nothing to compare — the folder holds more text than Kinas keeps"), "{}", refused.message);
        assert_eq!(no_copy(0, NoCopy::TooLarge, Mark::Modified).message.rsplit(" — ").next(), Some("it is larger than 4 MB"));
        assert_eq!(no_copy(0, NoCopy::ChangedDuringCopy, Mark::Modified).message.rsplit(" — ").next(), Some("it changed while Kinas was taking its copies"));
        assert_eq!(no_copy(0, NoCopy::Image, Mark::Deleted).message, "This image was deleted; Kinas keeps no copy of images");
    }

    #[test]
    fn a_clean_tracked_file_diffs_against_its_blob() {
        let (_dir, root, state, g) = watched_repo(&[("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me\n\nA line.\n").unwrap();
        git_burst(&state, &root, &g, &["README.md"]);
        let v = view(&state, &root.join("README.md"), Some(&g)).unwrap();
        assert_eq!(rows(&v), ["Context # Read me", "Add ", "Add A line."]);
        // With no git to read the blob back, it says so rather than guessing.
        assert_eq!(view(&state, &root.join("README.md"), None).unwrap_err().code, "no_baseline");
    }

    #[test]
    fn a_save_under_a_watched_root_reaches_a_burst_and_a_write_in_git_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        let (feed, rx) = mpsc::channel();
        let (sets, seen_rx) = mpsc::channel();
        let watcher = start(&root, feed, rx, move |handed| {
            if let Handed::Burst(set) = handed {
                let _ = sets.send(set);
            }
        })
        .expect("FSEvents watches a temp folder");

        // FSEvents can take a moment to begin delivering; the ceiling is generous, the assertion exact.
        sleep(Duration::from_millis(200));
        std::fs::write(root.join(".git/index"), "DIRC").unwrap();
        std::fs::write(root.join("docs/note.md"), "# Note\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut seen = BTreeSet::new();
        while Instant::now() < deadline && !seen.contains(&root.join("docs/note.md")) {
            if let Ok(set) = seen_rx.recv_timeout(Duration::from_millis(100)) {
                seen.extend(set);
            }
        }
        drop(watcher);
        assert!(seen.contains(&root.join("docs/note.md")), "the save arrived: {seen:?}");
        assert!(seen.iter().all(|p| !p.starts_with(root.join(".git"))), "nothing under .git arrived: {seen:?}");
    }

    // Tree changes clear on push (tasks/tree-changes-push/prd.md).

    #[test]
    fn a_control_message_closes_the_open_burst_first() {
        let (tx, rx) = mpsc::channel();
        let fired = Arc::new(Mutex::new(Vec::new()));
        let sink = fired.clone();
        let thread = std::thread::spawn(move || debounce_heard(&rx, Duration::from_millis(75), Duration::from_secs(5), move |handed| sink.lock().unwrap().push(handed)));
        tx.send(Heard::Path(PathBuf::from("a.md"))).unwrap();
        tx.send(Heard::Path(PathBuf::from("b.md"))).unwrap();
        tx.send(Heard::Upstream(PathBuf::from("/p/repo"))).unwrap();
        tx.send(Heard::Path(PathBuf::from("c.md"))).unwrap();
        let (reply, _answer) = mpsc::channel();
        tx.send(Heard::Refresh(reply)).unwrap();
        sleep(Duration::from_millis(250));
        drop(tx);
        thread.join().unwrap();
        let (reply, _) = mpsc::channel();
        let handed: Vec<String> = fired.lock().unwrap().iter().map(|h| format!("{h:?}")).collect();
        assert_eq!(
            handed,
            [format!("{:?}", Handed::Burst(BTreeSet::from(["a.md", "b.md"].map(PathBuf::from)))), format!("{:?}", Handed::Upstream(PathBuf::from("/p/repo"))), format!("{:?}", Handed::Burst(BTreeSet::from([PathBuf::from("c.md")]))), format!("{:?}", Handed::Refresh(reply))],
            "what arrived first is applied first"
        );
    }

    fn kind_of(upstream: &Upstream) -> String {
        match upstream {
            Upstream::At { commit, .. } => format!("at {commit}"),
            other => format!("{other:?}"),
        }
    }

    #[test]
    fn resolve_follows_rule_one() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let repo = base.join("repo");
        std::fs::create_dir(&repo).unwrap();
        git::tests::repo_with(&repo, &[("README.md", b"# Read me\n")]);
        let g = Git::find().expect("git is installed");
        assert_eq!(kind_of(&resolve(&g, &repo, None)), "CannotPush", "no remote at all");

        let remote = base.join("remote.git");
        std::fs::create_dir(&remote).unwrap();
        git::tests::git(&remote, &["init", "-q", "--bare"]);
        git::tests::git(&repo, &["remote", "add", "origin", &remote.to_string_lossy()]);
        assert_eq!(kind_of(&resolve(&g, &repo, None)), "Waiting", "a remote, and the branch not pushed yet");

        git::tests::git(&repo, &["push", "-q", "origin", "main"]);
        let one = git::tests::git(&repo, &["rev-parse", "HEAD"]);
        assert_eq!(kind_of(&resolve(&g, &repo, None)), format!("at {one}"), "pushed without -u: origin/<branch>");

        std::fs::write(repo.join("README.md"), "# Read me, pushed\n").unwrap();
        git::tests::git(&repo, &["commit", "-qam", "two"]);
        git::tests::git(&repo, &["push", "-q", "-u", "origin", "main"]);
        let Upstream::At { commit, blobs } = resolve(&g, &repo, None) else { panic!("an upstream") };
        assert_eq!(commit, git::tests::git(&repo, &["rev-parse", "HEAD"]));
        assert_eq!(blobs[&repo.join("README.md")], git::tests::git(&repo, &["rev-parse", "HEAD:README.md"]));

        git::tests::git(&repo, &["checkout", "-q", "--detach"]);
        assert_eq!(kind_of(&resolve(&g, &repo, None)), "CannotPush", "a detached HEAD");
    }

    #[test]
    fn resolve_reads_the_blobs_once_per_commit() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().canonicalize().unwrap().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git::tests::pushed_repo_with(&repo, &[("README.md", b"# Read me\n")]);
        let g = Git::find().expect("git is installed");
        let first = resolve(&g, &repo, None);
        let again = resolve(&g, &repo, Some(&first));
        let (Upstream::At { blobs: a, .. }, Upstream::At { blobs: b, .. }) = (&first, &again) else { panic!("upstreams") };
        assert!(Arc::ptr_eq(a, b), "an unmoved upstream's files are not read again");
        assert!(first.same(&again));

        std::fs::write(repo.join("README.md"), "# Read me, pushed\n").unwrap();
        git::tests::git(&repo, &["commit", "-qam", "two"]);
        git::tests::git(&repo, &["push", "-q"]);
        let moved = resolve(&g, &repo, Some(&first));
        let Upstream::At { blobs: c, .. } = &moved else { panic!("an upstream") };
        assert!(!Arc::ptr_eq(a, c));
        assert!(!first.same(&moved));
    }

    #[test]
    fn ref_path_keeps_refs_and_drops_objects() {
        let common = Path::new("/p/repo/.git");
        for kept in ["refs/remotes/origin/main", "refs/remotes/origin/main.lock", "packed-refs", "HEAD", "config", "worktrees/wt/HEAD"] {
            assert!(ref_path(common, &common.join(kept)), "{kept} can move an upstream");
        }
        for dropped in ["objects/ab/cdef01", "index", "refs/heads/main", "logs/HEAD", "logs/refs/remotes/origin/main", "worktrees/wt/index", "FETCH_HEAD", "ORIG_HEAD"] {
            assert!(!ref_path(common, &common.join(dropped)), "{dropped} cannot");
        }
        assert!(!ref_path(common, Path::new("/p/repo/README.md")), "outside the git folder");
    }

    /// A repository pushed to a bare remote with `-u`, watched, its baseline installed with its upstream. The
    /// repository is a folder inside the temp dir, so the remote beside it goes with the temp dir.
    fn watched_pushed(files: &[(&str, &[u8])]) -> (tempfile::TempDir, PathBuf, ChangesState, Git) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("repo");
        std::fs::create_dir(&root).unwrap();
        git::tests::pushed_repo_with(&root, files);
        let g = Git::find().expect("git is installed");
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));
        install_with_git(&state, &root, &g);
        (dir, root, state, g)
    }

    /// What the refs thread and the root's thread do after a push, without a watch: each of the root's repositories
    /// resolved again and noted, then its Upstream message applied. The last summary that changed anything.
    fn push_seen(state: &ChangesState, root: &Path, g: &Git, now: Millis) -> Option<TreeChanges> {
        let tops: Vec<PathBuf> = state.lock().roots[root].baseline.as_ref().unwrap().repos.iter().map(|r| r.top.clone()).collect();
        let mut last = None;
        for top in tops {
            let before = state.lock().repos[&top].upstream.clone();
            // As the refs thread: only an upstream that moved is news.
            if note_upstream(state, &top, resolve(g, &top, Some(&before))).is_some() {
                last = apply_upstream(state, root, Some(g), &top, now).or(last);
            }
        }
        last
    }

    #[test]
    fn a_commit_keeps_every_mark() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md"]), &root), ["M README.md"]);
        git::tests::git(&root, &["commit", "-qam", "edited"]);
        assert_eq!(push_seen(&state, &root, &g, 5_000), None, "a commit moves no remote-tracking ref, and clears nothing");
        assert_eq!(state.lock().roots[&root].marks.len(), 1);
    }

    #[test]
    fn a_push_clears_and_rebaselines_to_the_pushed_blob() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/a.md", b"# A\n")]);
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        std::fs::write(root.join("docs/a.md"), "# A, edited\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md", "docs/a.md"]), &root), ["M README.md", "M docs/a.md"]);
        git::tests::git(&root, &["commit", "-q", "-m", "the readme", "README.md"]);
        git::tests::git(&root, &["push", "-q"]);

        let after = push_seen(&state, &root, &g, 5_000).expect("the push cleared a mark");
        assert_eq!(marked(&after, &root), ["M docs/a.md"], "only what was pushed goes");
        assert_eq!(after.touched, [root.display().to_string()]);
        let pushed = git::tests::git(&root, &["rev-parse", "HEAD"]);
        let entry = state.lock().roots[&root].baseline.as_ref().unwrap().entries[&root.join("README.md")].clone();
        let BaseText::Blob { head, blob } = entry.text else { panic!("the pushed blob is its baseline") };
        assert_eq!((head.repo.clone(), head.commit.clone(), blob), (root.clone(), pushed, git::tests::git(&root, &["rev-parse", "HEAD:README.md"])));

        // Saved again unchanged it is still what was pushed; edited, it is M again.
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md"]), &root), ["M docs/a.md"]);
        std::fs::write(root.join("README.md"), "# Read me, edited twice\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md"]), &root), ["M README.md", "M docs/a.md"]);
    }

    #[test]
    fn a_push_to_another_branch_clears_nothing() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        git_burst(&state, &root, &g, &["README.md"]);
        git::tests::git(&root, &["commit", "-qam", "edited"]);
        git::tests::git(&root, &["push", "-q", "origin", "HEAD:side"]);
        assert_eq!(push_seen(&state, &root, &g, 5_000), None, "main's upstream did not move");
        assert_eq!(state.lock().roots[&root].marks.len(), 1);
    }

    #[test]
    fn a_moved_upstream_tells_every_root_of_its_repository_once() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/a.md", b"# A\n")]);
        let docs = root.join("docs");
        state.lock().roots.insert(docs.clone(), Record::new(docs.clone(), 1_000, 0));
        install_with_git(&state, &docs, &g);
        let (tx_root, rx_root) = mpsc::channel();
        let (tx_docs, rx_docs) = mpsc::channel();
        state.lock().roots.get_mut(&root).unwrap().feed = Some(tx_root);
        state.lock().roots.get_mut(&docs).unwrap().feed = Some(tx_docs);
        let common = root.join(".git");
        assert_eq!(state.lock().repos[&root].common, common);

        on_refs(&state, &common, Some(&g));
        assert!(rx_root.try_recv().is_err() && rx_docs.try_recv().is_err(), "nothing moved, nobody is told");
        std::fs::write(root.join("docs/a.md"), "# A, pushed\n").unwrap();
        git::tests::git(&root, &["commit", "-qam", "pushed"]);
        git::tests::git(&root, &["push", "-q"]);
        on_refs(&state, &common, Some(&g));
        for rx in [&rx_root, &rx_docs] {
            assert!(matches!(rx.try_recv(), Ok(Heard::Upstream(top)) if top == root), "a root below the top hears of it too");
            assert!(rx.try_recv().is_err(), "once");
        }
    }

    #[test]
    fn an_edit_after_the_push_diffs_from_the_pushed_text() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me\n\nPushed.\n").unwrap();
        git_burst(&state, &root, &g, &["README.md"]);
        git::tests::git(&root, &["commit", "-qam", "pushed"]);
        git::tests::git(&root, &["push", "-q"]);
        assert_eq!(push_seen(&state, &root, &g, 5_000).map(|s| s.total), Some(0));

        std::fs::write(root.join("README.md"), "# Read me\n\nPushed.\nNot yet.\n").unwrap();
        let again = git_burst(&state, &root, &g, &["README.md"]);
        assert_eq!(marked(&again, &root), ["M README.md"]);
        assert_eq!((again.entries[0].since_ms, again.since_ms), (5_000, 5_000), "it counts from the push, and so does the caption");
        let v = view(&state, &root.join("README.md"), Some(&g)).unwrap();
        assert_eq!((v.added, v.removed, v.since_ms), (1, 0, 5_000));
        assert_eq!(rows(&v), ["Context # Read me", "Context ", "Context Pushed.", "Add Not yet."], "only what is not pushed yet");
    }

    #[test]
    fn a_pushed_deletion_leaves_and_a_new_file_there_is_added_since_the_push() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/old.md", b"# Old\n"), ("gone/x.md", b"# X\n")]);
        std::fs::remove_file(root.join("docs/old.md")).unwrap();
        std::fs::remove_dir_all(root.join("gone")).unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["docs/old.md", "gone", "gone/x.md"]), &root), ["D docs/old.md", "D gone"]);
        git::tests::git(&root, &["commit", "-qam", "deleted"]);
        git::tests::git(&root, &["push", "-q"]);

        let after = push_seen(&state, &root, &g, 5_000).expect("the push cleared the deletions");
        assert_eq!((after.total, after.folders.len()), (0, 0), "the deleted rows leave the tree");
        {
            let changes = state.lock();
            let baseline = changes.roots[&root].baseline.as_ref().unwrap();
            assert!(["docs/old.md", "gone", "gone/x.md"].iter().all(|p| !baseline.entries.contains_key(&root.join(p))));
        }
        std::fs::write(root.join("docs/old.md"), "# Back\n").unwrap();
        let back = git_burst(&state, &root, &g, &["docs/old.md"]);
        assert_eq!(marked(&back, &root), ["A docs/old.md"]);
        assert_eq!(back.entries[0].since_ms, 5_000, "added since the push, not since the tree was first shown");
    }

    #[test]
    fn a_pushed_added_folder_judges_its_contents_one_by_one() {
        let (_dir, root, state, g) = watched_pushed(&[(".gitignore", b"*.tmp\n"), ("README.md", b"# Read me\n")]);
        std::fs::create_dir_all(root.join("research/deep")).unwrap();
        std::fs::create_dir_all(root.join("research/draft")).unwrap();
        for (name, text) in [("research/a.md", "# A\n"), ("research/b.md", "# B\n"), ("research/deep/c.md", "# C\n"), ("research/draft/d.md", "# D\n"), ("research/scratch.tmp", "scratch\n")] {
            std::fs::write(root.join(name), text).unwrap();
        }
        assert_eq!(marked(&git_burst(&state, &root, &g, &["research"]), &root), ["A research"]);
        // a.md and deep/ go up; b.md and draft/ do not.
        git::tests::git(&root, &["add", "research/a.md", "research/deep/c.md"]);
        git::tests::git(&root, &["commit", "-q", "-m", "half of research"]);
        git::tests::git(&root, &["push", "-q"]);

        let after = push_seen(&state, &root, &g, 5_000).expect("the push settled the folder");
        assert_eq!(marked(&after, &root), ["A research/b.md", "A research/draft", "A research/scratch.tmp"], "the rest is marked on its own rows");
        assert_eq!(after.entries.iter().map(|e| e.since_ms).collect::<Vec<_>>(), [5_000, 5_000, 5_000], "counting from the push that settled their folder");
        assert_eq!(after.entries.iter().map(|e| e.waits).collect::<Vec<_>>(), [true, true, false], "what git ignores waits for no push");
        assert_eq!(after.folders, [FolderRollup { path: root.join("research").display().to_string(), count: 3, strongest: Mark::Added, since_ms: 5_000 }]);
        assert!(after.touched.contains(&root.join("research").display().to_string()));
        // What the push holds is quiet: saved unchanged, still no mark.
        std::fs::write(root.join("research/deep/c.md"), "# C\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["research/deep/c.md"]), &root), ["A research/b.md", "A research/draft", "A research/scratch.tmp"]);
    }

    /// A clone of `root`'s remote beside it, with `name` changed to `text`, committed and pushed from there — someone
    /// else's push. Answers the new commit.
    fn pushed_elsewhere(root: &Path, name: &str, text: &str) -> String {
        let remote = root.with_file_name("repo-remote.git");
        let other = root.with_file_name("other");
        if !other.exists() {
            git::tests::git(root.parent().unwrap(), &["clone", "-q", &remote.to_string_lossy(), "other"]);
        }
        std::fs::write(other.join(name), text).unwrap();
        git::tests::git(&other, &["commit", "-qam", "from elsewhere"]);
        git::tests::git(&other, &["push", "-q"]);
        git::tests::git(&other, &["rev-parse", "HEAD"])
    }

    #[test]
    fn a_pull_of_pushed_text_makes_no_mark() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/plan.md", b"# Plan\n")]);
        let theirs = pushed_elsewhere(&root, "docs/plan.md", "# Plan, from elsewhere\n");
        // A pull: the fetch moves the ref first, with nothing marked yet; then the merge rewrites the file.
        git::tests::git(&root, &["fetch", "-q"]);
        assert_eq!(push_seen(&state, &root, &g, 5_000), None, "nothing was marked to clear");
        git::tests::git(&root, &["merge", "-q", "--ff-only", "@{upstream}"]);
        let after = git_burst(&state, &root, &g, &["docs/plan.md"]);
        assert_eq!(after.entries, vec![], "its text is already on the remote");
        assert!(after.touched.contains(&root.join("docs").display().to_string()), "its folder still re-lists");
        let entry = state.lock().roots[&root].baseline.as_ref().unwrap().entries[&root.join("docs/plan.md")].clone();
        assert!(matches!(entry.text, BaseText::Blob { ref head, .. } if head.commit == theirs), "the pulled text is its starting point");
    }

    #[test]
    fn a_pull_seen_before_its_upstream_is_settled_by_the_upstream_behind_it() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/plan.md", b"# Plan\n")]);
        pushed_elsewhere(&root, "docs/plan.md", "# Plan, from elsewhere\n");
        git::tests::git(&root, &["pull", "-q", "--ff-only"]);
        // The burst is judged before the refs thread has installed the moved upstream: M, for an instant.
        assert_eq!(marked(&git_burst(&state, &root, &g, &["docs/plan.md"]), &root), ["M docs/plan.md"]);
        let after = push_seen(&state, &root, &g, 5_000).expect("the Upstream message behind the burst");
        assert_eq!(after.entries, vec![]);
    }

    fn waits_of(summary: &TreeChanges, root: &Path) -> Vec<(String, bool)> {
        summary.entries.iter().map(|e| (Path::new(&e.path).strip_prefix(root).unwrap().display().to_string(), e.waits)).collect()
    }

    #[test]
    fn waits_is_false_for_ignored_outside_a_repository_and_cannot_push() {
        let (_dir, root, state, g) = watched_pushed(&[(".gitignore", b"notes/\n"), ("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        std::fs::create_dir(root.join("notes")).unwrap();
        std::fs::write(root.join("notes/n.md"), "# N\n").unwrap();
        let summary = git_burst(&state, &root, &g, &["README.md", "notes", "notes/n.md"]);
        assert_eq!(waits_of(&summary, &root), [("README.md".into(), true), ("notes".into(), false)]);

        let (_plain_dir, plain, plain_state) = watched(&[("a.md", b"# A\n")], 1024);
        std::fs::write(plain.join("a.md"), "# A, edited\n").unwrap();
        assert_eq!(waits_of(&burst(&plain_state, &plain, &["a.md"]), &plain), [("a.md".into(), false)], "no repository: nothing to push");

        let (_repo_dir, repo, repo_state, g2) = watched_repo(&[("a.md", b"# A\n")]);
        std::fs::write(repo.join("a.md"), "# A, edited\n").unwrap();
        assert_eq!(waits_of(&git_burst(&repo_state, &repo, &g2, &["a.md"]), &repo), [("a.md".into(), false)], "no remote: it cannot push");
    }

    fn kept(refreshed: Option<Refreshed>) -> TreeChanges {
        match refreshed {
            Some(Refreshed::Kept(summary)) => summary,
            Some(Refreshed::Emptied { .. }) => panic!("emptied, not kept"),
            None => panic!("not watched"),
        }
    }

    #[test]
    fn refresh_clears_ignored_and_no_remote_and_keeps_waiting() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap().join("repo");
        std::fs::create_dir(&root).unwrap();
        git::tests::pushed_repo_with(&root, &[(".gitignore", b"notes/\ninner/\n"), ("README.md", b"# Read me\n"), ("pushed.md", b"# Pushed\n"), ("notes/n.md", b"# Notes\n")]);
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::fs::write(root.join("notes/n.md"), "# Notes\n").unwrap();
        std::fs::create_dir(root.join("inner")).unwrap();
        git::tests::repo_with(&root.join("inner"), &[("inside.md", b"# Inside\n")]);
        let g = Git::find().expect("git is installed");
        let state = ChangesState::default();
        state.lock().roots.insert(root.clone(), Record::new(root.clone(), 1_000, 0));
        install_with_git(&state, &root, &g);

        std::fs::write(root.join("README.md"), "# Read me, not pushed\n").unwrap();
        std::fs::write(root.join("notes/n.md"), "# Notes, ignored\n").unwrap();
        std::fs::write(root.join("inner/inside.md"), "# Inside, with no remote\n").unwrap();
        std::fs::write(root.join("pushed.md"), "# Pushed, and the push not seen\n").unwrap();
        git_burst(&state, &root, &g, &["README.md", "notes/n.md", "inner/inside.md", "pushed.md"]);
        git::tests::git(&root, &["commit", "-q", "-m", "pushed", "pushed.md"]);
        git::tests::git(&root, &["push", "-q"]);

        let after = kept(refresh_marks(&state, &root, Some(&g), 9_000));
        assert_eq!(marked(&after, &root), ["M README.md"], "only what waits for a push stays");
        assert_eq!((after.entries[0].since_ms, after.entries[0].waits), (1_000, true), "a kept mark keeps its moment");
        // What was cleared counts from the ↻: the ignored file's text now is its starting point.
        std::fs::write(root.join("notes/n.md"), "# Notes, ignored, edited again\n").unwrap();
        let again = git_burst(&state, &root, &g, &["notes/n.md"]);
        assert_eq!(marked(&again, &root), ["M README.md", "M notes/n.md"]);
        let notes = view(&state, &root.join("notes/n.md"), Some(&g)).unwrap();
        assert_eq!((notes.since_ms, rows(&notes)), (9_000, vec!["Remove # Notes, ignored".to_string(), "Add # Notes, ignored, edited again".to_string()]));
    }

    #[test]
    fn refresh_with_nothing_left_resets_as_today() {
        let (_dir, root, state) = watched(&[("a.md", &[b'a'; 100])], 1024);
        std::fs::write(root.join("a.md"), "# edited\n").unwrap();
        burst(&state, &root, &["a.md"]);
        let Some(Refreshed::Emptied { answer, generation }) = refresh_marks(&state, &root, None, 9_000) else { panic!("a root with no git keeps nothing") };
        assert_eq!((answer.since_ms, answer.ready, answer.total), (9_000, false, 0));
        assert_eq!(state.lock().budget_used, 0, "its copies given back");
        assert_eq!(state.lock().roots[&root].generation, generation);
        assert!(refresh_marks(&state, Path::new("/p/never-shown"), None, 9_000).is_none());
    }

    #[test]
    fn refresh_finds_a_repository_made_after_the_baseline() {
        let (dir, root, state, g) = watched_pushed(&[(".gitignore", b"sub/\n"), ("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me, not pushed\n").unwrap();
        let sub = root.join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("s.md"), "# S\n").unwrap();
        assert_eq!(marked(&git_burst(&state, &root, &g, &["README.md", "sub", "sub/s.md"]), &root), ["M README.md", "A sub"]);
        // Made a repository and pushed, after the baseline: its remote outside the root.
        let remote = dir.path().canonicalize().unwrap().join("sub-remote.git");
        std::fs::create_dir(&remote).unwrap();
        git::tests::git(&remote, &["init", "-q", "--bare"]);
        git::tests::repo_with(&sub, &[]);
        git::tests::git(&sub, &["remote", "add", "origin", &remote.to_string_lossy()]);
        git::tests::git(&sub, &["push", "-q", "-u", "origin", "main"]);

        let after = kept(refresh_marks(&state, &root, Some(&g), 9_000));
        assert_eq!(marked(&after, &root), ["M README.md"], "sub is its own repository now, and pushed");
        assert!(state.lock().repos.contains_key(&sub));
        assert!(state.lock().roots[&root].baseline.as_ref().unwrap().repos.iter().any(|r| r.top == sub));
    }

    #[test]
    fn refresh_and_bursts_leave_the_crew_view_alone() {
        // Crew marks, rule 8: the crew's marks are not "since" anything. A burst, ↻ keeping or emptying, and a reset
        // change the captain's marks alone; the crew's view stands until the crew's own checkouts move.
        let (_dir, captain, home, _clone, worktree) = crew::tests::crew_fixture(&[("README.md", b"# Shop\n"), ("docs/plan.md", b"# Plan\n")]);
        std::fs::write(worktree.join("README.md"), "# Shop, by the crew\n").unwrap();
        std::fs::write(worktree.join("notes.md"), "# Notes\n").unwrap();
        let g = Git::find().expect("git is installed");
        let (state, _repo, _clone) = crew::tests::crew_watched(&captain, &home, &g);
        let crew_of = || state.lock().roots[&captain].crew.clone();
        let before = crew_of();
        assert_eq!(before.total, 2, "the crew's M, and the file it added");

        std::fs::write(captain.join("README.md"), "# Shop, by the captain\n").unwrap();
        let burst = git_burst(&state, &captain, &g, &["README.md"]);
        assert_eq!((marked(&burst, &captain), burst.crew_total), (vec!["M README.md".to_string()], 2));
        assert_eq!(crew_of(), before, "a burst");

        let after = kept(refresh_marks(&state, &captain, Some(&g), 9_000));
        assert_eq!((marked(&after, &captain), after.crew_total), (vec!["M README.md".to_string()], 2));
        assert_eq!(crew_of(), before, "↻ keeping the captain's unpushed M");

        std::fs::write(captain.join("README.md"), "# Shop\n").unwrap();
        assert_eq!(git_burst(&state, &captain, &g, &["README.md"]).entries, vec![]);
        let Some(Refreshed::Emptied { answer, .. }) = refresh_marks(&state, &captain, Some(&g), 10_000) else { panic!("nothing of the captain's left to keep") };
        assert_eq!((answer.total, answer.crew_total), (0, 2));
        assert_eq!(crew_of(), before, "↻ starting the captain's tree again");

        let (answer, _, _) = reset(&state, &captain, 11_000).expect("a watched root");
        assert_eq!(answer.crew_total, 2);
        assert_eq!(crew_of(), before, "a reset");
    }

    #[test]
    fn a_root_below_its_top_and_a_worktree_both_see_the_push() {
        let (dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n"), ("docs/a.md", b"# A\n")]);
        let docs = root.join("docs");
        state.lock().roots.insert(docs.clone(), Record::new(docs.clone(), 1_000, 0));
        install_with_git(&state, &docs, &g);
        let wt = dir.path().canonicalize().unwrap().join("wt");
        git::tests::git(&root, &["worktree", "add", "-q", &wt.to_string_lossy(), "-b", "side"]);
        git::tests::git(&wt, &["push", "-q", "-u", "origin", "side"]);
        state.lock().roots.insert(wt.clone(), Record::new(wt.clone(), 1_000, 0));
        install_with_git(&state, &wt, &g);
        let common = root.join(".git");
        {
            // One guard for both reads: two in one statement would wait on each other.
            let changes = state.lock();
            assert_eq!((&changes.repos[&root].common, &changes.repos[&wt].common), (&common, &common), "a worktree's refs are its main repository's");
        }

        let feeds: Vec<(PathBuf, Receiver<Heard>)> = [&root, &docs, &wt]
            .into_iter()
            .map(|r| {
                let (tx, rx) = mpsc::channel();
                state.lock().roots.get_mut(r).unwrap().feed = Some(tx);
                (r.clone(), rx)
            })
            .collect();
        std::fs::write(root.join("docs/a.md"), "# A, on main\n").unwrap();
        git_burst(&state, &root, &g, &["docs/a.md"]);
        git_burst(&state, &docs, &g, &["a.md"]);
        std::fs::write(wt.join("README.md"), "# Read me, on side\n").unwrap();
        git_burst(&state, &wt, &g, &["README.md"]);
        git::tests::git(&root, &["commit", "-qam", "main"]);
        git::tests::git(&root, &["push", "-q"]);
        git::tests::git(&wt, &["commit", "-qam", "side"]);
        git::tests::git(&wt, &["push", "-q"]);

        // What the refs thread does for the one shared git folder, then each root's own thread.
        on_refs(&state, &common, Some(&g));
        for (r, rx) in &feeds {
            while let Ok(Heard::Upstream(top)) = rx.try_recv() {
                apply_upstream(&state, r, Some(&g), &top, 5_000);
            }
            assert_eq!(state.lock().roots[r].marks.len(), 0, "{} saw its push", r.display());
        }
    }

    #[test]
    fn git_failing_keeps_every_mark_and_refresh_keeps_them() {
        let (_dir, root, state, g) = watched_pushed(&[("README.md", b"# Read me\n")]);
        std::fs::write(root.join("README.md"), "# Read me, edited\n").unwrap();
        git_burst(&state, &root, &g, &["README.md"]);
        git::tests::git(&root, &["commit", "-qam", "edited"]);
        git::tests::git(&root, &["push", "-q"]);
        // The refs thread could not read the upstream: it cannot say, so nothing is pushed and nothing "cannot push".
        state.lock().repos.get_mut(&root).unwrap().upstream = Upstream::Unknown;
        let after = apply_upstream(&state, &root, Some(&g), &root, 5_000).expect("its marks are said again");
        assert_eq!(waits_of(&after, &root), [("README.md".into(), true)], "M when unsure, and read as waiting");
        // A ↻ with no git to ask keeps it too.
        let refreshed = kept(refresh_marks(&state, &root, None, 9_000));
        assert_eq!(waits_of(&refreshed, &root), [("README.md".into(), true)]);
    }

    /// The §15 stop rule's measurement, not a check: how many times a `git gc` wakes the refs thread. Run by hand on a
    /// scratch clone: `KINAS_GC_REPO=<a repository> cargo test --lib gc_wakes -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn gc_wakes_the_refs_thread_this_many_times() {
        let source = std::env::var("KINAS_GC_REPO").expect("KINAS_GC_REPO names a repository to clone");
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        git::tests::git(&base, &["clone", "-q", &source, "scratch"]);
        let common = base.join("scratch/.git");
        let (tx, rx) = mpsc::channel::<PathBuf>();
        let filter = common.clone();
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                for path in event.paths.into_iter().filter(|p| ref_path(&filter, p)) {
                    let _ = tx.send(path);
                }
            }
        })
        .unwrap();
        watcher.watch(&common, RecursiveMode::Recursive).unwrap();
        let wakes = Arc::new(Mutex::new(0u32));
        let counter = wakes.clone();
        let thread = std::thread::spawn(move || debounce_paths(&rx, DEBOUNCE, BURST_CEILING, |_| *counter.lock().unwrap() += 1));
        sleep(Duration::from_millis(300));
        let started = Instant::now();
        git::tests::git(&base.join("scratch"), &["gc", "-q"]);
        sleep(Duration::from_secs(2));
        drop(watcher);
        thread.join().unwrap();
        println!("git gc took {} ms and woke the refs thread {} times", started.elapsed().as_millis() - 2_000, wakes.lock().unwrap());
    }
}
