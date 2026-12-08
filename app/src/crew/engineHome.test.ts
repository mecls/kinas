import { describe, expect, test } from "bun:test";
import { weekStart } from "@kinas/factory";
import type { CrewTask, EngineHeaderView } from "../api.ts";
import { engineAlerts, engineLine, STALE_MS } from "./engineHome.ts";
import { WARN_DAYS } from "./engine.ts";

// Home's engine line and alerts (DESIGN.md 1.15, slice 10; PRD rules 3, 16, 17, 18; build spec §24 D6). The lab sends the facts; these only say them:
// a number the lab could not give is the word unknown, a figure the lab estimates is labelled, and a reading that cannot be refreshed is stale.

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // a Wednesday
const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: NOW - 5_000, checks: [],
  models: [{ id: "m-fast", kind: "local", default: true, available: true }, { id: "m-big", kind: "local", default: false, available: true }, { id: "c-1", kind: "cloud", default: false, available: true }],
  health: { ram_used_pct: 72, cpu_pct: 30, gpu: "49 GB of 64 GB used", model_busy: true }, allowlist: ["kinas"], ...over,
});
const task = (word: CrewTask["word"], kind: "local" | "cloud" = "local", first_seen_at = NOW - 3_600_000): CrewTask =>
  ({ id: `t-${Math.random()}`, word, first_seen_at, engine: { model_kind: kind } }) as unknown as CrewTask;
const line = (h: EngineHeaderView, tasks: CrewTask[] = [], o: { failed?: boolean; readerError?: boolean } = {}) => engineLine(h, tasks, NOW, { readFailed: o.failed ?? false, readerError: o.readerError ?? false });

describe("the engine line", () => {
  test("says each part, in order, with the lab's estimates labelled", () => {
    const l = line(header({ login_days_left: 5 }), [task("working"), task("working"), task("stuck"), task("done", "cloud"), task("queued")]);
    expect(l.stale).toBe(false);
    expect(l.text).toBe("Engine · Hermes up · Pi workers 2 working, 1 stuck · Local model m-fast busy · GPU 49 GB of 64 GB used · RAM 72 % (estimated by the lab) · Cloud signed in, 5 days left · 1 of 5 tasks went to the cloud this week");
    expect(l.parts.map((p) => p.key)).toEqual(["hermes", "workers", "model", "gpu", "ram", "cloud", "cloud-tasks"]);
  });
  test("a task that is testing is a worker working, and a task that is gone is not counted at all", () => {
    expect(line(header(), [task("testing"), task("gone"), task("done")]).text).toContain("Pi workers 1 working, 0 stuck");
  });
  test("RAM is rounded, not cut", () => {
    expect(line(header({ health: { ram_used_pct: 72.6, cpu_pct: null, gpu: null, model_busy: null } })).text).toContain("RAM 73 % (estimated by the lab)");
    expect(line(header({ health: { ram_used_pct: 72.4, cpu_pct: null, gpu: null, model_busy: null } })).text).toContain("RAM 72 %");
  });
  test("the lab's own figures are marked estimated, the counts of tasks are not", () => {
    const l = line(header());
    expect(l.parts.filter((p) => p.estimated).map((p) => p.key)).toEqual(["gpu", "ram"]);
  });
  test("a figure the lab could not give is the word unknown, never zero or blank (PRD rule 3)", () => {
    const l = line(header({ health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, models: [], login_days_left: null }));
    expect(l.text).toContain("Local model unknown");
    expect(l.text).toContain("GPU unknown");
    expect(l.text).toContain("RAM unknown (estimated by the lab)");
    expect(l.text).toContain("Cloud unknown");
    expect(l.text).not.toMatch(/\b0 %|\bnull\b|undefined/);
  });
  test("an idle model, and a model the lab names but cannot say is busy", () => {
    expect(line(header({ health: { ram_used_pct: 1, cpu_pct: null, gpu: null, model_busy: false } })).text).toContain("Local model m-fast idle");
    expect(line(header({ health: { ram_used_pct: 1, cpu_pct: null, gpu: null, model_busy: null } })).text).toContain("Local model m-fast unknown");
  });
  test("the local model is the default local one; with no default, the first available local one; a cloud default is not the local model", () => {
    expect(line(header({ models: [{ id: "a", kind: "local", default: false, available: true }, { id: "b", kind: "local", default: true, available: false }] })).text).toContain("Local model b ");
    expect(line(header({ models: [{ id: "a", kind: "local", default: false, available: false }, { id: "b", kind: "local", default: false, available: true }] })).text).toContain("Local model b ");
    expect(line(header({ models: [{ id: "c", kind: "cloud", default: true, available: true }] })).text).toContain("Local model unknown");
  });
  test("Hermes's own word, down and degraded", () => {
    expect(line(header({ status: "down" })).text).toContain("Hermes down");
    expect(line(header({ status: "degraded" })).text).toContain("Hermes degraded");
  });
  test("the cloud part: signed in, singular day, expired, not signed in", () => {
    expect(line(header({ login_days_left: 1 })).text).toContain("Cloud signed in, 1 day left");
    expect(line(header({ login_days_left: 0 })).text).toContain("Cloud sign-in expired");
    expect(line(header({ login_days_left: null, checks: [{ id: "cloud-login", ok: false, why: "not signed in" }] })).text).toContain("Cloud not signed in");
    expect(line(header({ login_days_left: null, checks: [{ id: "cloud-login", ok: false, why: "could not be read" }] })).text).toContain("Cloud unknown");
  });
  test("tasks that went to the cloud this week: only this week's, only the engine's", () => {
    const monday = weekStart(NOW);
    const l = line(header(), [task("done", "cloud", monday), task("done", "local", monday + 1), task("done", "cloud", monday - 1), { id: "fm", word: "working", first_seen_at: NOW } as unknown as CrewTask]);
    expect(l.parts.find((p) => p.key === "cloud-tasks")!.text).toBe("1 of 2 tasks went to the cloud this week");
    expect(line(header()).parts.find((p) => p.key === "cloud-tasks")!.text).toBe("no tasks this week");
    expect(line(header(), [task("done", "cloud", weekStart(NOW) - 1)]).parts.find((p) => p.key === "cloud-tasks")!.text).toBe("no tasks this week");
    expect(line(header(), [task("done", "local")]).parts.find((p) => p.key === "cloud-tasks")!.text).toBe("0 of 1 task went to the cloud this week");
  });
});

describe("a lab that cannot be reached (ADR 0004, PRD rule 18)", () => {
  test("the crew's reading failing makes the same line stale, with the last reading's time", () => {
    const l = line(header(), [task("working")], { failed: true });
    expect(l.stale).toBe(true);
    expect(l.parts.every((p) => p.stale)).toBe(true);
    expect(l.parts.find((p) => p.key === "hermes")!.text).toBe("Hermes unknown · last seen up");
    for (const p of l.parts.filter((p) => p.key !== "hermes")) expect(p.text.endsWith("(stale)")).toBe(true);
    expect(l.asOf).toBe(NOW - 5_000);
    expect(l.head).toMatch(/^Engine · \d\d:\d\d · stale$/);
    expect(line(header()).head).toBe("Engine");
    expect(l.note).toContain("The engine isn't answering. Last reading ");
    expect(l.note).toContain("(just now)");
    expect(l.note).toContain("marked stale");
  });
  test("a reader in error is stale too, and so is a reading older than 120 seconds, and exactly 120 is not", () => {
    expect(line(header(), [], { readerError: true }).stale).toBe(true);
    expect(STALE_MS).toBe(120_000);
    expect(engineLine(header({ observed_at: NOW - STALE_MS - 1 }), [], NOW, { readFailed: false, readerError: false }).stale).toBe(true);
    expect(engineLine(header({ observed_at: NOW - STALE_MS }), [], NOW, { readFailed: false, readerError: false }).stale).toBe(false);
  });
  test("a fresh reading has no note and no stale mark", () => {
    const l = line(header());
    expect(l.note).toBeNull();
    expect(l.parts.some((p) => p.stale)).toBe(false);
    expect(l.text).not.toContain("stale");
  });
  test("the note says how long ago", () => {
    const l = engineLine(header({ observed_at: NOW - 19 * 60_000 }), [], NOW, { readFailed: true, readerError: false });
    expect(l.note).toContain("(19 min ago)");
  });
});

describe("the alerts", () => {
  const ids = (h: EngineHeaderView) => engineAlerts(h).map((a) => a.id);
  test("test 19: the sign-in alert appears at exactly 7 days and not at 8", () => {
    expect(WARN_DAYS).toBe(7);
    expect(ids(header({ login_days_left: 8 }))).toEqual([]);
    const at7 = engineAlerts(header({ login_days_left: 7 }));
    expect(at7).toEqual([{ id: "cloud-login", tone: "warn", text: "Nous Portal sign-in expires in 7 days (it lasts 30 days and needs you). Hermes will stop reaching the cloud then; local work would continue. Sign in again on the lab." }]);
  });
  test("test 19: at 1 day it is singular, at 0 it says expired in the danger tone, and below 0 it is expired too", () => {
    expect(engineAlerts(header({ login_days_left: 1 }))[0]!.text).toContain("expires in 1 day (");
    expect(engineAlerts(header({ login_days_left: 0 }))).toEqual([{ id: "cloud-login", tone: "danger", text: "Nous Portal sign-in has expired. Hermes cannot reach the cloud now; local work would continue. Sign in again on the lab." }]);
    expect(engineAlerts(header({ login_days_left: -3 }))[0]!.tone).toBe("danger");
  });
  test("test 19: with the days unknown there is no countdown, and a failing sign-in check says why it cannot be read", () => {
    expect(ids(header({ login_days_left: null }))).toEqual([]);
    const a = engineAlerts(header({ login_days_left: null, checks: [{ id: "cloud-login", ok: false, why: "could not be read" }] }));
    expect(a).toEqual([{ id: "check-cloud-login", tone: "warn", text: "Cloud sign-in (Nous Portal): could not be read" }]);
  });
  test("the check that fails because the sign-in is about to expire is said once, by the countdown", () => {
    const a = engineAlerts(header({ login_days_left: 5, checks: [{ id: "cloud-login", ok: false, why: "sign-in expires in 5 days" }] }));
    expect(a.map((x) => x.id)).toEqual(["cloud-login"]);
  });
  test("not signed in is its own alert, in the danger tone, and not said twice", () => {
    const a = engineAlerts(header({ login_days_left: null, checks: [{ id: "cloud-login", ok: false, why: "not signed in" }] }));
    expect(a).toEqual([{ id: "cloud-login-missing", tone: "danger", text: "Hermes is not signed in to Nous Portal. It cannot reach the cloud; local work would continue. Sign in on the lab." }]);
  });
  test("any other failing check is an alert with its own why, in order", () => {
    const a = engineAlerts(header({ checks: [{ id: "gpu", ok: true, why: null }, { id: "model-server", ok: false, why: "the server did not answer" }, { id: "sandbox", ok: false, why: null }] }));
    expect(a).toEqual([
      { id: "check-model-server", tone: "warn", text: "Local model server: the server did not answer" },
      { id: "check-sandbox", tone: "warn", text: "Worker isolation: no reason given" },
    ]);
  });
  test("an engine that is not on the pin is an alert", () => {
    expect(engineAlerts(header({ pinned: false, version: "0.30.1" }))).toEqual([{ id: "unpinned", tone: "warn", text: "Hermes 0.30.1 is not the release this Kinas reads." }]);
    expect(engineAlerts(header({ pinned: false, version: null }))[0]!.text).toBe("Hermes unknown is not the release this Kinas reads.");
  });
  test("a healthy engine has none, and an old-shape reading (no limits, no versions) is read the same", () => {
    expect(engineAlerts(header())).toEqual([]);
    const old = header();
    delete (old as Partial<EngineHeaderView>).limits;
    expect(() => engineLine(old, [], NOW, { readFailed: false, readerError: false })).not.toThrow();
  });
});
