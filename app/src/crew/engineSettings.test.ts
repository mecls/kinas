import { describe, expect, test } from "bun:test";
import type { EngineDecision, EngineHeaderView } from "../api.ts";
import { confirmSentence, defaultModelId, dialogKey, lastChangeLine, limitRows, modelFailure, modelRows, nextModelId, setModelNotice } from "./engineSettings.ts";

// Settings → The engine: the model registry with its confirmation, the last change, and the limits (DESIGN.md 1.15, slice 10; PRD rules 3, 13, 17;
// build spec §24 D4, D6; keymap.md). The lab's registry decides what exists; these only say what Kinas offers and in which words.

const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: 1000, checks: [],
  models: [
    { id: "m-fast", kind: "local", default: true, available: true },
    { id: "m-big", kind: "local", default: false, available: true },
    { id: "m-off", kind: "local", default: false, available: false },
    { id: "c-1", kind: "cloud", default: false, available: true },
  ],
  health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, allowlist: [], ...over,
});
const decision = (over: Partial<EngineDecision>): EngineDecision => ({ outcome: "delivered", reason: null, why: null, ...over });

describe("which models offer Change…", () => {
  test("only a local model that is available and not the default", () => {
    const rows = modelRows(header());
    expect(rows.map((r) => [r.id, r.canChange])).toEqual([["m-fast", false], ["m-big", true], ["m-off", false], ["c-1", false]]);
  });
  test("each row says its kind, whether it is the default and whether it is available, in words", () => {
    const rows = modelRows(header());
    expect(rows[0]).toEqual({ id: "m-fast", kind: "local", where: "local", isDefault: true, available: true, state: "default · available", canChange: false });
    expect(rows[2]!.state).toBe("not available");
    expect(rows[3]!.state).toBe("available");
    expect(rows[3]!.where).toBe("cloud");
  });
  test("no models, no rows", () => expect(modelRows(header({ models: [] }))).toEqual([]));
  test("the default model's id, or null when none is marked", () => {
    expect(defaultModelId(header())).toBe("m-fast");
    expect(defaultModelId(header({ models: [{ id: "a", kind: "local", default: false, available: true }] }))).toBeNull();
  });
});

describe("the confirmation's sentence (PRD rule 13)", () => {
  test("names the consequence, exactly", () => {
    expect(confirmSentence("m-big", "m-fast")).toBe("The next task will run on m-big instead of m-fast. Tasks already running are not changed.");
  });
  test("with no known default it does not say instead of what", () => {
    expect(confirmSentence("m-big", null)).toBe("The next task will run on m-big. Tasks already running are not changed.");
  });
});

describe("the dialog's keys (keymap.md)", () => {
  const k = (key: string, o: Partial<{ repeat: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) => ({ key, repeat: false, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...o });
  test("Enter confirms and Esc cancels", () => {
    expect(dialogKey(k("Enter"), "other")).toBe("confirm");
    expect(dialogKey(k("Escape"), "other")).toBe("cancel");
    expect(dialogKey(k("Escape"), "cancel")).toBe("cancel");
  });
  test("a held Enter, which is the key that opened the dialog repeating, never confirms", () => {
    expect(dialogKey(k("Enter", { repeat: true }), "other")).toBeNull();
  });
  test("with Cancel focused Enter is Cancel's own press, not a confirmation", () => expect(dialogKey(k("Enter"), "cancel")).toBeNull());
  test("a modified Enter is nothing", () => {
    for (const m of ["metaKey", "ctrlKey", "altKey"] as const) expect(dialogKey(k("Enter", { [m]: true }), "other")).toBeNull();
  });
  test("Tab and ⇧Tab move between the stops", () => {
    expect(dialogKey(k("Tab"), "other")).toBe("tab");
    expect(dialogKey(k("Tab", { shiftKey: true }), "other")).toBe("shift-tab");
    expect(dialogKey(k("a"), "other")).toBeNull();
    for (const m of ["metaKey", "ctrlKey", "altKey"] as const) expect(dialogKey(k("Tab", { [m]: true }), "other")).toBeNull();
  });
});

describe("what the companion's answer does", () => {
  test("delivered closes the dialog with a notice; already closes it quietly", () => {
    expect(setModelNotice(decision({ outcome: "delivered" }))).toEqual({ text: "Default model changed", error: false, close: true, problem: null });
    expect(setModelNotice(decision({ outcome: "already" }))).toEqual({ text: "That model is already the default", error: false, close: true, problem: null });
  });
  test("a refusal keeps the dialog open with the companion's own sentence", () => {
    expect(setModelNotice(decision({ outcome: "refused", why: "that model is not available on the lab right now" }))).toEqual({
      text: "Not changed: that model is not available on the lab right now", error: true, close: false, problem: "Not changed: that model is not available on the lab right now",
    });
    expect(setModelNotice(decision({ outcome: "refused", why: null })).problem).toBe("Not changed");
  });
  test("a refusal's sentence is one line, at most 240 characters", () => {
    const n = setModelNotice(decision({ outcome: "refused", why: `a\n  b ${"x".repeat(400)}` }));
    expect(n.problem!.includes("\n")).toBe(false);
    expect(n.problem!.length).toBeLessThanOrEqual("Not changed: ".length + 240);
  });
  test("a decision that is no longer open closes it and says to look again", () => {
    const n = setModelNotice(decision({ outcome: "not_open" }));
    expect(n).toEqual({ text: "That changed since you looked: look at the models again", error: true, close: true, problem: null });
  });
  test("a door failure says nothing was changed, and a machine not on Hermes says so", () => {
    expect(modelFailure("unreachable", "")).toBe("Can't reach the home lab. Nothing was changed.");
    expect(modelFailure("not_hermes", "x")).toBe("This machine isn't set to the Hermes engine.");
    expect(modelFailure("bad_request", "its id was wrong")).toBe("That can't be sent: its id was wrong");
    expect(modelFailure(null, "the lab said no")).toBe("the lab said no");
  });
});

describe("the request id of a change (PRD rule 18)", () => {
  let n = 0;
  const mint = () => `id-${++n}`;
  test("a first press mints one; after a door failure the same model keeps it; another model, or an answer, gets a new one", () => {
    const a = nextModelId(null, "m-big", null, mint);
    expect(a.id).toBe("id-1");
    expect(nextModelId(a, "m-big", "door-failed", mint).id).toBe("id-1");
    expect(nextModelId(a, "m-off", "door-failed", mint).id).toBe("id-2");
    expect(nextModelId(a, "m-big", "answered", mint).id).toBe("id-3");
  });
});

describe("the last change", () => {
  const fmt = (ms: number) => `D${ms}`;
  test("says from, to and when, with the date from the caller", () => {
    expect(lastChangeLine({ from: "m-fast", to: "m-big", at: 7 }, fmt)).toBe("Default changed from m-fast to m-big on D7");
  });
  test("an unknown earlier model is the word unknown", () => expect(lastChangeLine({ from: null, to: "m-big", at: 7 }, fmt)).toBe("Default changed from unknown to m-big on D7"));
  test("none recorded, or an old reading, draws nothing", () => {
    expect(lastChangeLine(null, fmt)).toBeNull();
    expect(lastChangeLine(undefined, fmt)).toBeNull();
  });
});

describe("the limits, read-only (PRD rules 3 and 9)", () => {
  test("each with its number and unit", () => {
    expect(limitRows({ local_sessions: 1, corrections: 2, stuck_minutes: 20, longest_task_minutes: 360 })).toEqual([
      { id: "local_sessions", label: "Local sessions at once", value: "1" },
      { id: "corrections", label: "Corrections before escalating", value: "2" },
      { id: "stuck_minutes", label: "Stuck after no activity and an idle model", value: "20 min" },
      { id: "longest_task_minutes", label: "Longest task", value: "6 h" },
    ]);
  });
  test("a limit the lab could not give is the word unknown, and a real zero is a zero", () => {
    expect(limitRows({ local_sessions: null, corrections: 0, stuck_minutes: null, longest_task_minutes: null }).map((r) => r.value)).toEqual(["unknown", "0", "unknown", "unknown"]);
  });
  test("a reading from before this slice has no limits: every one unknown", () => {
    expect(limitRows(undefined).map((r) => r.value)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });
});
