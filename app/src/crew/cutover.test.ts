import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CutoverResult, CutoverView } from "../api.ts";
import {
  ADDRESS_LOCKED,
  afterAddressSaved,
  addressLine,
  addressSaved,
  canChangeAddress,
  submitAddress,
  APPROVAL_NOTES,
  approvalNote,
  archiveLine,
  candidateRows,
  changesTheEngine,
  conditionRows,
  cutoverFailure,
  dialogCall,
  dialogSentences,
  finishState,
  GROUP_TITLES,
  makeActions,
  makeConfirm,
  makePress,
  needsPolling,
  openChooser,
  openers,
  POLL_MS,
  pollWaits,
  joinMeta,
  makePollTick,
  makeWatcher,
  startPoll,
  NOTE_BACKUP_SCOPE,
  NO_ADDRESS_WORD,
  NOTE_RESUMES,
  resumesCutOver,
  NOTE_STAYS_INSTALLED,
  NOTE_TRIAL,
  UNREACHABLE_WORD,
  outcomeOf,
  preflightRows,
  REBOOT_CONFIRM,
  stageWord,
  SWITCH_BACK_CONFIRM,
  trialState,
  visibleNotice,
  type CutoverApi,
  type Outcome,
} from "./cutover.ts";

// Settings → Cut-over, the words and the decisions (DESIGN.md 1.15, slice 11; build spec §26, two stages: the trial, then the cut-over). Pure: the card
// only draws them. Every number is the Mac's own; a figure it could not give is the word unknown, never zero; a refusal is its own sentence, never a code.

const at = (h: number, m: number) => Date.UTC(2026, 11, 9, h, m);
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const done = (h: number, m: number, ref: string | null = null) => ({ at: at(h, m), ref, detail: null });
/** The first-task step as the Mac records it: the task's id is the ref, and the detail holds the pull request (and, once Rust writes it, the title). */
const FIRST = { at: Date.UTC(2026, 11, 9, 9, 0), ref: "t_000000f0", detail: JSON.stringify({ task: "t_000000f0", title: "A hard task", pr_url: "https://github.com/example-owner/example-repo/pull/131", approval: "answer-recorded" }) };
const NONE = { backup: null, trial: null, first_task: null, reboot_check: null, cut_over: null };

const ADDRESS = { target: "engine@203.0.113.25", label: "lab" };
const view = (over: Partial<CutoverView> = {}): CutoverView => ({
  engine: "firstmate",
  stage: "firstmate",
  steps: { ...NONE },
  backup_ref: null,
  cut_over_at: null,
  old_open: { count: 0, names: [] },
  archive: { tasks: 214, decisions: 31, factory_weeks: 9 },
  candidates: [],
  backup_drift: [],
  preflight: null,
  can_switch: { ok: false, reason: "no-backup", why: "Take and verify the backup first." },
  can_finish: { ok: false, reason: "no-first-task", why: "The first real task is not recorded yet." },
  can_switch_back: false,
  restart_check_note: "Restart the engine on the lab, then press this once Kinas shows it back.",
  ...over,
});
/** Everything the trial needs: a backup and an address. */
const startable = (over: Partial<CutoverView> = {}) => view({ steps: { ...NONE, backup: done(8, 40, "/b/2026-12-09-engine-cutover") }, backup_ref: "/b/2026-12-09-engine-cutover", can_switch: { ok: true }, ...over });
/** On trial, with nothing of the second group yet. */
const trial = (over: Partial<CutoverView> = {}) =>
  startable({ engine: "hermes", stage: "trial", steps: { ...NONE, backup: done(8, 40, "/b/2026-12-09-engine-cutover"), trial: done(8, 50) }, can_switch_back: true, ...over });
/** On trial, with the first task and the restart check, ready to be made final. */
const finishable = (over: Partial<CutoverView> = {}) =>
  trial({
    steps: { backup: done(8, 40, "/b/2026-12-09-engine-cutover"), trial: done(8, 50), first_task: FIRST, reboot_check: done(9, 2), cut_over: null },
    can_finish: { ok: true },
    ...over,
  });
const final = (over: Partial<CutoverView> = {}) =>
  finishable({ stage: "cut-over", cut_over_at: at(10, 0), steps: { ...finishable().steps, cut_over: done(10, 0) }, ...over });

const byId = (v: CutoverView, id: string) => conditionRows(v, time).find((r) => r.id === id)!;

describe("the stage", () => {
  test("its three words", () => {
    expect(stageWord(view())).toBe("Not started");
    expect(stageWord(trial())).toBe("On trial");
    expect(stageWord(final())).toBe("Cut over");
  });
  test("a stage the Mac did not give is the first, never a pretended one", () => expect(stageWord(view({ stage: undefined as never }))).toBe("Not started"));
});

describe("the conditions, in two groups", () => {
  test("six rows, in order, the first three to start the trial and the rest to make it final", () => {
    const rows = conditionRows(view(), time);
    expect(rows.map((r) => r.id)).toEqual(["backup", "address", "open-items", "first-task", "reboot", "reachable"]);
    expect(rows.map((r) => r.group)).toEqual(["trial", "trial", "trial", "final", "final", "final"]);
    expect(rows.map((r) => r.testid)).toEqual(["cutover-step-backup", "cutover-step-address", "cutover-open-items", "cutover-step-first-task", "cutover-step-reboot", "cutover-step-reachable"]);
    expect(GROUP_TITLES).toEqual({ trial: "To start the trial", final: "To make it final" });
  });
  test("labels", () => {
    expect(byId(view(), "backup").label).toBe("Backup of the Mac's store taken and verified (counts equal)");
    expect(byId(view(), "address").label).toBe("The engine's address is saved");
    expect(byId(view(), "first-task").label).toBe("The first real task finished through Hermes and Pi, and you approved it");
    expect(byId(view(), "reboot").label).toBe("Again after a lab restart");
    expect(byId(view(), "reachable").label).toBe("The engine answers");
  });
  test("not started with nothing: only the backup has a button that works; the other two are off until the trial", () => {
    const rows = conditionRows(view(), time);
    expect(rows.map((r) => r.done)).toEqual([false, true, true, false, false, false]);
    expect(rows.map((r) => r.action)).toEqual(["Take and verify the backup", null, null, "Record the first task…", "Record the restart check", null]);
    expect(rows.map((r) => r.enabled)).toEqual([true, false, false, false, false, false]);
    expect(byId(view(), "first-task").note).toBe("Start the trial first.");
    expect(byId(view(), "reboot").note).toBe("Start the trial first.");
  });
  test("during the trial the first task and the restart check can be recorded", () => {
    const rows = conditionRows(trial(), time);
    expect(byId(trial(), "first-task")).toMatchObject({ action: "Record the first task…", enabled: true, note: null });
    expect(byId(trial(), "reboot")).toMatchObject({ action: "Record the restart check", enabled: true, note: "Restart the engine on the lab, then press this once Kinas shows it back." });
    expect(rows.find((r) => r.id === "backup")!.done).toBe(true);
  });
  test("after the cut-over no step offers a button", () => expect(conditionRows(final(), time).map((r) => r.action)).toEqual([null, null, null, null, null, null]));
  test("done steps say when, and the first task its pull request", () => {
    const rows = conditionRows(finishable(), time);
    expect(rows.map((r) => r.done)).toEqual([true, true, true, true, true, true]);
    expect(rows.map((r) => r.action)).toEqual([null, null, null, null, null, null]);
    expect(byId(finishable(), "backup").when).toBe("08:40");
    expect(byId(finishable(), "first-task").when).toBe("A hard task · PR #131 · 09:00");
    expect(byId(finishable(), "reboot").when).toBe("09:02");
  });
  test("without a title in the detail the task's id stands in; without a pull request there is none; never the raw JSON", () => {
    const step = (detail: string | null, ref: string | null = "t_000000f0") => trial({ steps: { ...NONE, first_task: { at: at(9, 0), ref, detail } } });
    expect(byId(step(JSON.stringify({ pr_url: "https://github.com/example-owner/example-repo/pull/12" })), "first-task").when).toBe("t_000000f0 · PR #12 · 09:00");
    expect(byId(step(JSON.stringify({ title: "A hard task" })), "first-task").when).toBe("A hard task · 09:00");
    expect(byId(step(null), "first-task").when).toBe("t_000000f0 · 09:00");
    expect(byId(step(null, null), "first-task").when).toBe("09:00");
    for (const d of ["{broken", "[1]", "7", JSON.stringify({ title: 5, pr_url: {} }), JSON.stringify({ title: "  ", pr_url: "" })]) {
      const w = byId(step(d), "first-task").when!;
      expect(w, d).toBe("t_000000f0 · 09:00");
    }
  });
  test("a pull request address that is not a pull request's is shown as it is", () => expect(byId(trial({ steps: { ...NONE, first_task: { at: at(9, 0), ref: "t_1", detail: JSON.stringify({ title: "T", pr_url: "example-pr" }) } } }), "first-task").when).toBe("T · example-pr · 09:00"));
  test("a title is one line and no longer than a line should be", () => {
    const long = byId(trial({ steps: { ...NONE, first_task: { at: at(9, 0), ref: "t_1", detail: JSON.stringify({ title: `A\n  hard ${"x".repeat(400)}` }) } } }), "first-task").when!;
    expect(long).not.toContain("\n");
    expect(long.length).toBeLessThan(300);
  });
  test("the restart check's note shows only while it is not done, during the trial", () => {
    expect(byId(finishable(), "reboot").note).toBeNull();
    expect(byId(trial({ restart_check_note: "  " }), "reboot").note).toBeNull();
  });
  test("the engine's address: saved unless the trial's refusal says it is not; the field, not a note, is where it is set", () => {
    expect(byId(startable(), "address")).toMatchObject({ done: true, note: null });
    const missing = view({ can_switch: { ok: false, reason: "no-address", why: "No engine address is saved yet." } });
    expect(byId(missing, "address")).toMatchObject({ done: false, note: null });
    expect(byId(view({ can_switch: { ok: false, reason: "no-backup", why: "x" } }), "address").done).toBe(true);
  });
  test("on trial or after, the address is saved whatever the refusal says", () => expect(byId(trial({ can_switch: { ok: false, reason: "no-address" } }), "address").done).toBe(true));
  test("the engine answers: done only on trial and only when the Mac says the whole finish can be made (it checks the reading last)", () => {
    expect(byId(view(), "reachable")).toMatchObject({ done: false, note: null });
    expect(byId(finishable(), "reachable").done).toBe(true);
    expect(byId(final(), "reachable").done).toBe(true);
    expect(byId(trial(), "reachable")).toMatchObject({ done: false, note: null });
    expect(byId(trial({ can_finish: { ok: false, reason: "no-reboot-check", why: "x" } }), "reachable")).toMatchObject({ done: false, note: null });
  });
  test("when the Mac refuses the finish for the reading, its sentence is the note", () => {
    const down = trial({ can_finish: { ok: false, reason: "engine-unreachable", why: "The engine could not be reached just now, so its last reading is out of date. Try again in a minute." } });
    expect(byId(down, "reachable")).toMatchObject({ done: false, note: "The engine could not be reached just now, so its last reading is out of date. Try again in a minute." });
    expect(byId(trial({ can_finish: { ok: false, reason: "engine-unreachable" } }), "reachable").note).toBe("The engine's last reading is not fresh.");
  });
  test("the same word before the trial is not drawn as a note", () => expect(byId(view({ can_finish: { ok: false, reason: "engine-unreachable", why: "x" } }), "reachable").note).toBeNull());
  test("the old crew's open items: the count and the names, never blocking (its dot is the ring only while some are open)", () => {
    const rows = conditionRows(view({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } }), time);
    const r = rows.find((x) => x.id === "open-items")!;
    expect(r.label).toBe("The old crew's open items: 3");
    expect(r.names).toEqual(["old-a", "old-b", "old-c"]);
    expect(r.done).toBe(false);
    expect(byId(view(), "open-items").label).toBe("The old crew's open items: 0");
  });
  test("an open-items count the Mac did not give is the word unknown, not zero", () => {
    const broken = view({ old_open: { count: undefined as unknown as number, names: [] } });
    expect(byId(broken, "open-items").label).toBe("The old crew's open items: unknown");
    expect(byId(broken, "open-items").done).toBe(false);
  });
  test("since the backup the Mac's store gained N rows (readings and settings), and the old crew's share is named separately", () => {
    const drift = [
      { table: "crew_tasks", backup_rows: 214, live_rows: 217 },
      { table: "crew_decisions", backup_rows: 31, live_rows: 31 },
      { table: "factory_events", backup_rows: 900, live_rows: 902 },
      { table: "settings", backup_rows: 10, live_rows: 12 },
      { table: "engine_readings", backup_rows: 5, live_rows: 9 },
    ];
    expect(byId(startable({ backup_drift: drift }), "backup").note).toBe("Since the backup, the Mac's store gained 11 rows (readings and settings; normal until the switch). The old crew added 5 rows.");
  });
  test("with no table of the old crew in it, the old crew is not named", () => {
    const note = byId(startable({ backup_drift: [{ table: "settings", backup_rows: 1, live_rows: 3 }, { table: "engine_readings", backup_rows: 0, live_rows: 1 }] }), "backup").note;
    expect(note).toBe("Since the backup, the Mac's store gained 3 rows (readings and settings; normal until the switch).");
  });
  test("one row is singular, in both sentences; nothing grew is no line; a table that shrank is not a gain", () => {
    expect(byId(startable({ backup_drift: [{ table: "crew_tasks", backup_rows: 1, live_rows: 2 }] }), "backup").note).toBe("Since the backup, the Mac's store gained 1 row (readings and settings; normal until the switch). The old crew added 1 row.");
    expect(byId(startable({ backup_drift: [] }), "backup").note).toBeNull();
    expect(byId(startable({ backup_drift: [{ table: "t", backup_rows: 4, live_rows: 4 }] }), "backup").note).toBeNull();
    expect(byId(startable({ backup_drift: [{ table: "crew_tasks", backup_rows: 4, live_rows: 3 }] }), "backup").note).toBeNull();
  });
  test("the old crew's tables are the crew_ tables and the factory events, and no other table with a similar name", () => {
    const old = (table: string) => byId(startable({ backup_drift: [{ table, backup_rows: 0, live_rows: 2 }] }), "backup").note!.includes("The old crew added");
    for (const t of ["crew_tasks", "crew_decisions", "crew_workers", "factory_events"]) expect(old(t), t).toBe(true);
    for (const t of ["engine_tasks", "settings", "crewmates", "my_crew_x", "factory_events_x", "engine_crew_notes"]) expect(old(t), t).toBe(false);
  });
  test("with no backup there is no drift line even if the Mac sent some", () => expect(byId(view({ backup_drift: [{ table: "t", backup_rows: 1, live_rows: 9 }] }), "backup").note).toBeNull());
});

describe("a trial after a cut-over", () => {
  const back = (over: Partial<CutoverView> = {}) => startable({ stage: "firstmate", cut_over_at: at(10, 0), steps: { ...finishable().steps, trial: null, cut_over: step10() }, can_finish: { ok: false, reason: "not-on-trial", why: "Start the trial first." }, ...over });
  function step10() {
    return done(10, 0);
  }
  test("it resumes as cut over: only the trial's own checks are listed, and the first task and the restart check are not asked again", () => {
    expect(resumesCutOver(back())).toBe(true);
    expect(conditionRows(back(), time).map((r) => r.id)).toEqual(["backup", "address", "open-items"]);
    expect(conditionRows(back(), time).map((r) => r.group)).toEqual(["trial", "trial", "trial"]);
  });
  test("a first-stage view with no cut-over recorded is the whole list", () => {
    expect(resumesCutOver(startable())).toBe(false);
    expect(conditionRows(startable(), time)).toHaveLength(6);
  });
  test("a trial or a cut over in progress is not a resumption", () => {
    expect(resumesCutOver(trial({ cut_over_at: at(10, 0) }))).toBe(false);
    expect(resumesCutOver(final())).toBe(false);
  });
  test("the note says so", () => expect(NOTE_RESUMES).toBe("The cut-over was made final before. Starting the trial again resumes it as cut over: no first task or restart check to repeat."));
  test("the trial's own button still follows can_switch", () => {
    expect(trialState(back()).enabled).toBe(true);
    expect(trialState(back({ can_switch: { ok: false, reason: "no-backup", why: "Take a new backup." } }))).toEqual({ enabled: false, reason: "Take a new backup." });
  });
});

describe("the two primary buttons", () => {
  test("Start the trial: off with the refusal's own sentence while a condition is open", () => expect(trialState(view())).toEqual({ enabled: false, reason: "Take and verify the backup first." }));
  test("Start the trial: on, with no reason, when the Mac says it can", () => expect(trialState(startable())).toEqual({ enabled: true, reason: null }));
  test("a refusal with no sentence still says something in plain words, never a code", () => {
    const s = trialState(view({ can_switch: { ok: false, reason: "no-backup" } }));
    expect(s).toEqual({ enabled: false, reason: "A condition above is not met yet." });
    expect(s.reason).not.toContain("no-backup");
  });
  test("an answer that carries no verdict at all keeps it off", () => {
    expect(trialState(view({ can_switch: undefined as never })).enabled).toBe(false);
    expect(finishState(view({ can_finish: undefined as never })).enabled).toBe(false);
  });
  test("Make final: off with its own sentence, on when the Mac says so", () => {
    expect(finishState(trial({ can_finish: { ok: false, reason: "no-reboot-check", why: "The restart check is not recorded yet." } }))).toEqual({ enabled: false, reason: "The restart check is not recorded yet." });
    expect(finishState(finishable())).toEqual({ enabled: true, reason: null });
  });
  test("the two verdicts are read apart: a finish that can does not enable the trial", () => {
    expect(trialState(view({ can_finish: { ok: true } })).enabled).toBe(false);
    expect(finishState(view({ can_switch: { ok: true } })).enabled).toBe(false);
  });
  test("a refusal with no sentence for the finish is the same plain words", () => expect(finishState(trial({ can_finish: { ok: false, reason: "no-first-task" } })).reason).toBe("A condition above is not met yet."));
});

describe("the dialogs' sentences", () => {
  test("the trial names the consequences, that the old crew runs on, the backup and the way back", () => {
    const { main, open } = dialogSentences("trial", startable());
    expect(main).toBe(
      "The crew, Home and the Factory will show only the new engine. The old crew's 214 tasks are hidden here, not deleted, and counted in Settings. The old crew keeps running on the lab, untouched. Backup: /b/2026-12-09-engine-cutover. You can switch back at any time.",
    );
    expect(open).toBeNull();
  });
  test("with old tasks still open it names them and the count, says on the lab, hidden here, not closed", () => {
    expect(dialogSentences("trial", startable({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } })).open).toBe("3 old tasks are still open on the lab; they will be hidden here, not closed: old-a, old-b, old-c.");
  });
  test("one open task is said in the singular", () => expect(dialogSentences("trial", startable({ old_open: { count: 1, names: ["old-a"] } })).open).toBe("1 old task is still open on the lab; it will be hidden here, not closed: old-a."));
  test("a count above the names the Mac gave still says the count, and the names it has", () => expect(dialogSentences("trial", startable({ old_open: { count: 5, names: ["old-a", "old-b"] } })).open).toBe("5 old tasks are still open on the lab; they will be hidden here, not closed: old-a, old-b."));
  test("no old tasks: it says there are none to hide, not '0 tasks'; one is singular", () => {
    const none = dialogSentences("trial", startable({ archive: { tasks: 0, decisions: 0, factory_weeks: 0 } })).main;
    expect(none).toBe("The crew, Home and the Factory will show only the new engine. The old crew has no tasks to hide. The old crew keeps running on the lab, untouched. Backup: /b/2026-12-09-engine-cutover. You can switch back at any time.");
    expect(none).not.toContain("0 tasks");
    const one = dialogSentences("trial", startable({ archive: { tasks: 1, decisions: 0, factory_weeks: 0 } })).main;
    expect(one).toContain("The old crew's 1 task is hidden here, not deleted, and counted in Settings.");
    expect(one).not.toContain("1 tasks");
  });
  test("a backup the Mac did not name is the word unknown, and a task count it did not give too", () => {
    const { main } = dialogSentences("trial", startable({ backup_ref: null, steps: { ...NONE, backup: done(8, 40, null) }, archive: { tasks: undefined as unknown as number, decisions: 1, factory_weeks: 1 } }));
    expect(main).toContain("The old crew's unknown tasks are hidden");
    expect(main).toContain("Backup: unknown.");
  });
  test("the finish says what it records and that the way back stays", () => {
    expect(dialogSentences("finish", trial())).toEqual({
      main: "This records the cut-over as final: the first real task and the restart check are done, and the engine answers. The old crew stays installed, and you can still switch back to it.",
      open: null,
    });
  });
  test("the restart check and the way back have their own fixed sentences", () => {
    expect(REBOOT_CONFIRM).toBe("You saw the engine come back by itself and an in-flight task shown interrupted.");
    expect(SWITCH_BACK_CONFIRM).toBe("The old crew's tasks show again; the new engine's tasks are hidden, not deleted.");
    expect(dialogSentences("reboot", view())).toEqual({ main: REBOOT_CONFIRM, open: null });
    expect(dialogSentences("switch-back", trial())).toEqual({ main: SWITCH_BACK_CONFIRM, open: null });
  });
  test("the notes", () => {
    expect(NOTE_STAYS_INSTALLED).toBe("The old crew stays installed and can be switched back to until its code is removed.");
    expect(NOTE_BACKUP_SCOPE).toBe("Backing up here covers the Mac's store only; the old crew's own state on the lab is not touched.");
    expect(NOTE_TRIAL).toBe("On trial, the Mac shows only the new engine. The old crew still runs on the lab, untouched.");
  });
});

describe("the archive line and its table", () => {
  test("on trial: hidden, not archived, and the backup is named without claiming more", () => {
    expect(archiveLine(trial())).toBe("Hidden while on trial: 214 tasks, 31 decisions, 9 Factory weeks of the old era (nothing is deleted). Backup at /b/2026-12-09-engine-cutover.");
  });
  test("after the cut-over: the exact line, with the Mac's numbers", () => {
    expect(archiveLine(final())).toBe("Archived: 214 tasks, 31 decisions, 9 Factory weeks (the old era; nothing is deleted). Backup at /b/2026-12-09-engine-cutover, verified (counts equal).");
  });
  test("before the trial there is no line", () => expect(archiveLine(startable())).toBeNull());
  test("a figure the Mac did not give is unknown, not zero, at either stage", () => {
    const gone = { archive: { tasks: null as unknown as number, decisions: 31, factory_weeks: undefined as unknown as number }, backup_ref: null, steps: { ...finishable().steps, backup: null } };
    expect(archiveLine(final(gone))).toBe("Archived: unknown tasks, 31 decisions, unknown Factory weeks (the old era; nothing is deleted). Backup at unknown, verified (counts equal).");
    expect(archiveLine(trial(gone))).toBe("Hidden while on trial: unknown tasks, 31 decisions, unknown Factory weeks of the old era (nothing is deleted). Backup at unknown.");
  });
  test("one is singular and zero is plural on the archive lines, at both stages", () => {
    const one = { archive: { tasks: 1, decisions: 1, factory_weeks: 1 } };
    expect(archiveLine(final(one))).toBe("Archived: 1 task, 1 decision, 1 Factory week (the old era; nothing is deleted). Backup at /b/2026-12-09-engine-cutover, verified (counts equal).");
    expect(archiveLine(trial(one))).toBe("Hidden while on trial: 1 task, 1 decision, 1 Factory week of the old era (nothing is deleted). Backup at /b/2026-12-09-engine-cutover.");
    expect(archiveLine(final({ archive: { tasks: 0, decisions: 0, factory_weeks: 0 } }))).toContain("Archived: 0 tasks, 0 decisions, 0 Factory weeks");
  });
  test("a number that is not a number (NaN) is unknown too", () => expect(archiveLine(final({ archive: { tasks: Number.NaN, decisions: 1, factory_weeks: 1 } }))).toContain("Archived: unknown tasks, 1 decision"));
  test("a real zero is a zero", () => expect(archiveLine(final({ archive: { tasks: 0, decisions: 0, factory_weeks: 0 } }))).toContain("Archived: 0 tasks, 0 decisions, 0 Factory weeks"));
  test("the backup's folder comes from the step when the row has none", () => expect(archiveLine(final({ backup_ref: null, steps: { ...finishable().steps, backup: done(8, 40, "/b/step-ref") } }))).toContain("Backup at /b/step-ref,"));
  const pre = { before: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }], after: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }] };
  test("the pre-flight table: each table's count before and after, and whether they are equal", () => {
    expect(preflightRows(trial({ preflight: pre }))).toEqual([
      { table: "crew_tasks", before: "214", after: "214", equal: true },
      { table: "crew_decisions", before: "31", after: "31", equal: true },
    ]);
  });
  test("a table that moved is marked unequal, and one missing on a side is unknown there", () => {
    expect(preflightRows(trial({ preflight: { before: [{ table: "a", rows: 2 }, { table: "b", rows: 5 }], after: [{ table: "a", rows: 3 }, { table: "c", rows: 1 }] } }))).toEqual([
      { table: "a", before: "2", after: "3", equal: false },
      { table: "b", before: "5", after: "unknown", equal: false },
      { table: "c", before: "unknown", after: "1", equal: false },
    ]);
  });
  test("a table with no count on either side is unknown on both and not equal", () => {
    expect(preflightRows(trial({ preflight: { before: [{ table: "a", rows: undefined as unknown as number }], after: [{ table: "a", rows: undefined as unknown as number }] } }))).toEqual([{ table: "a", before: "unknown", after: "unknown", equal: false }]);
  });
  test("no pre-flight recorded: no rows", () => expect(preflightRows(trial({ preflight: null }))).toEqual([]));
});

describe("the first-task chooser", () => {
  test("one row per candidate with its title and pull request; none says nothing qualifies", () => {
    expect(candidateRows(view({ candidates: [{ task_id: "t-1", title: "Fix the example", pr_url: "https://github.com/example-owner/example-repo/pull/12" }, { task_id: "t-2", title: "Other", pr_url: null }] }))).toEqual([
      { id: "t-1", title: "Fix the example", pr: "PR #12" },
      { id: "t-2", title: "Other", pr: "no pull request given" },
    ]);
    expect(candidateRows(view())).toEqual([]);
  });
});

describe("what a command's answer says", () => {
  test("done and already are a success, quietly", () => {
    expect(outcomeOf({ outcome: "done" })).toEqual({ ok: true, kind: "done" });
    expect(outcomeOf({ outcome: "already" })).toEqual({ ok: true, kind: "already" });
  });
  test("a refusal is its own sentence, on one line, with no code in it", () => {
    const o = outcomeOf({ outcome: "refused", reason: "no-first-task", why: "No real task is recorded\n yet." });
    expect(o).toEqual({ ok: false, text: "No real task is recorded yet." });
  });
  test("a refusal with no sentence is a fixed one, never the code", () => {
    expect(outcomeOf({ outcome: "refused", reason: "backup-shrunk" })).toEqual({ ok: false, text: "The Mac refused, and changed nothing." });
  });
  test("an answer of a kind not known is not a success", () => {
    expect(outcomeOf({ outcome: "mystery" } as unknown as CutoverResult).ok).toBe(false);
  });
  test("a door failure is the Mac's sentence, or one fixed line", () => {
    expect(cutoverFailure({ code: "internal", message: "  The store is busy.  " })).toBe("The store is busy.");
    expect(cutoverFailure({})).toBe("Could not reach the Mac's store. Nothing was changed.");
    expect(cutoverFailure("plain string")).toBe("plain string");
  });
});

describe("the actions call the Mac's commands", () => {
  const fake = (result: CutoverResult = { outcome: "done" }) => {
    const calls: string[] = [];
    const api: CutoverApi = {
      backupStore: async () => (calls.push("backup"), result),
      recordFirstTask: async (id) => (calls.push(`first:${id}`), result),
      recordRebootCheck: async () => (calls.push("reboot"), result),
      setEngine: async (to) => (calls.push(`engine:${to}`), result),
      finishCutover: async () => (calls.push("finish"), result),
      saveEngineAddress: async (t, l) => (calls.push(`address:${t}:${l}`), result),
    };
    return { calls, actions: makeActions(api) };
  };
  test("record the first task is called with the chosen id, and with nothing else", async () => {
    const { calls, actions } = fake();
    expect(await actions.firstTask("t-42")).toEqual({ ok: true, kind: "done" });
    expect(calls).toEqual(["first:t-42"]);
  });
  test("each other step calls its own command", async () => {
    const { calls, actions } = fake();
    await actions.backup();
    await actions.reboot();
    await actions.switchTo("hermes");
    await actions.switchTo("firstmate");
    await actions.finish();
    expect(calls).toEqual(["backup", "reboot", "engine:hermes", "engine:firstmate", "finish"]);
  });
  test("a refusal comes back as its sentence, not thrown", async () => {
    const { actions } = fake({ outcome: "refused", reason: "counts-moved", why: "A count moved during the switch, so nothing was changed." });
    expect(await actions.switchTo("hermes")).toEqual({ ok: false, text: "A count moved during the switch, so nothing was changed." });
  });
  test("a rejected call comes back as the failure's sentence, not thrown", async () => {
    const actions = makeActions({
      backupStore: async () => Promise.reject({ code: "internal", message: "The backup folder could not be made." }),
      recordFirstTask: async () => ({ outcome: "done" }),
      recordRebootCheck: async () => ({ outcome: "done" }),
      setEngine: async () => ({ outcome: "done" }),
      finishCutover: async () => ({ outcome: "done" }),
      saveEngineAddress: async () => ({ outcome: "done" }),
    });
    expect(await actions.backup()).toEqual({ ok: false, text: "The backup folder could not be made." });
  });
});

describe("which command a dialog sends, and what follows", () => {
  const spy = () => {
    const calls: string[] = [];
    const api: CutoverApi = {
      backupStore: async () => (calls.push("backup"), { outcome: "done" }),
      recordFirstTask: async (id) => (calls.push(`first:${id}`), { outcome: "done" }),
      recordRebootCheck: async () => (calls.push("reboot"), { outcome: "done" }),
      setEngine: async (to) => (calls.push(`engine:${to}`), { outcome: "done" }),
      finishCutover: async () => (calls.push("finish"), { outcome: "done" }),
      saveEngineAddress: async () => ({ outcome: "done" }),
    };
    return { calls, actions: makeActions(api) };
  };
  test("the trial goes to Hermes, the way back to the first mate, the restart check records, the finish finishes", async () => {
    const { calls, actions } = spy();
    await dialogCall(actions, "trial")();
    await dialogCall(actions, "switch-back")();
    await dialogCall(actions, "reboot")();
    await dialogCall(actions, "finish")();
    expect(calls).toEqual(["engine:hermes", "engine:firstmate", "reboot", "finish"]);
  });
  test("the pages read the engine again after a switch either way, not after the restart check or the finish", () => {
    expect(changesTheEngine("trial")).toBe(true);
    expect(changesTheEngine("switch-back")).toBe(true);
    expect(changesTheEngine("reboot")).toBe(false);
    expect(changesTheEngine("finish")).toBe(false);
  });
  test("a press's refusal shows under the card only while no dialog is open", () => {
    expect(visibleNotice(null, "no")).toBe("no");
    expect(visibleNotice("trial", "no")).toBeNull();
    expect(visibleNotice(null, null)).toBeNull();
  });
});

describe("which dialog each button opens", () => {
  test("the restart check, the trial, making it final and the way back each open their own", () => {
    expect(openers((k) => k)).toEqual({ onReboot: "reboot", onTrial: "trial", onFinish: "finish", onSwitchBack: "switch-back" });
  });
});

describe("the confirming button's gate and outcomes", () => {
  const harness = (outcome: () => Promise<Outcome>) => {
    const log: string[] = [];
    let calls = 0;
    const confirm = makeConfirm({
      call: () => (calls++, outcome()),
      sending: (on) => log.push(`sending:${on}`),
      problem: (t) => log.push(`problem:${t}`),
      done: () => log.push("done"),
      alive: () => true,
    });
    return { log, confirm, calls: () => calls };
  };
  test("a success closes it (done) and clears the sending mark", async () => {
    const h = harness(async () => ({ ok: true, kind: "done" }));
    await h.confirm();
    expect(h.log).toEqual(["sending:true", "problem:null", "done", "sending:false"]);
  });
  test("a refusal keeps it open with the sentence, and never calls done", async () => {
    const h = harness(async () => ({ ok: false, text: "A count moved." }));
    await h.confirm();
    expect(h.log).toEqual(["sending:true", "problem:null", "problem:A count moved.", "sending:false"]);
    expect(h.log).not.toContain("done");
  });
  test("a second press while the call is on its way sends nothing", async () => {
    let release: (o: Outcome) => void = () => {};
    let n = 0;
    const h = harness(() => (n++ === 0 ? new Promise<Outcome>((r) => (release = r)) : Promise.resolve<Outcome>({ ok: true, kind: "done" })));
    const first = h.confirm();
    await h.confirm();
    await h.confirm();
    expect(h.calls()).toBe(1);
    release({ ok: true, kind: "done" });
    await first;
    expect(h.log.filter((l) => l === "done")).toEqual(["done"]);
    await h.confirm();
    expect(h.calls()).toBe(2);
  });
  test("when the dialog is gone before the answer, nothing is set", async () => {
    const log: string[] = [];
    const confirm = makeConfirm({ call: async () => ({ ok: true, kind: "done" }), sending: (o) => log.push(`s:${o}`), problem: () => log.push("p"), done: () => log.push("done"), alive: () => false });
    await confirm();
    expect(log).toEqual(["s:true", "p"]);
  });
});

describe("a press outside a dialog", () => {
  const harness = (reloads: string[] = []) => {
    const log: string[] = [];
    const press = makePress({
      sending: (on) => log.push(`sending:${on}`),
      notice: (t) => log.push(`notice:${t}`),
      chooser: (open) => log.push(`chooser:${open}`),
      reload: async () => void reloads.push("reload"),
      alive: () => true,
    });
    return { log, press, reloads };
  };
  test("a success closes the chooser and reads the Mac's view again", async () => {
    const h = harness();
    await h.press(async () => ({ ok: true, kind: "done" }));
    expect(h.log).toEqual(["sending:true", "notice:null", "chooser:false", "sending:false"]);
    expect(h.reloads).toEqual(["reload"]);
  });
  test("a refusal is the notice, keeps the chooser, and reads the view again", async () => {
    const h = harness();
    await h.press(async () => ({ ok: false, text: "Not finished." }));
    expect(h.log).toEqual(["sending:true", "notice:null", "notice:Not finished.", "sending:false"]);
    expect(h.reloads).toEqual(["reload"]);
  });
  test("one press at a time", async () => {
    const h = harness();
    let release: (o: Outcome) => void = () => {};
    const first = h.press(() => new Promise<Outcome>((r) => (release = r)));
    let second = 0;
    await h.press(async () => (second++, { ok: true, kind: "done" }));
    expect(second).toBe(0);
    release({ ok: true, kind: "done" });
    await first;
  });
});

describe("the Mac's words the card relies on, pinned (engine_cutover.rs)", () => {
  test("the word that means no engine address is saved, and the one for a reading that is not fresh", () => {
    expect(NO_ADDRESS_WORD).toBe("no-address");
    expect(UNREACHABLE_WORD).toBe("engine-unreachable");
  });
  test("the trial's verdict says no address with its one word, and any other word is not that", () => {
    expect(addressSaved(view({ can_switch: { ok: false, reason: "no-address", why: "x" } }))).toBe(false);
    for (const reason of ["no-backup", "backup-shrunk", "counts-moved", "already", "engine-unreachable", "no-engine-address", undefined]) expect(addressSaved(view({ can_switch: { ok: false, reason, why: "x" } })), String(reason)).toBe(true);
    expect(addressSaved(view({ can_switch: { ok: true } }))).toBe(true);
  });
  test("past the first stage the address is saved, whatever can_switch says (`already` while on Hermes is not a refusal)", () => {
    expect(addressSaved(trial({ can_switch: { ok: false, reason: "already", why: "The Hermes engine is already the engine in use." } }))).toBe(true);
    const rows = conditionRows(trial({ can_switch: { ok: false, reason: "already", why: "The Hermes engine is already the engine in use." } }), time);
    expect(rows.find((r) => r.id === "address")).toMatchObject({ done: true, note: null });
    expect(JSON.stringify(rows)).not.toContain("already the engine in use");
  });
  test("the trial's button is not drawn while on Hermes, so `already` is never a visible reason", () => expect(trialState(trial({ can_switch: { ok: false, reason: "already" } })).reason).toBe("A condition above is not met yet."));
  test("each reason word of the refusals is shown by its sentence, never by the word", () => {
    for (const reason of ["no-address", "no-backup", "backup-shrunk", "counts-moved", "already", "not-on-trial", "no-first-task", "no-reboot-check", "engine-unreachable", "task-unknown", "not-merged", "no-local-passing-run", "no-approval", "no-pr", "no-restart-seen", "backup-exists", "backup-failed", "backup-unverified"]) {
      const o = outcomeOf({ outcome: "refused", reason, why: `Sentence for ${reason.length} letters.` });
      expect(o).toEqual({ ok: false, text: `Sentence for ${reason.length} letters.` });
      expect(outcomeOf({ outcome: "refused", reason })).toEqual({ ok: false, text: "The Mac refused, and changed nothing." });
    }
  });
  test("a result with reason and why absent (undefined, as the Mac leaves them) is a plain success or a plain refusal", () => {
    expect(outcomeOf({ outcome: "done" })).toEqual({ ok: true, kind: "done" });
    expect(outcomeOf({ outcome: "refused", why: null as unknown as string })).toEqual({ ok: false, text: "The Mac refused, and changed nothing." });
  });
  test("a verdict with reason and why null (not absent) still draws its fixed sentence, not null", () => expect(trialState(view({ can_switch: { ok: false, reason: null as unknown as string, why: null as unknown as string } })).reason).toBe("A condition above is not met yet."));
});

describe("the restart check's note", () => {
  test("empty from the Mac (the reading itself proves the restart) is no line at all", () => {
    expect(byId(trial({ restart_check_note: "" }), "reboot").note).toBeNull();
    expect(byId(trial({ restart_check_note: undefined as unknown as string }), "reboot").note).toBeNull();
  });
  test("a sentence from the Mac is shown while the step is not done", () => expect(byId(trial({ restart_check_note: "Only your word proves it." }), "reboot").note).toBe("Only your word proves it."));
});

describe("how the first task was approved", () => {
  const withDetail = (detail: string | null | undefined) => trial({ steps: { ...NONE, first_task: { at: at(9, 0), ref: "https://github.com/example-owner/example-repo/pull/131", detail: detail as string | null } } });
  test("each basis the Mac records has its quiet line under the step", () => {
    expect(byId(withDetail(JSON.stringify({ approval: "answer-recorded", run: 2 })), "first-task").note).toBe("Approved by you in Kinas");
    expect(byId(withDetail(JSON.stringify({ approval: "decision-closed-and-merged", tie: "latest-local-run" })), "first-task").note).toBe("Merged after your approval (checked from the engine's own record)");
    expect([...Object.keys(APPROVAL_NOTES)]).toEqual(["answer-recorded", "decision-closed-and-merged"]);
  });
  test("a detail that is not JSON, not an object, absent, or names a basis not known says nothing, and its text is never shown", () => {
    for (const d of ["{not json", "[1,2]", '"text"', "null", null, undefined, JSON.stringify({ approval: "something-new" }), JSON.stringify({ approval: 7 }), JSON.stringify({ approval: "__proto__" }), JSON.stringify({ approval: "toString" })]) {
      const row = byId(withDetail(d), "first-task");
      expect(row.note).toBeNull();
      expect(JSON.stringify(row)).not.toContain("not json");
    }
  });
  test("a step with no detail at all, and no step, say nothing", () => {
    expect(approvalNote(null)).toBeNull();
    expect(approvalNote(undefined)).toBeNull();
    expect(approvalNote({ detail: null })).toBeNull();
  });
  test("the note is for a done first task only; before it the note is the trial's own", () => expect(byId(view(), "first-task").note).toBe("Start the trial first."));
});

describe("a malformed request is a rejected promise, and the card shows a generic line", () => {
  test("a bad_ code never shows the code or the Mac's words", () => {
    expect(cutoverFailure({ code: "bad_task", message: "task id 'x y' is not a task id" })).toBe("Kinas could not use that request, so it changed nothing.");
    expect(cutoverFailure({ code: "bad_request", message: "x" })).toBe("Kinas could not use that request, so it changed nothing.");
  });
  test("recording a first task whose call is rejected comes back as that line, not thrown", async () => {
    const actions = makeActions({
      backupStore: async () => ({ outcome: "done" }),
      recordFirstTask: async () => Promise.reject({ code: "bad_task", message: "bad task id" }),
      recordRebootCheck: async () => ({ outcome: "done" }),
      setEngine: async () => ({ outcome: "done" }),
      finishCutover: async () => ({ outcome: "done" }),
      saveEngineAddress: async () => ({ outcome: "done" }),
    });
    expect(await actions.firstTask("not a task")).toEqual({ ok: false, text: "Kinas could not use that request, so it changed nothing." });
  });
  test("a rejection that is not an object at all is still one line", async () => {
    const actions = makeActions({
      backupStore: async () => Promise.reject(undefined),
      recordFirstTask: async () => Promise.reject(null),
      recordRebootCheck: async () => Promise.reject(42),
      setEngine: async () => Promise.reject(new Error("The store is busy.")),
      finishCutover: async () => ({ outcome: "done" }),
      saveEngineAddress: async () => ({ outcome: "done" }),
    });
    expect(await actions.backup()).toEqual({ ok: false, text: "Could not reach the Mac's store. Nothing was changed." });
    expect(await actions.firstTask("t")).toEqual({ ok: false, text: "Could not reach the Mac's store. Nothing was changed." });
    expect(await actions.reboot()).toEqual({ ok: false, text: "Could not reach the Mac's store. Nothing was changed." });
    expect(await actions.switchTo("hermes")).toEqual({ ok: false, text: "The store is busy." });
  });
});

describe("the Factory page reads the guarded twin", () => {
  const root = join(import.meta.dir, "..");
  const api = readFileSync(join(root, "api.ts"), "utf8");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));
  test("getFactory calls crew_factory_data", () => expect(api).toMatch(/getFactory = \(to: number\) => invoke<[^>]*>[^(]*\("crew_factory_data", \{ to \}\)/));
  test("no source file of the app invokes the unguarded factory_data", () => {
    for (const f of files(root)) expect(readFileSync(f, "utf8"), f).not.toMatch(/invoke[^;\n]*\(\s*"factory_data"/);
  });
});

describe("the engine's address", () => {
  test("the Mac's address decides the condition: saved when it reports one, not when it reports none", () => {
    expect(addressSaved(view({ engine_address: ADDRESS }))).toBe(true);
    expect(addressSaved(view({ engine_address: null }))).toBe(false);
    expect(byId(view({ engine_address: null, can_switch: { ok: true } }), "address").done).toBe(false);
    expect(byId(view({ engine_address: ADDRESS, can_switch: { ok: false, reason: "no-address", why: "x" } }), "address").done).toBe(true);
  });
  test("a view from before the address was reported falls back to the trial's own verdict", () => {
    expect(addressSaved(view({ can_switch: { ok: false, reason: "no-address", why: "x" } }))).toBe(false);
    expect(addressSaved(view({ can_switch: { ok: true } }))).toBe(true);
  });
  test("with an address on trial or after, it is saved", () => expect(addressSaved(trial({ engine_address: ADDRESS }))).toBe(true));
  test("saved, it is its label and its target; none is null", () => {
    expect(addressLine(view({ engine_address: ADDRESS }))).toEqual({ label: "lab", target: "engine@203.0.113.25" });
    expect(addressLine(view({ engine_address: null }))).toBeNull();
    expect(addressLine(view())).toBeNull();
    expect(addressLine(view({ engine_address: { target: "", label: "" } as never }))).toEqual({ label: "unknown", target: "unknown" });
  });
  test("it can be changed only in the first stage", () => {
    expect(canChangeAddress(view())).toBe(true);
    expect(canChangeAddress(startable({ stage: "firstmate", cut_over_at: at(10, 0) }))).toBe(true);
    expect(canChangeAddress(trial())).toBe(false);
    expect(canChangeAddress(final())).toBe(false);
    expect(ADDRESS_LOCKED).toBe("Switch back to the first mate to change it.");
  });
  test("what Save sends: both trimmed, and nothing while either is empty", () => {
    expect(submitAddress("  engine@203.0.113.25 ", " lab ")).toEqual({ target: "engine@203.0.113.25", label: "lab" });
    expect(submitAddress("", "lab")).toBeNull();
    expect(submitAddress("engine@203.0.113.25", "  ")).toBeNull();
    expect(submitAddress("", "")).toBeNull();
  });
  test("a saved address closes the field and reads the Mac's view again", () => {
    const log: string[] = [];
    afterAddressSaved({ close: () => void log.push("close"), reload: () => void log.push("reload") });
    expect(log).toEqual(["close", "reload"]);
  });
  test("saving calls the Mac with the target and the label", async () => {
    const calls: string[] = [];
    const actions = makeActions({
      backupStore: async () => ({ outcome: "done" }),
      recordFirstTask: async () => ({ outcome: "done" }),
      recordRebootCheck: async () => ({ outcome: "done" }),
      setEngine: async () => ({ outcome: "done" }),
      finishCutover: async () => ({ outcome: "done" }),
      saveEngineAddress: async (t, l) => (calls.push(`${t}|${l}`), { outcome: "done" }),
    });
    expect(await actions.saveAddress("engine@203.0.113.25", "lab")).toEqual({ ok: true, kind: "done" });
    expect(calls).toEqual(["engine@203.0.113.25|lab"]);
  });
  test("a refusal of the address is the validator's own sentence; on-trial is a sentence too; a rejection is one line", async () => {
    const refuse = (why: string | undefined, reason: string) => makeActions({
      backupStore: async () => ({ outcome: "done" }),
      recordFirstTask: async () => ({ outcome: "done" }),
      recordRebootCheck: async () => ({ outcome: "done" }),
      setEngine: async () => ({ outcome: "done" }),
      finishCutover: async () => ({ outcome: "done" }),
      saveEngineAddress: async () => ({ outcome: "refused", reason, why }),
    });
    expect(await refuse("An address looks like user@host.", "bad-address").saveAddress("x", "y")).toEqual({ ok: false, text: "An address looks like user@host." });
    expect(await refuse("The engine is already in use; switch back first.", "on-trial").saveAddress("x", "y")).toEqual({ ok: false, text: "The engine is already in use; switch back first." });
    expect(await refuse(undefined, "bad-address").saveAddress("x", "y")).toEqual({ ok: false, text: "The Mac refused, and changed nothing." });
  });
});

describe("the card keeps its view fresh while it is open", () => {
  test("every ten seconds", () => expect(POLL_MS).toBe(10_000));
  test("polling is for an open page that is on trial or still waiting for the first task or the restart check", () => {
    expect(needsPolling(trial(), true)).toBe(true);
    expect(needsPolling(finishable(), true)).toBe(true);
    expect(needsPolling(startable(), true)).toBe(true);
    expect(needsPolling(view(), true)).toBe(true);
  });
  test("not while the page is out of view", () => {
    expect(needsPolling(trial(), false)).toBe(false);
    expect(needsPolling(view(), false)).toBe(false);
  });
  test("not once the cut-over is final", () => expect(needsPolling(final(), true)).toBe(false));
  test("a first stage with every step recorded (a trial resuming a cut-over) has nothing pending, and is not polled", () => {
    expect(needsPolling(startable({ cut_over_at: at(10, 0), steps: { ...finishable().steps, trial: null } }), true)).toBe(false);
  });
  test("a cut-over that is final is not polled even if a step is missing from the view", () => expect(needsPolling(final({ steps: { ...NONE } }), true)).toBe(false));
  test("a first stage with the first task done and the restart check still to come is polled, and so is the reverse", () => {
    expect(needsPolling(startable({ steps: { ...startable().steps, first_task: done(9, 0) } }), true)).toBe(true);
    expect(needsPolling(startable({ steps: { ...startable().steps, reboot_check: done(9, 2) } }), true)).toBe(true);
  });
  test("a view not yet read is not polled (the first load is the activation's)", () => expect(needsPolling(null, true)).toBe(false));

  const ticker = (over: { skip?: () => boolean } = {}) => {
    const log: string[] = [];
    let release: () => void = () => {};
    let slow = false;
    const tick = makePollTick({
      load: () => {
        log.push("load");
        if (!slow) return Promise.resolve();
        slow = false;
        return new Promise<void>((r) => (release = r));
      },
      skip: over.skip ?? (() => false),
    });
    return { log, tick, slowDown: () => (slow = true), release: () => release() };
  };
  test("a beat waits while a press, a dialog or the address is sending, and only then", () => {
    expect(pollWaits({ press: false, dialog: false, address: 0 })).toBe(false);
    expect(pollWaits({ press: true, dialog: false, address: 0 })).toBe(true);
    expect(pollWaits({ press: false, dialog: true, address: 0 })).toBe(true);
    expect(pollWaits({ press: false, dialog: false, address: 1 })).toBe(true);
    expect(pollWaits({ press: false, dialog: false, address: 2 })).toBe(true);
  });
  test("a tick loads", async () => {
    const t = ticker();
    await t.tick();
    expect(t.log).toEqual(["load"]);
  });
  test("a tick does not load while a press or a dialog is sending", async () => {
    let sending = true;
    const t = ticker({ skip: () => sending });
    await t.tick();
    expect(t.log).toEqual([]);
    sending = false;
    await t.tick();
    expect(t.log).toEqual(["load"]);
  });
  test("loads never overlap: a tick while one is on its way does nothing, and the next one after it loads again", async () => {
    const t = ticker();
    t.slowDown();
    const first = t.tick();
    await t.tick();
    await t.tick();
    expect(t.log).toEqual(["load"]);
    t.release();
    await first;
    await t.tick();
    expect(t.log).toEqual(["load", "load"]);
  });
  test("a load that fails does not wedge the poll", async () => {
    let n = 0;
    const tick = makePollTick({ load: () => (n++ === 0 ? Promise.reject(new Error("x")) : Promise.resolve()), skip: () => false });
    await tick().catch(() => {});
    await tick();
    expect(n).toBe(2);
  });

  const timers = () => {
    const fns: Record<number, () => void> = {};
    const log: string[] = [];
    let id = 0;
    return {
      log,
      fire: (i: number) => fns[i]!(),
      api: {
        set: (f: () => void, ms: number) => {
          fns[++id] = f;
          log.push(`set:${ms}`);
          return id as unknown as ReturnType<typeof setInterval>;
        },
        clear: (h: ReturnType<typeof setInterval>) => void log.push(`clear:${String(h)}`),
      },
    };
  };
  test("the poll sets one interval of POLL_MS, calls the tick on each beat, and stopping it clears that interval", () => {
    const t = timers();
    let beats = 0;
    const stop = startPoll(() => void beats++, t.api);
    expect(t.log).toEqual(["set:10000"]);
    t.fire(1);
    t.fire(1);
    expect(beats).toBe(2);
    stop();
    expect(t.log).toEqual(["set:10000", "clear:1"]);
  });

  test("opening the chooser reads the view first, and shows the list only after", async () => {
    const log: string[] = [];
    let release: () => void = () => {};
    const done = openChooser({ reload: () => new Promise<void>((r) => (release = () => (log.push("loaded"), r()))), show: (o) => void log.push(`show:${o}`), alive: () => true });
    expect(log).toEqual([]);
    release();
    await done;
    expect(log).toEqual(["loaded", "show:true"]);
  });
  test("a chooser whose page is gone before the view came back is not shown", async () => {
    const log: string[] = [];
    await openChooser({ reload: async () => {}, show: (o) => void log.push(`show:${o}`), alive: () => false });
    expect(log).toEqual([]);
  });
});

describe("the watcher the card holds", () => {
  const clock = () => {
    const beats: Array<() => void> = [];
    const log: string[] = [];
    return {
      log,
      beat: (i = 0) => beats[i]!(),
      timers: {
        set: (f: () => void) => {
          beats.push(f);
          log.push("set");
          return beats.length as unknown as ReturnType<typeof setInterval>;
        },
        clear: (h: ReturnType<typeof setInterval>) => void log.push(`clear:${String(h)}`),
      },
    };
  };
  test("polling on starts one beat, and on again does not start a second", async () => {
    const c = clock();
    const loads: string[] = [];
    const w = makeWatcher({ load: async () => void loads.push("load"), timers: c.timers });
    w.poll(true);
    w.poll(true);
    expect(c.log).toEqual(["set"]);
    c.beat();
    await Promise.resolve();
    expect(loads).toEqual(["load"]);
  });
  test("polling off, or stop, clears the beat once, and polling on after starts a new one", () => {
    const c = clock();
    const w = makeWatcher({ load: async () => {}, timers: c.timers });
    w.poll(true);
    w.poll(false);
    w.poll(false);
    w.stop();
    expect(c.log).toEqual(["set", "clear:1"]);
    w.poll(true);
    expect(c.log).toEqual(["set", "clear:1", "set"]);
    w.stop();
    expect(c.log).toEqual(["set", "clear:1", "set", "clear:2"]);
  });
  test("a beat does nothing while a press, the dialog or the address is sending", async () => {
    const c = clock();
    let loads = 0;
    const w = makeWatcher({ load: async () => void loads++, timers: c.timers });
    w.poll(true);
    for (const k of ["press", "dialog"] as const) {
      w.sending[k] = true;
      c.beat();
      await Promise.resolve();
      w.sending[k] = false;
    }
    w.sending.address = 1;
    c.beat();
    await Promise.resolve();
    w.sending.address = 0;
    expect(loads).toBe(0);
    c.beat();
    await Promise.resolve();
    expect(loads).toBe(1);
  });
  test("polling off stops the beat on its own", () => {
    const c = clock();
    const w = makeWatcher({ load: async () => {}, timers: c.timers });
    w.poll(true);
    w.poll(false);
    expect(c.log).toEqual(["set", "clear:1"]);
  });
  test("an address call is counted while it is on its way, and not after, whether it answers or throws", async () => {
    const w = makeWatcher({ load: async () => {} });
    let release: (v: string) => void = () => {};
    const call = w.address(() => new Promise<string>((r) => (release = r)));
    expect(w.sending.address).toBe(1);
    expect(pollWaits(w.sending)).toBe(true);
    release("ok");
    expect(await call).toBe("ok");
    expect(w.sending.address).toBe(0);
    await w.address(() => Promise.reject(new Error("no"))).catch(() => {});
    expect(w.sending.address).toBe(0);
  });
  test("the press and the dialog are set and cleared", () => {
    const w = makeWatcher({ load: async () => {} });
    w.setPress(true);
    w.setDialog(true);
    expect(w.sending).toEqual({ press: true, dialog: true, address: 0 });
    w.setPress(false);
    w.setDialog(false);
    expect(pollWaits(w.sending)).toBe(false);
  });
  test("the chooser reads the view before it shows", async () => {
    const log: string[] = [];
    const w = makeWatcher({ load: async () => void log.push("load") });
    await w.open((o) => void log.push(`show:${o}`), () => true);
    expect(log).toEqual(["load", "show:true"]);
  });
});

describe("a row's meta line", () => {
  test("parts joined by a separator, only between parts", () => {
    expect(joinMeta(["A hard task", "PR #12", "9 Dec at 02:50"])).toBe("A hard task · PR #12 · 9 Dec at 02:50");
    expect(joinMeta(["08:40"])).toBe("08:40");
  });
  test("a missing, empty or blank part is dropped, so no separator leads, trails or doubles", () => {
    expect(joinMeta([null, "PR #12", "09:00"])).toBe("PR #12 · 09:00");
    expect(joinMeta(["T", undefined, "09:00"])).toBe("T · 09:00");
    expect(joinMeta(["T", "  ", ""])).toBe("T");
    expect(joinMeta([null, "", undefined, " "])).toBeNull();
    expect(joinMeta([])).toBeNull();
  });
  test("a part's own text is trimmed and kept whole", () => expect(joinMeta(["  A, B  ", "x · y"])).toBe("A, B · x · y"));
  test("the rows' meta never begins or ends with the separator", () => {
    for (const v of [startable(), trial(), finishable(), final()]) for (const r of conditionRows(v, time)) if (r.when !== null) expect(r.when, r.id).toMatch(/^[^·\s].*[^·\s]$|^[^·\s]$/);
  });
});
