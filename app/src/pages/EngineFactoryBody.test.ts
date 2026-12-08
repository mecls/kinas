import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { weekStart } from "@kinas/factory";
import type { EngineFactoryTask } from "../api.ts";
import { EngineFactoryBody } from "./EngineFactory.tsx";
import { engineFactoryView } from "./engineFactory.ts";

// The engine's Factory week, drawn to markup (DESIGN.md 1.15, slice 10; test 32): one testid per block, the cost and regressions said in a line each,
// the tokens of a model by source, and an empty week in one line.

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const START = weekStart(NOW);
const HOUR = 3_600_000;
let n = 0;
const task = (over: Partial<EngineFactoryTask> = {}): EngineFactoryTask => ({
  id: `t-${++n}`, project: "scratch-repo", first_seen_at: START + HOUR, requested_at: START + HOUR, ended_at: START + 2 * HOUR, outcome: "merged", model_kind: "local", model: "m-fast", runs: 1, corrections: 0,
  first_run_success: true, escalation: null, waiting_ms: 0, tokens_in: 1000, tokens_out: 500, tokens_source: "estimated", ...over,
});
const draw = (tasks: EngineFactoryTask[]) =>
  renderToStaticMarkup(createElement(EngineFactoryBody, { view: engineFactoryView({ tasks, as_of: NOW, fresh: true }, NOW, 0, () => "09:00") }));

describe("a week with work", () => {
  const m = draw([task(), task({ tokens_source: "reported" }), task({ model_kind: "cloud", model: "c-one", escalation: { reason: "too-large", at: START + HOUR } })]);
  test("one testid per block", () => {
    for (const id of ["numbers", "where", "models", "escalations", "cost", "regressions"]) expect(m).toContain(`data-testid="factory-engine-${id}"`);
    expect(m).not.toContain("factory-engine-empty");
  });
  test("each figure is a gauge with its key, and first-run success reads n of m", () => {
    for (const k of ["completed", "merged", "first-run", "average", "waiting", "failed", "corrections"]) expect(m).toContain(`data-figure-key="${k}"`);
    expect(m).toContain("3 of 3");
  });
  test("cost and regressions are said, one line each", () => {
    expect(m).toContain("Cost per task: not reported");
    expect(m).toContain("Regressions: not shown. The engine has no source for them yet.");
  });
  test("a model's tokens by source: two lines, never one sum, with their basis", () => {
    expect(m).toContain('data-basis="estimated"');
    expect(m).toContain('data-basis="reported"');
    expect((m.match(/class="factory-engine-token"/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });
  test("the escalation names its task and its reason in words", () => {
    expect(m).toContain("the task was too large for the local model");
    expect(m).toContain('data-task="');
  });
  test("no button on the body: nothing here sends anything", () => expect(m).not.toContain("<button"));
});

describe("an empty week and a quiet one", () => {
  test("an empty week is one line, with no numbers", () => {
    const m = draw([]);
    expect(m).toContain('data-testid="factory-engine-empty"');
    expect(m).toContain("Nothing yet this week. The numbers fill in as the first tasks finish.");
    expect(m).not.toContain("factory-engine-numbers");
    expect(m).not.toContain("factory-engine-cost");
  });
  test("no escalation says so in a line", () => expect(draw([task()])).toContain("No task went to a cloud model this week."));
  test("a task whose tokens are unknown draws the word unknown with no number", () => {
    const m = draw([task({ tokens_source: "unknown", tokens_in: null, tokens_out: null })]);
    expect(m).toContain('data-tokens="unknown">unknown</span>');
    expect(m).not.toContain('data-basis="unknown"');
  });
});
