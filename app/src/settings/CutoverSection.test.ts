import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CutoverView } from "../api.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AddressField, AddressFieldView, CutoverCard, CutoverDialog, CutoverDialogView } from "./CutoverSection.tsx";

// Settings → Cut-over, drawn to markup (DESIGN.md 1.15, slice 11; build spec §26 D3; mockup settings-engine.html): the four conditions with their
// buttons, the switch with its reason, the dialogs' words, the archive line and its table. The decisions are crew/cutover.test.ts's; this is that
// each state draws them, and that every testid the e2e clicks is there.

const at = (h: number, m: number) => Date.UTC(2026, 11, 9, h, m);
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const step = (h: number, m: number, ref: string | null = null) => ({ at: at(h, m), ref, detail: null });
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
const startable = (over: Partial<CutoverView> = {}) => view({ steps: { ...NONE, backup: step(8, 40, "/b/2026-12-09-engine-cutover") }, backup_ref: "/b/2026-12-09-engine-cutover", can_switch: { ok: true }, ...over });
const PRE = { before: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }], after: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }] };
const trial = (over: Partial<CutoverView> = {}) =>
  startable({ engine: "hermes", stage: "trial", steps: { ...NONE, backup: step(8, 40, "/b/2026-12-09-engine-cutover"), trial: step(8, 50) }, can_switch_back: true, preflight: PRE, ...over });
const finishable = (over: Partial<CutoverView> = {}) =>
  trial({
    steps: { backup: step(8, 40, "/b/2026-12-09-engine-cutover"), trial: step(8, 50), first_task: { at: Date.UTC(2026, 11, 9, 9, 0), ref: "t_000000f0", detail: JSON.stringify({ title: "A hard task", pr_url: "https://github.com/example-owner/example-repo/pull/131" }) }, reboot_check: step(9, 2), cut_over: null },
    can_finish: { ok: true },
    ...over,
  });
const final = (over: Partial<CutoverView> = {}) => finishable({ stage: "cut-over", cut_over_at: at(10, 0), steps: { ...finishable().steps, cut_over: step(10, 0) }, ...over });

const noop = () => {};
const card = (v: CutoverView, o: { choosing?: boolean; busy?: boolean; notice?: string | null } = {}) =>
  renderToStaticMarkup(
    createElement(CutoverCard, { view: v, when: time, busy: o.busy ?? false, choosing: o.choosing ?? false, notice: o.notice ?? null, onBackup: noop, onChoosing: noop, onRecord: noop, onReboot: noop, onTrial: noop, onFinish: noop, onSwitchBack: noop }),
  );

/** The React elements a function component returns, searched without rendering: the wiring of a click to its handler is read off the props. */
type El = { type?: unknown; props?: Record<string, unknown> };
function find(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((n) => find(n, pred, out));
  else if (node && typeof node === "object") {
    const e = node as El;
    if (e.props && pred(e)) out.push(e);
    if (e.props) find(e.props.children, pred, out);
  }
  return out;
}
const tree = (v: CutoverView, h: Record<string, (...a: never[]) => void>, o: { choosing?: boolean } = {}) =>
  CutoverCard({ view: v, when: time, busy: false, choosing: o.choosing ?? false, notice: null, onBackup: noop, onChoosing: noop, onRecord: noop, onReboot: noop, onTrial: noop, onFinish: noop, onSwitchBack: noop, ...h } as never);
const byId = (t: unknown, id: string) => find(t, (e) => e.props!["data-testid"] === id);
const count = (m: string, needle: string) => m.split(needle).length - 1;
const disabled = (m: string, id: string) => new RegExp(`<button[^>]*data-testid="${id}"[^>]*disabled`).test(m);

describe("not started: nothing done", () => {
  const m = card(view());
  test("the card says its stage, and draws the conditions in two groups, each by its testid", () => {
    expect(m).toContain('data-testid="cutover-card"');
    expect(m).toContain('data-stage="firstmate"');
    expect(m).toMatch(/data-testid="cutover-stage">Not started</);
    expect(m).toContain("To start the trial");
    expect(m).toContain("To make it final");
    for (const id of ["cutover-step-backup", "cutover-step-address", "cutover-open-items", "cutover-step-first-task", "cutover-step-reboot", "cutover-step-reachable"]) expect(m).toContain(`data-testid="${id}"`);
    expect(m).toContain('data-testid="cutover-step-backup" data-done="false"');
    expect(m).toContain('data-testid="cutover-step-address" data-done="true"');
    expect(m).toContain('data-testid="cutover-open-items" data-done="true"');
    expect(m).toContain("Backup of the Mac&#x27;s store taken and verified (counts equal)");
    expect(m).toContain("The engine&#x27;s address is saved");
    expect(m).toContain("The first real task finished through Hermes and Pi, and you approved it");
    expect(m).toContain("Again after a lab restart");
    expect(m).toContain("The engine answers");
    expect(m).toContain("The old crew&#x27;s open items: 0");
  });
  test("the backup's button works; the first-task and restart buttons are off, saying Start the trial first", () => {
    expect(m).toContain('data-testid="cutover-backup-button"');
    expect(disabled(m, "cutover-backup-button")).toBe(false);
    expect(disabled(m, "cutover-first-task-button")).toBe(true);
    expect(disabled(m, "cutover-reboot-button")).toBe(true);
    expect(m).toContain("Record the first task…");
    expect(m).toContain("Record the restart check");
    expect(count(m, "Start the trial first.")).toBeGreaterThanOrEqual(2);
  });
  test("Start the trial is off with the refusal's sentence as its visible reason and its title; no Make final yet", () => {
    expect(disabled(m, "cutover-trial")).toBe(true);
    expect(m).toContain('data-testid="cutover-switch-reason"');
    expect(m).toContain(">Take and verify the backup first.<");
    expect(m).toContain('title="Take and verify the backup first."');
    expect(m).toContain("Start the trial");
    for (const id of ["cutover-finish", "cutover-finish-reason", "cutover-switch-back", "cutover-archive-line", "cutover-preflight", "cutover-refusal"]) expect(m).not.toContain(id);
  });
  test("the two notes, and none of the trial's", () => {
    expect(m).toContain("The old crew stays installed and can be switched back to until its code is removed.");
    expect(m).toContain("Backing up here covers the Mac&#x27;s store only; the old crew&#x27;s own state on the lab is not touched.");
    expect(m).not.toContain("On trial, the Mac shows only");
  });
  test("no code word reaches the page", () => expect(m).not.toContain("no-backup"));
  test("no engine address: its condition is a ring with the Mac's sentence", () => {
    const none = card(view({ can_switch: { ok: false, reason: "no-address", why: "No engine address is saved yet." } }));
    expect(none).toContain('data-testid="cutover-step-address" data-done="false"');
    expect(none).toContain("No engine address is saved yet.");
  });
});

describe("not started: the trial can begin", () => {
  const m = card(startable());
  test("Start the trial is on, with no reason beside it", () => {
    expect(disabled(m, "cutover-trial")).toBe(false);
    expect(m).not.toContain("cutover-switch-reason");
  });
  test("the backup is done, with its time, and has no button; the second group is still off", () => {
    expect(m).toContain('data-testid="cutover-step-backup" data-done="true"');
    expect(m).toContain("08:40");
    expect(m).not.toContain("cutover-backup-button");
    expect(disabled(m, "cutover-first-task-button")).toBe(true);
  });
  test("the old crew's open items are named, and the drift is a quiet line", () => {
    const n = card(startable({ old_open: { count: 2, names: ["old-a", "old-b"] }, backup_drift: [{ table: "crew_tasks", backup_rows: 214, live_rows: 217 }] }));
    expect(n).toContain("The old crew&#x27;s open items: 2");
    expect(n).toContain("old-a");
    expect(n).toContain("old-b");
    expect(n).toContain('data-testid="cutover-open-items" data-done="false"');
    expect(n).toContain("Since the backup, the Mac&#x27;s store gained 3 rows (readings and settings; normal until the switch). The old crew added 3 rows.");
  });
});

describe("on trial", () => {
  const m = card(trial());
  test("the stage, the hidden-while-on-trial line, and its counts under a closed disclosure", () => {
    expect(m).toContain('data-stage="trial"');
    expect(m).toMatch(/data-testid="cutover-stage">On trial</);
    expect(m).toContain("Hidden while on trial: 214 tasks, 31 decisions, 9 Factory weeks of the old era (nothing is deleted). Backup at /b/2026-12-09-engine-cutover.");
    expect(m).toContain("Counts before and after");
    expect(m).toContain("<details");
    expect(m).not.toContain("<details open");
    expect(m).toContain('data-testid="cutover-preflight"');
    expect(m).toContain('data-table="crew_tasks" data-equal="true"');
    expect(m).toContain('data-table="crew_decisions" data-equal="true"');
  });
  test("the first task and the restart check can be recorded now, and the backup is done", () => {
    expect(disabled(m, "cutover-first-task-button")).toBe(false);
    expect(disabled(m, "cutover-reboot-button")).toBe(false);
    expect(m).not.toContain("cutover-backup-button");
    expect(m).not.toContain("Start the trial first.");
    expect(m).toContain("Restart the engine on the lab, then press this once Kinas shows it back.");
  });
  test("Make the cut-over final is off with the Mac's own sentence, and Start the trial is gone", () => {
    expect(m).toContain("Make the cut-over final");
    expect(disabled(m, "cutover-finish")).toBe(true);
    expect(m).toContain('data-testid="cutover-finish-reason"');
    expect(m).toContain(">The first real task is not recorded yet.<");
    expect(m).toContain('title="The first real task is not recorded yet."');
    expect(m).not.toContain('data-testid="cutover-trial"');
    expect(m).not.toContain("cutover-switch-reason");
  });
  test("Switch back is there and on, with the trial's one note", () => {
    expect(m).toContain('data-testid="cutover-switch-back"');
    expect(m).toContain("Switch back to the first mate");
    expect(disabled(m, "cutover-switch-back")).toBe(false);
    expect(m).toContain("On trial, the Mac shows only the new engine. The old crew still runs on the lab, untouched.");
    expect(m).not.toContain("Backing up here covers");
  });
  test("Switch back is off when the Mac says it cannot", () => expect(disabled(card(trial({ can_switch_back: false })), "cutover-switch-back")).toBe(true));
  test("the engine answers: a ring with the Mac's sentence when the reading is not fresh", () => {
    const down = card(trial({ can_finish: { ok: false, reason: "engine-unreachable", why: "The engine's last reading is older than two minutes." } }));
    expect(down).toContain('data-testid="cutover-step-reachable" data-done="false"');
    expect(down).toContain("The engine&#x27;s last reading is older than two minutes.");
  });
});

describe("on trial: ready to be made final", () => {
  const m = card(finishable());
  test("Make final is on and has no reason beside it", () => {
    expect(disabled(m, "cutover-finish")).toBe(false);
    expect(m).not.toContain("cutover-finish-reason");
  });
  test("every condition is done, with the first task's pull request, and no step button is left", () => {
    expect(count(m, 'data-done="true"')).toBe(6);
    expect(m).toContain("A hard task · PR #131 · 09:00");
    expect(m).not.toContain("t_000000f0");
    for (const id of ["cutover-backup-button", "cutover-first-task-button", "cutover-reboot-button"]) expect(m).not.toContain(id);
  });
});

describe("the first task's approval, said quietly", () => {
  test("under the done step, in the Mac's words for how it is known, and never the raw detail", () => {
    const detail = JSON.stringify({ approval: "answer-recorded", run: 2, tie: "tested-sha" });
    const m = card(finishable({ steps: { ...finishable().steps, first_task: { at: at(9, 0), ref: "t_000000f0", detail } } }));
    expect(m).toContain("Approved by you in Kinas");
    expect(m).not.toContain("answer-recorded");
    expect(m).not.toContain("tested-sha");
    expect(m).not.toContain("&quot;");
  });
  test("a detail the page cannot read draws no line and no JSON", () => {
    const m = card(finishable({ steps: { ...finishable().steps, first_task: { at: at(9, 0), ref: null, detail: "{broken" } } }));
    expect(m).not.toContain("broken");
    expect(m).not.toContain("Approved by you");
  });
});

describe("the first-task chooser", () => {
  const two = { candidates: [{ task_id: "t-1", title: "Fix the example", pr_url: "https://github.com/example-owner/example-repo/pull/12" }, { task_id: "t-2", title: "Other change", pr_url: null }] };
  test("with candidates: one choice each with its id, its title and its pull request", () => {
    const m = card(trial(two), { choosing: true });
    expect(count(m, 'data-testid="cutover-first-task-choice"')).toBe(2);
    expect(m).toContain('data-testid="cutover-first-task-choice" data-id="t-1"');
    expect(m).toContain('data-testid="cutover-first-task-choice" data-id="t-2"');
    expect(m).toContain("Fix the example");
    expect(m).toContain("PR #12");
    expect(m).not.toContain("No finished task qualifies yet");
  });
  test("with none it says so, and offers no choice", () => {
    const m = card(trial(), { choosing: true });
    expect(m).toContain("No finished task qualifies yet");
    expect(m).not.toContain("cutover-first-task-choice");
  });
  test("closed it draws nothing of the chooser", () => expect(card(trial(two))).not.toContain("cutover-first-task-choice"));
  test("a step already done has no chooser even if asked", () => expect(card(finishable(two), { choosing: true })).not.toContain("cutover-first-task-choice"));
  test("before the trial there is no chooser even if asked: the button is off", () => expect(card(view(two), { choosing: true })).not.toContain("cutover-first-task-choice"));
});

describe("each button is wired to its own handler", () => {
  test("the backup, the restart check and the trial", () => {
    const calls: string[] = [];
    const t = tree(startable({ steps: { ...NONE } }), { onBackup: () => void calls.push("backup"), onReboot: () => void calls.push("reboot"), onTrial: () => void calls.push("trial") });
    (byId(t, "cutover-backup-button")[0]!.props!.onClick as () => void)();
    (byId(t, "cutover-reboot-button")[0]!.props!.onClick as () => void)();
    (byId(t, "cutover-trial")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual(["backup", "reboot", "trial"]);
  });
  test("Make final, and Switch back at both stages", () => {
    const calls: string[] = [];
    const h = { onFinish: () => void calls.push("finish"), onSwitchBack: () => void calls.push("back") };
    (byId(tree(finishable(), h), "cutover-finish")[0]!.props!.onClick as () => void)();
    (byId(tree(finishable(), h), "cutover-switch-back")[0]!.props!.onClick as () => void)();
    (byId(tree(final(), h), "cutover-switch-back")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual(["finish", "back", "back"]);
  });
  test("the first-task button opens the chooser, and closes it when it is open", () => {
    const calls: boolean[] = [];
    (byId(tree(trial(), { onChoosing: (o: boolean) => void calls.push(o) }), "cutover-first-task-button")[0]!.props!.onClick as () => void)();
    (byId(tree(trial(), { onChoosing: (o: boolean) => void calls.push(o) }, { choosing: true }), "cutover-first-task-button")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual([true, false]);
  });
  test("a choice records its own task id, and no other", () => {
    const ids: string[] = [];
    const t = tree(trial({ candidates: [{ task_id: "t-1", title: "One", pr_url: null }, { task_id: "t-2", title: "Two", pr_url: null }] }), { onRecord: (id: string) => void ids.push(id) }, { choosing: true });
    const choices = byId(t, "cutover-first-task-choice");
    expect(choices.map((c) => c.props!["data-id"])).toEqual(["t-1", "t-2"]);
    (choices[1]!.props!.onClick as () => void)();
    (choices[0]!.props!.onClick as () => void)();
    expect(ids).toEqual(["t-2", "t-1"]);
  });
});

describe("a row's meta and sub-lines sit under its label", () => {
  const m = card(finishable({ steps: { ...finishable().steps, first_task: { at: at(9, 0), ref: "t_000000f0", detail: JSON.stringify({ title: "A hard task", pr_url: "https://github.com/example-owner/example-repo/pull/12", approval: "answer-recorded" }) } } }));
  test("the meta has no separator of its own in front: it is the parts, joined between", () => {
    expect(m).toMatch(/data-testid="cutover-step-meta">A hard task · PR #12 · 09:00</);
    expect(m).not.toMatch(/>\s*·/);
    expect(m).not.toMatch(/·\s*</);
  });
  test("every row with a time has its meta in the row's body, after the label's line, with the note", () => {
    const li = m.split('data-testid="cutover-step-first-task"')[1]!.split("</li>")[0]!;
    expect(li.indexOf("cutover-step-line")).toBeLessThan(li.indexOf("cutover-step-body"));
    expect(li.indexOf("cutover-step-body")).toBeLessThan(li.indexOf("cutover-step-meta"));
    expect(li.indexOf("cutover-step-meta")).toBeLessThan(li.indexOf("Approved by you in Kinas"));
    expect(li.slice(0, li.indexOf("cutover-step-body"))).not.toContain("cutover-step-meta");
  });
  test("the address field, the notes and the chooser are in the body too", () => {
    const two = { candidates: [{ task_id: "t-1", title: "One", pr_url: null }] };
    const t = card(trial({ ...two, engine_address: { target: "engine@203.0.113.25", label: "lab" } }), { choosing: true });
    for (const id of ["cutover-step-address", "cutover-step-first-task"]) {
      const li = t.split(`data-testid="${id}"`)[1]!.split("</li>")[0]!;
      const body = li.slice(li.indexOf("cutover-step-body"));
      expect(li).toContain("cutover-step-body");
      expect(body).toContain(id === "cutover-step-address" ? 'data-testid="cutover-address"' : 'data-testid="cutover-first-task-chooser"');
    }
    const locked = t.split('data-testid="cutover-step-address"')[1]!.split("</li>")[0]!;
    expect(locked.slice(locked.indexOf("cutover-step-body"))).toContain("cutover-address-locked");
  });
  test("a row with nothing to say under it has no empty body", () => {
    const li = card(startable()).split('data-testid="cutover-open-items"')[1]!.split("</li>")[0]!;
    expect(li).not.toContain("cutover-step-body");
  });
  const css = readFileSync(join(import.meta.dir, "..", "styles", "settings.css"), "utf8");
  const rule = (sel: string) => css.split("}").find((b) => b.includes(`\n${sel} {`) || b.startsWith(`${sel} {`))!;
  test("the body is indented to the label's left edge: the number's width, the dot and the two gaps, all tokens", () => {
    const body = rule(".cutover-step-body");
    expect(body).toContain("padding-left: var(--cutover-indent)");
    const indent = css.match(/--cutover-indent:\s*([^;]+);/)![1]!;
    expect(indent).toBe("calc(var(--space-4) + var(--dot) + var(--space-2) * 2)");
    expect(rule(".cutover-step-n")).toContain("min-width: var(--space-4)");
    expect(rule(".cutover-step-line")).toContain("gap: var(--space-2)");
  });
});

describe("the numbers beside the conditions", () => {
  test("each group counts its own rows, in the markup, so no list marker moves with what is under a row", () => {
    const m = card(trial());
    expect(m).toContain('data-testid="cutover-steps-trial"');
    expect([...m.matchAll(/data-n="(\d)"/g)].map((x) => x[1])).toEqual(["1", "2", "3", "1", "2", "3"]);
    expect([...m.matchAll(/class="cutover-step-n ui-ink2" aria-hidden="true">(\d)</g)].map((x) => x[1])).toEqual(["1", "2", "3", "1", "2", "3"]);
    expect(m).toMatch(/<ol class="cutover-steps" role="list"/);
  });
  test("the first-task chooser being open adds no numbered row and moves no number", () => {
    const two = { candidates: [{ task_id: "t-1", title: "One", pr_url: null }, { task_id: "t-2", title: "Two", pr_url: null }] };
    const nums = (m: string) => [...m.matchAll(/data-n="(\d)"/g)].map((x) => x[1]);
    expect(nums(card(trial(two), { choosing: true }))).toEqual(nums(card(trial(two))));
  });
});

describe("the conditions' dots", () => {
  test("a condition not done is a ring, a done one is solid", () => {
    expect(count(card(view()), 'data-kind="ring"')).toBe(4);
    expect(count(card(view()), 'data-kind="solid"')).toBe(2);
    expect(card(finishable())).not.toContain('data-kind="ring"');
  });
});

describe("a refusal after a press", () => {
  test("its sentence is shown inline, as an alert", () => {
    const m = card(trial(), { notice: "A count moved during the switch, so nothing was changed." });
    expect(m).toContain('data-testid="cutover-refusal"');
    expect(m).toContain("A count moved during the switch, so nothing was changed.");
    expect(m).toContain('role="alert"');
  });
  test("without one there is none", () => expect(card(trial())).not.toContain("cutover-refusal"));
  test("while a call is on its way every button is off", () => {
    const m = card(trial(), { busy: true });
    for (const id of ["cutover-first-task-button", "cutover-reboot-button", "cutover-finish", "cutover-switch-back"]) expect(disabled(m, id)).toBe(true);
    expect(disabled(card(startable(), { busy: true }), "cutover-trial")).toBe(true);
  });
});

describe("cut over", () => {
  const m = card(final());
  test("the stage, the archive line exactly, and no conditions and no primary button", () => {
    expect(m).toContain('data-stage="cut-over"');
    expect(m).toMatch(/data-testid="cutover-stage">Cut over</);
    expect(m).toContain('data-testid="cutover-archive-line"');
    expect(m).toContain("Archived: 214 tasks, 31 decisions, 9 Factory weeks (the old era; nothing is deleted). Backup at /b/2026-12-09-engine-cutover, verified (counts equal).");
    for (const id of ["cutover-step-backup", "cutover-step-first-task", "cutover-step-reboot", "cutover-open-items", 'cutover-trial"', "cutover-finish", "cutover-backup-button", "On trial, the Mac shows only"]) expect(m).not.toContain(id);
  });
  test("the counts before and after are there, and a moved table is marked unequal", () => {
    expect(m).toContain("Counts before and after");
    expect(m).toContain('data-table="crew_tasks" data-equal="true"');
    expect(card(final({ preflight: { before: [{ table: "crew_tasks", rows: 214 }], after: [{ table: "crew_tasks", rows: 215 }] } }))).toContain('data-table="crew_tasks" data-equal="false"');
  });
  test("Switch back is there and on, and off when the Mac says it cannot", () => {
    expect(m).toContain("Switch back to the first mate");
    expect(disabled(m, "cutover-switch-back")).toBe(false);
    expect(disabled(card(final({ can_switch_back: false })), "cutover-switch-back")).toBe(true);
  });
  test("no pre-flight recorded: no table, the line stays", () => {
    const none = card(final({ preflight: null }));
    expect(none).not.toContain("cutover-preflight");
    expect(none).toContain("cutover-archive-line");
  });
  test("a figure the Mac did not give is unknown on the line", () => expect(card(final({ archive: { tasks: undefined as unknown as number, decisions: 31, factory_weeks: 9 } }))).toContain("Archived: unknown tasks, 31 decisions, 9 Factory weeks"));
});

describe("a trial after a cut-over", () => {
  const back = () => startable({ stage: "firstmate", cut_over_at: at(10, 0), steps: { ...finishable().steps, trial: null }, preflight: null });
  const m = card(back());
  test("only the trial's own checks are drawn, with the note that it resumes as cut over", () => {
    expect(m).toContain("To start the trial");
    expect(m).not.toContain("To make it final");
    for (const id of ["cutover-step-first-task", "cutover-step-reboot", "cutover-step-reachable", "cutover-first-task-button", "cutover-reboot-button"]) expect(m).not.toContain(id);
    expect(m).toContain('data-testid="cutover-resumes"');
    expect(m).toContain("resumes it as cut over");
  });
  test("Start the trial is the one primary button, and no Make final", () => {
    expect(m).toContain('data-testid="cutover-trial"');
    expect(m).not.toContain("cutover-finish");
  });
  test("an ordinary first stage has no such note", () => expect(card(startable())).not.toContain("cutover-resumes"));
});

describe("the engine's address field", () => {
  const field = (v: CutoverView, busy = false) => renderToStaticMarkup(createElement(AddressField, { view: v, busy, save: async () => ({ ok: true, kind: "done" }), onSaved: noop }));
  test("not saved: two labelled inputs and Save, off while they are empty, and no Change", () => {
    const m = card(view({ engine_address: null }));
    expect(m).toContain('data-testid="cutover-address"');
    expect(m).toContain('data-saved="false"');
    expect(m).toContain('data-testid="cutover-address-target"');
    expect(m).toContain('data-testid="cutover-address-label"');
    expect(m).toContain('placeholder="user@host or ssh alias"');
    expect(m).toContain('placeholder="lowercase letters, digits, dashes"');
    expect(m).toContain('aria-label="Engine&#x27;s address"');
    expect(m).toContain('aria-label="Label"');
    expect(m).toContain('data-testid="cutover-address-save"');
    expect(disabled(m, "cutover-address-save")).toBe(true);
    expect(m).toContain('type="submit"');
    expect(m).not.toContain("cutover-address-change");
    expect(m).not.toContain("cutover-address-cancel");
    expect(m).toContain('data-testid="cutover-step-address" data-done="false"');
  });
  test("saved, in the first stage: its label, its target, and a Change… that works", () => {
    const m = card(view({ engine_address: ADDRESS, can_switch: { ok: true } }));
    expect(m).toContain('data-saved="true"');
    expect(m).toContain(">lab<");
    expect(m).toContain(">engine@203.0.113.25<");
    expect(m).toContain('data-testid="cutover-address-change"');
    expect(disabled(m, "cutover-address-change")).toBe(false);
    expect(m).not.toContain("cutover-address-locked");
    expect(m).not.toContain("cutover-address-target");
    expect(m).toContain('data-testid="cutover-step-address" data-done="true"');
  });
  test("saved, on trial or after: Change… is off and says how to change it", () => {
    for (const v of [trial({ engine_address: ADDRESS }), final({ engine_address: ADDRESS })]) {
      const m = v.stage === "cut-over" ? field(v) : card(v);
      expect(disabled(m, "cutover-address-change")).toBe(true);
      expect(m).toContain('data-testid="cutover-address-locked"');
      expect(m).toContain("Switch back to the first mate to change it.");
    }
  });
  test("while another call is on its way Change… is off", () => expect(disabled(card(view({ engine_address: ADDRESS }), { busy: true }), "cutover-address-change")).toBe(true));
  test("the field alone, saved: no input", () => expect(field(view({ engine_address: ADDRESS }))).not.toContain("<input"));
  test("a view with no address reported draws the form, and the Save is off while busy", () => {
    expect(field(view())).toContain("cutover-address-save");
    expect(disabled(field(view({ engine_address: null }), true), "cutover-address-save")).toBe(true);
  });
  test("nothing of a refusal before one", () => expect(field(view({ engine_address: null }))).not.toContain("cutover-address-problem"));
  const base = { view: view({ engine_address: null }), busy: false, editing: false, target: "", label: "", sending: false, problem: null as string | null, onTarget: noop, onLabel: noop, onSave: noop, onChange: noop, onCancel: noop };
  const fv = (o: Partial<typeof base> = {}) => AddressFieldView({ ...base, ...o } as never);
  const mark = (o: Partial<typeof base> = {}) => renderToStaticMarkup(createElement(AddressFieldView, { ...base, ...o }));
  test("the validator's sentence is shown under the inputs, as an alert, and the typed words stay", () => {
    const m = mark({ target: "nonsense", label: "Lab", problem: "An address looks like user@host." });
    expect(m).toContain('data-testid="cutover-address-problem"');
    expect(m).toContain("An address looks like user@host.");
    expect(m).toContain('role="alert"');
    expect(m).toContain('value="nonsense"');
    expect(m).toContain('value="Lab"');
  });
  test("Enter (the form's submit) saves once both are filled, and does nothing while either is empty, busy or sending", () => {
    const hits: string[] = [];
    const submit = (o: Partial<typeof base>) => {
      const form = byId(fv({ onSave: () => void hits.push("save"), ...o }), "cutover-address")[0]!;
      (form.props!.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => void hits.push("prevent") });
    };
    submit({ target: "engine@203.0.113.25", label: "lab" });
    expect(hits).toEqual(["prevent", "save"]);
    hits.length = 0;
    submit({ target: "engine@203.0.113.25", label: "" });
    submit({ target: "", label: "lab" });
    submit({ target: "engine@203.0.113.25", label: "lab", busy: true });
    submit({ target: "engine@203.0.113.25", label: "lab", sending: true });
    expect(hits.filter((h) => h === "save")).toEqual([]);
  });
  test("Save is on when both are filled, and says Saving… while it is on its way", () => {
    expect(disabled(mark({ target: "engine@203.0.113.25", label: "lab" }), "cutover-address-save")).toBe(false);
    expect(disabled(mark({ target: "engine@203.0.113.25", label: " " }), "cutover-address-save")).toBe(true);
    const m = mark({ target: "engine@203.0.113.25", label: "lab", sending: true });
    expect(disabled(m, "cutover-address-save")).toBe(true);
    expect(m).toContain("Saving…");
  });
  test("each input hands its own text to its own handler", () => {
    const got: string[] = [];
    const t = fv({ onTarget: (v: string) => void got.push(`t:${v}`), onLabel: (v: string) => void got.push(`l:${v}`) });
    (byId(t, "cutover-address-target")[0]!.props!.onChange as (e: unknown) => void)({ currentTarget: { value: "engine@203.0.113.25" } });
    (byId(t, "cutover-address-label")[0]!.props!.onChange as (e: unknown) => void)({ currentTarget: { value: "lab" } });
    expect(got).toEqual(["t:engine@203.0.113.25", "l:lab"]);
  });
  test("Change… opens the form with Cancel, filled by what the field holds; Cancel closes it", () => {
    const calls: string[] = [];
    const saved = { ...base, view: view({ engine_address: ADDRESS }) };
    (byId(AddressFieldView({ ...saved, onChange: () => void calls.push("change") } as never), "cutover-address-change")[0]!.props!.onClick as () => void)();
    const editing = mark({ ...saved, editing: true, target: "engine@203.0.113.25", label: "lab" });
    expect(editing).toContain('value="engine@203.0.113.25"');
    expect(editing).toContain('data-testid="cutover-address-cancel"');
    (byId(AddressFieldView({ ...saved, editing: true, onCancel: () => void calls.push("cancel") } as never), "cutover-address-cancel")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual(["change", "cancel"]);
  });
  test("a first save has no Cancel (nothing to go back to)", () => expect(mark({ editing: true })).not.toContain("cutover-address-cancel"));
  test("the inputs hold nothing the page invented", () => expect(field(view({ engine_address: null }))).not.toMatch(/value="[^"]+"/));
});

describe("switched back", () => {
  test("it is the first state again, with the conditions as recorded and no archive line", () => {
    const m = card(startable({ stage: "firstmate", cut_over_at: at(10, 0), can_switch_back: false, preflight: null }));
    expect(m).toContain("cutover-step-backup");
    expect(m).toContain('data-testid="cutover-trial"');
    expect(m).not.toContain("cutover-archive-line");
    expect(m).not.toContain("cutover-switch-back");
  });
});

const dlg = (kind: "trial" | "finish" | "reboot" | "switch-back", v: CutoverView, over: { problem?: string | null; sending?: boolean } = {}) =>
  renderToStaticMarkup(createElement(CutoverDialogView, { kind, view: v, problem: over.problem ?? null, sending: over.sending ?? false, onCancel: noop, onConfirm: noop }));

describe("the dialogs", () => {
  test("the trial names the consequences, the backup and the way back, and has Cancel and Start trial", () => {
    const m = dlg("trial", startable());
    expect(m).toContain('data-testid="cutover-confirm"');
    expect(m).toContain('data-kind="trial"');
    expect(m).toContain('role="dialog"');
    expect(m).toContain('aria-modal="true"');
    expect(m).toContain("Start the trial?");
    expect(m).toContain("The crew, Home and the Factory will show only the new engine. The old crew&#x27;s 214 tasks are hidden here, not deleted, and counted in Settings. The old crew keeps running on the lab, untouched. Backup: /b/2026-12-09-engine-cutover. You can switch back at any time.");
    expect(m).toContain('data-testid="cutover-confirm-cancel"');
    expect(m).toContain('data-testid="cutover-confirm-yes"');
    expect(m).toContain(">Start trial<");
    expect(m).not.toContain("still open");
  });
  test("with open old tasks it names them and the count, and says hidden here, not closed", () => {
    const m = dlg("trial", startable({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } }));
    expect(m).toContain("3 old tasks are still open on the lab; they will be hidden here, not closed: old-a, old-b, old-c.");
    expect(m).toContain('data-testid="cutover-confirm-open"');
  });
  test("making it final says what it records, and that the way back stays", () => {
    const m = dlg("finish", finishable());
    expect(m).toContain("Make the cut-over final?");
    expect(m).toContain("This records the cut-over as final: the first real task and the restart check are done, and the engine answers. The old crew stays installed, and you can still switch back to it.");
    expect(m).toContain('data-kind="finish"');
    expect(m).toContain(">Make final<");
  });
  test("the restart check's dialog names what is attested", () => {
    const m = dlg("reboot", trial());
    expect(m).toContain("Record the restart check?");
    expect(m).toContain("You saw the engine come back by itself and an in-flight task shown interrupted.");
    expect(m).toContain('data-kind="reboot"');
    expect(m).toContain(">Record<");
  });
  test("the way back's dialog says the new engine's tasks are hidden, not deleted", () => {
    const m = dlg("switch-back", final());
    expect(m).toContain("Switch back to the first mate?");
    expect(m).toContain("The old crew&#x27;s tasks show again; the new engine&#x27;s tasks are hidden, not deleted.");
    expect(m).toContain('data-kind="switch-back"');
  });
  test("a refusal keeps it open and is its sentence in the dialog", () => {
    const m = dlg("trial", startable(), { problem: "The Mac&#x27;s counts moved; nothing was changed." });
    expect(m).toContain('data-testid="cutover-refusal"');
    expect(m).toContain('role="alert"');
  });
  test("while sending the confirming button is off and says so", () => {
    const m = dlg("trial", startable(), { sending: true });
    expect(disabled(m, "cutover-confirm-yes")).toBe(true);
    expect(m).toContain("Starting…");
    expect(dlg("finish", finishable(), { sending: true })).toContain("Finishing…");
  });
  test("the stateful dialog draws the same words and no problem before an answer", () => {
    const m = renderToStaticMarkup(createElement(CutoverDialog, { kind: "trial", view: startable(), onCancel: noop, onConfirm: async () => ({ ok: true, kind: "done" }), onDone: noop }));
    expect(m).toContain("Start the trial?");
    expect(m).not.toContain("cutover-refusal");
  });
});
