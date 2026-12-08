import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAppAction, type AppAction } from "./actions.ts";
import {
  addClientFolder,
  addToCrew,
  answerCrew,
  BEFORE_COPY,
  NOT_SENT,
  crewErrorCode,
  answerEngine,
  crewDenyEngine,
  crewEscalateEngine,
  crewRetryEngine,
  crewErrorOf,
  decideCrew,
  focusCrewPane,
  getUiPrefs,
  herdrFocusWorkspace,
  launchFirstMate,
  listProjects,
  onAppNavigate,
  onOpenPalette,
  onReaderShow,
  type AllowlistChange,
  type PinView,
  type ProjectRow,
  readerAllowClick,
  readerErrorOf,
  readerOpenInTerminal,
  readerPin,
  readerPins,
  readerUnpin,
  recentPush,
  type ReaderSide,
  setFolderHidden,
  setReaderSide as saveReaderSide,
  setReaderWidth as saveReaderWidth,
  setShortcuts as saveShortcuts,
  setSidebarVisible,
} from "./api.ts";
import { applyAccent } from "./theme.ts";
import { SettingsPage } from "./pages/Settings.tsx";
import { FactoryPage } from "./pages/Factory.tsx";
import { EngineFactoryPage } from "./pages/EngineFactory.tsx";
import { UsagePage } from "./pages/Usage.tsx";
import { useUsageSnapshot } from "./usage/useUsageSnapshot.ts";
import { WorkPage } from "./pages/Work.tsx";
import { Palette } from "./palette/Palette.tsx";
import { Reader, type ReaderNav, type ReaderRequest } from "./reader/Reader.tsx";
import { SIDE_DEFAULT } from "./reader/side.ts";
import { actionForEvent, chordLabel, DEFAULT_SHORTCUTS, withDefaults, type Shortcuts } from "./settings/shortcuts.ts";
import { focusTerminal, terminalHasFocus } from "./shell/focus.ts";
import { back, canBack, canForward, EMPTY_HISTORY, forward, type History, patchScroll, type Place, readerAtOf, record, samePlace } from "./shell/history.ts";
import { addedLine, listedFolders, seatFolders } from "./shell/folders.ts";
import { NewTaskSheet } from "./shell/NewTaskSheet.tsx";
import { folderStates, type FolderState } from "./shell/folderState.ts";
import { SETTINGS } from "./settings/index.ts";
import type { Notice } from "./shell/notice.ts";
import { Sidebar } from "./shell/Sidebar.tsx";
import { CrewPage } from "./pages/Crew.tsx";
import { HomePage } from "./pages/Home.tsx";
import { InboxPage, type InboxBox, type InboxSend } from "./pages/Inbox.tsx";
import { TaskDetail } from "./crew/TaskDetail.tsx";
import { taskHidden } from "./crew/detail.ts";
import { answerFailure, answerNotice, answerWords, denyAction, denyOnEngine, nextAnswerId, recordTry, type AnswerTries } from "./crew/answerEngine.ts";
import { ARM_MS, disarmed, pressEscalate, type Armed } from "./crew/armEscalate.ts";
import { actionFailure, actionNotice, nextActionId, recordActionTry, type EngineVerb } from "./crew/engineActions.ts";
import { decideDone, decideNotice } from "./crew/engine.ts";
import { ALLOW_REPLY_MS, type AllowReply, effectiveAllowlist, replyFrom, settleReply } from "./crew/allowlist.ts";
import { type Draft, EMPTY_DRAFT, emptyLine, projectsToOffer } from "./crew/newTask.ts";
import { sentDone, sentNotice } from "./crew/inbox.ts";
import { useCrew } from "./crew/useCrew.ts";
import { useMachine } from "./shell/useMachine.ts";
import { DEFAULT_PANEL_PCT } from "./shell/split.ts";
import { useFullscreen } from "./shell/useFullscreen.ts";
import { useSplit } from "./shell/useSplit.ts";
import { TitleBar } from "./ui/index.ts";
import { StatusBar } from "./ui/StatusBar.tsx";
import { UsagePopover } from "./ui/UsagePopover.tsx";
import { crewWords, popoverBlocks, statusModel, type CrewTotals } from "./shell/statusBar.ts";

/** The pages, always mounted (below). Home is the first screen since 2026-09-22 (keymap.md: ⌘1 Home, ⌘2 Work, ⌘4 Usage). */
export type Page = "home" | "work" | "crew" | "inbox" | "usage" | "factory" | "settings";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path;

/** The status bar's crew counts, each with its dot (DESIGN.md §4 Status bar): what waits, what failed, what works. */
const CREW_DOT: Record<keyof CrewTotals, string> = { needsYou: "--warn", failed: "--danger", working: "--meter" };

/**
 * The panel on the right of the window. It holds one thing at a time (DESIGN.md 1.4): the reader, or a crew task's
 * detail — both stay mounted, switched by `occupant`, so the reader keeps its tabs while a task shows.
 */
interface PanelState {
  open: boolean;
  /** The panel has the whole stage; the page and the divider are out of the layout (shell.css). Session state only. */
  expanded: boolean;
  request: ReaderRequest | null;
  occupant: "reader" | "task";
  /** The crew task the detail shows, when it is the occupant. */
  task: string | null;
}

// Shortcuts come from Settings (keymap.md; by default ⌘1 / ⌘2 switch pages, ⌘S hides or shows the sidebar, ⌘K opens
// the palette, ⌘, opens Settings). Every page stays mounted and only its visibility changes, so the terminal on the
// Work page is never unmounted and its PTY never restarts (R33).
//
// The tree below is static (tasks/three-column-shell-build-spec.md §6.1): the title bar, the sidebar, the stage, the
// page, the divider and the panel are always there, and only `hidden` and the data attributes change. Anything that wrapped, re-keyed
// or conditionally rendered an ancestor of <Terminal> would remount it and restart the PTY.
export function App() {
  const [page, setPage] = useState<Page>("home");
  const [palette, setPalette] = useState(false);
  /** The New task sheet (⌘N; the Hermes engine only) and what it keeps between openings until the words are sent. */
  const [sheet, setSheet] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [sidebar, setSidebar] = useState(true);
  const [shortcuts, setShortcuts] = useState<Shortcuts>(DEFAULT_SHORTCUTS);
  const [reader, setReader] = useState<PanelState>({ open: false, expanded: false, request: null, occupant: "reader", task: null });
  const readerSeq = useRef(0);
  const [readerWidth, setReaderWidth] = useState(DEFAULT_PANEL_PCT);
  /** The reader's side column: whether Files and Contents show while it is wide, and its width. */
  const [side, setSide] = useState<ReaderSide>(SIDE_DEFAULT);
  /** What the reader has open, mirrored for the sidebar. The reader owns it; this is only what it last reported. */
  const [nav, setNav] = useState<ReaderNav>({ doc: null, folder: null });
  const navRef = useRef(nav);
  navRef.current = nav;
  const readerOpen = useRef(reader.open);
  readerOpen.current = reader.open && reader.occupant === "reader";
  /** The places ← and → walk (shell/history.ts): in memory only, like the tabs, and gone on quit. */
  const [history, setHistory] = useState<History<Page>>(EMPTY_HISTORY);
  const historyRef = useRef(history);
  historyRef.current = history;
  /**
   * A reader request, or a ← or →, on its way. Nothing is recorded meanwhile: the steps between — the new page beside
   * the old file, the panel reopening on what it held — are no places (build spec §11.5, decision 2). It ends when the
   * reader says the request is carried out (`seq`), or, for ← and →, when the place asked for shows. `leaving` is the
   * place ← or → left, which the file the reader leaves on the way belongs to.
   */
  const pending = useRef<{ seq: number | null; target: Place<Page> | null; leaving: number | null } | null>(null);
  /** Bumped when a request settles, so the place it landed on is recorded even if nothing else changed. */
  const [settledTick, setSettledTick] = useState(0);
  /** Stored, by an explicit click, and nothing else about what Miguel reads is (reader/pins.rs). */
  const [pins, setPins] = useState<PinView[]>([]);
  /** The client folders (projects.rs): the sidebar lists them, Settings colours them. */
  const [projects, setProjects] = useState<readonly ProjectRow[]>([]);
  /** Something the shell wants said: in the reader's status line, and at the sidebar's foot while the panel is closed. */
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeSeq = useRef(0);
  /** A folder is on its way to the terminal: Herdr can take seconds, and a second click would only queue behind it. */
  const openingTerminal = useRef(false);
  /** Bumped to run the focus effect below when nothing else it watches has changed. */
  const [focusTick, setFocusTick] = useState(0);
  const shortcutsRef = useRef(shortcuts);
  const sidebarShown = useRef(true);
  /** Where Esc on Settings goes back to. */
  const lastPage = useRef<Exclude<Page, "settings">>("home");
  const pageRef = useRef(page);
  const expandedRef = useRef(false);
  /** Whether the keys were the terminal's when the panel expanded over it, so collapsing can give them back. */
  const terminalHadFocus = useRef(false);
  /** Set when the terminal should get the keys once the layout that hides it has gone. */
  const wantTerminalFocus = useRef(false);

  useEffect(() => {
    shortcutsRef.current = shortcuts;
  }, [shortcuts]);

  useEffect(() => {
    pageRef.current = page;
    if (page !== "settings") lastPage.current = page;
  }, [page]);

  const showSidebar = useCallback((shown: boolean) => {
    sidebarShown.current = shown;
    setSidebar(shown);
  }, []);

  // Expanded, the panel has the whole stage and the page is out of the layout — not covered, gone, so the terminal's
  // ResizeObserver sees no box and the PTY keeps its size (three-column shell §6.2). The hidden terminal drops its
  // focus, so whether it had the keys is remembered here and they are given back on the way out.
  const setExpanded = useCallback((next: boolean) => {
    if (expandedRef.current === next) return;
    if (next) terminalHadFocus.current = terminalHasFocus();
    else if (terminalHadFocus.current) wantTerminalFocus.current = true;
    expandedRef.current = next;
    setReader((r) => ({ ...r, expanded: next }));
  }, []);

  /** In full screen the title bar keeps no room for the traffic lights. */
  const fullscreen = useFullscreen();

  // One usage poller for Home and Usage (usage/useUsageSnapshot.ts): readings count as on screen on either page. The
  // sidebar's VPS row reads the same snapshot, so it never disagrees with the Usage page's Hostinger section.
  const usage = useUsageSnapshot(page === "home" || page === "usage");
  // One crew reading for every page that shows the crew (crew/useCrew.ts): Crew, Inbox, and Home's night.
  const { crew, error: crewError, reload: reloadCrew } = useCrew(page === "crew" || page === "inbox" || page === "home");
  // The status bar (the interface polish, slice 6; shell/statusBar.ts): Home's three gauges, the crew's counts and the
  // VPS, from the same snapshot and crew reading the pages show, so the bar never disagrees with them.
  // With the agents on a VPS, the bar's VPS part is that machine (DESIGN.md 1.14), not Hostinger's reading.
  const machine = useMachine();
  const bar = useMemo(() => statusModel(usage.snapshot, crew, usage.error, machine), [usage.snapshot, crew, usage.error, machine]);
  const barCrew = useMemo(() => (bar.crew ? crewWords(bar.crew).map((w) => ({ ...w, color: CREW_DOT[w.key] })) : null), [bar.crew]);
  /** The Usage popover above the readings (rule 25): a fixed sibling of the shell, never wrapping the terminal. */
  const [usagePopover, setUsagePopover] = useState(false);
  /** The crew as last read, for callbacks that name a task by its title without being remade on every reading. */
  const crewRef = useRef(crew);
  crewRef.current = crew;
  /** A reply box the Inbox should open: the task detail's Answer or Deny sends the captain there. */
  const [inboxRequest, setInboxRequest] = useState<(InboxBox & { seq: number }) | null>(null);
  /** An Inbox item the palette chose: the Inbox shows with it focused (interface polish, rule 16). */
  /** Why the last answer on the Hermes engine did not go, for the Inbox's open box (DESIGN.md 1.15). */
  const [answerProblem, setAnswerProblem] = useState<{ task: string; key: string; line: string; seq: number } | null>(null);
  /** The last try of every answer on the Hermes engine, so a resend after a door failure goes under the same request id (PRD rule 18). */
  const answerTries = useRef<AnswerTries>(new Map());
  /** The one Escalate that was pressed once and waits for its second press (crew/armEscalate.ts; DESIGN.md 1.15). */
  const [armed, setArmed] = useState<Armed>(disarmed);
  const armedRef = useRef<Armed>(disarmed);
  const setArm = useCallback((a: Armed) => {
    armedRef.current = a;
    setArmed(a);
  }, []);
  /** Esc, or focus leaving the item: that item's arming ends (another item's stays). */
  const disarm = useCallback(
    (task: string, key: string) => {
      const a = armedRef.current;
      if (a !== null && a.task === task && a.key === key) setArm(disarmed);
    },
    [setArm],
  );
  // The window runs out by itself.
  useEffect(() => {
    if (armed === null) return;
    const timer = window.setTimeout(() => {
      if (armedRef.current === armed) setArm(disarmed);
    }, Math.max(0, armed.at + ARM_MS - Date.now()) + 20);
    return () => window.clearTimeout(timer);
  }, [armed, setArm]);
  const [inboxFocus, setInboxFocus] = useState<{ task: string; key: string; seq: number } | null>(null);
  /** A setting the palette chose: Settings scrolls to it and focuses its control (rule 16; build-spec 3.2). */
  const [settingsTarget, setSettingsTarget] = useState<{ id: string; seq: number } | null>(null);
  /** The reader's tabs, as it last reported them, for the palette's Open group. */
  const [readerTabs, setReaderTabs] = useState<readonly { path: string; displayPath: string }[]>([]);
  /** The launcher is on its way: Herdr can take seconds, and a second click would only queue behind it. */
  const openingFirstMate = useRef(false);

  // Going to a page means wanting to see it: an expanded panel goes back to the side.
  const goTo = useCallback(
    (next: Page) => {
      setExpanded(false);
      setPage(next);
    },
    [setExpanded],
  );

  const run = useCallback(
    (action: AppAction) => {
      if (action === "go.home") goTo("home");
      else if (action === "go.usage") goTo("usage");
      else if (action === "go.factory") goTo("factory");
      else if (action === "go.work") goTo("work");
      else if (action === "go.crew") goTo("crew");
      else if (action === "go.inbox") goTo("inbox");
      else if (action === "palette") setPalette(true);
      else if (action === "new.task") {
        // A task is submitted to Hermes only (keymap.md): with the first mate as the engine the chord does nothing.
        if (crewRef.current?.engine != null) {
          setPalette(false);
          setSheet(true);
        }
      }
      else if (action === "settings") {
        setPalette(false);
        goTo("settings");
      } else if (action === "sidebar") {
        showSidebar(!sidebarShown.current);
        void setSidebarVisible(sidebarShown.current).catch(() => {});
      }
    },
    [goTo, showSidebar],
  );

  // The saved shortcuts and sidebar; the defaults apply until they arrive.
  useEffect(() => {
    getUiPrefs().then(
      (prefs) => {
        setShortcuts(withDefaults(prefs.shortcuts));
        showSidebar(prefs.sidebar_visible);
        setReaderWidth(prefs.reader_width_pct);
        setSide(prefs.reader_side);
        applyAccent(prefs.accent);
      },
      () => {},
    );
  }, [showSidebar]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The terminal decides its own ⌘ chords (keyContract.ts) and raises them as app actions, so acting here too
      // would run a toggle twice. A chord being recorded in Settings runs nothing.
      if (e.target instanceof Element && e.target.closest(".terminal, [data-recording]")) return;
      // Esc on Settings goes back wherever focus is (WebKit drops it when a button is clicked); the palette and the
      // reader's menu keep their own Esc, and an expanded reader has taken Settings' place, so Esc is not about it.
      if (e.key === "Escape" && pageRef.current === "settings" && !expandedRef.current && !(e.target instanceof Element && e.target.closest(".overlay, [role=menu]"))) {
        e.preventDefault();
        setPage(lastPage.current);
        return;
      }
      const action = actionForEvent(e, shortcutsRef.current);
      if (!action) return;
      e.preventDefault();
      if (!e.repeat) run(action);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [run]);

  // Actions raised from inside the terminal (which swallows ⌘ chords before they bubble, R31), the palette or a page.
  useEffect(() => onAppAction(run), [run]);

  // The menu bar's `N waiting on you` (build spec §4 Menu bar): Rust shows the window, then asks for the Inbox.
  useEffect(() => {
    const stop = onAppNavigate(() => goTo("inbox"));
    return () => void stop.then((u) => u());
  }, [goTo]);

  // The global hotkey (R30) brings the window forward in Rust, then asks for the palette.
  useEffect(() => {
    const stop = onOpenPalette(() => setPalette(true));
    return () => void stop.then((u) => u());
  }, []);

  // An accepted `kinas open`: Rust has brought the window forward; show the reader in the panel, beside whichever
  // page is showing (reader R18, amended 2026-09-18 — it no longer switches to the Work page).
  // Keyboard focus stays where it was (R34): an agent opens its plan while Miguel is typing to it in the pane.
  useEffect(() => {
    const stop = onReaderShow((event) => {
      const had = document.activeElement;
      const inTerminal = had instanceof HTMLElement && terminalHasFocus();
      const seq = ++readerSeq.current;
      pending.current = { seq, target: null, leaving: null };
      setReader((r) => ({ ...r, open: true, expanded: r.open && r.expanded, request: { type: "show", ...event, seq }, occupant: "reader" }));
      if (inTerminal) {
        // Bringing the window forward can move focus when the app activates, after this frame; put it back then too.
        const restore = () => {
          if (had.isConnected && document.activeElement !== had) had.focus({ preventScroll: true });
        };
        requestAnimationFrame(restore);
        window.addEventListener("focus", restore, { once: true });
        window.setTimeout(() => window.removeEventListener("focus", restore), 1000);
      }
    });
    return () => void stop.then((u) => u());
  }, []);

  // Closing the reader with × gives the terminal the keys (keymap.md) — while the Work page is showing. Anywhere
  // else the terminal is hidden and cannot take focus, so focus is left where it was.
  const closeReader = useCallback(() => {
    expandedRef.current = false;
    terminalHadFocus.current = false;
    setReader((r) => {
      // Only a close that closes something: a flag left set by a no-op would hand the terminal the keys the next
      // time the page changed, long after anyone asked. (Idempotent, so safe inside an updater.)
      if (r.open) wantTerminalFocus.current = true;
      return { ...r, open: false, expanded: false };
    });
  }, []);

  // After the commit, not in the handler: closing or collapsing an expanded panel is what puts the terminal back in
  // the layout, and an element with no box cannot take focus. `focusTick` is for a request made when the Work page
  // is already showing and nothing else here changes: without it the flag would sit set until the next page change
  // and hand the terminal the keys long after anyone asked.
  useEffect(() => {
    if (!wantTerminalFocus.current || reader.expanded) return;
    wantTerminalFocus.current = false;
    if (page === "work") focusTerminal();
  }, [reader.open, reader.expanded, page, focusTick]);

  // The divider between the page and the panel; remembered across launches like the sidebar. The stored key keeps
  // its name from when the reader split the Work page: it is still the reader's share of the row it sits in.
  const changeReaderWidth = useCallback((pct: number) => {
    setReaderWidth(pct);
    void saveReaderWidth(pct).catch(() => {});
  }, []);

  const split = useSplit(readerWidth, changeReaderWidth);

  // The reader's side column, stored the way the divider is: once per gesture, and a refused save keeps the choice for
  // the session (reader-layout PRD rule 4). Stable, because the reader calls it from its header's buttons.
  const changeSide = useCallback((next: ReaderSide) => {
    setSide(next);
    void saveReaderSide(next).catch(() => {});
  }, []);

  // Stable, because the reader's reporting effect is keyed on it. What was merely opened is the reader's tabs now,
  // kept in memory there (reader/tabs.ts); the sidebar only mirrors what is open. A file the reader left keeps its
  // scroll on the place it was left from, for ← to come back to (reader-layout PRD rule 30).
  const onNav = useCallback((next: ReaderNav) => {
    const left = next.left;
    if (left) {
      const index = pending.current?.leaving ?? null;
      setHistory((h) => patchScroll(h, left.path, left.scrollTop, index ?? h.at));
    }
    setNav(next);
  }, []);

  // Recent (interface polish, rule 14): a file or folder the reader shows, however it was opened — the sidebar, the
  // palette, `kinas open`, a link. Its README showing with a folder counts too; a file shown again moves to the front.
  const shownFile = nav.problem ? null : (nav.doc?.path ?? null);
  useEffect(() => {
    if (shownFile) void recentPush({ kind: "file", key: shownFile, label: baseName(shownFile) }).catch(() => {});
  }, [shownFile]);
  useEffect(() => {
    if (nav.folder) void recentPush({ kind: "folder", key: nav.folder, label: baseName(nav.folder) }).catch(() => {});
  }, [nav.folder]);

  const onSettled = useCallback((seq: number) => {
    if (pending.current?.seq !== seq) return;
    pending.current = null;
    setSettledTick((n) => n + 1);
  }, []);

  // The pins, at launch — and again whenever the window comes forward, because a pinned file can vanish or come
  // back while Kinas sits in the background, and a row that lies about that is worse than no row.
  useEffect(() => {
    const load = () => void readerPins().then(setPins, () => {});
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);

  const say = useCallback((text: string, kind?: "error") => setNotice({ text, kind, seq: ++noticeSeq.current }), []);

  // The client folders, at launch, whenever the window comes forward (a clone made in the terminal should show
  // without a relaunch — Rust walks the root again once a minute at most) and after Settings changes one.
  const loadProjects = useCallback(() => void listProjects().then(setProjects, () => {}), []);
  useEffect(() => {
    loadProjects();
    window.addEventListener("focus", loadProjects);
    return () => window.removeEventListener("focus", loadProjects);
  }, [loadProjects]);

  // The client folders' right-click menu (folder views, 2026-09-23). Rust checks the path against its listing and says
  // why not in its own words; the listing is read again whatever happened, so a row that has gone disappears too.
  const hideFolder = useCallback(
    (f: ProjectRow) =>
      void setFolderHidden(f.path, true)
        .then(() => say(`Hid ${f.name} from the sidebar`), (e: unknown) => say(String(e)))
        .finally(loadProjects),
    [say, loadProjects],
  );
  const showFolder = useCallback(
    (f: ProjectRow) =>
      void setFolderHidden(f.path, false)
        .then(() => say(`${f.name} is back in the sidebar`), (e: unknown) => say(String(e)))
        .finally(loadProjects),
    [say, loadProjects],
  );
  const addFolder = useCallback(
    () =>
      void addClientFolder()
        .then(
          (result) => {
            const line = addedLine(result);
            if (line) say(line);
          },
          (e: unknown) => say(String(e)),
        )
        .finally(loadProjects),
    [say, loadProjects],
  );

  // Rust decides whether a path may be pinned, and says why not in its own words.
  const pin = useCallback(
    (path: string) => {
      readerPin(path).then(
        (next) => {
          setPins(next);
          say(`Pinned ${baseName(path)}`);
        },
        (e) => say(readerErrorOf(e).message),
      );
    },
    [say],
  );

  const unpin = useCallback(
    (path: string) => {
      readerUnpin(path).then(
        (next) => {
          setPins(next);
          say(`Unpinned ${baseName(path)}`);
        },
        (e) => say(readerErrorOf(e).message),
      );
    },
    [say],
  );

  const isPinned = (path: string | null | undefined) => path != null && pins.some((p) => p.path === path);

  // A click on a file in the sidebar. It goes to the reader as a `follow` — the path a click on the reader's own
  // tree takes — and never as a made-up `kinas open`, which would clear the open folder, skip the human-click door
  // and add a line to the log the 200 ms gate counts (three-column shell §6.14). It opens the panel if it is closed.
  const openFromSidebar = useCallback((path: string, view?: "changes" | "crew") => {
    const seq = ++readerSeq.current;
    pending.current = { seq, target: null, leaving: null };
    setReader((r) => ({ ...r, open: true, expanded: r.open && r.expanded, request: { type: "follow", path, seq, view }, occupant: "reader" }));
  }, []);

  // A place is the page showing and what the reader shows (reader-layout PRD rule 29): recorded whenever either
  // changes, except while a request or a ← or → is on its way, and never for a file that could not be shown.
  const readerShowing = reader.open && reader.occupant === "reader";
  const placeNow: Place<Page> = { page, reader: readerAtOf(nav, readerShowing) };
  const placeKey = `${page} ${placeNow.reader.kind} ${placeNow.reader.kind === "none" ? "" : placeNow.reader.path}`;
  useEffect(() => {
    const going = pending.current;
    if (going) {
      if (going.target && samePlace(going.target, placeNow)) pending.current = null;
      return;
    }
    if (nav.problem) return;
    setHistory((h) => record(h, placeNow));
    // The key is the place without its scroll: a scroll is never a place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, settledTick, nav.problem]);

  // ← and → (rule 30): the page as its chord would show it, then the reader — closed, left as it is, or asked for the
  // file or folder at the place, through the same door as a click.
  const walk = useCallback(
    (step: typeof back) => {
      const h = historyRef.current;
      const r = step(h);
      if (!r) return;
      const to = r.place;
      setHistory(r.history);
      const now: Place<Page> = { page: pageRef.current, reader: readerAtOf(navRef.current, readerOpen.current) };
      if (to.page !== pageRef.current) {
        // Reached by ← or →, a page behaves as reached by its chord (rule 31): the Work page gives the terminal the
        // keys, after the commit that shows it, as Launch task does.
        if (to.page === "work") {
          wantTerminalFocus.current = true;
          setFocusTick((n) => n + 1);
        }
        goTo(to.page);
      }
      const holds = samePlace({ page: to.page, reader: now.reader }, to);
      if (to.reader.kind === "none" || holds) {
        // Nothing to ask the reader for: the place shows as soon as the page and the panel do.
        pending.current = samePlace(now, to) ? null : { seq: null, target: to, leaving: h.at };
        if (to.reader.kind === "none") closeReader();
        return;
      }
      const seq = ++readerSeq.current;
      pending.current = { seq, target: to, leaving: h.at };
      const reader = to.reader;
      setReader((prev) => ({ ...prev, open: true, expanded: prev.open && prev.expanded, request: { type: "place", reader, seq }, occupant: "reader" }));
    },
    [goTo, closeReader],
  );
  // Debug builds only (testHooks.ts): the places as recorded, for title-bar.e2e.ts to say where a walk went wrong.
  useEffect(() => {
    if (import.meta.env.TAURI_ENV_DEBUG !== "true") return;
    void import("./testHooks.ts").then(({ registerTestHooks }) => registerTestHooks({ places: () => historyRef.current }));
  }, []);

  const goBack = useCallback(() => walk(back), [walk]);
  const goForward = useCallback(() => walk(forward), [walk]);

  // The first mate (build spec §11.3 Launching): Rust finds its workspace, or makes it and starts `claude` there — nothing
  // is typed into Kinas's pane — and only when that worked does the Work page show with the terminal holding the keys,
  // as Open in the terminal does. A refusal says why in the sidebar's notice. The Crew page, the palette and Home's
  // Launch task all come here.
  const firstMate = useCallback(async () => {
    if (openingFirstMate.current) return;
    openingFirstMate.current = true;
    try {
      await launchFirstMate();
      wantTerminalFocus.current = true;
      goTo("work");
      setFocusTick((n) => n + 1);
    } catch (e) {
      say(crewErrorOf(e));
    } finally {
      openingFirstMate.current = false;
      reloadCrew();
    }
  }, [goTo, say, reloadCrew]);

  // A card on Crew (build spec §4 Task detail): its detail takes the panel, beside whichever page is showing.
  const openTask = useCallback((id: string) => {
    expandedRef.current = false;
    setReader((r) => ({ ...r, open: true, expanded: false, occupant: "task", task: id }));
    const title = crewRef.current?.tasks.find((t) => t.id === id)?.title ?? id;
    void recentPush({ kind: "task", key: id, label: title }).catch(() => {});
  }, []);

  // **Open its pane** (§4, rule 22's clicks): Rust focuses the task's worker workspace, and only when that worked does
  // the Work page show with the terminal holding the keys. A refusal says why in the notice.
  const openPane = useCallback(
    async (id: string) => {
      try {
        await focusCrewPane(id);
        wantTerminalFocus.current = true;
        goTo("work");
        setFocusTick((n) => n + 1);
      } catch (e) {
        say(crewErrorOf(e));
      }
    },
    [goTo, say],
  );

  const folders = useMemo(() => seatFolders(projects), [projects]);
  // The New task sheet's projects (test 30): only those on the cloud allow-list the Mac also knows as a folder. The sheet is the Hermes
  // engine's; if the engine changes under it, it closes — its words stay in the draft.
  // The allow-list in force: the engine's reading is rewritten every 15 s, so an answer's list stands in for it until the reading changes or a
  // minute passes (crew/allowlist.ts). The Settings card and this sheet read the same one, so ⌘N right after a Remove offers the new list.
  const reading = crew?.engine?.allowlist;
  const [allowReply, setAllowReply] = useState<AllowReply | null>(null);
  useEffect(() => setAllowReply((r) => settleReply(reading, r, Date.now())), [reading]);
  useEffect(() => {
    if (!allowReply) return;
    const wait = Math.max(0, allowReply.at + ALLOW_REPLY_MS - Date.now()) + 50;
    const timer = window.setTimeout(() => setAllowReply((r) => settleReply(reading, r, Date.now())), wait);
    return () => window.clearTimeout(timer);
  }, [allowReply, reading]);
  const allowlist = useMemo(() => effectiveAllowlist(reading, allowReply, Date.now()), [reading, allowReply]);
  const onAllowlistReply = useCallback((answer: AllowlistChange) => setAllowReply((r) => replyFrom(answer, reading, Date.now()) ?? r), [reading]);
  const taskProjects = useMemo(() => {
    const known = listedFolders(folders).map((f) => f.name);
    return { offered: projectsToOffer(allowlist ?? [], known), none: emptyLine(allowlist ?? [], known) ?? "" };
  }, [allowlist, folders]);
  useEffect(() => {
    if (crew && crew.engine == null) setSheet(false);
  }, [crew]);
  const sentToHermes = useCallback(
    (toast: string) => {
      setSheet(false);
      say(toast);
      reloadCrew();
    },
    [say, reloadCrew],
  );
  // Each client folder's crew state for the sidebar (rules 20–21), from the one crew reading the board shows.
  const folderStateMap = useMemo(() => (crew ? folderStates(crew.tasks, folders, crew.now) : new Map<string, FolderState>()), [crew, folders]);

  // An Inbox answer (§11.3 Answering; ADR 0017): on this Mac, Rust puts the line on the clipboard, then runs the
  // launcher; the Work page shows with the terminal holding the keys, and the notice says what to paste. A refusal says
  // why in the notice; one from the launcher came after the copy, so the item reads Copied all the same. On a Linux
  // machine (slice 6.2), Rust delivers it as a note: the notice says what became of it, and the page stays. Resolves
  // whether the box is done with: the line copied, or the note's question answered or no longer waiting.
  const answer = useCallback(
    async (task: string, key: string, kind: InboxSend, text: string): Promise<boolean> => {
      // The captain's Approve on the Hermes engine (PRD §3.4, ADR 0036): one typed request to the engine's companion, which merges only the commit
      // that was tested and says in its own sentence why not. Everything else about an answer is still Firstmate's.
      if (kind === "approve" && crew?.engine != null) {
        try {
          const decided = await decideCrew(task, key);
          const n = decideNotice(decided);
          say(n.text, n.error ? "error" : undefined);
          return decideDone(decided);
        } catch (e) {
          say(crewErrorOf(e), "error");
          return false;
        } finally {
          reloadCrew();
        }
      }
      // Deny, Retry and Escalate on the Hermes engine (build spec §22 D2, D6): one typed request to the engine's companion under a request id that
      // lives as long as the try, and the companion's own sentence says what became of it. Deny carries the captain's note; the other two carry no
      // words. Deny on a worker's question opens no box: "no" is an answer, so the captain says what the worker should do instead.
      if (crew?.engine != null && (kind === "deny" || kind === "retry" || kind === "escalate")) {
        // Escalate sends the task's text and code excerpts to a cloud model: the first press only arms it, the second on the same item sends.
        if (kind === "escalate") {
          const pressed = pressEscalate(armedRef.current, task, key, Date.now());
          setArm(pressed.armed);
          if (!pressed.send) return false;
        }
        if (kind === "deny" && denyAction(true, key) === "notice") {
          say(denyOnEngine());
          return false;
        }
        let words = "";
        if (kind === "deny") {
          const checked = answerWords(text);
          if (!checked.on || checked.words === null) return false;
          words = checked.words;
        }
        const verb: EngineVerb = kind;
        const memo = nextActionId(answerTries.current, verb, task, key, words);
        // Until the companion answers, the try is as good as a failed one: the same press reuses this id.
        answerTries.current = recordActionTry(answerTries.current, verb, task, key, memo, "door-failed");
        setAnswerProblem(null);
        const problem = (line: string) => setAnswerProblem((p) => ({ task, key, line, seq: (p?.seq ?? 0) + 1 }));
        try {
          const decided = verb === "deny" ? await crewDenyEngine(task, key, words, memo.id) : verb === "retry" ? await crewRetryEngine(task, key, memo.id) : await crewEscalateEngine(task, key, memo.id);
          answerTries.current = recordActionTry(answerTries.current, verb, task, key, memo, "answered");
          const n = actionNotice(verb, decided);
          say(n.text, n.error ? "error" : undefined);
          if (n.problem !== null) problem(n.problem);
          return n.close;
        } catch (e) {
          const line = actionFailure(verb, crewErrorCode(e), crewErrorOf(e));
          say(line, "error");
          problem(line);
          return false;
        } finally {
          reloadCrew();
        }
      }
      if (crew?.engine != null && kind === "answer") {
        const checked = answerWords(text);
        if (!checked.on || checked.words === null) return false;
        const memo = nextAnswerId(answerTries.current, task, key, checked.words);
        // Until the companion answers, the try is as good as a failed one: the same words reuse this id.
        answerTries.current = recordTry(answerTries.current, task, key, memo, "door-failed");
        setAnswerProblem(null);
        const problem = (line: string) => setAnswerProblem((p) => ({ task, key, line, seq: (p?.seq ?? 0) + 1 }));
        try {
          const decided = await answerEngine(task, key, checked.words, memo.id);
          answerTries.current = recordTry(answerTries.current, task, key, memo, "answered");
          const n = answerNotice(decided);
          say(n.text, n.error ? "error" : undefined);
          if (n.problem !== null) problem(n.problem);
          return n.close;
        } catch (e) {
          const line = answerFailure(crewErrorCode(e), crewErrorOf(e));
          say(line, "error");
          problem(line);
          return false;
        } finally {
          reloadCrew();
        }
      }
      try {
        // Retry and Escalate are the Hermes engine's alone; they are handled above, so this is the first mate's three.
        if (kind === "retry" || kind === "escalate") return false;
        const result = await answerCrew(task, key, kind, text);
        if (result.sent) {
          const n = sentNotice(result.sent);
          say(n.text, n.error ? "error" : undefined);
          return sentDone(result.sent.outcome);
        }
        say("Your answer is on the clipboard — paste it into the first mate's pane.");
        wantTerminalFocus.current = true;
        goTo("work");
        setFocusTick((n) => n + 1);
        return true;
      } catch (e) {
        say(crewErrorOf(e), "error");
        const code = crewErrorCode(e) ?? "internal";
        return !BEFORE_COPY.has(code) && !NOT_SENT.has(code);
      } finally {
        reloadCrew();
      }
    },
    [crew, goTo, say, reloadCrew, setArm],
  );
  // Add to crew (§11.3; ADR 0017): Rust starts the first mate with the sentence, or — it was running — puts the sentence
  // on the clipboard; either way the Work page shows with the terminal holding the keys. A refusal says why.
  const addFolderToCrew = useCallback(
    async (f: ProjectRow) => {
      try {
        const added = await addToCrew(f.path);
        if (added === "copied") say("The ask is on the clipboard — paste it into the first mate's pane.");
        wantTerminalFocus.current = true;
        goTo("work");
        setFocusTick((n) => n + 1);
      } catch (e) {
        say(crewErrorOf(e));
      } finally {
        reloadCrew();
      }
    },
    [goTo, say, reloadCrew],
  );
  const openBox = useCallback(
    (task: string, key: string, kind: InboxBox["kind"]) => {
      // Deny on a worker's question opens no box: it says what to do instead, wherever it was pressed (the task panel, Home).
      if (kind === "deny" && denyAction(crewRef.current?.engine != null, key) === "notice") {
        say(denyOnEngine());
        return;
      }
      setInboxRequest((r) => ({ task, key, kind, seq: (r?.seq ?? 0) + 1 }));
      goTo("inbox");
    },
    [goTo, say],
  );
  const openInboxItem = useCallback(
    (task: string, key: string) => {
      setInboxFocus((r) => ({ task, key, seq: (r?.seq ?? 0) + 1 }));
      goTo("inbox");
    },
    [goTo],
  );
  const openSetting = useCallback(
    (id: string) => {
      setSettingsTarget((t) => ({ id, seq: (t?.seq ?? 0) + 1 }));
      goTo("settings");
      void recentPush({ kind: "setting", key: id, label: SETTINGS.find((x) => x.id === id)?.label ?? id }).catch(() => {});
    },
    [goTo],
  );
  // The VPS on the status bar: the Usage page, at its Hostinger section (rule 25). The scroll waits for the page to
  // show — a hidden section has nowhere to scroll to.
  const [vpsTarget, setVpsTarget] = useState(0);
  const showVps = useCallback(() => {
    goTo("usage");
    setVpsTarget((n) => n + 1);
  }, [goTo]);
  useEffect(() => {
    if (vpsTarget === 0 || page !== "usage") return;
    document.querySelector('section[data-page="usage"] [data-section="hostinger"]')?.scrollIntoView({ block: "start" });
  }, [vpsTarget, page]);
  // A Herdr workspace from the palette (rule 16): Rust focuses it — nothing is typed — and only then does the Work page
  // show with the terminal holding the keys, as Open in the terminal does. A refusal is the palette's to say. Recent
  // keeps it by its label: an id is only good while Herdr runs.
  const focusWorkspace = useCallback(
    async (id: string, label: string) => {
      await herdrFocusWorkspace(id);
      wantTerminalFocus.current = true;
      goTo("work");
      setFocusTick((n) => n + 1);
      void recentPush({ kind: "workspace", key: label, label }).catch(() => {});
    },
    [goTo],
  );

  // Home's Launch task (build-spec §4 Home): tasks are launched by talking to the first mate in the pane — its own pane
  // while it runs, else the Work page with the terminal holding the keys, the way Open in terminal hands them over.
  const launchTask = useCallback(() => {
    if (crew?.page === "running") {
      void firstMate();
      return;
    }
    wantTerminalFocus.current = true;
    goTo("work");
    setFocusTick((n) => n + 1);
  }, [goTo, crew?.page, firstMate]);

  // Open in the terminal (keymap.md, Sidebar): Rust asks Herdr for the folder's workspace — nothing is typed into the
  // pane — and only when that worked does anything move: the Work page shows and the terminal gets the keys. The click is first put through the human-click door, as a pinned folder's is
  // before its tree mounts: after a relaunch that is what lets a pinned folder outside the projects folder through.
  // If the door refuses (the folder has gone), Rust's own refusal below is what gets said.
  const openInTerminal = useCallback(
    async (path: string) => {
      if (openingTerminal.current) return;
      openingTerminal.current = true;
      try {
        const real = await readerAllowClick(path).then(
          (target) => target.path,
          () => path,
        );
        await readerOpenInTerminal(real);
        wantTerminalFocus.current = true;
        goTo("work");
        setFocusTick((n) => n + 1);
      } catch (e) {
        say(readerErrorOf(e).message);
      } finally {
        openingTerminal.current = false;
      }
    },
    [goTo, say],
  );

  const changeShortcuts = useCallback(async (next: Shortcuts) => {
    await saveShortcuts(next);
    setShortcuts(next);
  }, []);

  return (
    <div className="shell" data-sidebar={sidebar ? "shown" : "hidden"} data-panel={!reader.open ? "closed" : reader.expanded ? "expanded" : "open"}>
      {/* The window's title bar (reader-layout PRD rules 26–28): a static sibling, first, so nothing above the terminal
          moves. Its sidebar button is ⌘S by click; ← and → walk the places recorded below. */}
      <TitleBar
        sidebarShown={sidebar}
        sidebarChord={chordLabel(shortcuts.sidebar)}
        onSidebar={() => run("sidebar")}
        canBack={canBack(history)}
        canForward={canForward(history)}
        onBack={goBack}
        onForward={goForward}
        fullscreen={fullscreen}
      />
      <Sidebar
        hidden={!sidebar}
        page={page}
        shortcuts={shortcuts}
        onGo={goTo}
        pins={pins}
        folder={nav.folder}
        folderPinned={isPinned(nav.folder)}
        selected={nav.doc?.path ?? null}
        onOpen={openFromSidebar}
        onPin={pin}
        onUnpin={unpin}
        onTerminal={openInTerminal}
        onHide={hideFolder}
        onShow={showFolder}
        onAdd={addFolder}
        projects={projects}
        notice={notice}
        panelOpen={readerShowing}
        waiting={crew?.waiting ?? 0}
        crew={{ installed: !!crew && crew.page !== "uninstalled", repos: crew?.crew_repos ?? [] }}
        onAddToCrew={(f) => void addFolderToCrew(f)}
        onSearch={() => setPalette(true)}
        folderState={folderStateMap}
        onTask={openTask}
      />
      <div className="stage" ref={split.row} data-dragging={split.isDragging ? "" : undefined}>
        <main className="content">
          <section className="page" data-page="home" hidden={page !== "home"}>
            <HomePage
              usage={usage.snapshot}
              usageError={usage.error}
              projects={projects}
              folder={nav.folder}
              onOpen={openFromSidebar}
              onGo={goTo}
              onLaunch={launchTask}
              crew={crew}
              crewError={crewError}
              active={page === "home"}
              onReloadCrew={reloadCrew}
              onSelectTask={openTask}
              onApprove={(task, key) => void answer(task, key, "approve", "")}
              onOpenBox={openBox}
              onDecide={(task, key, kind) => void answer(task, key, kind, "")}
              allowlist={allowlist ?? null}
              armed={armed}
              onDisarm={disarm}
            />
          </section>
          <section className="page" data-page="crew" hidden={page !== "crew"}>
            <CrewPage
              crew={crew}
              error={crewError}
              active={page === "crew"}
              folders={folders}
              selected={reader.open && reader.occupant === "task" ? reader.task : null}
              onSelect={openTask}
              onOpenPane={(id) => void openPane(id)}
              onLaunch={() => void firstMate()}
              onInbox={() => goTo("inbox")}
              onReload={reloadCrew}
              onNewTask={() => run("new.task")}
              newTaskChord={chordLabel(shortcuts["new.task"])}
            />
          </section>
          <section className="page" data-page="inbox" hidden={page !== "inbox"}>
            <InboxPage crew={crew} error={crewError} folders={folders} request={inboxRequest} focus={inboxFocus} problem={answerProblem} allowlist={allowlist ?? null} armed={armed} onDisarm={disarm} onAnswer={answer} />
          </section>
          <section className="page" data-page="usage" hidden={page !== "usage"}>
            <UsagePage snapshot={usage.snapshot} error={usage.error} crew={crew} crewError={crewError} active={page === "usage"} />
          </section>
          <section className="page" data-page="factory" hidden={page !== "factory"}>
            {/* The Hermes engine has its own weeks (DESIGN.md 1.15, slice 10); with the first mate as the engine the page is the one it was. */}
            {crew?.engine != null ? <EngineFactoryPage active={page === "factory"} /> : <FactoryPage active={page === "factory"} />}
          </section>
          <section className="page" data-page="work" hidden={page !== "work"}>
            <WorkPage active={page === "work"} shortcuts={shortcuts} machine={machine} />
          </section>
          <section className="page" data-page="settings" hidden={page !== "settings"}>
            <SettingsPage
              active={page === "settings"}
              shortcuts={shortcuts}
              onShortcutsChange={changeShortcuts}
              projects={projects}
              onProjectsChange={loadProjects}
              target={settingsTarget}
              engine={crew?.engine ?? null}
              allowlist={allowlist ?? []}
              onAllowlistReply={onAllowlistReply}
              onEngineChange={reloadCrew}
            />
          </section>
        </main>
        <div className="stage-divider" hidden={!reader.open} {...split.divider} />
        {/* `reader` is kept beside `shell-panel`: reader.css styles it, and the e2e finds the panel as `aside.reader`. */}
        {/* Expanded, the width is shell.css's: an inline flex-basis would out-rank it. The occupant switches the
            reader and the task detail by `data-occupant` and `hidden`; both stay mounted (crew.css). */}
        <aside
          className="shell-panel reader"
          aria-label={reader.occupant === "task" ? "Task" : "Reader"}
          data-occupant={reader.occupant}
          hidden={!reader.open}
          style={reader.expanded ? undefined : { flexBasis: `${split.pct}%` }}
        >
          <Reader
            request={reader.request}
            onClose={closeReader}
            expanded={reader.expanded}
            onExpand={setExpanded}
            onNav={onNav}
            onSettled={onSettled}
            treeInSidebar={sidebar}
            pinned={isPinned(nav.doc?.path)}
            onPin={pin}
            onUnpin={unpin}
            notice={notice}
            side={side}
            onSide={changeSide}
            onTabs={setReaderTabs}
          />
          <TaskDetail
            id={reader.task}
            hidden={taskHidden(reader)}
            version={crew?.now ?? 0}
            folders={folders}
            onClose={closeReader}
            onOpenPath={openFromSidebar}
            onOpenPane={(id) => void openPane(id)}
            onApprove={(task, key) => void answer(task, key, "approve", "")}
            onOpenBox={openBox}
            onDecide={(task, key, kind) => void answer(task, key, kind, "")}
            allowlist={allowlist ?? null}
            armed={armed}
            onDisarm={disarm}
          />
        </aside>
      </div>
      {/* The window's foot (DESIGN.md 1.13 §3.1): a static sibling after the stage, never conditional (ADR 0002). */}
      <StatusBar
        readings={bar.readings}
        empty={bar.empty}
        crew={barCrew}
        vps={bar.vps}
        open={usagePopover}
        onReadings={() => setUsagePopover((o) => !o)}
        onCrew={() => goTo("crew")}
        onVps={machine ? () => openSetting("place.reachable") : showVps}
        onSettings={() => openSetting("claude.connection")}
      />
      {usagePopover && usage.snapshot && (
        <UsagePopover
          blocks={popoverBlocks(usage.snapshot)}
          usageChord={chordLabel(shortcuts["go.usage"])}
          onOpenUsage={() => {
            setUsagePopover(false);
            goTo("usage");
          }}
          onClose={() => setUsagePopover(false)}
        />
      )}
      {sheet && <NewTaskSheet projects={taskProjects.offered} noProjects={taskProjects.none} folders={folders} draft={draft} setDraft={setDraft} onClose={() => setSheet(false)} onSent={sentToHermes} />}
      {palette && (
        <Palette
          onClose={() => setPalette(false)}
          filesFolder={nav.folder}
          onFirstMate={() => void firstMate()}
          onOpen={(path) => openFromSidebar(path)}
          shortcuts={shortcuts}
          folders={folders}
          tabs={readerTabs}
          crew={crew}
          onTask={openTask}
          onItem={openInboxItem}
          onSetting={openSetting}
          onWorkspace={focusWorkspace}
        />
      )}
    </div>
  );
}
