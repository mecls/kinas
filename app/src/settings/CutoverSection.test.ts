import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CutoverView } from "../api.ts";
import { CutoverCard, CutoverDialog, CutoverDialogView } from "./CutoverSection.tsx";

// Settings → Cut-over, drawn to markup (DESIGN.md 1.15, slice 11; build spec §26 D3; mockup settings-engine.html): the four conditions with their
// buttons, the switch with its reason, the dialogs' words, the archive line and its table. The decisions are crew/cutover.test.ts's; this is that
// each state draws them, and that every testid the e2e clicks is there.

const at = (h: number, m: number) => Date.UTC(2026, 11, 9, h, m);
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const step = (h: number, m: number, ref: string | null = null) => ({ at: at(h, m), ref, detail: null });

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
const ready = (over: Partial<CutoverView> = {}) =>
  view({
    steps: { backup: step(8, 40, "/b/2026-12-09-engine-cutover"), first_task: step(9, 0, "https://github.com/example-owner/example-repo/pull/131"), reboot_check: step(9, 2) },
    backup_ref: "/b/2026-12-09-engine-cutover",
    can_switch: { ok: true },
    ...over,
  });
const switched = (over: Partial<CutoverView> = {}) =>
  ready({
    engine: "hermes",
    cut_over_at: at(10, 0),
    can_switch_back: true,
    preflight: { before: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }], after: [{ table: "crew_tasks", rows: 214 }, { table: "crew_decisions", rows: 31 }] },
    ...over,
  });

const noop = () => {};
const card = (v: CutoverView, o: { choosing?: boolean; busy?: boolean; notice?: string | null } = {}) =>
  renderToStaticMarkup(
    createElement(CutoverCard, { view: v, when: time, busy: o.busy ?? false, choosing: o.choosing ?? false, notice: o.notice ?? null, onBackup: noop, onChoosing: noop, onRecord: noop, onReboot: noop, onSwitch: noop, onSwitchBack: noop }),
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
  CutoverCard({ view: v, when: time, busy: false, choosing: o.choosing ?? false, notice: null, onBackup: noop, onChoosing: noop, onRecord: noop, onReboot: noop, onSwitch: noop, onSwitchBack: noop, ...h } as never);
const byId = (t: unknown, id: string) => find(t, (e) => e.props!["data-testid"] === id);
const count = (m: string, needle: string) => m.split(needle).length - 1;

describe("before the switch: nothing done", () => {
  const m = card(view());
  test("the card and its four conditions, each by its testid, none done", () => {
    expect(m).toContain('data-testid="cutover-card"');
    for (const id of ["cutover-step-backup", "cutover-step-first-task", "cutover-step-reboot", "cutover-open-items"]) expect(m).toContain(`data-testid="${id}"`);
    expect(m).toContain('data-testid="cutover-step-backup" data-done="false"');
    expect(m).toContain('data-testid="cutover-open-items" data-done="true"');
    expect(m).toContain("Backup of the Mac&#x27;s store taken and verified (counts equal)");
    expect(m).toContain("The first real task finished through Hermes and Pi, and you approved it");
    expect(m).toContain("Again after a lab restart");
    expect(m).toContain("The old crew&#x27;s open items: 0");
  });
  test("a button for each undone step, and the restart check's note under it", () => {
    expect(m).toContain('data-testid="cutover-backup-button"');
    expect(m).toContain("Take and verify the backup");
    expect(m).toContain('data-testid="cutover-first-task-button"');
    expect(m).toContain("Record the first task…");
    expect(m).toContain('data-testid="cutover-reboot-button"');
    expect(m).toContain("Record the restart check");
    expect(m).toContain("Restart the engine on the lab, then press this once Kinas shows it back.");
  });
  test("the switch is disabled with the refusal's sentence as its visible reason and its title", () => {
    expect(m).toMatch(/<button[^>]*data-testid="cutover-switch"[^>]*disabled=""/);
    expect(m).toContain('data-testid="cutover-switch-reason"');
    expect(m).toContain(">Take and verify the backup first.<");
    expect(m).toContain('title="Take and verify the backup first."');
    expect(m).toContain("Switch to Hermes");
  });
  test("the two notes, and none of the after-switch parts", () => {
    expect(m).toContain("The old crew stays installed and can be switched back to until its code is removed.");
    expect(m).toContain("Backing up here covers the Mac&#x27;s store only; the old crew&#x27;s own state on the lab is not touched.");
    for (const id of ["cutover-archive-line", "cutover-preflight", "cutover-switch-back", "cutover-refusal"]) expect(m).not.toContain(id);
  });
  test("no code word reaches the page", () => expect(m).not.toContain("no-backup"));
});

describe("before the switch: some done", () => {
  const m = card(
    view({
      steps: { backup: step(8, 40, "/b/x"), first_task: null, reboot_check: null },
      backup_drift: [{ table: "crew_tasks", backup_rows: 214, live_rows: 217 }],
      old_open: { count: 2, names: ["old-a", "old-b"] },
      can_switch: { ok: false, reason: "no-first-task", why: "No real task has been recorded yet." },
    }),
  );
  test("the done step says when and loses its button; the others keep theirs", () => {
    expect(m).toContain('data-testid="cutover-step-backup" data-done="true"');
    expect(m).toContain("08:40");
    expect(m).not.toContain("cutover-backup-button");
    expect(m).toContain("cutover-first-task-button");
    expect(m).toContain("cutover-reboot-button");
  });
  test("the drift line is quiet and says normal", () => expect(m).toContain("Since the backup the old crew added 3 rows (this is normal until the switch)."));
  test("the old crew's open items are named, and not a button", () => {
    expect(m).toContain("The old crew&#x27;s open items: 2");
    expect(m).toContain("old-a");
    expect(m).toContain("old-b");
    expect(m).toContain('data-testid="cutover-open-items" data-done="false"');
  });
  test("the reason is the new refusal's sentence", () => expect(m).toContain(">No real task has been recorded yet.<"));
});

describe("before the switch: all done and switchable", () => {
  const m = card(ready());
  test("the switch is enabled and has no reason beside it", () => {
    expect(m).not.toMatch(/<button[^>]*data-testid="cutover-switch"[^>]*disabled/);
    expect(m).not.toContain("cutover-switch-reason");
  });
  test("every step is done, with the first task's pull request, and no step button is left", () => {
    expect(count(m, 'data-done="true"')).toBe(4);
    expect(m).toContain("PR #131 · 09:00");
    for (const id of ["cutover-backup-button", "cutover-first-task-button", "cutover-reboot-button"]) expect(m).not.toContain(id);
  });
});

describe("the first-task chooser", () => {
  test("with candidates: one choice each with its id, its title and its pull request", () => {
    const m = card(view({ candidates: [{ task_id: "t-1", title: "Fix the example", pr_url: "https://github.com/example-owner/example-repo/pull/12" }, { task_id: "t-2", title: "Other change", pr_url: null }] }), { choosing: true });
    expect(count(m, 'data-testid="cutover-first-task-choice"')).toBe(2);
    expect(m).toContain('data-testid="cutover-first-task-choice" data-id="t-1"');
    expect(m).toContain('data-testid="cutover-first-task-choice" data-id="t-2"');
    expect(m).toContain("Fix the example");
    expect(m).toContain("PR #12");
    expect(m).toContain("Record");
    expect(m).not.toContain("No finished task qualifies yet");
  });
  test("with none it says so, and offers no choice", () => {
    const m = card(view(), { choosing: true });
    expect(m).toContain("No finished task qualifies yet");
    expect(m).not.toContain("cutover-first-task-choice");
  });
  test("closed it draws nothing of the chooser", () => expect(card(view({ candidates: [{ task_id: "t-1", title: "x", pr_url: null }] }))).not.toContain("cutover-first-task-choice"));
  test("a step that is already done has no chooser even if asked", () => expect(card(ready(), { choosing: true })).not.toContain("cutover-first-task-choice"));
});

describe("each button is wired to its own handler", () => {
  test("the backup, the restart check and the switch", () => {
    const calls: string[] = [];
    const t = tree(view({ can_switch: { ok: true } }), { onBackup: () => void calls.push("backup"), onReboot: () => void calls.push("reboot"), onSwitch: () => void calls.push("switch") });
    (byId(t, "cutover-backup-button")[0]!.props!.onClick as () => void)();
    (byId(t, "cutover-reboot-button")[0]!.props!.onClick as () => void)();
    (byId(t, "cutover-switch")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual(["backup", "reboot", "switch"]);
  });
  test("the first-task button opens the chooser, and closes it when it is open", () => {
    const calls: boolean[] = [];
    (byId(tree(view(), { onChoosing: (o: boolean) => void calls.push(o) }), "cutover-first-task-button")[0]!.props!.onClick as () => void)();
    (byId(tree(view(), { onChoosing: (o: boolean) => void calls.push(o) }, { choosing: true }), "cutover-first-task-button")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual([true, false]);
  });
  test("a choice records its own task id, and no other", () => {
    const ids: string[] = [];
    const t = tree(view({ candidates: [{ task_id: "t-1", title: "One", pr_url: null }, { task_id: "t-2", title: "Two", pr_url: null }] }), { onRecord: (id: string) => void ids.push(id) }, { choosing: true });
    const choices = byId(t, "cutover-first-task-choice");
    expect(choices.map((c) => c.props!["data-id"])).toEqual(["t-1", "t-2"]);
    (choices[1]!.props!.onClick as () => void)();
    (choices[0]!.props!.onClick as () => void)();
    expect(ids).toEqual(["t-2", "t-1"]);
  });
  test("Switch back asks for its confirmation", () => {
    const calls: string[] = [];
    (byId(tree(switched(), { onSwitchBack: () => void calls.push("back") }), "cutover-switch-back")[0]!.props!.onClick as () => void)();
    expect(calls).toEqual(["back"]);
  });
});

describe("the conditions' dots", () => {
  test("a condition not done is a ring, a done one is solid", () => {
    expect(card(view())).toContain('data-kind="ring"');
    expect(count(card(view()), 'data-kind="ring"')).toBe(3);
    expect(count(card(view()), 'data-kind="solid"')).toBe(1);
    expect(card(ready())).not.toContain('data-kind="ring"');
  });
});

describe("a refusal after a press", () => {
  test("its sentence is shown inline, as an alert", () => {
    const m = card(ready(), { notice: "A count moved during the switch, so nothing was changed." });
    expect(m).toContain('data-testid="cutover-refusal"');
    expect(m).toContain("A count moved during the switch, so nothing was changed.");
    expect(m).toContain('role="alert"');
  });
  test("without one there is none", () => expect(card(ready())).not.toContain("cutover-refusal"));
  test("while a call is on its way every button is off", () => {
    const m = card(view(), { busy: true });
    for (const id of ["cutover-backup-button", "cutover-first-task-button", "cutover-reboot-button"]) expect(m).toMatch(new RegExp(`<button[^>]*data-testid="${id}"[^>]*disabled`));
  });
});

describe("after the switch", () => {
  const m = card(switched());
  test("the archive line, exactly, and no conditions", () => {
    expect(m).toContain('data-testid="cutover-archive-line"');
    expect(m).toContain("Archived: 214 tasks, 31 decisions, 9 Factory weeks (the old era; nothing is deleted). Backup at /b/2026-12-09-engine-cutover, verified (counts equal).");
    for (const id of ["cutover-step-backup", "cutover-step-first-task", "cutover-step-reboot", "cutover-open-items", "cutover-switch\"", "cutover-backup-button"]) expect(m).not.toContain(id);
  });
  test("the counts before and after sit under a closed disclosure, a row per table", () => {
    expect(m).toContain("Counts before and after");
    expect(m).toContain("<details");
    expect(m).not.toContain("<details open");
    expect(m).toContain('data-testid="cutover-preflight"');
    expect(m).toContain('data-table="crew_tasks" data-equal="true"');
    expect(m).toContain('data-table="crew_decisions" data-equal="true"');
    expect(count(m, ">214<")).toBeGreaterThanOrEqual(2);
  });
  test("a table whose count moved is marked unequal", () => {
    const moved = card(switched({ preflight: { before: [{ table: "crew_tasks", rows: 214 }], after: [{ table: "crew_tasks", rows: 215 }] } }));
    expect(moved).toContain('data-table="crew_tasks" data-equal="false"');
  });
  test("Switch back is there, on, and a quiet note is gone", () => {
    expect(m).toContain('data-testid="cutover-switch-back"');
    expect(m).toContain("Switch back to the first mate");
    expect(m).not.toMatch(/<button[^>]*data-testid="cutover-switch-back"[^>]*disabled/);
  });
  test("Switch back is off when the Mac says it cannot", () => expect(card(switched({ can_switch_back: false }))).toMatch(/<button[^>]*data-testid="cutover-switch-back"[^>]*disabled/));
  test("no pre-flight recorded: no table, the line stays", () => {
    const none = card(switched({ preflight: null }));
    expect(none).not.toContain("cutover-preflight");
    expect(none).toContain("cutover-archive-line");
  });
  test("a figure the Mac did not give is unknown on the line", () => expect(card(switched({ archive: { tasks: undefined as unknown as number, decisions: 31, factory_weeks: 9 } }))).toContain("Archived: unknown tasks, 31 decisions, 9 Factory weeks"));
});

describe("switched back", () => {
  test("it is the first state again, with the conditions as recorded and no archive line", () => {
    const m = card(ready({ engine: "firstmate", cut_over_at: at(10, 0), can_switch_back: false, preflight: null }));
    expect(m).toContain("cutover-step-backup");
    expect(m).toContain("cutover-switch");
    expect(m).not.toContain("cutover-archive-line");
    expect(m).not.toContain("cutover-switch-back");
  });
});

const dlg = (kind: "switch" | "reboot" | "switch-back", v: CutoverView, over: { problem?: string | null; sending?: boolean } = {}) =>
  renderToStaticMarkup(createElement(CutoverDialogView, { kind, view: v, problem: over.problem ?? null, sending: over.sending ?? false, onCancel: noop, onConfirm: noop }));

describe("the dialogs", () => {
  test("the switch names the consequences, the backup and the way back, and has Cancel and Switch", () => {
    const m = dlg("switch", ready());
    expect(m).toContain('data-testid="cutover-confirm"');
    expect(m).toContain('role="dialog"');
    expect(m).toContain('aria-modal="true"');
    expect(m).toContain("Switch to Hermes?");
    expect(m).toContain("The crew, Home and the Factory will show only the new engine. The old crew&#x27;s 214 tasks are hidden, not deleted, and counted in Settings. Backup: /b/2026-12-09-engine-cutover. You can switch back.");
    expect(m).toContain('data-testid="cutover-confirm-cancel"');
    expect(m).toContain('data-testid="cutover-confirm-yes"');
    expect(m).toContain(">Switch<");
    expect(m).not.toContain("still open");
  });
  test("with open old tasks it names them and the count, and says hidden, not closed", () => {
    const m = dlg("switch", ready({ old_open: { count: 3, names: ["old-a", "old-b", "old-c"] } }));
    expect(m).toContain("3 old tasks are still open; they will be hidden, not closed: old-a, old-b, old-c.");
    expect(m).toContain('data-testid="cutover-confirm-open"');
  });
  test("the restart check's dialog names what is attested", () => {
    const m = dlg("reboot", view());
    expect(m).toContain("Record the restart check?");
    expect(m).toContain("You saw the engine come back by itself and an in-flight task shown interrupted.");
    expect(m).toContain('data-kind="reboot"');
    expect(m).toContain(">Record<");
  });
  test("the way back's dialog says the new engine's tasks are hidden, not deleted", () => {
    const m = dlg("switch-back", switched());
    expect(m).toContain("Switch back to the first mate?");
    expect(m).toContain("The old crew&#x27;s tasks show again; the new engine&#x27;s tasks are hidden, not deleted.");
    expect(m).toContain('data-kind="switch-back"');
  });
  test("a refusal keeps it open and is its sentence in the dialog", () => {
    const m = dlg("switch", ready(), { problem: "The Mac&#x27;s counts moved; nothing was changed." });
    expect(m).toContain('data-testid="cutover-refusal"');
    expect(m).toContain('role="alert"');
  });
  test("while sending the confirming button is off and says so", () => {
    const m = dlg("switch", ready(), { sending: true });
    expect(m).toMatch(/<button[^>]*data-testid="cutover-confirm-yes"[^>]*disabled/);
    expect(m).toContain("Switching…");
  });
  test("the stateful dialog draws the same words and no problem before an answer", () => {
    const m = renderToStaticMarkup(createElement(CutoverDialog, { kind: "switch", view: ready(), onCancel: noop, onConfirm: async () => ({ ok: true, kind: "done" }), onDone: noop }));
    expect(m).toContain("Switch to Hermes?");
    expect(m).not.toContain("cutover-refusal");
  });
});
