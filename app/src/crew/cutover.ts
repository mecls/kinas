import type { CutoverResult, CutoverView } from "../api.ts";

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

export type ConditionId = "backup" | "first-task" | "reboot" | "open-items";
export interface ConditionRow {
  id: ConditionId;
  testid: string;
  label: string;
  /** Solid `--ok` dot when true, a ring when not. */
  done: boolean;
  /** When it was done, and the pull request for the first task. */
  when: string | null;
  /** One quiet line under it. */
  note: string | null;
  /** The old crew's open items, by name. */
  names: string[];
  /** The button's words, only while the step is not done. */
  action: string | null;
}

/** Rows the old crew added to the old tables since the backup: growth only (a shrunk table is the switch's own refusal, in its own sentence). */
function driftRows(view: CutoverView): number {
  let added = 0;
  for (const d of view.backup_drift ?? []) {
    const b = count(d.backup_rows);
    const l = count(d.live_rows);
    if (b !== null && l !== null && l > b) added += l - b;
  }
  return added;
}

/** The four conditions, in the order the mockup draws them. `when` formats a time the way the page says times. */
export function conditionRows(view: CutoverView, when: (ms: number) => string): ConditionRow[] {
  const steps = view.steps;
  const backup = steps.backup;
  const first = steps.first_task;
  const reboot = steps.reboot_check;
  const added = backup ? driftRows(view) : 0;
  const open = count(view.old_open?.count);
  const restartNote = reboot ? "" : oneLine(view.restart_check_note ?? "");
  return [
    {
      id: "backup",
      testid: "cutover-step-backup",
      label: "Backup of the Mac's store taken and verified (counts equal)",
      done: backup !== null,
      when: backup ? when(backup.at) : null,
      note: added > 0 ? `Since the backup the old crew added ${added} ${added === 1 ? "row" : "rows"} (this is normal until the switch).` : null,
      names: [],
      action: backup ? null : "Take and verify the backup",
    },
    {
      id: "first-task",
      testid: "cutover-step-first-task",
      label: "The first real task finished through Hermes and Pi, and you approved it",
      done: first !== null,
      when: first ? [first.ref ? prLabel(first.ref) : null, when(first.at)].filter((x) => x !== null).join(" · ") : null,
      note: null,
      names: [],
      action: first ? null : "Record the first task…",
    },
    {
      id: "reboot",
      testid: "cutover-step-reboot",
      label: "Again after a lab restart",
      done: reboot !== null,
      when: reboot ? when(reboot.at) : null,
      note: restartNote !== "" ? restartNote : null,
      names: [],
      action: reboot ? null : "Record the restart check",
    },
    {
      id: "open-items",
      testid: "cutover-open-items",
      label: `The old crew's open items: ${figure(open)}`,
      done: open === 0,
      when: null,
      note: null,
      names: [...(view.old_open?.names ?? [])],
      action: null,
    },
  ];
}

/** The primary button: off, with the refusal's own sentence as its reason, until the Mac says it can. An answer with no verdict keeps it off. */
export function switchState(view: CutoverView): { enabled: boolean; reason: string | null } {
  const v = view.can_switch;
  if (v?.ok === true) return { enabled: true, reason: null };
  const why = typeof v?.why === "string" ? oneLine(v.why) : "";
  return { enabled: false, reason: why !== "" ? why : OPEN_PLAIN };
}

/** The backup's folder: the row's, else the step's; the word unknown when neither names one. */
const backupRef = (view: CutoverView): string => view.backup_ref ?? view.steps?.backup?.ref ?? UNKNOWN;

/** The switch's confirmation (PRD §3.6): the consequence and the way back, then, when the old crew has open items, which and how many. */
export function confirmSentences(view: CutoverView): [string, string | null] {
  const main = `The crew, Home and the Factory will show only the new engine. The old crew's ${figure(view.archive?.tasks)} tasks are hidden, not deleted, and counted in Settings. Backup: ${backupRef(view)}. You can switch back.`;
  const open = count(view.old_open?.count);
  if (open === null || open <= 0) return [main, null];
  const names = (view.old_open.names ?? []).join(", ");
  const tail = names !== "" ? `: ${names}` : "";
  return [main, open === 1 ? `1 old task is still open; it will be hidden, not closed${tail}.` : `${open} old tasks are still open; they will be hidden, not closed${tail}.`];
}

/** The line the card keeps after the switch. */
export function archiveLine(view: CutoverView): string {
  const a = view.archive;
  return `Archived: ${figure(a?.tasks)} tasks, ${figure(a?.decisions)} decisions, ${figure(a?.factory_weeks)} Factory weeks (the old era; nothing is deleted). Backup at ${backupRef(view)}, verified (counts equal).`;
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

/** What a rejected call says: the Mac's own sentence, or one fixed line. Nothing was changed. */
export function cutoverFailure(e: unknown): string {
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
  };
}

export type DialogKind = "switch" | "reboot" | "switch-back";

/** The command a dialog's confirming button sends: the restart check records, the switch goes to Hermes, the way back goes to the first mate. */
export function dialogCall(actions: ReturnType<typeof makeActions>, kind: DialogKind): () => Promise<Outcome> {
  if (kind === "reboot") return () => actions.reboot();
  return () => actions.switchTo(kind === "switch" ? "hermes" : "firstmate");
}

/** Whether the pages must read the engine again after a dialog's command: a switch either way, not the restart check. */
export const changesTheEngine = (kind: DialogKind): boolean => kind !== "reboot";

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
