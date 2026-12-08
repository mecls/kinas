import { describe, expect, test } from "bun:test";
import { weekEnd, weekStart } from "@kinas/factory";
import type { EngineFactory, EngineFactoryTask } from "../api.ts";
import { COST_LINE, EMPTY_WEEK_LINE, engineFactoryView, REGRESSIONS_LINE } from "./engineFactory.ts";

// The Factory page on the Hermes engine (DESIGN.md 1.15, slice 10; PRD rules 7, 16; build spec §24 D6, mockup factory.html): the week's numbers from the
// engine's own tasks, with the weeks of `@kinas/factory`. A figure that is not known is the word unknown or not reported, never zero.

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // a Wednesday
const START = weekStart(NOW);
const HOUR = 3_600_000;
const clock = (ms: number) => `C${ms}`;
let n = 0;
const task = (over: Partial<EngineFactoryTask> = {}): EngineFactoryTask => ({
  id: `t-${++n}`, project: "scratch-repo", first_seen_at: START + HOUR, requested_at: START + HOUR, ended_at: START + 2 * HOUR, outcome: "merged", model_kind: "local", model: "m-fast", runs: 1, corrections: 0,
  first_run_success: true, escalation: null, waiting_ms: 0, tokens_in: 1000, tokens_out: 500, tokens_source: "estimated", ...over,
});
const data = (tasks: EngineFactoryTask[], over: Partial<EngineFactory> = {}): EngineFactory => ({ tasks, as_of: NOW, fresh: true, ...over });
const view = (tasks: EngineFactoryTask[], offset = 0, over: Partial<EngineFactory> = {}) => engineFactoryView(data(tasks, over), NOW, offset, clock);
const fig = (v: ReturnType<typeof view>, key: string) => v.figures.find((f) => f.key === key)!;

describe("the week's numbers", () => {
  const tasks = [
    task({ first_run_success: true, outcome: "merged", model_kind: "local", ended_at: START + 3 * HOUR, first_seen_at: START + HOUR, requested_at: START + HOUR, corrections: 0, waiting_ms: HOUR }),
    task({ first_run_success: false, outcome: "merged", model_kind: "local", ended_at: START + 5 * HOUR, first_seen_at: START + HOUR, requested_at: START + HOUR, corrections: 2, waiting_ms: 2 * HOUR }),
    task({ first_run_success: true, outcome: "merged", model_kind: "cloud", model: "c-one", ended_at: START + 30 * 60_000 + HOUR, first_seen_at: START + HOUR, requested_at: START + HOUR, corrections: 1, waiting_ms: 0, escalation: { reason: "corrections-limit", at: START + 2 * HOUR } }),
    task({ first_run_success: false, outcome: "failed", model_kind: "local", ended_at: START + 6 * HOUR, first_seen_at: START + HOUR, requested_at: START + HOUR, corrections: 3, waiting_ms: 30 * 60_000 }),
    task({ first_run_success: false, outcome: "closed", model_kind: "local", ended_at: START + 7 * HOUR, first_seen_at: START + HOUR, requested_at: START + HOUR, corrections: 0, waiting_ms: 0 }),
    task({ outcome: "open", ended_at: null }),
    task({ outcome: "merged", ended_at: START - HOUR }),
  ];
  const v = view(tasks);
  test("the week is the current one, labelled by the shared helpers, and not empty", () => {
    expect(v.current).toBe(true);
    expect(v.empty).toBe(false);
    expect(v.title).toBe("This week");
    expect(v.label).toMatch(/\d/);
  });
  test("tasks completed counts those that ended in the week, whatever the outcome but open", () => expect(fig(v, "completed")).toMatchObject({ value: "5", unit: "tasks" }));
  test("merged and failed", () => {
    expect(fig(v, "merged").value).toBe("3");
    expect(fig(v, "failed").value).toBe("1");
  });
  test("first-run success reads as n of m", () => expect(fig(v, "first-run").value).toBe("2 of 5"));
  test("average completion time is split local and cloud", () => {
    const f = fig(v, "average");
    expect(f.value).toBe("4 h 15 min local");
    expect(f.detail).toBe("30 min cloud");
  });
  test("time waiting for your decisions is the sum", () => expect(fig(v, "waiting").value).toBe("3 h 30 min"));
  test("corrections: the total and the figure a task", () => {
    expect(fig(v, "corrections").value).toBe("6");
    expect(fig(v, "corrections").detail).toBe("1.2 a task");
  });
  test("local against cloud, in one sentence", () => expect(v.where).toBe("5 tasks: 4 local, 1 went to a cloud model."));
  test("the models used: tasks, first-run, and tokens with their source", () => {
    expect(v.models.map((m) => [m.model, m.where, m.tasks, m.firstRun])).toEqual([["c-one", "cloud", "1", "1 of 1"], ["m-fast", "local", "4", "1 of 4"]]);
    expect(v.models[1]!.tokens.map((t) => [t.value, t.basis])).toEqual([["4k in · 2k out", "estimated"]]);
  });
  test("each escalation: its task, its reason in the card's words", () => {
    expect(v.escalations).toEqual([{ id: tasks[2]!.id, project: "scratch-repo", reason: "the correction limit was reached", at: START + 2 * HOUR }]);
  });
  test("cost per task and regressions are said, in one plain line each", () => {
    expect(v.costLine).toBe("Cost per task: not reported");
    expect(COST_LINE).toBe("Cost per task: not reported");
    expect(v.regressionsLine).toBe(REGRESSIONS_LINE);
    expect(REGRESSIONS_LINE).toBe("Regressions: not shown. The engine has no source for them yet.");
  });
});

describe("what is not known is said as not known", () => {
  test("a task whose waiting time the engine could not give makes the total at least the known part", () => {
    const v = view([task({ waiting_ms: HOUR }), task({ waiting_ms: null })]);
    expect(fig(v, "waiting").value).toBe("at least 1 h");
    expect(fig(v, "waiting").detail).toBe("1 task's waiting time is unknown");
  });
  test("every waiting time unknown is the word unknown, not zero", () => expect(fig(view([task({ waiting_ms: null })]), "waiting").value).toBe("unknown"));
  test("a duration comes from the request to the end, never from when the Mac first saw the task", () => {
    const t = task({ first_seen_at: START + 10 * HOUR, requested_at: START + HOUR, ended_at: START + 3 * HOUR });
    expect(fig(view([t]), "average").value).toBe("2 h local");
  });
  test("a task with no request time is left out of the average and the figure says how many", () => {
    const v = view([task({ requested_at: START + HOUR, ended_at: START + 2 * HOUR }), task({ requested_at: null, ended_at: START + 9 * HOUR })]);
    expect(fig(v, "average").value).toBe("1 h local");
    expect(fig(v, "average").detail).toBe("no cloud tasks · 1 task without a start time left out");
  });
  test("when no task has a request time the average is the word unknown, never a zero", () => {
    const v = view([task({ requested_at: null }), task({ requested_at: null, model_kind: "cloud", model: "c" })]);
    expect(fig(v, "average").value).toBe("unknown");
    expect(fig(v, "average").detail).toBe("no start time recorded");
    expect(JSON.stringify(v.figures)).not.toContain("0 min local");
  });
  test("a side whose tasks all lack a start time says unknown for that side only", () => {
    const v = view([task({ requested_at: null }), task({ model_kind: "cloud", model: "c", requested_at: START + HOUR, ended_at: START + 90 * 60_000 })]);
    expect(fig(v, "average").value).toBe("unknown local");
    expect(fig(v, "average").detail).toBe("30 min cloud · 1 task without a start time left out");
  });
  test("with nothing finished there is no start time to miss: the sides say there are no tasks", () => {
    expect(fig(view([]), "average")).toMatchObject({ value: "no local tasks", detail: "no cloud tasks" });
  });
  test("a request time after the end is not a duration", () => expect(fig(view([task({ requested_at: START + 5 * HOUR, ended_at: START + HOUR })]), "average").value).toBe("unknown"));
  test("no local task, or no cloud task, says so and does not guess", () => {
    const cloud = view([task({ model_kind: "cloud", model: "c" })]);
    expect(fig(cloud, "average").value).toBe("no local tasks");
    const local = view([task()]);
    expect(fig(local, "average").detail).toBe("no cloud tasks");
  });
  test("an escalation whose reason the engine did not give, or Kinas has no words for, says reason unknown", () => {
    const v = view([task({ escalation: { reason: null, at: START + 1 } }), task({ escalation: { reason: "made-up", at: START + 2 } }), task({ escalation: { reason: "captain", at: START + 3 } })]);
    expect(v.escalations.map((e) => e.reason)).toEqual(["reason unknown", "reason unknown", "you sent it"]);
  });
  test("a task the lab did not name a model for is the unknown model, never blank", () => expect(view([task({ model: null })]).models[0]!.model).toBe("unknown model"));
  test("tokens of one model by source are two lines, and an unknown source is the word unknown", () => {
    const v = view([task({ tokens_source: "reported" }), task({ tokens_source: "estimated" }), task({ tokens_source: "unknown", tokens_in: null, tokens_out: null })]);
    expect(v.models[0]!.tokens.map((t) => [t.basis, t.value])).toEqual([["reported", "1k in · 500 out"], ["estimated", "1k in · 500 out"]]);
    expect(v.models[0]!.tokensUnknown).toBe(true);
    expect(view([task()]).models[0]!.tokensUnknown).toBe(false);
  });
});

describe("an empty week", () => {
  test("says so in one line and nothing is counted", () => {
    const v = view([]);
    expect(v.empty).toBe(true);
    expect(v.emptyLine).toBe("Nothing yet this week. The numbers fill in as the first tasks finish.");
    expect(EMPTY_WEEK_LINE).toBe(v.emptyLine);
  });
  test("a week with only a task still open is empty too: nothing has finished", () => expect(view([task({ outcome: "open", ended_at: null })]).empty).toBe(true));
  test("an earlier week with nothing says it was a week with nothing", () => {
    const v = view([task()], 1);
    expect(v.current).toBe(false);
    expect(v.title).toBe("That week");
    expect(v.empty).toBe(true);
  });
});

describe("a week with only a task still open, and it was escalated (PRD rule 7: every escalation is visible)", () => {
  const open = task({ outcome: "open", ended_at: null, escalation: { reason: "too-large", at: START + HOUR } });
  const other = task({ outcome: "open", ended_at: null, escalation: { reason: "corrections-limit", at: START + 30 * 60_000 } });
  test("it is not an empty week: the escalation is listed, oldest first, and the numbers say nothing finished", () => {
    const v = view([open, other]);
    expect(v.empty).toBe(false);
    expect(v.escalations.map((e) => e.reason)).toEqual(["the correction limit was reached", "the task was too large for the local model"]);
    expect(fig(v, "completed").value).toBe("0");
    expect(fig(v, "waiting").value).toBe("0 min");
    expect(fig(v, "corrections").detail).toBe("none");
  });
});

describe("the weeks", () => {
  test("a task stamped at the very start of the week is in it, so there is no older week for it", () => {
    expect(view([task({ ended_at: START, first_seen_at: START - HOUR })]).canOlder).toBe(false);
    expect(view([task({ ended_at: START - 1, first_seen_at: START - HOUR })]).canOlder).toBe(true);
  });
  test("an earlier week counts what ended then", () => {
    const old = task({ ended_at: START - 2 * HOUR, first_seen_at: START - 3 * HOUR });
    const v = view([task(), old], 1);
    expect(fig(v, "completed").value).toBe("1");
    expect(v.current).toBe(false);
  });
  test("older is possible only while some task is before the week on screen, newer only when it is not the current one", () => {
    expect(view([task()], 0).canOlder).toBe(false);
    expect(view([task(), task({ ended_at: START - 2 * HOUR, first_seen_at: START - 3 * HOUR })], 0).canOlder).toBe(true);
    expect(view([task()], 0).canNewer).toBe(false);
    expect(view([task()], 1).canNewer).toBe(true);
  });
  test("the page asks for the tasks up to the end of the current week", () => expect(weekEnd(START)).toBeGreaterThan(NOW));
});

describe("freshness (ADR 0004)", () => {
  test("the caption says when the engine was last read, and stale when it could not be", () => {
    expect(view([task()]).caption).toBe(`as of C${NOW} · from the engine's tasks`);
    expect(view([task()], 0, { fresh: false }).caption).toBe(`as of C${NOW} · stale`);
    expect(view([task()], 0, { as_of: null }).caption).toBe("reading…");
  });
});
