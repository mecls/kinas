import { describe, expect, test } from "bun:test";
import { EVENTS, MON, SPANS, at } from "@kinas/factory/scenario";
import { factoryView, type FactoryData } from "./factory.ts";

// The Factory page's model (DESIGN.md 1.14, slice 12): what the page says, from the events and spans the core read. The week
// is the hand-counted scenario of packages/factory (Mon 16 Nov 2026 00:00 Lisbon, which is UTC in winter).
const H = 3_600_000;
const NOW = at(2, 15); // Wednesday afternoon of the scenario's week
const data = (over: Partial<FactoryData> = {}): FactoryData => ({ events: EVENTS, spans: SPANS, as_of: NOW - 60_000, fresh: true, ...over });
const clockOf = (ms: number) => new Date(ms).toISOString().slice(11, 16); // the scenario is in UTC

describe("the page with the scenario's week", () => {
  const v = factoryView(data(), NOW, 0, clockOf);

  test("it is not empty, it is the current week, and it is written as the mockup writes it", () => {
    expect(v.empty).toBe(false);
    expect(v.current).toBe(true);
    expect(v.label).toBe("16–22 Nov");
    expect(v.title).toBe("This week");
    expect(v.canNewer).toBe(false);
  });

  test("the caption says when the Linux machine last answered, and where the numbers come from", () => {
    expect(v.caption).toBe("as of 14:59 · from the fleet ledger");
    expect(factoryView(data({ fresh: false }), NOW, 0, clockOf).caption).toBe("as of 14:59 · stale");
    expect(factoryView(data({ as_of: null }), NOW, 0, clockOf).caption).toBe("reading…");
  });

  test("three figures: Merged with the week before, Cycle time with its 90th percentile, Waiting on you with the day and the longest", () => {
    expect(v.figures).toEqual([
      { key: "merged", title: "Merged", value: "6", unit: "tasks", detail: "1 the week before" },
      { key: "cycle", title: "Cycle time", value: "8 h", unit: "median", detail: "90th percentile 5 d · dispatch → merge" },
      { key: "waiting", title: "Waiting on you", value: "1 h", unit: "median", detail: "09:00–21:00 · longest 9 h · 4 questions" },
    ]);
  });

  test("by project: alpha, beta and gamma, each as words, with `—` where fewer than three stand behind it", () => {
    expect(v.projects.map((p) => p.project)).toEqual(["alpha", "beta", "gamma"]);
    const alpha = v.projects[0]!;
    // alpha: four merged (cycle 2, 12, 24 and 120 h); three answered holds begun in the day (30, 60 and 90 min); a1 a2 a3 held; a2 red;
    // only a1 and a2 were dispatched once the first span began, so two is under three. Tokens: a1 150, a2 400, a3 1,000 (a4 has none): median 400.
    expect(alpha).toMatchObject({ merged: "4", cycle: "18 h", waiting: "1 h", needed: "75 %", red: "25 %", away: "—", tokens: "400" });
    const beta = v.projects[1]!;
    expect(beta).toMatchObject({ merged: "2", cycle: "—", waiting: "—", needed: "—", red: "—", away: "—", tokens: "—" });
  });

  test("the last eight weeks, newest first, each with its label and its figures", () => {
    expect(v.weeks).toHaveLength(8);
    expect(v.weeks[0]).toMatchObject({ label: "16–22 Nov", merged: "6", cycle: "8 h", waiting: "1 h", red: "29 %", away: "50 %", tokens: "400", selected: true });
    expect(v.weeks[1]).toMatchObject({ label: "9–15 Nov", merged: "1", cycle: "—", tokens: "—", selected: false });
    expect(v.weeks[7]!.label).toBe("28 Sep–4 Oct");
  });
});

describe("the empty and the quiet", () => {
  test("no event at all is the empty line: the ledger is off, and nothing else is drawn", () => {
    const v = factoryView(data({ events: [], spans: [] }), NOW, 0, clockOf);
    expect(v.empty).toBe(true);
    expect(v.emptyLine).toBe("The factory counts from Firstmate's fleet ledger, and it is off.");
    expect(v.emptyAction).toBe("Turn on the fleet ledger by asking the first mate.");
  });

  test("a week with no events shows every figure as `—` and a zero count, not the empty line", () => {
    const v = factoryView(data(), NOW, 5, clockOf);
    expect(v.empty).toBe(false);
    expect(v.title).toBe("That week");
    expect(v.figures[0]).toMatchObject({ value: "0", unit: "tasks", detail: "0 the week before" });
    expect(v.figures[1]).toMatchObject({ value: "—", unit: "", detail: "n = 0" });
    expect(v.figures[2]).toMatchObject({ value: "—", unit: "", detail: "n = 0 in the day · 0 questions" });
    expect(v.projects).toEqual([]);
  });

  test("one merged task is `1 task`", () => {
    const one = EVENTS.filter((e) => e.task === "p1");
    const v = factoryView(data({ events: one }), at(-4, 15), 0, clockOf);
    expect(v.figures[0]).toMatchObject({ value: "1", unit: "task" });
  });
});

describe("the week picker", () => {
  test("‹ goes back a week and › forward; › is disabled on the current week; ‹ is disabled before the first event's week", () => {
    const now = factoryView(data(), NOW, 0, clockOf);
    expect(now.canNewer).toBe(false);
    expect(now.canOlder).toBe(true);
    const back = factoryView(data(), NOW, 1, clockOf);
    expect(back.label).toBe("9–15 Nov");
    expect(back.canNewer).toBe(true);
    expect(back.current).toBe(false);
    expect(back.canOlder).toBe(false); // 9–15 Nov holds the first event (p1 was dispatched Mon 9 Nov): nothing is older
    const before = factoryView(data(), NOW, 2, clockOf);
    expect(before.label).toBe("2–8 Nov");
    expect(before.canOlder).toBe(false);
  });

  test("the eight weeks run back from the chosen one, and it is marked", () => {
    const v = factoryView(data(), NOW, 1, clockOf);
    expect(v.weeks[0]!.label).toBe("9–15 Nov");
    expect(v.weeks[0]!.selected).toBe(true);
    expect(v.weeks.filter((w) => w.selected)).toHaveLength(1);
    void H;
    void MON;
  });
});
