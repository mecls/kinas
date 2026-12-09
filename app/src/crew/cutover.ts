import type { CutoverResult, CutoverStage, CutoverVerdict, CutoverView } from "../api.ts";

// Settings → Cut-over (DESIGN.md 1.15, slice 11; build spec §26 D3): the four conditions, the switch's refusal and confirmation, the archive line and
// its table, and what each command's answer does. Pure, so cutover.test.ts holds the words and the card only draws them. Every number is the Mac's
// own: a figure it did not give is the word unknown, never zero. A refusal is its sentence, never its code. No model is named here (AC-11).

const UNKNOWN = "unknown";
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);
/** A number the Mac gave, or the word unknown (null, absent and NaN are all unknown; a real zero is zero). */
const figure = (n: number | null | undefined): string => (typeof n === "number" && Number.isFinite(n) ? String(n) : UNKNOWN);
const count = (n: number | null | undefined): number | null => (typeof n === "number" && Number.isFinite(n) ? n : null);

export const NOTE_STAYS_INSTALLED = "The old crew stays installed and can be switched back to until its code is removed.";
export const NOTE_BACKUP_SCOPE = "Backing up here covers the Mac's store only; the old crew's own state on the lab is not touched.";
export const REBOOT_CONFIRM = "You saw the engine come back by itself and an in-flight task shown interrupted.";
export const SWITCH_BACK_CONFIRM = "The old crew's tasks show again; the new engine's tasks are hidden, not deleted.";
export const NOTE_RESUMES = "The cut-over was made final before. Starting the trial again resumes it as cut over: no first task or restart check to repeat.";
export const NOTE_TRIAL = "On trial, the Mac shows only the new engine. The old crew still runs on the lab, untouched.";
export const FINISH_CONFIRM = "This records the cut-over as final: the first real task and the restart check are done, and the engine answers. The old crew stays installed, and you can still switch back to it.";
export const NO_CANDIDATE = "No finished task qualifies yet";
/** What the card says when the Mac refuses with no sentence, or the condition is open and the refusal carried none: plain words, never a code. */
const REFUSED_PLAIN = "The Mac refused, and changed nothing.";
const OPEN_PLAIN = "A condition above is not met yet.";
const UNREACHABLE = "Could not reach the Mac's store. Nothing was changed.";

/** `PR #131` for a pull request's address; anything else is shown as it is. */
const prLabel = (ref: string): string => {
  const m = /\/pull\/(\d+)(?:[/?#]|$)/.exec(ref);
  return m ? `PR #${m[1]}` : oneLine(ref);
};

export type ConditionId = "backup" | "address" | "open-items" | "first-task" | "reboot" | "reachable";
export type ConditionGroup = "trial" | "final";
export const GROUP_TITLES: Record<ConditionGroup, string> = { trial: "To start the trial", final: "To make it final" };
export interface ConditionRow {
  id: ConditionId;
  testid: string;
  /** Which of the two lists it is in: what the trial needs, or what making it final needs. */
  group: ConditionGroup;
  label: string;
  /** Solid `--ok` dot when true, a ring when not. */
  done: boolean;
  /** When it was done, and the pull request for the first task. */
  when: string | null;
  /** One quiet line under it. */
  note: string | null;
  /** The old crew's open items, by name. */
  names: string[];
  /** The button's words, only while the step is not done (and the stage has one for it). */
  action: string | null;
  /** The button can be pressed now: the first task and the restart check only during the trial. */
  enabled: boolean;
}

export const STAGES = ["firstmate", "trial", "cut-over"] as const;
/** The stage the Mac gave; one it did not give is the first, so the card never claims more than was said. */
export const stageOf = (view: CutoverView): CutoverStage => (STAGES.includes(view.stage) ? view.stage : "firstmate");
const STAGE_WORDS: Record<CutoverStage, string> = { firstmate: "Not started", trial: "On trial", "cut-over": "Cut over" };
/** After a way back from a cut-over the first stage shows again, but the Mac keeps the cut-over: a new trial resumes as cut over, with only the trial's own checks. */
export const resumesCutOver = (view: CutoverView): boolean => stageOf(view) === "firstmate" && count(view.cut_over_at) !== null;
export const stageWord = (view: CutoverView): string => STAGE_WORDS[stageOf(view)];

/**
 * The reason word of the trial's refusal (`can_switch`) that means no engine address is saved (engine_cutover.rs `may_start_trial`). `engine-unreachable` is
 * not one: it belongs to the cut-over's reachability. Pinned by a test, so a change on the Mac's side fails there and not on the screen.
 */
export const NO_ADDRESS_WORD = "no-address";
/** The word of the finish's refusal (`can_finish`) when the engine's last reading is not fresh and up (engine_cutover.rs). */
export const UNREACHABLE_WORD = "engine-unreachable";
/** The one reason `can_switch` (and `can_finish`, once recorded) carries when there is nothing to do: it is not a refusal, and nothing draws it as one. */
export const ALREADY_WORD = "already";

/**
 * Is the engine's address saved: the Mac's own `engine_address` says so (a target and a label, or none). A reading from before that field existed
 * falls back on the trial's refusal: only the `no-address` word says it is not, and only in the first stage.
 */
export function addressSaved(view: CutoverView): boolean {
  if (view.engine_address !== undefined) return view.engine_address !== null;
  if (stageOf(view) !== "firstmate") return true;
  const v = view.can_switch;
  return v?.ok === true || v?.reason !== NO_ADDRESS_WORD;
}

/** The saved address as the field shows it: its label and its target; a part the Mac left empty is the word unknown. None saved is null. */
export function addressLine(view: CutoverView): { label: string; target: string } | null {
  const a = view.engine_address;
  if (a === undefined || a === null) return null;
  const part = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : UNKNOWN);
  return { label: part(a.label), target: part(a.target) };
}

/** The address can be changed only in the first stage: the trial and the cut-over run on it. */
export const canChangeAddress = (view: CutoverView): boolean => stageOf(view) === "firstmate";
export const ADDRESS_LOCKED = "Switch back to the first mate to change it.";

/** What follows a saved address: the field closes, and the Mac's view is read again. */
export function afterAddressSaved(h: { close: () => void; reload: () => void }): void {
  h.close();
  h.reload();
}

/** What Save sends: both parts, trimmed; nothing while either is empty. The Mac validates the rest and says why in its own sentence. */
export function submitAddress(target: string, label: string): { target: string; label: string } | null {
  const t = target.trim();
  const l = label.trim();
  return t === "" || l === "" ? null : { target: t, label: l };
}

/** How the captain's approval of the first task is known, as the Mac records it in the step's detail; each said quietly under the step. */
export const APPROVAL_NOTES: Readonly<Record<string, string>> = {
  "answer-recorded": "Approved by you in Kinas",
  "decision-closed-and-merged": "Merged after your approval (checked from the engine's own record)",
};

/** A step's `detail` is a JSON string or null: parsed defensively, to an object or nothing. It is never shown as it is. */
export function detailOf(step: { detail?: string | null } | null | undefined): Record<string, unknown> | null {
  const raw = step?.detail;
  if (typeof raw !== "string") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The quiet line for how the first task was approved; a basis this page does not know says nothing. */
export function approvalNote(step: { detail?: string | null } | null | undefined): string | null {
  const a = detailOf(step)?.approval;
  return typeof a === "string" && Object.hasOwn(APPROVAL_NOTES, a) ? APPROVAL_NOTES[a]! : null;
}

const START_FIRST = "Start the trial first.";

/** The old crew's own tables: the `crew_` ones and the Firstmate era's factory log. Every other table is the Mac's (readings, settings, the engine's). */
const isOldCrewTable = (table: string): boolean => /^crew_/.test(table) || table === "factory_events";

/** Rows gained since the backup, in all of the Mac's tables and in the old crew's alone: growth only (a shrunk table is the trial's own refusal, in its own sentence). */
function driftRows(view: CutoverView): { all: number; oldCrew: number } {
  const gained = { all: 0, oldCrew: 0 };
  for (const d of view.backup_drift ?? []) {
    const b = count(d.backup_rows);
    const l = count(d.live_rows);
    if (b === null || l === null || l <= b) continue;
    gained.all += l - b;
    if (isOldCrewTable(String(d.table))) gained.oldCrew += l - b;
  }
  return gained;
}

const rowsWord = (n: number) => `${n} ${n === 1 ? "row" : "rows"}`;
/** The line under the backup: what the Mac's store gained since, and, named apart, what the old crew added. */
function driftNote(g: { all: number; oldCrew: number }): string | null {
  if (g.all <= 0) return null;
  const base = `Since the backup, the Mac's store gained ${rowsWord(g.all)} (readings and settings; normal until the switch).`;
  return g.oldCrew > 0 ? `${base} The old crew added ${rowsWord(g.oldCrew)}.` : base;
}

/** The first-task step's `title` and `pr_url`, as the Mac wrote them into its detail; each only when it is a non-empty string. */
function firstTaskFacts(step: { detail?: string | null }): { title: string | null; pr: string | null } {
  const d = detailOf(step);
  const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? oneLine(v) : null);
  return { title: text(d?.title), pr: text(d?.pr_url) };
}

/** A row's meta line: its parts joined by a separator, only between parts. A missing, empty or blank part is dropped, so a separator never leads, trails or doubles. */
export function joinMeta(parts: ReadonlyArray<string | null | undefined>): string | null {
  const kept = parts.map((p) => (typeof p === "string" ? p.trim() : "")).filter((p) => p !== "");
  return kept.length === 0 ? null : kept.join(" · ");
}

/** What the first-task step says: the task's title (its id when the detail has none), its pull request, and when. Never the detail itself. */
function firstTaskWhen(first: { at: number; ref?: string | null; detail?: string | null }, when: (ms: number) => string): string {
  const { title, pr } = firstTaskFacts(first);
  const ref = typeof first.ref === "string" && first.ref.trim() !== "" ? oneLine(first.ref) : null;
  return joinMeta([title ?? ref, pr ? prLabel(pr) : null, when(first.at)]) ?? "";
}

/** The conditions of both lists, in the order the card draws them. `when` formats a time the way the page says times. */
export function conditionRows(view: CutoverView, when: (ms: number) => string): ConditionRow[] {
  const stage = stageOf(view);
  const steps = view.steps ?? ({} as CutoverView["steps"]);
  const backup = steps.backup ?? null;
  const first = steps.first_task ?? null;
  const reboot = steps.reboot_check ?? null;
  const drift = backup ? driftNote(driftRows(view)) : null;
  const open = count(view.old_open?.count);
  const saved = addressSaved(view);
  const finishRefusal = view.can_finish;
  // The Mac checks the engine's reading last, after the first task and the restart check: only a finish that can, or one refused for the reading, says anything of it.
  const reachable = stage === "cut-over" || (stage === "trial" && finishRefusal?.ok === true);
  const reachableWhy = typeof finishRefusal?.why === "string" ? oneLine(finishRefusal.why) : "";
  const onTrial = stage === "trial";
  const restartNote = reboot ? "" : oneLine(view.restart_check_note ?? "");
  const stepButton = (isDone: boolean, label: string) => (isDone || stage === "cut-over" ? null : label);
  const rows: ConditionRow[] = [
    {
      id: "backup",
      testid: "cutover-step-backup",
      group: "trial",
      label: "Backup of the Mac's store taken and verified (counts equal)",
      done: backup !== null,
      when: backup ? when(backup.at) : null,
      note: drift,
      names: [],
      action: backup ? null : "Take and verify the backup",
      enabled: backup === null,
    },
    {
      id: "address",
      testid: "cutover-step-address",
      group: "trial",
      label: "The engine's address is saved",
      done: saved,
      when: null,
      note: null,
      names: [],
      action: null,
      enabled: false,
    },
    {
      id: "open-items",
      testid: "cutover-open-items",
      group: "trial",
      label: `The old crew's open items: ${figure(open)}`,
      done: open === 0,
      when: null,
      note: null,
      names: [...(view.old_open?.names ?? [])],
      action: null,
      enabled: false,
    },
    {
      id: "first-task",
      testid: "cutover-step-first-task",
      group: "final",
      label: "The first real task finished through Hermes and Pi, and you approved it",
      done: first !== null,
      when: first ? firstTaskWhen(first, when) : null,
      note: first ? approvalNote(first) : onTrial || stage === "cut-over" ? null : START_FIRST,
      names: [],
      action: stepButton(first !== null, "Record the first task…"),
      enabled: onTrial && first === null,
    },
    {
      id: "reboot",
      testid: "cutover-step-reboot",
      group: "final",
      label: "Again after a lab restart",
      done: reboot !== null,
      when: reboot ? when(reboot.at) : null,
      note: reboot || stage === "cut-over" ? null : !onTrial ? START_FIRST : restartNote !== "" ? restartNote : null,
      names: [],
      action: stepButton(reboot !== null, "Record the restart check"),
      enabled: onTrial && reboot === null,
    },
    {
      id: "reachable",
      testid: "cutover-step-reachable",
      group: "final",
      label: "The engine answers",
      done: reachable,
      when: null,
      note: onTrial && finishRefusal?.reason === UNREACHABLE_WORD ? (reachableWhy !== "" ? reachableWhy : "The engine's last reading is not fresh.") : null,
      names: [],
      action: null,
      enabled: false,
    },
  ];
  // A trial that resumes a cut-over has only its own checks: the first task and the restart check are not asked again.
  return resumesCutOver(view) ? rows.filter((r) => r.group === "trial") : rows;
}

/** A primary button: off, with the refusal's own sentence as its reason, until the Mac says it can. An answer with no verdict keeps it off. */
function verdictState(v: CutoverVerdict | undefined): { enabled: boolean; reason: string | null } {
  if (v?.ok === true) return { enabled: true, reason: null };
  const why = typeof v?.why === "string" ? oneLine(v.why) : "";
  return { enabled: false, reason: why !== "" ? why : OPEN_PLAIN };
}
/** Start the trial. */
export const trialState = (view: CutoverView) => verdictState(view.can_switch);
/** Make the cut-over final. */
export const finishState = (view: CutoverView) => verdictState(view.can_finish);

/** The backup's folder: the row's, else the step's; the word unknown when neither names one. */
const backupRef = (view: CutoverView): string => view.backup_ref ?? view.steps?.backup?.ref ?? UNKNOWN;

/** What each dialog says: the consequence, and for the trial, when the old crew has open items, which and how many (hidden here, not closed). */
export function dialogSentences(kind: DialogKind, view: CutoverView): { main: string; open: string | null } {
  if (kind === "reboot") return { main: REBOOT_CONFIRM, open: null };
  if (kind === "switch-back") return { main: SWITCH_BACK_CONFIRM, open: null };
  if (kind === "finish") return { main: FINISH_CONFIRM, open: null };
  const tasks = view.archive?.tasks;
  const hidden = tasks === 0 ? "The old crew has no tasks to hide." : tasks === 1 ? "The old crew's 1 task is hidden here, not deleted, and counted in Settings." : `The old crew's ${figure(tasks)} tasks are hidden here, not deleted, and counted in Settings.`;
  const main = `The crew, Home and the Factory will show only the new engine. ${hidden} The old crew keeps running on the lab, untouched. Backup: ${backupRef(view)}. You can switch back at any time.`;
  const open = count(view.old_open?.count);
  if (open === null || open <= 0) return { main, open: null };
  const names = (view.old_open.names ?? []).join(", ");
  const tail = names !== "" ? `: ${names}` : "";
  return {
    main,
    open: open === 1 ? `1 old task is still open on the lab; it will be hidden here, not closed${tail}.` : `${open} old tasks are still open on the lab; they will be hidden here, not closed${tail}.`,
  };
}

/** `1 task`, `2 tasks`, `0 tasks`, `unknown tasks`: a figure the Mac gave with its noun in the right number; the word unknown is plural. */
const counted = (n: number | null | undefined, one: string, many: string): string => (typeof n === "number" && Number.isFinite(n) ? `${n} ${n === 1 ? one : many}` : `${UNKNOWN} ${many}`);

/** The line the card keeps from the trial on: hidden while on trial, archived after the cut-over, nothing before. */
export function archiveLine(view: CutoverView): string | null {
  const a = view.archive;
  const stage = stageOf(view);
  if (stage === "trial") return `Hidden while on trial: ${counted(a?.tasks, "task", "tasks")}, ${counted(a?.decisions, "decision", "decisions")}, ${counted(a?.factory_weeks, "Factory week", "Factory weeks")} of the old era (nothing is deleted). Backup at ${backupRef(view)}.`;
  if (stage === "cut-over") return `Archived: ${counted(a?.tasks, "task", "tasks")}, ${counted(a?.decisions, "decision", "decisions")}, ${counted(a?.factory_weeks, "Factory week", "Factory weeks")} (the old era; nothing is deleted). Backup at ${backupRef(view)}, verified (counts equal).`;
  return null;
}

export interface PreflightRow {
  table: string;
  before: string;
  after: string;
  /** Both counts are numbers and they are the same. */
  equal: boolean;
}

/** The pre-flight table: each table's count before and after the flip. A table seen on one side only is unknown on the other, and not equal. */
export function preflightRows(view: CutoverView): PreflightRow[] {
  const p = view.preflight;
  if (!p) return [];
  const after = new Map((p.after ?? []).map((r) => [r.table, r.rows] as const));
  const seen = new Set<string>();
  const rows: PreflightRow[] = [];
  for (const r of p.before ?? []) {
    seen.add(r.table);
    const b = count(r.rows);
    const a = after.has(r.table) ? count(after.get(r.table)) : null;
    rows.push({ table: r.table, before: figure(b), after: figure(a), equal: b !== null && a !== null && a === b });
  }
  for (const r of p.after ?? []) if (!seen.has(r.table)) rows.push({ table: r.table, before: UNKNOWN, after: figure(r.rows), equal: false });
  return rows;
}

export interface CandidateRow {
  id: string;
  title: string;
  pr: string;
}

/** The chooser's rows: the tasks the Mac says qualify, with their pull requests. None is the chooser's quiet line. */
export function candidateRows(view: CutoverView): CandidateRow[] {
  return (view.candidates ?? []).map((c) => ({ id: c.task_id, title: c.title, pr: c.pr_url ? prLabel(c.pr_url) : "no pull request given" }));
}

export type Outcome = { ok: true; kind: "done" | "already" } | { ok: false; text: string };

/** What a command's answer means: done and already succeed; a refusal is its sentence on one line (its code never shows); anything else is not a success. */
export function outcomeOf(r: CutoverResult): Outcome {
  if (r.outcome === "done" || r.outcome === "already") return { ok: true, kind: r.outcome };
  const why = typeof r.why === "string" ? oneLine(r.why) : "";
  return { ok: false, text: why !== "" ? why : REFUSED_PLAIN };
}

const BAD_REQUEST = "Kinas could not use that request, so it changed nothing.";

/**
 * What a rejected call says: a CrewError's own sentence, or one fixed line. A request the Mac found malformed (a `bad_` code, such as a task id it does not
 * know the shape of) is a generic line, never the code or the Mac's internal words. Nothing was changed either way.
 */
export function cutoverFailure(e: unknown): string {
  const code = e && typeof e === "object" && "code" in e && typeof (e as { code: unknown }).code === "string" ? (e as { code: string }).code : "";
  if (code.startsWith("bad_")) return BAD_REQUEST;
  const said = typeof e === "string" ? e : e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string" ? (e as { message: string }).message : "";
  const line = oneLine(said);
  return line !== "" ? line : UNREACHABLE;
}

/** The five commands, injected so the tests stand in for the Mac. */
export interface CutoverApi {
  backupStore: () => Promise<CutoverResult>;
  recordFirstTask: (taskId: string) => Promise<CutoverResult>;
  recordRebootCheck: () => Promise<CutoverResult>;
  setEngine: (to: "hermes" | "firstmate") => Promise<CutoverResult>;
  finishCutover: () => Promise<CutoverResult>;
  saveEngineAddress: (target: string, label: string) => Promise<CutoverResult>;
}

/** Each step as a call that never throws: a refusal or a failure comes back as the sentence the card shows. */
export function makeActions(api: CutoverApi) {
  const run = async (call: () => Promise<CutoverResult>): Promise<Outcome> => {
    try {
      return outcomeOf(await call());
    } catch (e) {
      return { ok: false, text: cutoverFailure(e) };
    }
  };
  return {
    backup: () => run(() => api.backupStore()),
    firstTask: (taskId: string) => run(() => api.recordFirstTask(taskId)),
    reboot: () => run(() => api.recordRebootCheck()),
    switchTo: (to: "hermes" | "firstmate") => run(() => api.setEngine(to)),
    finish: () => run(() => api.finishCutover()),
    saveAddress: (target: string, label: string) => run(() => api.saveEngineAddress(target, label)),
  };
}

export type DialogKind = "trial" | "finish" | "reboot" | "switch-back";

/** Which dialog each of the card's four buttons opens. `open` is the section's: it takes the kind and gives the handler. */
export function openers<T>(open: (kind: DialogKind) => T): { onReboot: T; onTrial: T; onFinish: T; onSwitchBack: T } {
  return { onReboot: open("reboot"), onTrial: open("trial"), onFinish: open("finish"), onSwitchBack: open("switch-back") };
}

/** The command a dialog's confirming button sends: the restart check records, the switch goes to Hermes, the way back goes to the first mate. */
export function dialogCall(actions: ReturnType<typeof makeActions>, kind: DialogKind): () => Promise<Outcome> {
  if (kind === "reboot") return () => actions.reboot();
  if (kind === "finish") return () => actions.finish();
  return () => actions.switchTo(kind === "trial" ? "hermes" : "firstmate");
}

/** Whether the pages must read the engine again after a dialog's command: a switch either way (the trial, the way back), not the restart check and not making it final. */
export const changesTheEngine = (kind: DialogKind): boolean => kind === "trial" || kind === "switch-back";

/** The refusal of the last press outside a dialog: shown under the card only while no dialog is open (a dialog says its own). */
export const visibleNotice = (asking: DialogKind | null, notice: string | null): string | null => (asking === null ? notice : null);

/**
 * The confirming button of a dialog, as one function that keeps its own gate: a second press while the call is on its way sends nothing (the same
 * rule as the model dialog). A success calls `done`; a refusal or failure keeps the dialog open and gives `problem` its sentence.
 */
export function makeConfirm(h: { call: () => Promise<Outcome>; sending: (on: boolean) => void; problem: (text: string | null) => void; done: () => void; alive: () => boolean }): () => Promise<void> {
  let inFlight = false;
  return async () => {
    if (inFlight) return;
    inFlight = true;
    h.sending(true);
    h.problem(null);
    try {
      const outcome = await h.call();
      if (!h.alive()) return;
      if (outcome.ok) h.done();
      else h.problem(outcome.text);
    } finally {
      inFlight = false;
      if (h.alive()) h.sending(false);
    }
  };
}

/**
 * A press outside a dialog (the backup, or a chosen first task), under the same one-at-a-time gate. A success closes the chooser; a refusal is the
 * line under the card; either way the Mac's view is read again.
 */
export function makePress(h: { sending: (on: boolean) => void; notice: (text: string | null) => void; chooser: (open: boolean) => void; reload: () => Promise<void>; alive: () => boolean }): (call: () => Promise<Outcome>) => Promise<void> {
  let inFlight = false;
  return async (call) => {
    if (inFlight) return;
    inFlight = true;
    h.sending(true);
    h.notice(null);
    try {
      const outcome = await call();
      if (!h.alive()) return;
      if (outcome.ok) h.chooser(false);
      else h.notice(outcome.text);
      await h.reload();
    } finally {
      inFlight = false;
      if (h.alive()) h.sending(false);
    }
  };
}

/** How often the open card asks the Mac again while something on it can change under the captain: the engine's reading and a task that merges. */
export const POLL_MS = 10_000;

/**
 * Whether the open card should keep asking: the page is in view and the move is not final, and the engine is on trial or the first task or the restart
 * check is still to come. A view not read yet is not polled (the page coming into view reads it). A trial that resumes a cut-over has nothing pending.
 */
export function needsPolling(view: CutoverView | null, active: boolean): boolean {
  if (!active || view === null) return false;
  const stage = stageOf(view);
  if (stage === "cut-over") return false;
  return stage === "trial" || (view.steps?.first_task ?? null) === null || (view.steps?.reboot_check ?? null) === null;
}

/**
 * One beat of the poll: loads the view unless a press or a dialog is sending (`skip`) or a load from an earlier beat is still on its way. A load that
 * fails frees the gate, so the next beat tries again.
 */
export function makePollTick(h: { load: () => Promise<void>; skip: () => boolean }): () => Promise<void> {
  let loading = false;
  return async () => {
    if (loading || h.skip()) return;
    loading = true;
    try {
      await h.load();
    } finally {
      loading = false;
    }
  };
}

/** The poll itself: `beat` every POLL_MS until the returned function stops it. The timers are injected, so a test holds the clock. */
export function startPoll(beat: () => void, timers: { set: (f: () => void, ms: number) => ReturnType<typeof setInterval>; clear: (h: ReturnType<typeof setInterval>) => void } = { set: (f, ms) => setInterval(f, ms), clear: (h) => clearInterval(h) }): () => void {
  const handle = timers.set(beat, POLL_MS);
  return () => timers.clear(handle);
}

/** The first-task chooser lists what the Mac says qualifies, and that goes stale: the view is read again first, and the list is drawn after. */
export async function openChooser(h: { reload: () => Promise<void>; show: (open: boolean) => void; alive: () => boolean }): Promise<void> {
  await h.reload();
  if (h.alive()) h.show(true);
}

/** What is on its way to the Mac from the card: a press, a dialog's confirm, the address. A beat of the poll waits while any is. */
export interface Sending {
  press: boolean;
  dialog: boolean;
  address: number;
}
export const pollWaits = (s: Sending): boolean => s.press || s.dialog || s.address > 0;

type Timers = Parameters<typeof startPoll>[1];

/**
 * What keeps the open card's view fresh, as one object the section holds for its life: `sending` is what the card has on its way to the Mac (the
 * section writes it), `poll(on)` starts or stops the beat (starting twice makes one interval), `stop()` ends it, and `open` is the chooser's reload-first.
 */
export function makeWatcher(h: { load: () => Promise<void>; timers?: Timers }) {
  const sending: Sending = { press: false, dialog: false, address: 0 };
  const tick = makePollTick({ load: h.load, skip: () => pollWaits(sending) });
  let stopBeat: (() => void) | null = null;
  const stop = () => {
    stopBeat?.();
    stopBeat = null;
  };
  return {
    sending,
    stop,
    poll(on: boolean) {
      if (!on) return stop();
      if (stopBeat === null) stopBeat = startPoll(() => void tick(), h.timers);
    },
    setPress: (on: boolean) => void (sending.press = on),
    setDialog: (on: boolean) => void (sending.dialog = on),
    /** A call to the Mac for the engine's address: counted while it is on its way, whatever it does. */
    async address<T>(call: () => Promise<T>): Promise<T> {
      sending.address += 1;
      try {
        return await call();
      } finally {
        sending.address -= 1;
      }
    },
    open: (show: (open: boolean) => void, alive: () => boolean) => openChooser({ reload: h.load, show, alive }),
  };
}
