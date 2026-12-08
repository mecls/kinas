import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { weekEnd, weekStart } from "@kinas/factory";
import type { EngineFactory, EngineFactoryTask, EngineHeaderView } from "../api.ts";
import { EngineUsageView, FigureRow } from "./EngineUsage.tsx";
import { figure, hasUnknownTokens, isMadeFigure, tokenFigures, unknownTokens, usageFigures, type UsageFigure } from "./engineUsage.ts";

// Usage's engine block (PRD rule 16, AC-13; build spec §24 D6, test 32): every figure is made by ONE function and carries its basis, and the page
// draws no figure that function did not make. A total that mixes reported and estimated tokens is two lines, never one sum.

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const START = weekStart(NOW);
const END = weekEnd(START);
const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 5, observed_at: NOW, checks: [], models: [],
  health: { ram_used_pct: 72.4, cpu_pct: 31.2, gpu: "49 GB of 64 GB used", model_busy: true }, allowlist: [], ...over,
});
let n = 0;
const task = (over: Partial<EngineFactoryTask> = {}): EngineFactoryTask => ({
  id: `t${++n}`, project: "p", first_seen_at: START + 1000, requested_at: START + 1000, ended_at: START + 5000, outcome: "merged", model_kind: "local", model: "m-fast", runs: 1, corrections: 0, first_run_success: true,
  escalation: null, waiting_ms: 0, tokens_in: 1000, tokens_out: 500, tokens_source: "estimated", ...over,
});
const factory = (tasks: EngineFactoryTask[]): EngineFactory => ({ tasks, as_of: NOW, fresh: true });

describe("the one function that makes a figure", () => {
  test("a figure has a label, a value and a basis, and only the function's output is recognised as made", () => {
    const f = figure("k", "Label", "12 %", "estimated");
    expect(f).toMatchObject({ key: "k", label: "Label", value: "12 %", basis: "estimated" });
    expect(isMadeFigure(f)).toBe(true);
    expect(isMadeFigure({ key: "k", label: "Label", value: "12 %", basis: "estimated" })).toBe(false);
    expect(isMadeFigure(null)).toBe(false);
    expect(isMadeFigure({ ...f })).toBe(false);
  });
  test("a basis that is not reported or estimated is refused when it is made", () => {
    expect(() => figure("k", "L", "1", "guessed" as never)).toThrow();
    expect(() => figure("k", "L", "unknown", "unknown" as never)).toThrow();
    expect(() => figure("k", "L", "1", undefined as never)).toThrow();
  });
});

describe("tokens, by their source (PRD rule 16)", () => {
  test("reported and estimated totals are two figures and never one sum", () => {
    const fs = tokenFigures("m", [task({ tokens_source: "reported", tokens_in: 2000, tokens_out: 1000 }), task({ tokens_source: "estimated", tokens_in: 4000, tokens_out: 2000 })], "tok");
    expect(fs.map((f) => [f.basis, f.value])).toEqual([["reported", "2k in · 1k out"], ["estimated", "4k in · 2k out"]]);
  });
  test("two tasks of one source add together", () => {
    const fs = tokenFigures("m", [task({ tokens_in: 1000, tokens_out: 100 }), task({ tokens_in: 2000, tokens_out: 300 })], "tok");
    expect(fs).toHaveLength(1);
    expect(fs[0]!.value).toBe("3k in · 400 out");
    expect(fs[0]!.basis).toBe("estimated");
  });
  test("a task with no known source makes no figure: it has no number to mark, and does not join the others", () => {
    const tasks = [task({ tokens_source: "unknown", tokens_in: null, tokens_out: null }), task()];
    expect(tokenFigures("m", tasks, "tok").map((f) => [f.basis, f.value])).toEqual([["estimated", "1k in · 500 out"]]);
    expect(hasUnknownTokens(tasks)).toBe(true);
    expect(tokenFigures("m", [task({ tokens_source: "unknown", tokens_in: 99, tokens_out: 99 })], "tok")).toEqual([]);
    expect(hasUnknownTokens([task({ tokens_source: "unknown", tokens_in: 99, tokens_out: 99 })])).toBe(true);
    expect(hasUnknownTokens([task(), task({ tokens_source: "reported" })])).toBe(false);
    expect(hasUnknownTokens([])).toBe(false);
  });
  test("a source with a missing half is unknown, never a half-number", () => {
    const t = task({ tokens_source: "reported", tokens_in: 5, tokens_out: null });
    expect(tokenFigures("m", [t], "tok")).toEqual([]);
    expect(hasUnknownTokens([t])).toBe(true);
  });
  test("no tasks, no figures", () => expect(tokenFigures("m", [], "tok")).toEqual([]));
});

describe("what the engine block can show", () => {
  const view = (h: EngineHeaderView, tasks: EngineFactoryTask[]) => usageFigures(h, factory(tasks), NOW);
  test("the lab's CPU, RAM and GPU are estimated, and the sign-in's days are what the provider's grant says", () => {
    const fs = view(header(), []);
    const by = (k: string) => fs.find((f) => f.key === k)!;
    expect(by("lab-cpu")).toMatchObject({ value: "31 %", basis: "estimated" });
    expect(by("lab-ram")).toMatchObject({ value: "72 %", basis: "estimated" });
    expect(by("lab-gpu")).toMatchObject({ value: "49 GB of 64 GB used", basis: "estimated" });
    expect(by("cloud-login")).toMatchObject({ value: "5 days left", basis: "reported" });
  });
  test("a lab figure it could not give is the word unknown, still marked as the lab's estimate", () => {
    const fs = view(header({ login_days_left: null, health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null } }), []);
    for (const k of ["lab-cpu", "lab-ram", "lab-gpu"]) expect(fs.find((f) => f.key === k)).toMatchObject({ value: "unknown", basis: "estimated" });
    expect(fs.find((f) => f.key === "cloud-login")!.value).toBe("unknown");
  });
  test("no two rows in one group share a label and a basis: a no-source row says so in its label", () => {
    const tasks = [task({ model: "c-2", model_kind: "cloud", tokens_source: "estimated" }), task({ model: "c-2", model_kind: "cloud", tokens_source: "unknown", tokens_in: null, tokens_out: null })];
    const rows = [...view(header(), tasks).filter((f) => f.key.startsWith("tokens-provider:")).map((f) => `${f.label}|${f.basis}`), ...unknownTokens(factory(tasks), NOW).filter((u) => u.key.startsWith("tokens-provider:")).map((u) => `${u.label}|none`)];
    expect(rows).toEqual(["Cloud models|estimated", "Cloud models (no source recorded)|none"]);
    expect(new Set(rows).size).toBe(rows.length);
  });
  test("the lab's percentages are rounded, not cut", () => {
    const fs = view(header({ health: { ram_used_pct: 72.6, cpu_pct: 31.6, gpu: null, model_busy: null } }), []);
    expect(fs.find((f) => f.key === "lab-cpu")!.value).toBe("32 %");
    expect(fs.find((f) => f.key === "lab-ram")!.value).toBe("73 %");
  });
  test("the sign-in's words: one day, expired", () => {
    expect(view(header({ login_days_left: 1 }), []).find((f) => f.key === "cloud-login")!.value).toBe("1 day left");
    expect(view(header({ login_days_left: 0 }), []).find((f) => f.key === "cloud-login")!.value).toBe("expired");
  });
  test("tokens per model and per provider (local and cloud), this week only", () => {
    const tasks = [
      task({ model: "m-fast", tokens_in: 1000, tokens_out: 0 }),
      task({ model: "m-fast", tokens_in: 3000, tokens_out: 0 }),
      task({ model: "c-one", model_kind: "cloud", tokens_source: "reported", tokens_in: 7000, tokens_out: 1000 }),
      task({ model: "m-fast", ended_at: START - 5, tokens_in: 99999, tokens_out: 1 }),
    ];
    const fs = view(header(), tasks);
    // The group's title already says "Tokens per model": the label is the model, and where it ran is a tag beside it (nothing to cut off).
    expect(fs.filter((f) => f.key.startsWith("tokens-model:")).map((f) => [f.label, f.tag, f.value, f.basis])).toEqual([
      ["c-one", "cloud", "7k in · 1k out", "reported"],
      ["m-fast", "local", "4k in · 0 out", "estimated"],
    ]);
    expect(fs.filter((f) => f.key.startsWith("tokens-provider:")).map((f) => [f.label, f.tag, f.value, f.basis])).toEqual([
      ["Cloud models", undefined, "7k in · 1k out", "reported"],
      ["Local engine", undefined, "4k in · 0 out", "estimated"],
    ]);
  });
  test("a task whose model the lab did not name is the unknown model", () => {
    const fs = view(header(), [task({ model: null })]);
    expect(fs.find((f) => f.key.startsWith("tokens-model:"))!.label).toBe("unknown model");
  });
  test("the tokens whose source is unknown are listed apart, per model and per provider, and carry no number", () => {
    const tasks = [task({ model: "m-9" }), task({ model: "m-9", tokens_source: "unknown", tokens_in: null, tokens_out: null }), task({ model: "c-2", model_kind: "cloud", tokens_source: "unknown", tokens_in: null, tokens_out: null })];
    expect(unknownTokens(factory(tasks), NOW)).toEqual([
      { key: "tokens-model:c-2:cloud:unknown", label: "c-2 (no source recorded)", tag: "cloud" },
      { key: "tokens-model:m-9:local:unknown", label: "m-9 (no source recorded)", tag: "local" },
      { key: "tokens-provider:cloud:unknown", label: "Cloud models (no source recorded)", tag: undefined },
      { key: "tokens-provider:local:unknown", label: "Local engine (no source recorded)", tag: undefined },
    ]);
    expect(unknownTokens(factory([task()]), NOW)).toEqual([]);
    expect(unknownTokens(null, NOW)).toEqual([]);
    expect(unknownTokens(factory([task({ tokens_source: "unknown", tokens_in: null, tokens_out: null, ended_at: START - 5 })]), NOW)).toEqual([]);
  });
  test("with no Factory reading yet there are only the lab's figures and the sign-in's", () => {
    expect(usageFigures(header(), null, NOW).map((f) => f.key)).toEqual(["lab-cpu", "lab-ram", "lab-gpu", "cloud-login"]);
  });
  test("every figure it can make has a basis (AC-13, test 32)", () => {
    const tasks = [task(), task({ tokens_source: "reported" }), task({ tokens_source: "unknown", tokens_in: null, tokens_out: null }), task({ model: null, model_kind: "cloud", tokens_source: "reported" })];
    for (const h of [header(), header({ login_days_left: null, health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null } }), header({ login_days_left: 0 })]) {
      for (const f of view(h, tasks)) {
        expect(["reported", "estimated"]).toContain(f.basis);
        expect(isMadeFigure(f)).toBe(true);
        expect(f.value.trim()).not.toBe("");
      }
    }
  });
});

describe("the block as drawn (test 32)", () => {
  const html = (h: EngineHeaderView, tasks: EngineFactoryTask[] | null, now = NOW) =>
    renderToStaticMarkup(createElement(EngineUsageView, { engine: h, factory: tasks === null ? null : factory(tasks), now, error: null }));
  const mixed = [task({ model: "m-9", tokens_source: "reported" }), task({ model: "m-9", tokens_source: "estimated" }), task({ model: "c-2", model_kind: "cloud", tokens_source: "unknown", tokens_in: null, tokens_out: null })];

  test("the block carries its testid and each figure its basis next to it", () => {
    const m = html(header(), mixed);
    expect(m).toContain('data-testid="usage-engine"');
    expect(m).toContain('data-basis="reported"');
    expect(m).toContain('data-basis="estimated"');
    expect(m).not.toContain('data-basis="unknown"');
    expect(m).toContain('data-tokens="unknown"');
  });
  test("the basis is drawn as a word beside each figure: reported, estimated, or no source", () => {
    const m = html(header(), mixed);
    expect(m).toContain('<span class="ui-tag">cloud</span>');
    expect(m).toContain('<span class="ui-tag">local</span>');
    expect(m).toContain('<span class="ui-unit">reported</span>');
    expect(m).toContain('<span class="ui-unit">estimated</span>');
    expect(m).toContain('<span class="ui-unit">no source</span>');
  });
  test("it draws exactly the figures the one function made, no more and no fewer", () => {
    const m = html(header(), mixed);
    const made = usageFigures(header(), factory(mixed), NOW);
    const drawn = [...m.matchAll(/data-metric="([^"]+)" data-basis="([a-z]+)"/g)].map((x) => [x[1], x[2]]);
    expect(drawn).toEqual(made.map((f) => [f.key, f.basis]));
  });
  test("no number is drawn outside an element that names its basis", () => {
    const m = html(header(), mixed);
    // The header (title and its as-of caption) is the one place a time appears; everything else is a figure.
    const body = m.slice(m.indexOf("</h2>") + 5).replace(/<span class="ui-caption"[\s\S]*?<\/span>/, "");
    const unknownRows = [...body.matchAll(/<div class="ui-metric-row"[^>]*data-tokens="unknown"[\s\S]*?<\/div>/g)].map((x) => x[0]);
    expect(unknownRows.length).toBeGreaterThan(0);
    // An unknown source has no basis and no number: its value is the bare word, and the model's name is the only place a digit may be.
    for (const row of unknownRows) {
      expect(row).not.toContain("data-basis");
      expect(row).toContain('<span class="ui-num">unknown</span>');
      expect(row.replace(/<span class="ui-metric-label">[\s\S]*?<\/span>/, "").replace(/<[^>]*>/g, " ")).not.toMatch(/\d/);
    }
    const outside = body.replace(/<div class="ui-metric-row"[^>]*data-(?:basis|tokens)="[a-z]+"[\s\S]*?<\/div>/g, "");
    expect(outside.replace(/<[^>]*>/g, " ")).not.toMatch(/\d/);
  });
  test("a figure the function did not make is not drawn at all", () => {
    const planted = { key: "x", label: "Planted 7", value: "999", basis: "estimated" } as unknown as UsageFigure;
    expect(renderToStaticMarkup(createElement(FigureRow, { figure: planted }))).toBe("");
    expect(renderToStaticMarkup(createElement(FigureRow, { figure: figure("x", "Made", "5", "reported") }))).toContain('data-basis="reported"');
  });
  test("with the engine's Factory unread the block says so and still shows the lab's figures", () => {
    const m = html(header(), null);
    expect(m).toContain("Lab CPU");
    expect(m).toContain("Tokens unavailable: the engine&#x27;s tasks are not read yet");
  });
  test("a failed read keeps the last figures and says so", () => {
    const m = renderToStaticMarkup(createElement(EngineUsageView, { engine: header(), factory: factory([task()]), now: NOW, error: "Could not read the engine's tasks" }));
    expect(m).toContain('data-testid="usage-engine-error"');
    expect(m).toContain("showing the last reading");
  });
  test("week bounds stay the Factory's", () => expect(END - START).toBeGreaterThan(160 * 3_600_000));
});
