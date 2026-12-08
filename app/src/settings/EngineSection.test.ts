import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EngineHeaderView } from "../api.ts";
import { EngineSection, LimitsSection, ModelDialog } from "./EngineSection.tsx";

// Settings → The engine, drawn to markup (DESIGN.md 1.15, slice 10; PRD rules 3, 13, 17): the checks, the registry with Change… only where it is
// allowed, the last change, the limits, and the confirmation's words. Nothing here installs or repairs, and no secret's value is anywhere on it.

const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: 1000,
  checks: [
    { id: "hermes", ok: true, why: null, version: "0.23.6" },
    { id: "model-server", ok: false, why: "the server did not answer", version: null },
    { id: "cloud-login", ok: true, why: null },
  ],
  models: [
    { id: "m-fast", kind: "local", default: true, available: true },
    { id: "m-big", kind: "local", default: false, available: true },
    { id: "m-off", kind: "local", default: false, available: false },
    { id: "c-1", kind: "cloud", default: false, available: true },
  ],
  health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, allowlist: [],
  limits: { local_sessions: 1, corrections: 2, stuck_minutes: 20, longest_task_minutes: 360 },
  model_changed: { from: "m-big", to: "m-fast", at: Date.UTC(2026, 11, 9, 12, 0, 0) }, ...over,
});
const section = (h: EngineHeaderView) => renderToStaticMarkup(createElement(EngineSection, { engine: h, active: true, onChanged: () => {} }));
const noop = () => {};
const dialog = (to = "m-big", from: string | null = "m-fast") => renderToStaticMarkup(createElement(ModelDialog, { to, from, lastTry: { current: { memo: null, last: null } }, onCancel: noop, onDone: noop }));

describe("the checks table", () => {
  test("each part with its version, state and why, and a failing one with its line for the lab", () => {
    const m = section(header());
    expect(m).toContain('data-testid="engine-checks"');
    expect(m).toContain('data-check="hermes" data-ok="true"');
    expect(m).toContain('data-check="model-server" data-ok="false"');
    expect(m).toContain("the server did not answer");
    expect((m.match(/data-testid="engine-check-help"/g) ?? []).length).toBe(1);
    expect(m).toContain("start the local model server");
    expect(m).toContain(">unknown<");
  });
  test("there is no install and no repair button anywhere in the checks", () => {
    const m = section(header({ models: [] }));
    expect(m).not.toContain("<button");
    expect(m).not.toMatch(/>\s*(install|repair|fix)/i);
    expect(m).toContain("Kinas installs and repairs nothing on the lab");
  });
  test("no checks yet says so", () => expect(section(header({ checks: [] }))).toContain('data-testid="engine-checks-empty"'));
});

describe("the model registry", () => {
  test("Change… is on a local, available model that is not the default, and nowhere else", () => {
    const m = section(header());
    expect((m.match(/data-testid="engine-model-change"/g) ?? []).length).toBe(1);
    expect(m).toContain('data-testid="engine-model-change" data-model="m-big"');
    expect(m).toContain('data-model="m-fast" data-default="true" data-available="true"');
    expect(m).toContain('data-model="m-off" data-default="false" data-available="false"');
    expect(m).toContain("not available");
  });
  test("the last change is a line, and with none recorded there is no line", () => {
    expect(section(header())).toContain("Default changed from m-big to m-fast on ");
    expect(section(header())).toContain('data-testid="engine-last-change"');
    expect(section(header({ model_changed: null }))).not.toContain("engine-last-change");
  });
  test("a reading from before this slice (no versions, limits or last change) draws without a crash", () => {
    const old = header();
    delete old.limits;
    delete old.model_changed;
    old.checks = [{ id: "hermes", ok: true, why: null }];
    expect(() => section(old)).not.toThrow();
    expect(renderToStaticMarkup(createElement(LimitsSection, { engine: old }))).toContain("unknown");
  });
  test("no models says so, and offers nothing", () => {
    const m = section(header({ models: [] }));
    expect(m).toContain('data-testid="engine-models-empty"');
    expect(m).not.toContain("engine-model-change");
  });
});

describe("the confirmation", () => {
  test("says exactly the consequence, with Cancel and Change model and no problem line before an answer", () => {
    const m = dialog();
    expect(m).toContain('data-testid="engine-model-confirm-dialog"');
    expect(m).toContain("The next task will run on m-big instead of m-fast. Tasks already running are not changed.");
    expect(m).toContain('data-testid="engine-model-cancel"');
    expect(m).toContain('data-testid="engine-model-confirm"');
    expect(m).toContain("Change model");
    expect(m).not.toContain("engine-model-problem");
    expect(m).toContain('role="dialog"');
    expect(m).toContain('aria-modal="true"');
  });
  test("with the old default unknown it still names the new one", () => expect(dialog("m-big", null)).toContain("The next task will run on m-big. Tasks already running are not changed."));
  test("it is drawn over the scrim the page's Esc already leaves alone", () => expect(dialog()).toContain('class="overlay"'));
});

describe("the limits", () => {
  test("each with its number and unit, read-only", () => {
    const m = renderToStaticMarkup(createElement(LimitsSection, { engine: header() }));
    expect(m).toContain('data-testid="engine-limits"');
    for (const [id, v] of [["local_sessions", "1"], ["corrections", "2"], ["stuck_minutes", "20 min"], ["longest_task_minutes", "6 h"]]) expect(m).toContain(`data-limit="${id}"><dt>`), expect(m).toContain(`>${v}<`);
    expect(m).not.toContain("<input");
    expect(m).not.toContain("<button");
  });
  test("a limit the lab could not give is the word unknown", () => {
    const m = renderToStaticMarkup(createElement(LimitsSection, { engine: header({ limits: { local_sessions: null, corrections: null, stuck_minutes: null, longest_task_minutes: null } }) }));
    expect((m.match(/>unknown</g) ?? []).length).toBe(4);
  });
});
