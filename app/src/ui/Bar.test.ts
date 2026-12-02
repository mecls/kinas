import { describe, expect, test } from "bun:test";
import { toneOf } from "./Bar.tsx";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Gauge, formatUsed } from "./Gauge.tsx";

describe("the bar's colour is the reading's state (DESIGN.md §2.2)", () => {
  test("meter below 80 % used, warn from 80, danger from 95, stale when the reading is old, whatever the number", () => {
    expect(toneOf(0)).toBe("meter");
    expect(toneOf(79.9)).toBe("meter");
    expect(toneOf(80)).toBe("warn");
    expect(toneOf(94.9)).toBe("warn");
    expect(toneOf(95)).toBe("danger");
    expect(toneOf(312)).toBe("danger");
    expect(toneOf(null)).toBe("meter");
    expect(toneOf(97, true)).toBe("stale");
  });

  test("the number reads as the providers' own pages show it", () => {
    expect(formatUsed(42)).toBe("42");
    expect(formatUsed(2.5)).toBe("2.5");
    expect(formatUsed(5.04)).toBe("5");
    expect(formatUsed(62.6)).toBe("63");
    expect(formatUsed(0)).toBe("0");
  });
});

describe("the Gauge's figure variant (DESIGN.md 1.14, slice 12)", () => {
  const render = (props: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(Gauge, { title: "Cycle time", used: null, unit: "median", detail: "n = 2", ...props } as Parameters<typeof Gauge>[0]));

  test("a figure shows its number as written, its unit and its detail, and draws no bar", () => {
    const html = render({ figure: "2 h 40 min" });
    expect(html).toContain("2 h 40 min");
    expect(html).toContain("median");
    expect(html).toContain("n = 2");
    expect(html).not.toContain("ui-bar");
    expect(html).toContain('data-figure="true"');
  });

  test("a figure with no number says `—` and still draws no bar", () => {
    const html = render({ figure: "—", unit: "" });
    expect(html).toContain("—");
    expect(html).not.toContain("ui-bar");
  });

  test("a plain Gauge still draws its bar and is not a figure", () => {
    const html = render({ used: 42, unit: "% used" });
    expect(html).toContain("ui-bar");
    expect(html).not.toContain("data-figure");
  });
});
