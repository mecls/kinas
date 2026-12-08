import { describe, expect, test } from "bun:test";
import type { CutoverResult, CutoverView } from "../api.ts";
import {
  archiveLine,
  candidateRows,
  changesTheEngine,
  conditionRows,
  confirmSentences,
  cutoverFailure,
  dialogCall,
  makeActions,
  makeConfirm,
  makePress,
  NOTE_BACKUP_SCOPE,
  NOTE_STAYS_INSTALLED,
  outcomeOf,
  preflightRows,
  REBOOT_CONFIRM,
  SWITCH_BACK_CONFIRM,
  switchState,
  visibleNotice,
  type CutoverApi,
  type Outcome,
} from "./cutover.ts";

// Settings → Cut-over, the words and the decisions (DESIGN.md 1.15, slice 11; build spec §26 D3). Pure: the card only draws them. Every number is the
// Mac's own; a figure it could not give is the word unknown, never zero; a refusal is its own sentence, never a code.

const at = (h: number, m: number) => Date.UTC(2026, 11, 9, h, m);
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const done = (h: number, m: number, ref: string | null = null) => ({ at: at(h, m), ref, detail: null });

const view = (over: Partial<CutoverView> = {}): CutoverView => ({
  engine: "firstmate",
  steps: { backup: null, first_task: null, reboot_check: null },
  backup_ref: null,
  cut_over_at: null,
  old_open: { count: 0, names: [] },
  archive: { tasks: 214, decisions: 31, factory_weeks: 9 },
  candidates: [],
  backup_drift: [],
  preflight: null,
  can_switch: { ok: false, reason: "no-backup", why: "Take and verify the backup first." },
  can_switch_back: false,
  restart_check_note: "Restart the engine on the lab, then press this once Kinas shows it back.",
  ...over,
});
const allDone = (over: Partial<CutoverView> = {}) =>
  view({
    steps: { backup: done(8, 40, "/b/2026-12-09-engine-cutover"), first_task: done(9, 0, "https://github.com/example-owner/example-repo/pull/131"), reboot_check: done(9, 2) },
    backup_ref: "/b/2026-12-09-engine-cutover",
    can_switch: { ok: true },
    ...over,
  });

describe("the four conditions", () => {
  test("nothing done: four rows, none done, the first three with their button, the fourth with none", () => {
    const rows = conditionRows(view(), time);
    expect(rows.map((r) => r.id)).toEqual(["backup", "first-task", "reboot", "open-items"]);
    expect(rows.map((r) => r.done)).toEqual([false, false, false, true]);
    expect(rows.map((r) => r.action)).toEqual(["Take and verify the backup", "Record the first task…", "Record the restart check", null]);
    expect(rows.map((r) => r.testid)).toEqual(["cutover-step-backup", "cutover-step-first-task", "cutover-step-reboot", "cutover-open-items"]);
    expect(rows[0]!.label).toBe("Backup of the Mac's store taken and verified (counts equal)");
    expect(rows[1]!.label).toBe("The first real task finished through Hermes and Pi, and you approved it");
    expect(rows[2]!.label).toBe("Again after a lab restart");
    expect(rows[0]!.when).toBeNull();
  });
  test("done steps say when, and the first task its pull request; a done step has no button", () => {
    const rows = conditionRows(allDone(), time);
    expect(rows.map((r) => r.done)).toEqual([true, true, true, true]);
    expect(rows.map((r) => r.action)).toEqual([null, null, null, null]);
    expect(rows[0]!.when).toBe("08:40");
    expect(rows[1]!.when).toBe("PR #131 · 09:00");
    expect(rows[2]!.when).toBe("09:02");
  });
  test("a pull request address that is not a pull request's is shown as it is, and a missing one is only the time", () => {
    expect(conditionRows(view({ steps: { backup: null, first_task: done(9, 0, "example-pr"), reboot_check: null } }), time)[1]!.when).toBe("example-pr · 09:00");
    expect(conditionRows(view({ steps: { backup: null, first_task: done(9, 0, null), reboot_check: null } }), time)[1]!.when).toBe("09:00");
  });
  test("the restart check's note shows only while it is not done", () => {
    expect(conditionRows(view(), time)[2]!.note).toBe("Restart the engine on the lab, then press this once Kinas shows it back.");
    expect(conditionRows(allDone(), time)[2]!.note).toBeNull();
    expect(conditionRows(view({ restart_check_note: "  " }), time)[2]!.note).toBeNull();
  });
  test("the old crew's open items: the count and the names, never blocking (its dot is the ring only while some are open)", () => {
    const rows = conditionRows(view({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } }), time);
    expect(rows[3]!.label).toBe("The old crew's open items: 3");
    expect(rows[3]!.names).toEqual(["old-a", "old-b", "old-c"]);
    expect(rows[3]!.done).toBe(false);
    expect(conditionRows(view(), time)[3]!.label).toBe("The old crew's open items: 0");
  });
  test("an open-items count the Mac did not give is the word unknown, not zero", () => {
    const broken = view({ old_open: { count: undefined as unknown as number, names: [] } });
    expect(conditionRows(broken, time)[3]!.label).toBe("The old crew's open items: unknown");
    expect(conditionRows(broken, time)[3]!.done).toBe(false);
  });
  test("since the backup the old crew added N rows: said, with its reassurance, only for growth", () => {
    const drift = [
      { table: "crew_tasks", backup_rows: 214, live_rows: 217 },
      { table: "crew_decisions", backup_rows: 31, live_rows: 31 },
      { table: "factory_events", backup_rows: 900, live_rows: 902 },
    ];
    const rows = conditionRows(allDone({ backup_drift: drift }), time);
    expect(rows[0]!.note).toBe("Since the backup the old crew added 5 rows (this is normal until the switch).");
    expect(conditionRows(allDone({ backup_drift: [] }), time)[0]!.note).toBeNull();
    expect(conditionRows(allDone({ backup_drift: [{ table: "t", backup_rows: 4, live_rows: 4 }] }), time)[0]!.note).toBeNull();
    expect(conditionRows(allDone({ backup_drift: [{ table: "t", backup_rows: 1, live_rows: 2 }] }), time)[0]!.note).toContain("added 1 row ");
  });
  test("with no backup there is no drift line even if the Mac sent some", () => {
    expect(conditionRows(view({ backup_drift: [{ table: "t", backup_rows: 1, live_rows: 9 }] }), time)[0]!.note).toBeNull();
  });
});

describe("the switch button", () => {
  test("disabled with the refusal's own sentence while a condition is open", () => {
    expect(switchState(view())).toEqual({ enabled: false, reason: "Take and verify the backup first." });
  });
  test("enabled, with no reason, when the Mac says it can", () => {
    expect(switchState(allDone())).toEqual({ enabled: true, reason: null });
  });
  test("a refusal with no sentence still says something in plain words, never a code", () => {
    const s = switchState(view({ can_switch: { ok: false, reason: "no-first-task" } }));
    expect(s.enabled).toBe(false);
    expect(s.reason).toBe("A condition above is not met yet.");
    expect(s.reason).not.toContain("no-first-task");
  });
  test("an answer that carries no verdict at all keeps it off", () => {
    expect(switchState(view({ can_switch: undefined as never })).enabled).toBe(false);
  });
});

describe("the switch's confirmation", () => {
  test("names the consequences, the backup and the way back", () => {
    const [main, open] = confirmSentences(allDone());
    expect(main).toBe("The crew, Home and the Factory will show only the new engine. The old crew's 214 tasks are hidden, not deleted, and counted in Settings. Backup: /b/2026-12-09-engine-cutover. You can switch back.");
    expect(open).toBeNull();
  });
  test("with old tasks still open it names them and the count, and says hidden, not closed", () => {
    const [, open] = confirmSentences(allDone({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } }));
    expect(open).toBe("3 old tasks are still open; they will be hidden, not closed: old-a, old-b, old-c.");
  });
  test("one open task is said in the singular", () => {
    expect(confirmSentences(allDone({ old_open: { count: 1, names: ["old-a"] } }))[1]).toBe("1 old task is still open; it will be hidden, not closed: old-a.");
  });
  test("a count above the names the Mac gave still says the count, and the names it has", () => {
    expect(confirmSentences(allDone({ old_open: { count: 5, names: ["old-a", "old-b"] } }))[1]).toBe("5 old tasks are still open; they will be hidden, not closed: old-a, old-b.");
  });
  test("a backup the Mac did not name is the word unknown, and a task count it did not give too", () => {
    const [main] = confirmSentences(allDone({ backup_ref: null, steps: { backup: done(8, 40, null), first_task: null, reboot_check: null }, archive: { tasks: undefined as unknown as number, decisions: 1, factory_weeks: 1 } }));
    expect(main).toContain("The old crew's unknown tasks are hidden");
    expect(main).toContain("Backup: unknown.");
  });
  test("the restart check and the way back have their own fixed sentences", () => {
    expect(REBOOT_CONFIRM).toBe("You saw the engine come back by itself and an in-flight task shown interrupted.");
    expect(SWITCH_BACK_CONFIRM).toBe("The old crew's tasks show again; the new engine's tasks are hidden, not deleted.");
  });
  test("the two notes under the button", () => {
    expect(NOTE_STAYS_INSTALLED).toBe("The old crew stays installed and can be switched back to until its code is removed.");
    expect(NOTE_BACKUP_SCOPE).toBe("Backing up here covers the Mac's store only; the old crew's own state on the lab is not touched.");
  });
});

describe("after the switch", () => {
  const switched = (over: Partial<CutoverView> = {}) =>
    allDone({
      engine: "hermes",
      cut_over_at: at(10, 0),
      can_switch_back: true,
      preflight: { before: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }], after: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }] },
      ...over,
    });
  test("the archive line, word for word, with the Mac's numbers", () => {
    expect(archiveLine(switched())).toBe("Archived: 214 tasks, 31 decisions, 9 Factory weeks (the old era; nothing is deleted). Backup at /b/2026-12-09-engine-cutover, verified (counts equal).");
  });
  test("a figure the Mac did not give is unknown, not zero", () => {
    const line = archiveLine(switched({ archive: { tasks: null as unknown as number, decisions: 31, factory_weeks: undefined as unknown as number }, backup_ref: null, steps: { backup: null, first_task: null, reboot_check: null } }));
    expect(line).toBe("Archived: unknown tasks, 31 decisions, unknown Factory weeks (the old era; nothing is deleted). Backup at unknown, verified (counts equal).");
  });
  test("a number that is not a number (NaN) is unknown too", () => {
    expect(archiveLine(switched({ archive: { tasks: Number.NaN, decisions: 1, factory_weeks: 1 } }))).toContain("Archived: unknown tasks, 1 decisions");
  });
  test("a real zero is a zero", () => {
    expect(archiveLine(switched({ archive: { tasks: 0, decisions: 0, factory_weeks: 0 } }))).toContain("Archived: 0 tasks, 0 decisions, 0 Factory weeks");
  });
  test("the backup's folder comes from the step when the row has none", () => {
    expect(archiveLine(switched({ backup_ref: null, steps: { backup: done(8, 40, "/b/step-ref"), first_task: null, reboot_check: null } }))).toContain("Backup at /b/step-ref,");
  });
  test("the pre-flight table: each table's count before and after, and whether they are equal", () => {
    expect(preflightRows(switched())).toEqual([
      { table: "crew_tasks", before: "214", after: "214", equal: true },
      { table: "crew_decisions", before: "31", after: "31", equal: true },
    ]);
  });
  test("a table that moved is marked unequal, and one missing on a side is unknown there", () => {
    const rows = preflightRows(switched({ preflight: { before: [{ table: "a", rows: 2 }, { table: "b", rows: 5 }], after: [{ table: "a", rows: 3 }, { table: "c", rows: 1 }] } }));
    expect(rows).toEqual([
      { table: "a", before: "2", after: "3", equal: false },
      { table: "b", before: "5", after: "unknown", equal: false },
      { table: "c", before: "unknown", after: "1", equal: false },
    ]);
  });
  test("a table with no count on either side is unknown on both and not equal", () => {
    expect(preflightRows(switched({ preflight: { before: [{ table: "a", rows: undefined as unknown as number }], after: [{ table: "a", rows: undefined as unknown as number }] } }))).toEqual([{ table: "a", before: "unknown", after: "unknown", equal: false }]);
  });
  test("no pre-flight recorded: no rows", () => expect(preflightRows(switched({ preflight: null }))).toEqual([]));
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
    expect(calls).toEqual(["backup", "reboot", "engine:hermes", "engine:firstmate"]);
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
    };
    return { calls, actions: makeActions(api) };
  };
  test("the switch goes to Hermes, the way back to the first mate, the restart check records", async () => {
    const { calls, actions } = spy();
    await dialogCall(actions, "switch")();
    await dialogCall(actions, "switch-back")();
    await dialogCall(actions, "reboot")();
    expect(calls).toEqual(["engine:hermes", "engine:firstmate", "reboot"]);
  });
  test("the pages read the engine again after a switch either way, not after the restart check", () => {
    expect(changesTheEngine("switch")).toBe(true);
    expect(changesTheEngine("switch-back")).toBe(true);
    expect(changesTheEngine("reboot")).toBe(false);
  });
  test("a press's refusal shows under the card only while no dialog is open", () => {
    expect(visibleNotice(null, "no")).toBe("no");
    expect(visibleNotice("switch", "no")).toBeNull();
    expect(visibleNotice(null, null)).toBeNull();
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
