// The typed door between the webview and the Rust core. Reads only, plus two nudges; every write to the
// store happens in Rust (PRD R7).

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { allowlistArgs, answerEngineArgs, denyEngineArgs, escalateEngineArgs, factoryArgs, recordFirstTaskArgs, retryEngineArgs, saveEngineAddressArgs, setDefaultModelArgs, setEngineArgs, submitArgs } from "./crew/doorArgs.ts";

export type ReadingState = "fresh" | "stale" | "dead" | "reset";
export type Subscription = "claude-plan" | "ollama-cloud";
export type QuotaWindow = "session" | "week" | "month_credits";
export type ReaderId = "claude-plan" | "ollama-cloud" | "claude-code-logs" | "pi-logs" | "host" | "convex" | "hostinger" | "crew";

/**
 * A provider whose metrics live in `provider_metrics`, not `quotas`.
 *
 * Deliberately separate from `Subscription`: Convex writes no `quotas` row, because nine metrics across two
 * windows do not fit that table's one-`used_pct`-per-row shape (convex R9). Widening `Subscription` instead
 * would put Convex into every gauge that reads `quotas` and find nothing there.
 */
export type MetricProvider = "convex" | "hostinger";

export interface QuotaView {
  subscription: Subscription;
  window: QuotaWindow;
  used_pct: number;
  left_pct: number;
  resets_at: number | null;
  plan: string | null;
  source: string;
  updated_at: number;
  state: ReadingState;
  /** Per-model request counts the provider reports for this window (Ollama); empty otherwise. */
  models: { name: string; request_count: number }[];
}

/**
 * One metric of one provider for one window, from `provider_metrics` (convex R9).
 *
 * Not a `QuotaView`: a quota is one percentage per window, while a provider metric carries a raw `used` with an
 * *optional* limit. `used_pct` and `left_pct` are both nullable on purpose, mirroring the Rust `Option` — a
 * figure with no plan allowance (R8's AI-gateway cost) has no percentage and no "remaining", and a non-null
 * type here would force the UI to invent a zero.
 */
export interface ProviderMetricView {
  provider: MetricProvider;
  /** As stored: the API's own key, or `actionCompute` for the R7 sum. */
  metric: string;
  /** `day` and `month` are calendar-aligned **UTC**, which is not Europe/Lisbon (convex R4). */
  window: string;
  used: number;
  limit_value: number | null;
  unit: string | null;
  /** Unrounded and **not clamped**: over 100 % is real and billed (convex R6). */
  used_pct: number | null;
  left_pct: number | null;
  /** Whatever the reader wanted said about the row's subject; Hostinger puts `hostname · plan · state` here. */
  detail: string | null;
  source: string;
  updated_at: number;
  state: ReadingState;
}

export interface ReaderView {
  reader: ReaderId;
  state: "ok" | "error" | "not_configured";
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_error: string | null;
  stale_after_ms: number;
  dead_after_ms: number;
}

export interface HostView {
  machine: string;
  cpu_pct: number | null;
  mem_used_gb: number;
  mem_total_gb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  /** Finder's "available" (free space plus purgeable), GiB; null when macOS did not report it. */
  disk_available_gb: number | null;
  updated_at: number;
  state: ReadingState;
}

export interface UsageDay {
  date: string;
  harness: "claude-code" | "pi";
  provider: string;
  model: string;
  tokens_in: number;
  tokens_cache_read: number;
  tokens_out: number;
  messages: number;
}

export interface Backfill {
  done: number;
  total: number;
  running: boolean;
}

export interface HookStatus {
  state: "receiving" | "last_seen" | "never_seen";
  captured_at: number | null;
  minutes_ago: number | null;
}

export interface UsageSnapshot {
  now: number;
  quotas: QuotaView[];
  /** Read in the same pass as `quotas`, so the page never mixes readings from two moments (convex R§3). */
  provider_metrics: ProviderMetricView[];
  readers: ReaderView[];
  /** This Mac: the newest row that isn't the Linux machine's. */
  host: HostView | null;
  /** The Linux machine's row, under the place's label, while the agents run there (slice 5.2). */
  linux_host: HostView | null;
  /** The last 30 Europe/Lisbon days, oldest first; days with no rows are absent. */
  usage: UsageDay[];
  /** The earliest date in usage_daily, so the chart can hatch the days before it (R26). */
  first_usage_date: string | null;
  /** The 30 dates the chart shows, oldest first, in Europe/Lisbon. */
  days: string[];
  backfill: Backfill;
  claude_hook: HookStatus;
}


// The crew (build spec §11.2): Kinas's read-only mirror of Firstmate's fleet. Words are Rust's, derived at read time.
export type CrewPage = "uninstalled" | "installed" | "running";
export type CrewWord = "queued" | "working" | "needs decision" | "blocked" | "in review" | "CI red" | "PR open" | "ready" | "done" | "failed" | "paused" | "unknown" | "gone"
  // 1.15, the Hermes engine: the lab's words beyond Firstmate's, as Rust maps them (never derived on this side).
  | "planning" | "testing" | "reviewing" | "interrupted" | "stuck" | "worker says done";
/** The Hermes engine's facts about one task (DESIGN.md 1.15; PRD rule 3). null is the word unknown: it is drawn as such, never as zero or blank. */
export interface EngineTaskView {
  /** The lab's own word (`waiting-model`, `worker-says-done`, …): the card's `word` is Rust's mapping of it. */
  lab_word: string;
  lane: string;
  model_kind: "local" | "cloud";
  queue_position: number | null;
  wait_estimate_s: number | null;
  tests: { state: string; passed: number | null; failed: number | null };
  security: { state: string; findings: number | null };
  /** Hermes's report-only review: advisory, never a gate. */
  advisory: string;
  /** What Hermes wrote with its advisory review (at most 600 characters, scrubbed); null when there is none. Read as text, never as a gate. */
  advisory_note: string | null;
  corrections: number;
  escalation: { reason: string | null; at: number } | null;
  tokens: { in: number | null; out: number | null; source: string };
  last_activity_at: number | null;
  model: string | null;
  harness: string | null;
  sandbox: string | null;
  worktree: string | null;
  activity: string | null;
  run_status: string | null;
}
/** Hermes itself, for the card above the lanes. */
export interface EngineHeaderView {
  name: "hermes";
  version: string | null;
  pinned: boolean;
  status: "up" | "degraded" | "down";
  /** Days left on Hermes's 30-day cloud sign-in; null when unknown. */
  login_days_left: number | null;
  observed_at: number;
  /** `version` (slice 10): the part's release, null when unknown. Optional: a reading from before slice 10 has none, and absent is unknown too. */
  checks: { id: string; ok: boolean; why: string | null; version?: string | null }[];
  models: { id: string; kind: "local" | "cloud"; default: boolean; available: boolean }[];
  health: { ram_used_pct: number | null; cpu_pct: number | null; gpu: string | null; model_busy: boolean | null };
  allowlist: string[];
  /** The engine's four limits (slice 10, D1); each null is unknown. Optional: a reading from before slice 10 has none. */
  limits?: EngineLimits;
  /** The latest change of the default local model Kinas recorded (slice 10, D5); null or absent when there is none. */
  model_changed?: { from: string | null; to: string; at: number } | null;
}
export interface EngineLimits {
  local_sessions: number | null;
  corrections: number | null;
  stuck_minutes: number | null;
  longest_task_minutes: number | null;
}
export interface CrewPr {
  number: number;
  state: string | null;
  draft: boolean;
  mergeable: string | null;
  checks_total: number | null;
  checks_failed: number | null;
}
export interface CrewTask {
  id: string;
  title: string | null;
  repo: string | null;
  project_name: string | null;
  kind: string;
  word: CrewWord;
  overnight_word: CrewWord;
  harness: string | null;
  first_seen_at: number;
  first_working_at: number | null;
  done_at: number | null;
  gone_at: number | null;
  last_event_at: number | null;
  last_event_text: string | null;
  pr: CrewPr | null;
  has_pane: boolean;
  /** Done work clears (rules 1–2): gone, or done with no open PR — Rust's word, never derived here. */
  finished: boolean;
  /** When the Crew page's board, and Home's Overnight, first showed it finished; null until then. */
  board_seen_at: number | null;
  overnight_seen_at: number | null;
  /** The fleet ledger's times (Firstmate, current): its first dispatch, its first merge and how it landed; null without. */
  dispatched_at: number | null;
  merged_at: number | null;
  merged_via: "pr" | "local" | null;
  /**
   * The review flag (the captain's (b); ADR 0027): the PR's or branch's `.claude/` and `.mcp.json` paths, or that a
   * reading could not see every path. Null when neither found anything.
   */
  review: CrewReview | null;
  /**
   * The worktree scan (ADR 0028), the VPS's: the `.claude` and `.mcp.json` paths in the task's worktree that aren't the
   * repository's, or that the walk couldn't finish. Null when the last scan found nothing, or there was none.
   */
  worktree: CrewReview | null;
  /**
   * ADR 0029, the Linux machine's: a local-only task whose clone's local default branch is not the commit it was at the
   * task's launch, from the reading in which its worker reported done until it landed. Null while nothing moved.
   */
  local_moved: { branch: string; was: string; now: string | null } | null;
  /** The Hermes engine's facts, only for its tasks (1.15). */
  engine?: EngineTaskView | null;
}
export interface CrewReview {
  paths: string[];
  unknown: boolean;
}
export interface CrewDecision {
  task_id: string;
  key: string;
  verb: string;
  summary: string;
  task_title: string | null;
  repo: string | null;
  opened_at: number;
  copied_at: number | null;
  /** A held item's PR number (Firstmate, current); the URL stays in Rust (`openCrewPr`). */
  pr_number: number | null;
  /** With the agents on a Linux machine (slice 6.2): the answer delivered for this opening of the question. */
  answered: CrewAnswered | null;
}
/** An answer delivered as a note in Firstmate's inbox: where from, when, when the first mate read it, its reply. */
export interface CrewAnswered {
  from: "mac" | "phone";
  at: number;
  read_at: number | null;
  reply: string | null;
}
export interface CrewSnapshot {
  now: number;
  /** The last good snapshot's own time (ISO 8601), for the `as of` caption. */
  generated: string | null;
  reader: ReaderView;
  page: CrewPage;
  blocked: string | null;
  tasks: CrewTask[];
  decisions: CrewDecision[];
  reconcile: string[];
  waiting: number;
  overnight_since: number;
  /** Every GitHub repository already in the crew — a task's, or a clone Firstmate has — for Add to crew. */
  crew_repos: string[];
  /** Free lanes (Firstmate, current): the last lane reading while the captain's lane cap is set; null otherwise. */
  lanes: CrewLanes | null;
  /** With the agents on a Linux machine an answer goes as a note, not on the clipboard (slice 6.2): the box says Send. */
  answers_by_note: boolean;
  /** Hermes's header, only while the engine is Hermes (1.15). */
  engine?: EngineHeaderView | null;
}
/** Firstmate's lane verdict as Kinas last read it (`fm-capacity.sh --json`). */
export interface CrewLanes {
  free: number | null;
  cap: number | null;
  auto: boolean;
  /** Firstmate holds dispatch; `reasons` say why, in its own words. */
  held: boolean;
  reasons: string[];
  at: number;
}
export type LaneOption = { state: "off" } | { state: "cap"; cap: number } | { state: "auto" } | { state: "checks-quota" } | { state: "invalid" };
/** Firstmate's options, which the captain turns on in the first mate's chat; Kinas only says which are on. */
export interface FirstmateOptions {
  park_on_review: boolean;
  fleet_ledger: boolean;
  lane_capacity: LaneOption;
}
export interface CrewError {
  code: string;
  message: string;
}
export type PinState =
  | { state: "pinned"; short: string }
  | { state: "moved"; short: string; from: string }
  | { state: "tangle"; branch: string }
  | { state: "missing" };
export interface ToolState {
  name: string;
  /** The pinned version; "—" for a prerequisite. */
  pinned: string;
  installed: string | null;
  state: "installed" | "below_floor" | "missing";
  required: boolean;
}
export interface CrewSettings {
  pin: PinState;
  home_display: string;
  backend: string | null;
  tools: ToolState[];
  prereqs: ToolState[];
  gh_signed_in: boolean | null;
  away: { entered: string; expected_return: string | null } | null;
  projects: { name: string; mode: string; yolo: boolean }[];
  installed: boolean;
  blocked: string | null;
  /** Firstmate's options (Firstmate, current); null before Firstmate is installed. */
  options: FirstmateOptions | null;
}
/** The right panel's task (build spec §4 Task detail): the card's row plus what Firstmate says about it. */
export interface CrewTaskDetail {
  task: CrewTask;
  /** Firstmate's state line as it prints it: `state: working · source: pane · harness busy (fm-spawn)`. */
  state_line: string | null;
  /** When Firstmate observed that state (ISO 8601). */
  state_observed_at: string | null;
  mode: string | null;
  yolo: boolean;
  backend: string | null;
  /** The task's branch as Firstmate names it (Firstmate, current); null when it names none. */
  branch: string | null;
  /** A held task's PR number (Firstmate, current); null when it is not held or names none. */
  held_pr_number: number | null;
  excerpt: string | null;
  /** `<home>/data/<id>/brief.md` when it exists. */
  brief_path: string | null;
  /** The scout's report, when Firstmate says it is written. */
  report_path: string | null;
  report_present: boolean;
  worktree_display: string | null;
  worktree_present: boolean | null;
  pr_review: string | null;
  /** Each check as `gh` last listed it this run: SUCCESS, FAILURE, PENDING, NEUTRAL, SKIPPED, … */
  checks: { name: string; conclusion: string }[];
  /** Oldest first, orders included. */
  events: { at: number; kind: string; text: string }[];
  decisions: CrewDecision[];
  /** The worker panel's facts for a Hermes task (1.15): the same view as the card's, which the panel shows in full. */
  engine?: EngineTaskView | null;
}
export const getCrew = () => invoke<CrewSnapshot>("crew_snapshot");

/**
 * The Factory page's source (slice 12): every recorded event before `to` and the focus spans. It calls `crew_factory_data`, the guarded twin that holds no
 * Firstmate-era event while the Hermes engine is the engine (slice 11). The older `factory_data` is no longer registered at all.
 */
export const getFactory = (to: number) => invoke<import("./pages/factory.ts").FactoryData>("crew_factory_data", { to });
/** One task for the panel; null when the mirror never held it. */
export const getCrewTask = (id: string) => invoke<CrewTaskDetail | null>("crew_task", { id });
/** The two pages that clear finished work once they have shown it (done work clears). */
export type CrewSurface = "board" | "overnight";
/** What a page just showed finished: Rust stamps each one still finished and not yet stamped; answers how many. */
export const crewSeen = (surface: CrewSurface, ids: readonly string[]) => invoke<number>("crew_seen", { surface, ids });
/** What became of an answer sent as a note (slice 6.2), each keeping a row: `crew/answer.rs` `Sent`. */
export type AnswerOutcome = "delivered" | "already" | "not_open" | "unreachable";
export interface SentAnswer {
  outcome: AnswerOutcome;
  /** Delivered: Firstmate woke the first mate; otherwise it reads the note at its next turn. */
  woken: boolean;
  /** Already: when the question's first answer was delivered, on this Mac's clock. */
  answered_at: number | null;
  /** Unreachable: `can't reach homelab: timed out`. */
  why: string | null;
}
/** On this Mac, the launcher's outcome; on a Linux machine, what became of the note. */
export interface AnswerResult {
  sent: SentAnswer | null;
  launched: "focused" | "run" | "created" | null;
}
/**
 * An Inbox answer. On this Mac (ADR 0017): Rust builds `On <task> (<key>): <answer>` from the open decision, puts it on
 * the clipboard, marks it copied, then runs the launcher. A rejection with a launcher's code (a missing tool, Herdr) came
 * after the copy; `empty`, `too_long`, `not_open` and `clipboard` came before it. On a Linux machine (slice 6.2): the
 * same line, delivered as a note while the question is open there; a rejection is a refusal that sent nothing, in the
 * companion's words (`cannot_tell`, `gate`, `note_failed`, `note_unknown`, `request_reused`, `busy`).
 */
export const answerCrew = (task: string, key: string, kind: "approve" | "deny" | "answer", text: string) =>
  invoke<AnswerResult>("crew_answer", { task, key, kind, text });
/** The refusals that leave nothing on the clipboard. */
export const BEFORE_COPY = new Set(["empty", "too_long", "not_open", "clipboard", "internal"]);
/** A Linux machine's refusals (slice 6.2): nothing was sent, so the box keeps the words. */
export const NOT_SENT = new Set(["cannot_tell", "gate", "note_failed", "note_unknown", "request_reused", "busy", "refused"]);
export const crewErrorCode = (e: unknown): string | null =>
  e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string" ? (e as { code: string }).code : null;
/** The menu bar's `N waiting on you`: open a page in the window (build spec §4 Menu bar). */
export const onAppNavigate = (handler: (page: "inbox") => void): Promise<UnlistenFn> =>
  listen<{ page: "inbox" }>("app_navigate", (e) => handler(e.payload.page));
/** **Add to crew** on a client folder (ADR 0017): the first mate started with the sentence, or it on the clipboard. */
export const addToCrew = (path: string) => invoke<"launched" | "copied">("crew_add", { path });
/** A line the captain finished typing in the Work pane; Rust records it as an order only on a worker's pane. */
export const recordOrder = (text: string) => invoke<boolean>("crew_record_order", { text });
/** **Open its pane**: the task's worker workspace, focused in the session Kinas attaches. */
export const focusCrewPane = (task: string) => invoke<void>("crew_focus_pane", { task });
/** Open the PR (Firstmate, current): a task id goes to Rust, which opens the https URL it stored; never a URL from here. */
export const openCrewPr = (taskId: string) => invoke<void>("crew_open_pr", { taskId });
export const getCrewSettings = () => invoke<CrewSettings>("crew_settings");

/** Where the agents run (the factory in the cloud, ADR 0024; `place.rs`): this Mac, or one VPS by its ssh target and label. */
export type Place = { place: "mac" } | { place: "vps"; target: string; label: string };
export const getPlace = () => invoke<Place>("get_place");
/** Refused with the reason in `message` (a target that is not `user@host`, `host` or an alias; a label not `[a-z0-9-]`). */
export const setPlace = (place: Place) => invoke<Place>("set_place", { place });
/** The Reachable row (`crew/remote_cmds.rs` `Hello`): one call through the door, and Herdr's version on both sides. */
/** Setup on the VPS (build spec §12 slice 4; crew/setup.rs): one row per piece, in a fixed order. */
export type CheckState = "ok" | "warn" | "bad" | "later";
export type InstallItem =
  | "herdr"
  | "herdr-service"
  | "firstmate"
  | "relay-rule"
  | "relay-instruction"
  | "worker-sandbox"
  | "permission-mode"
  | "crew-tools"
  | "companion-service"
  | "clone";
export interface SetupCheck {
  id: string;
  state: CheckState;
  detail: string;
  install: InstallItem | null;
  /** Install stops Herdr's server already running there: the button says so first. */
  adopt: boolean;
  /** Install restarts Herdr's server so new panes start in Kinas's wrapper (ADR 0027): it closes every pane there. */
  restart: boolean;
  /** A command for the captain to run there themselves. */
  run: string | null;
}
export interface CloneOffer {
  folder: string;
  repo: string;
  cloned: boolean;
}
export interface Bootstrap {
  version: string;
  /** One per architecture once this version's Linux build is published; empty until then. */
  lines: { arch: string; command: string; sha256: string }[];
  /** Until then: building and copying it by hand. `<target>` stands for the SSH target. */
  by_hand: string[];
}
export interface RemoteHello {
  reachable: boolean;
  problem: string | null;
  companion_version: string | null;
  herdr_there: string | null;
  herdr_here: string | null;
  checked_at: number;
  companion_missing: boolean;
  checks: SetupCheck[];
  clones: CloneOffer[];
  bootstrap: Bootstrap;
}
export const remoteHello = () => invoke<RemoteHello>("remote_hello");
/** One setup item, the captain's click; the checks again after. A refusal comes back as the command's error, in words. */
export const remoteInstall = (item: InstallItem, opts: { folder?: string; adopt?: boolean; restart?: boolean } = {}) =>
  invoke<RemoteHello>("remote_install", { item, folder: opts.folder ?? null, adopt: opts.adopt ?? null, restart: opts.restart ?? null });

/** Pairing a phone (slice 8.1): a code, once, and the page's link when the companion knows it. Held in memory, never stored. */
export interface PairStart {
  code: string;
  url: string | null;
  expires_at: number;
}
export interface Phone {
  id: string;
  name: string;
  paired_at: number;
  last_seen_at: number;
  push: boolean;
}
export const remotePairStart = () => invoke<PairStart>("remote_pair_start");
export const remotePhones = () => invoke<Phone[]>("remote_phones");
/** Ask the cloud store to push a test to every phone that has allowed notifications. */
export const remoteTestNotification = () => invoke<void>("remote_test_notification");
/** Remove one phone; the phones left come back. */
export const remoteUnpair = (id: string) => invoke<Phone[]>("remote_unpair", { id });

/** The status bar's VPS part (DESIGN.md 1.14): the agents' machine, as the crew's readings last found it. */
export type MachineState = "connected" | "reconnecting" | "unreachable" | "not_running";
export interface PlaceStatus {
  label: string;
  state: MachineState;
  /** When the door started failing. */
  since: number | null;
  last_success_at: number | null;
  /** `can't reach vps-1: timed out` while failing. */
  problem: string | null;
}
/** Null while the agents run on this Mac. Reads Kinas's store only; it never calls the VPS. */
export const getPlaceStatus = () => invoke<PlaceStatus | null>("place_status");
/** The launcher: "focused" (it was running), "run" (its workspace was there without it), "created". */
export const launchFirstMate = () => invoke<"focused" | "run" | "created">("crew_launch");
/** A crew command's refusal, in its own words (CrewError), or the error as it came. */
export const crewErrorOf = (e: unknown): string =>
  e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string" ? (e as { message: string }).message : String(e);
/** What the Work page's chrome says about the pane (build spec §4 Work). */
export interface PaneState {
  /** The VPS's label while the pane attaches one (DESIGN.md 1.14); null on this Mac. */
  place: string | null;
  session: string;
  workspace: string | null;
  word: CrewWord | null;
  profile: string | null;
  stale: boolean;
}
export const crewPaneState = () => invoke<PaneState>("crew_pane_state");
/** Settings → Where agents run changed the place: the Work page's pane starts again on the new one. */
export const onPlaceChanged = (handler: () => void): Promise<UnlistenFn> => listen("place_changed", handler);
export const setCrewVisible = (visible: boolean) => invoke<void>("set_crew_visible", { visible });
export const onCrewChanged = (handler: () => void): Promise<UnlistenFn> => listen("crew_changed", handler);

export const getUsageSnapshot = () => invoke<UsageSnapshot>("get_usage_snapshot");
/** The session the Work page's chrome names: `default`, a debug build's test session, or a plain shell. */
export const paneSession = () => invoke<{ session: string; shell: boolean }>("pane_session");
export const setUsageVisible = (visible: boolean) => invoke<void>("set_usage_visible", { visible });
export const refreshReadings = () => invoke<void>("refresh_readings");

export type LinkStatus =
  | { state: "linked"; target: string }
  | { state: "created"; target: string }
  | { state: "repointed"; from: string; target: string }
  | { state: "conflict"; reason: string }
  | { state: "no_bundle" };

export interface SettingsView {
  org_name: string;
  /** Which ground the window draws on: "system" follows macOS. */
  appearance: "system" | "light" | "dark";
  /** The accent as "#rrggbb", or null for the brand's own (DESIGN.md §2.1). */
  accent: string | null;
  /** "subscription/window", e.g. "claude-plan/session". */
  menu_bar_quota: string;
  /** Tauri accelerator syntax, e.g. "Cmd+Shift+Space". */
  global_hotkey: string;
  launch_at_login: boolean;
  hotkey_error: string | null;
  autostart_error: string | null;
  cli_link: LinkStatus;
  ollama_key_saved: boolean;
  /** Whether a Convex deploy key is in the Keychain. Never the key itself (convex R2). */
  convex_key_saved: boolean;
  /** The watched deployment, or empty for "no deployment" — then no request is made at all (convex R3, R14). */
  convex_deployment_url: string;
  /** "starter" or "professional"; only changes which denominators the gauges use (convex R6). */
  convex_plan: string;
  /** Whether a Hostinger API token is in the Keychain. Never the token itself (hostinger R3). */
  hostinger_key_saved: boolean;
  /** The watched VPS, or null for "none chosen" — then no request is made at all (hostinger R4). */
  hostinger_vm_id: number | null;
  /** `hostname · plan`, so the picker can name the selection without re-listing the account. */
  hostinger_vm_label: string;
  claude_hook: HookStatus;
  /** The command Open in editor runs in a new Herdr pane (reader R36). */
  reader_editor: string;
  /** The projects folder the reader and the CLI work from (reader R1b). */
  projects_root: string;
  /** True when KINAS_ROOT overrides the saved folder, so the field is not in charge. */
  projects_root_from_env: boolean;
}

export const getSettings = () => invoke<SettingsView>("get_settings");
export const setOrgName = (name: string) => invoke<void>("set_org_name", { name });
/** Rejected unless one line of 1–200 characters after trimming. */
export const setReaderEditor = (value: string) => invoke<void>("set_reader_editor", { value });
/** The projects folder (reader R1b): an absolute path that exists. Answers with the canonical path it stored. */
export const setProjectsRoot = (path: string) => invoke<string>("set_projects_root", { path });

/**
 * A client folder (DESIGN.md §3.1): a git repository under the projects root, or a folder added inside it, as
 * projects.rs finds and names it. Hidden and removed ones are listed too, flagged (folder views, 2026-09-23): the
 * colours are seated over every folder before a surface filters (shell/folders.ts).
 */
export interface ProjectRow {
  name: string;
  path: string;
  /** `~/…` under the home folder, absolute otherwise. */
  display: string;
  /** Settings' choice of --cat-N, or null for the one ui/category.ts derives from the name. */
  category: number | null;
  internal: boolean;
  /** Off the sidebar and Home; still in Settings' list. */
  hidden: boolean;
  /** Off Settings' list too, in its Removed list. Wins over `hidden`. */
  removed: boolean;
  /** The folder's GitHub `origin` as `owner/name`, lower-cased; null without one (the first mate's lanes). */
  repo: string | null;
}
/** Every repository up to three levels under the projects root, and every added folder; the walk stands for a minute in Rust. */
export const listProjects = () => invoke<ProjectRow[]>("list_projects");
/** 1 to 6, refused otherwise. */
export const setFolderCategory = (name: string, cat: number) => invoke<void>("set_folder_category", { name, cat });
export const setFolderInternal = (name: string, internal: boolean) => invoke<void>("set_folder_internal", { name, internal });
/** By path, which Rust checks against its listing ("Not a client folder" otherwise). */
export const setFolderHidden = (path: string, hidden: boolean) => invoke<void>("set_folder_hidden", { path, hidden });
/** Remove, or Restore — which also shows the folder again. Nothing on disk is touched. */
export const setFolderRemoved = (path: string, removed: boolean) => invoke<void>("set_folder_removed", { path, removed });
/** What Add a client folder… did: nothing (Cancel), or what became of the folder picked, named as the listing names it. */
export type AddOutcome = { outcome: "cancelled" } | { outcome: "added" | "shown" | "restored" | "already"; name: string };
/** A folder sheet in the projects folder, from Rust; refused (in Rust's words) outside it, on the root itself, or while one is open. */
export const addClientFolder = () => invoke<AddOutcome>("add_client_folder");
/** The app applies it to the window itself, title bar included; the page follows through prefers-color-scheme. */
export const setAppearance = (value: string) => invoke<void>("set_appearance", { value });
/** "#rrggbb" lower-case, refused otherwise; null removes the choice. The page sets --brand-accent itself. */
export const setAccent = (value: string | null) => invoke<void>("set_accent", { value });
export const setMenuBarQuota = (value: string) => invoke<void>("set_menu_bar_quota", { value });
/** Rejected by the app unless the chord includes ⌘ (R30). */
export const setGlobalHotkey = (chord: string) => invoke<void>("set_global_hotkey", { chord });
export const setLaunchAtLogin = (enabled: boolean) => invoke<void>("set_launch_at_login", { enabled });
export const saveOllamaKey = (key: string) => invoke<void>("save_ollama_key", { key });
export const removeOllamaKey = () => invoke<void>("remove_ollama_key");
/**
 * The Convex deploy key — mint it with **only** `deployment:usage:view`, which cannot deploy, read or write
 * data, run functions, or read environment variables (convex R2). Saving polls immediately.
 */
export const saveConvexKey = (key: string) => invoke<void>("save_convex_key", { key });
export const removeConvexKey = () => invoke<void>("remove_convex_key");
/** `https://` and a host, with no path — the reader appends its own. Empty disconnects the deployment. */
export const setConvexDeployment = (url: string) => invoke<void>("set_convex_deployment", { url });
/** "starter" or "professional"; anything else is refused rather than silently read back as starter. */
export const setConvexPlan = (plan: string) => invoke<void>("set_convex_plan", { plan });

/** One machine on the Hostinger account, for the picker (hostinger R4). */
export interface VpsChoice {
  id: number;
  hostname: string;
  plan: string;
  state: string;
}

/**
 * Hostinger's token has no read-only scope — its docs say a token has the same permissions as the owning user —
 * so "watch-only" is enforced in `readers/hostinger/`, which is GET-only and holds two tests proving it
 * (hostinger R1). Saving polls immediately.
 */
export const saveHostingerToken = (token: string) => invoke<void>("save_hostinger_token", { token });
export const removeHostingerToken = () => invoke<void>("remove_hostinger_token");
/** Lists the account's machines for the picker; stores nothing. */
export const hostingerListVms = () => invoke<VpsChoice[]>("hostinger_list_vms");
/** `null` watches none, which is how the VPS is disconnected. */
export const setHostingerVm = (vmId: number | null, label: string) => invoke<void>("set_hostinger_vm", { vmId, label });

export interface UiPrefs {
  /** The in-window shortcuts Settings saved, by action; missing actions use settings/shortcuts.ts's defaults. */
  shortcuts: Record<string, string>;
  sidebar_visible: boolean;
  /**
   * The reader's share of the row it sits in, 20–80 percent (default 55). That row was the Work page until
   * 2026-09-18 and is the whole stage since (the reader is the panel on its right); the key kept its name, so a
   * width saved before the move still applies.
   */
  reader_width_pct: number;
  /** The accent as "#rrggbb", or null for the brand's own; applied at boot. */
  accent: string | null;
  /** Whether Contents and Files show beside the text, and the side column's width; defaults when never set. */
  reader_side: ReaderSide;
}

/** The reader's side column (reader-layout PRD rule 4): one set for the whole reader, never per file. */
export interface ReaderSide {
  contents: boolean;
  files: boolean;
  /** In px, 160–480. Drawn narrower when the text would get less than 320 px (reader/side.ts). */
  width: number;
}

export const getUiPrefs = () => invoke<UiPrefs>("get_ui_prefs");
/** Rejected by the app unless every action is known, every chord includes ⌘ and no chord is used twice. */
export const setShortcuts = (shortcuts: Record<string, string>) => invoke<void>("set_shortcuts", { shortcuts });
export const setSidebarVisible = (visible: boolean) => invoke<void>("set_sidebar_visible", { visible });
/** Rejected outside 20–80 percent. */
export const setReaderWidth = (pct: number) => invoke<void>("set_reader_width", { pct });
/** Rejected outside 160–480 px. One call per gesture: a toggle's click, a drag's end, a double-click. */
export const setReaderSide = (side: ReaderSide) => invoke<void>("set_reader_side", { side });

// The reader (tasks/prd-kinas-open.md). Every command re-checks its path in Rust; a refusal arrives as ReaderError.

export type ReaderKind = "file" | "dir";

export interface ReaderText {
  text: string;
  /** Unchanged hash: a reload does nothing (R30). */
  hash: string;
  mtime_ms: number;
  size: number;
}

/**
 * How the reader shows a document (R2). Rust decides this, next to the read that produced the bytes, because
 * `"html"` is the difference between escaping text and executing code — the webview is what that protects, so the
 * webview does not get to choose.
 */
export type ReaderRender = "markdown" | "source" | "html" | "image";

export interface ReaderDoc {
  path: string;
  display_path: string;
  /** The projects root's real path, for links that start with `/`. */
  root: string;
  kind: ReaderKind;
  /** Null for a folder, which has no document to render. */
  render: ReaderRender | null;
  /** The lowercased extension, or file name when there is none, so a highlighter can be chosen (R11). */
  ext: string;
  text: ReaderText | null;
}

/** An accepted `kinas open` (R18). */
export interface ReaderShow {
  path: string;
  kind: ReaderKind;
  confirm: boolean;
  received_at_ms: number;
  root: string;
  /** Several files matched the name: the reader lists these and opens none until one is clicked (R1b). */
  pick?: string[];
}

export interface ReaderError {
  code: string;
  message: string;
}

export interface DirEntry {
  name: string;
  path: string;
  kind: ReaderKind;
}

export interface DirListing {
  entries: DirEntry[];
  more: number;
}

export function readerErrorOf(e: unknown): ReaderError {
  if (e && typeof e === "object" && "message" in e && "code" in e) return e as ReaderError;
  return { code: "unknown", message: String(e) };
}

export const readerOpen = (path: string) => invoke<ReaderDoc>("reader_open", { path });
export const readerReadText = (path: string) => invoke<ReaderText>("reader_read_text", { path });
export const readerListDir = (path: string) => invoke<DirListing>("reader_list_dir", { path });
export const readerReadImage = (path: string) => invoke<ArrayBuffer>("reader_read_image", { path });
export const readerConfirm = (path: string, allow: boolean) => invoke<void>("reader_confirm", { path, allow });
export const readerAllowClick = (path: string) => invoke<{ path: string; kind: ReaderKind }>("reader_allow_click", { path });
export const readerClose = () => invoke<void>("reader_close");
export const openExternal = (url: string) => invoke<void>("open_external", { url });
export const readerRendered = (lines: number, diagrams: number, ms: number) => invoke<void>("reader_rendered", { lines, diagrams, ms });
export const readerOpenInEditor = (path: string) => invoke<void>("reader_open_in_editor", { path });
/**
 * Asks Herdr for the folder's workspace: `focused` when one already carried its label, `created` otherwise. Rust
 * re-checks the folder and makes every Herdr call; nothing is typed into the terminal (reader/workspace.rs).
 */
export const readerOpenInTerminal = (path: string) => invoke<"created" | "focused">("reader_open_in_terminal", { path });

/** A pinned file or folder, as the sidebar shows it. `exists` is false when nothing is at the path right now. */
export interface PinView {
  path: string;
  display_path: string;
  kind: ReaderKind;
  exists: boolean;
}

/**
 * Pinned files and folders: the one thing about what Miguel reads that survives a relaunch, and only by an explicit
 * click. Each call answers with the whole list, so the sidebar redraws from one answer. A pin opens no door —
 * opening one still goes through `follow()` and `reader_allow_click` (reader/pins.rs).
 */
export const readerPins = () => invoke<PinView[]>("reader_pins");
/** Rejected unless the reader may already read the path, and past 50 pins. */
export const readerPin = (path: string) => invoke<PinView[]>("reader_pin", { path });
export const readerUnpin = (path: string) => invoke<PinView[]>("reader_unpin", { path });

/** One file or folder the palette found by name (tasks/interface-polish rule 13, search.rs). */
export interface FileMatch {
  path: string;
  display_path: string;
  name: string;
  kind: ReaderKind;
}

/** The palette's Files group: `indexing` before the first index is in, `capped` past its limit, `more` beyond `limit`. */
export interface FileSearch {
  indexing: boolean;
  capped: boolean;
  matches: FileMatch[];
  more: number;
}

/** Starts the file index, or rebuilds it in the background when it is old; the palette calls it as it opens. */
export const filesIndexWarm = () => invoke<void>("files_index_warm");
/** Names under the projects folder only; nothing is written or logged (build-spec invariant 5). */
export const filesSearch = (query: string, limit: number) => invoke<FileSearch>("files_search", { query, limit });

/** Recent (interface polish, rule 14): the last 20 things opened anywhere, newest first, kept across a relaunch. */
export type RecentKind = "file" | "folder" | "task" | "workspace" | "setting";
export interface RecentItem {
  kind: RecentKind;
  /** A file's or folder's real path; a task's id; a workspace's label; a setting's id. */
  key: string;
  label: string;
  at: number;
  /** A file's or a folder's path under the projects folder, or `~/…`, as the sidebar writes it. */
  display?: string;
}
/** Newest first; a file or folder gone from disk is left out. */
export const recentList = () => invoke<RecentItem[]>("recent_list");
/** Something was opened: it moves to the front. */
export const recentPush = (item: Omit<RecentItem, "at">) => invoke<void>("recent_push", { item });

/** One of Herdr's workspaces, for the palette's Workspaces group (rule 13). */
export interface HerdrWorkspace {
  id: string;
  label: string;
  focused: boolean;
  cwd: string | null;
}
/** The attached session's workspaces; rejects with "Herdr is not running" when there is none to ask. */
export const herdrWorkspaces = () => invoke<HerdrWorkspace[]>("herdr_workspaces");
export const herdrFocusWorkspace = (id: string) => invoke<void>("herdr_focus_workspace", { id });

/** A download's answer. The file's **name** only: where Miguel put the copy never comes back across this line. */
export type ReaderExported = { status: "saved"; name: string; bytes: number } | { status: "cancelled" };
/**
 * Download a copy of the open file. The page names the file and nothing else: Rust re-checks the path, opens the
 * macOS save sheet itself, reads the file itself and writes the copy itself (reader/export.rs).
 */
export const readerExport = (path: string) => invoke<ReaderExported>("reader_export", { path });
/** Opens the macOS print sheet on the window. What prints is decided by styles/print.css alone. */
export const readerPrint = () => invoke<void>("reader_print");
export const onReaderShow = (handler: (e: ReaderShow) => void): Promise<UnlistenFn> => listen<ReaderShow>("reader_show", (e) => handler(e.payload));
export const onReaderChanged = (handler: (e: { path: string }) => void): Promise<UnlistenFn> =>
  listen<{ path: string }>("reader_changed", (e) => handler(e.payload));

// Tree changes (tasks/tree-changes/prd.md): what changed on disk under a file tree since it was first shown. Rust
// watches, compares and decides every mark; the webview draws what the latest summary says (reader/changes/mod.rs).

export type Mark = "A" | "M" | "D";

export interface ChangeEntry {
  path: string;
  kind: ReaderKind;
  mark: Mark;
  /** Since when this path counts: the tree's first showing, or the push that last made it its starting point. */
  since_ms: number;
  /** A push would clear it: git does not ignore it, and its repository can push. Its words end ", not pushed". */
  waits: boolean;
  /** A changed file's added and removed lines, as its Diff counts them (the interface polish, rule 36); null for a
   * folder or a file Kinas could not count, `lines_why` saying why. */
  lines: LineCounts | null;
  lines_why: string | null;
}

export interface LineCounts {
  added: number;
  removed: number;
}

/**
 * One crew mark (tasks/crew-marks/prd.md): what the first mate's crew has changed in its own checkouts and not pushed,
 * mapped onto this tree. `here` is false for a crew row, a path the captain's folder does not have.
 */
export interface CrewEntry {
  path: string;
  kind: ReaderKind;
  mark: Mark;
  /** How many crew checkouts mark it. */
  tasks: number;
  here: boolean;
}

/** A folder that existed at both moments, with changes beneath it: their count and the strongest of them. */
export interface FolderRollup {
  path: string;
  count: number;
  strongest: Mark;
  /** The earliest "since" among what it counts. */
  since_ms: number;
}

/** One root's whole summary, sent after every burst: it replaces the last one, never patches it. */
export interface TreeChanges {
  /** The root's real path. */
  root: string;
  /** The caption's "since": the earliest among the marks, or the baseline's moment when there are none. */
  since_ms: number;
  /** False when the watch could not start: the tree works as today, without marks. */
  watching: boolean;
  /** The baseline has been taken; until then nothing is marked. */
  ready: boolean;
  /** Changed entries under the root, an added or deleted folder counting once. */
  total: number;
  entries: ChangeEntry[];
  folders: FolderRollup[];
  /** Folders whose direct children changed in this burst: an expanded one re-lists. */
  touched: string[];
  /** The crew's marks, roll-ups and count: never "since", never cleared by ↻. */
  crew: CrewEntry[];
  crew_folders: FolderRollup[];
  crew_total: number;
}

/** Starts following a folder's tree, or answers with what it already follows: the first showing is the baseline. */
export const treeChangesWatch = (root: string) => invoke<TreeChanges>("tree_changes_watch", { root });
/**
 * ↻: judges every mark of one root again — what is pushed or can never be pushed goes, what waits for a push stays —
 * and starts the root again from now when nothing is left. Refused for a root not watched, or `busy`.
 */
export const treeChangesRefresh = (root: string) => invoke<TreeChanges>("tree_changes_refresh", { root });

export type DiffRowKind = "context" | "add" | "remove";

/** One line of a diff: 1-based line numbers, one-sided for an added or removed line; `fold` for a hidden one. */
export interface DiffRow {
  kind: DiffRowKind;
  old: number | null;
  new: number | null;
  text: string;
  fold: number | null;
}

/** A changed file against its text at the baseline (reader/changes/diff.rs). */
export interface DiffView {
  path: string;
  display_path: string;
  root: string;
  ext: string;
  since_ms: number;
  mark: Mark;
  added: number;
  removed: number;
  rows: DiffRow[];
  folds: { id: number; lines: number }[];
  /** A deleted file's old text, which Copy copies; on the crew's copy, the crew's text; null otherwise. */
  baseline_text: string | null;
  /** On the crew's copy (crew marks, rule 14): how many checkouts mark it, and whether the captain's folder has it. */
  crew: { tasks: number; here: boolean } | null;
}

/**
 * The Changes view of a changed file. Refused as `not_watched` for a path no watched root marks, `no_baseline` when
 * Kinas kept no text to compare (the reason is the message), `too_many_changes` past the diff's 500 ms.
 */
export const treeChangesDiff = (path: string) => invoke<DiffView>("tree_changes_diff", { path });
/**
 * Download what a deleted file said at its tree's baseline. As `readerExport`, the page names the path and nothing
 * else: Rust finds the text in its record, opens the save sheet and writes the bytes (reader/export.rs).
 */
export const treeChangesExport = (path: string) => invoke<ReaderExported>("tree_changes_export", { path });
/**
 * The crew's copy of a file, read-only, on a Changes view (crew marks, rule 14): the crew's text against what its
 * branch last pushed. Refused as `not_watched` for a path with no crew mark, `crew_gone` when its task has ended.
 */
export const treeChangesCrewDiff = (path: string) => invoke<DiffView>("tree_changes_crew_diff", { path });
/** Download the crew's copy of a file, through the same door (crew marks, rule 14). */
export const treeChangesCrewExport = (path: string) => invoke<ReaderExported>("tree_changes_crew_export", { path });
export const onTreeChanged = (handler: (c: TreeChanges) => void): Promise<UnlistenFn> => listen<TreeChanges>("tree_changed", (e) => handler(e.payload));

export const onOpenPalette = (handler: () => void): Promise<UnlistenFn> => listen("open_palette", handler);
export const onReadingsChanged = (handler: () => void): Promise<UnlistenFn> => listen("readings_changed", handler);
export const onBackfillProgress = (handler: (b: Backfill) => void): Promise<UnlistenFn> =>
  listen<Backfill>("backfill_progress", (e) => handler(e.payload));

/** One line of a Hermes worker's feed, as the runner wrote it and the companion scrubbed it (DESIGN.md 1.15). */
export interface FeedLine {
  at: number;
  kind: "prompt" | "tool" | "text" | "test" | "note" | "question" | "state";
  text: string;
}
/** An answer to `crew_worker_log`: the lines after what the Mac holds, and the count to ask from next. */
export interface WorkerLog {
  lines: FeedLine[];
  next: number;
  skipped: number;
}
export const getWorkerLog = (task: string, after: number | null) => invoke<WorkerLog>("crew_worker_log", { task, after });

/** What the Hermes engine's companion answered to an Approve (`crew_decide`; ADR 0036): merged, already merged, no longer the decision on the card, or refused with its reason and sentence. */
export interface EngineDecision {
  outcome: "delivered" | "already" | "not_open" | "refused";
  reason: string | null;
  why: string | null;
}
/** The captain's Approve for a Hermes task: the decision's key names the commit that was tested, and nothing is merged unless it still is that commit. */
export const decideCrew = (task: string, key: string) => invoke<EngineDecision>("crew_decide", { task, key });

/**
 * The captain's answer to a worker's question on the Hermes engine (`crew_answer_engine`; build spec §20 D2): the words and a request id.
 * The page makes the id and re-sends it for the same task, key and words after a door failure, so the companion sees one answer. A
 * CrewError (`bad_task`, `bad_words`, `bad_request`, `engine_not_ready`, `no_engine_address`, `unreachable`, `not_hermes`, `internal`)
 * means nothing was sent; `unreachable` comes at once, and the box keeps the words.
 */
export const answerEngine = (task: string, key: string, words: string, requestId: string) => invoke<EngineDecision>("crew_answer_engine", answerEngineArgs(task, key, words, requestId));

/**
 * The captain's Deny of a ready item on the Hermes engine (`crew_deny_engine`; build spec §22 D2): a correction with a note. The page makes the
 * request id and re-sends it for the same task, key and words after a door failure, so the companion sees one correction. A CrewError
 * (`bad_task`, `bad_words`, `bad_request`, `engine_not_ready`, `no_engine_address`, `unreachable`, `not_hermes`, `internal`) means nothing was sent.
 */
export const crewDenyEngine = (task: string, key: string, words: string, requestId: string) => invoke<EngineDecision>("crew_deny_engine", denyEngineArgs(task, key, words, requestId));

/** A held card tried again (`crew_retry_engine`; build spec §22 D6). No words; the same request id rules and errors as `crewDenyEngine`. */
export const crewRetryEngine = (task: string, key: string, requestId: string) => invoke<EngineDecision>("crew_retry_engine", retryEngineArgs(task, key, requestId));

/** A held card of an allow-listed project sent to a cloud model (`crew_escalate_engine`; build spec §22 D5, D6). No words; the companion refuses a project that is not on its allow-list. */
export const crewEscalateEngine = (task: string, key: string, requestId: string) => invoke<EngineDecision>("crew_escalate_engine", escalateEngineArgs(task, key, requestId));

/**
 * What the Hermes engine's companion answered to a New task (`crew_submit`; PRD §3.1, rules 6, 15, 18): one card made, the same request
 * seen before, or a refusal with its reason and one sentence (at most 240 characters). The words go and nothing else: no code leaves this window.
 */
export interface Submitted {
  outcome: "created" | "already" | "refused";
  /** The card's id, for `created` and `already`. */
  task: string | null;
  /** A refusal's reason: bad-request, not-on-allowlist, allowlist-unreadable, no-project-folder, not-github, no-app, app-not-installed, github-unavailable, create-failed. */
  reason: string | null;
  /** The sentence a refusal shows as it is. */
  why: string | null;
}
/**
 * The captain's task for a project, as words and a request id. The page makes the id and reuses it for the same project and words after a
 * door failure, so the companion and Hermes see one task; a CrewError (`bad_project`, `bad_words`, `bad_request`, `engine_not_ready`,
 * `no_engine_address`, `unreachable`, `not_hermes`) means nothing reached the engine.
 */
export const submitCrew = (project: string, words: string, requestId: string) => invoke<Submitted>("crew_submit", submitArgs(project, words, requestId));

/** What the companion answered to switching a project on or off the cloud allow-list (`crew_set_allowlist`; PRD rule 6). */
export interface AllowlistChange {
  outcome: "changed" | "unchanged" | "refused";
  /** The list as it stands after the answer. */
  allowlist: string[];
  /** A refusal's reason: bad-project, allowlist-damaged, allowlist-full, allowlist-unwritable. */
  reason: string | null;
  why: string | null;
}
export const setCrewAllowlist = (project: string, on: boolean) => invoke<AllowlistChange>("crew_set_allowlist", allowlistArgs(project, on));

/**
 * The default local model changed (`crew_set_default_model`; build spec §24 D4): the registry id, with a request id the page keeps per attempt and
 * re-sends after a door failure, so the companion sees one change. A CrewError (`bad_model`, `bad_request`, `engine_not_ready`, `no_engine_address`,
 * `unreachable`, `not_hermes`) means nothing was sent; a refusal arrives as an EngineDecision with its sentence in `why`.
 */
export const setDefaultModel = (id: string, requestId: string) => invoke<EngineDecision>("crew_set_default_model", setDefaultModelArgs(id, requestId));

/**
 * One task of the Hermes engine's Factory (build spec §24 D5; `crew_engine_factory`). The shape is in this one place: a change of the Rust side's
 * serialisation is one edit here. null is the word unknown, never zero.
 */
export interface EngineFactoryTask {
  id: string;
  project: string;
  /** When the Mac first saw the task: a place in a week, never a start time. */
  first_seen_at: number;
  /** When the task was asked for, as the engine's store holds it; null when it holds none. A duration starts here and nowhere else. */
  requested_at: number | null;
  ended_at: number | null;
  outcome: "merged" | "closed" | "failed" | "open";
  model_kind: "local" | "cloud";
  model: string | null;
  runs: number;
  corrections: number;
  first_run_success: boolean;
  escalation: { reason: string | null; at: number } | null;
  waiting_ms: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_source: "reported" | "estimated" | "unknown";
}
export interface EngineFactory {
  tasks: EngineFactoryTask[];
  /** When the engine's reading was last good; null before the first. */
  as_of: number | null;
  fresh: boolean;
}
export const getEngineFactory = (to: number) => invoke<EngineFactory>("crew_engine_factory", factoryArgs(to));

/** One step of the cut-over, as the Mac recorded it (build spec §26 D1): when, what it refers to (a backup's folder, a pull request) and `detail`, a JSON string or null that the page parses defensively (crew/cutover.ts) and never shows as it is. */
export interface CutoverStep {
  at: number;
  ref: string | null;
  detail: string | null;
}
/** A refusal in the Mac's words: `reason` is a word for the code, `why` the one plain sentence the page shows. */
export interface CutoverRefusal {
  reason: string;
  why: string;
}
/** What a cut-over command answered: done, already done, or refused with its sentence (absent otherwise). A CrewError (a rejected promise, such as `bad_task` for a malformed task id) means nothing was changed. */
export interface CutoverResult {
  outcome: "done" | "already" | "refused";
  reason?: string;
  why?: string;
}
/** Where the move to Hermes stands (build spec §26, two-stage): not started, on trial (the Mac shows only the new engine; the old crew runs on, untouched) or final. */
export type CutoverStage = "firstmate" | "trial" | "cut-over";
/** Can a stage's step be taken now: ok, or the refusal's word and its one sentence. The Mac leaves `reason` and `why` out when there is none (absent, never null). `reason` is `already` while Hermes is the engine, which is not a refusal. */
export interface CutoverVerdict {
  ok: boolean;
  reason?: string;
  why?: string;
}
/** Settings → The engine → Cut-over (build spec §26 D3; `crew_cutover_status`). Every figure is the Mac's; null or absent is the word unknown, never zero. */
export interface CutoverView {
  engine: "firstmate" | "hermes";
  stage: CutoverStage;
  steps: { backup: CutoverStep | null; trial: CutoverStep | null; first_task: CutoverStep | null; reboot_check: CutoverStep | null; cut_over: CutoverStep | null };
  backup_ref: string | null;
  cut_over_at: number | null;
  old_open: { count: number; names: string[] };
  archive: { tasks: number; decisions: number; factory_weeks: number };
  candidates: { task_id: string; title: string; pr_url: string | null }[];
  backup_drift: { table: string; backup_rows: number; live_rows: number }[];
  preflight: { before: { table: string; rows: number }[]; after: { table: string; rows: number }[] } | null;
  /** Can the trial start (a verified backup and a saved engine address). */
  can_switch: CutoverVerdict;
  /** Can the cut-over be made final (the first real task, the restart check and a fresh reading that says the engine is up). */
  can_finish: CutoverVerdict;
  can_switch_back: boolean;
  restart_check_note: string;
  /** The engine's address as the Mac holds it (a target for ssh and a short label), or null when none is saved. Absent in a reading from before it existed. */
  engine_address?: EngineAddress | null;
}
/** Where the engine's machine is reached: `user@host` or an ssh alias, and the label the Mac shows it by (lowercase letters, digits, dashes). */
export interface EngineAddress {
  target: string;
  label: string;
}
export const getCutoverStatus = () => invoke<CutoverView>("crew_cutover_status");
/** Take the Mac's store backup and verify it (build spec §26 D2). A refusal is a CutoverResult; the copy is never deleted. */
export const backupStore = () => invoke<CutoverResult>("crew_backup_store");
/** Record the first real task, by the id the chooser offered; the Mac checks it again and refuses a bare assertion. */
export const recordFirstTask = (taskId: string) => invoke<CutoverResult>("crew_record_first_task", recordFirstTaskArgs(taskId));
/** Record that the engine came back by itself after a restart; the Mac refuses it unless its last reading is fresh and up. */
export const recordRebootCheck = () => invoke<CutoverResult>("crew_record_reboot_check");
/** Make the cut-over final (`crew_finish_cutover`; build spec §26, rule 14): the Mac refuses it without the first real task, the restart check and a fresh reading that says the engine is up. */
export const finishCutover = () => invoke<CutoverResult>("crew_finish_cutover");
/** Save the engine's address (`crew_save_engine_address`): the Mac validates it and refuses with `bad-address` and the validator's own sentence, or `on-trial` once the engine is Hermes. */
export const saveEngineAddress = (target: string, label: string) => invoke<CutoverResult>("crew_save_engine_address", saveEngineAddressArgs(target, label));
/** The switch: to Hermes starts the trial, back to the first mate ends it, at either stage (build spec §26 D2). A refusal is a CutoverResult with its sentence; nothing is deleted either way. */
export const setEngine = (to: "hermes" | "firstmate") => invoke<CutoverResult>("crew_set_engine", setEngineArgs(to));
