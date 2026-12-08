import { describe, expect, test } from "bun:test";
import { weekEnd, weekStart } from "@kinas/factory";
import type { EngineFactoryTask } from "../api.ts";
import { completedIn, inWeek, stamp } from "./engineWeek.ts";

// Which week a Hermes task belongs to (build spec §24 D5, D6): the weeks are `@kinas/factory`'s, Monday to Sunday in the captain's zone. A task that ended
// belongs to the week it ended in; one still open, to the week the engine first saw it.

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const START = weekStart(NOW);
const END = weekEnd(START);
const task = (over: Partial<EngineFactoryTask> = {}): EngineFactoryTask => ({
  id: "t1", project: "p", first_seen_at: START + 1000, requested_at: START + 1000, ended_at: null, outcome: "open", model_kind: "local", model: "m", runs: 1, corrections: 0, first_run_success: false,
  escalation: null, waiting_ms: null, tokens_in: null, tokens_out: null, tokens_source: "unknown", ...over,
});

describe("the week of a task", () => {
  test("an ended task is stamped with the end, an open one with the first sight", () => {
    expect(stamp(task({ outcome: "merged", ended_at: END - 1, first_seen_at: START - 9e9 }))).toBe(END - 1);
    expect(stamp(task())).toBe(START + 1000);
  });
  test("an open task is stamped with its first sight even if an end time is on the row", () => expect(stamp(task({ outcome: "open", ended_at: END - 1 }))).toBe(START + 1000));
  test("a failed task that never got an end time falls back to its first sight", () => expect(stamp(task({ outcome: "failed", ended_at: null }))).toBe(START + 1000));
  test("the week is half open: its Monday is in, the next Monday is out", () => {
    expect(inWeek(task({ outcome: "merged", ended_at: START }), START, END)).toBe(true);
    expect(inWeek(task({ outcome: "merged", ended_at: START - 1 }), START, END)).toBe(false);
    expect(inWeek(task({ outcome: "merged", ended_at: END }), START, END)).toBe(false);
    expect(inWeek(task({ outcome: "merged", ended_at: END - 1 }), START, END)).toBe(true);
  });
  test("completed means ended in the week, whatever the outcome but open", () => {
    const all = [task({ outcome: "merged", ended_at: START + 5 }), task({ outcome: "failed", ended_at: START + 6 }), task({ outcome: "closed", ended_at: START + 7 }), task({ outcome: "open" }), task({ outcome: "merged", ended_at: START - 5 })];
    expect(completedIn(all, START, END).map((t) => t.outcome)).toEqual(["merged", "failed", "closed"]);
  });
});
