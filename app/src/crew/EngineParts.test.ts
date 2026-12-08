import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CrewTask, EngineHeaderView, EngineTaskView } from "../api.ts";
import { EngineAlerts, EngineCardLines, EngineHealthLine, EnginePanelBody, HermesCard, WorkerFeed } from "./EngineParts.tsx";

// What the captain reads on the Crew page for a Hermes task, drawn to markup: the words, the tones, and that nothing here sends anything.

const view = (over: Partial<EngineTaskView> = {}): EngineTaskView => ({
  lab_word: "working", lane: "pi-local", model_kind: "local", queue_position: null, wait_estimate_s: null, tests: { state: "unknown", passed: null, failed: null },
  security: { state: "unknown", findings: null }, advisory: "none", advisory_note: null, corrections: 0, escalation: null, tokens: { in: null, out: null, source: "unknown" },
  last_activity_at: null, model: "local-default", harness: "pi 0.85.1", sandbox: "bwrap", worktree: null, activity: null, run_status: null, ...over,
});
const task = (e: EngineTaskView, word: CrewTask["word"] = "working") => ({ id: "t_0a1b2c3d", word, engine: e }) as unknown as CrewTask;
const html = (node: ReturnType<typeof createElement>) => renderToStaticMarkup(node);
const card = (e: EngineTaskView) => html(createElement(EngineCardLines, { task: task(e) }));
const panel = (e: EngineTaskView) => html(createElement(EnginePanelBody, { engine: e }));

describe("a worker's card", () => {
  test("a queued task says it waits for the model, its place, and that the wait is an estimate", () => {
    const m = card(view({ lab_word: "queued", queue_position: 1, wait_estimate_s: 2100 }));
    expect(m).toContain("waiting for the model · 1st · est. wait ~35 min (estimate)");
    expect(m).toContain('data-testid="crew-wait"');
  });
  test("tests not run shows in the warning tone, in those words", () => {
    const m = card(view({ lab_word: "worker-says-done", tests: { state: "not-run", passed: null, failed: null } }));
    expect(m).toContain('data-tone="warn"');
    expect(m).toContain("tests: not run");
  });
  test("a task still working with no tests run yet is quiet, not a warning", () => {
    const m = card(view({ lab_word: "working", tests: { state: "not-run", passed: null, failed: null } }));
    expect(m).toContain("tests: not run yet");
    expect(m).not.toContain('data-tone="warn"');
  });
  test("passed tests show their counts", () => expect(card(view({ tests: { state: "passed", passed: 214, failed: 0 } }))).toContain("tests 214 passed · 0 failed"));
  test("local or cloud is a tag, and a model the lab does not name is the word unknown", () => {
    expect(card(view({ model_kind: "cloud" }))).toContain(">cloud<");
    expect(card(view({ model: null }))).toContain(">unknown<");
  });
  test("an escalation is on the card with its reason, or reason unknown", () => {
    expect(card(view({ escalation: { reason: "corrections-limit", at: 1 } }))).toContain("sent to a cloud model: the correction limit was reached");
    expect(card(view({ escalation: { reason: null, at: 1 } }))).toContain("reason unknown");
  });
  test("a card with no engine facts draws nothing (the Firstmate path is untouched)", () => {
    expect(html(createElement(EngineCardLines, { task: { id: "x", word: "working" } as unknown as CrewTask }))).toBe("");
  });
  test("no button on the card: nothing here sends anything to the engine", () => expect(card(view())).not.toContain("<button"));
});

describe("the worker panel", () => {
  test("with no test run, Approve is off and says why, in the warning tone", () => {
    const m = panel(view({ lab_word: "worker-says-done", tests: { state: "not-run", passed: null, failed: null } }));
    expect(m).toContain("Approve is off: The tests were not run.");
    expect(m).toContain('data-testid="engine-approve-off"');
  });
  test("with passed tests and passed security there is no reason to show", () => {
    expect(panel(view({ tests: { state: "passed", passed: 12, failed: 0 }, security: { state: "passed", findings: 0 } }))).not.toContain("Approve is off");
  });
  test("a failed security check turns Approve off and says so", () => {
    expect(panel(view({ tests: { state: "passed", passed: 12, failed: 0 }, security: { state: "failed", findings: 1 } }))).toContain("A security check failed.");
  });
  test("Hermes's review is always labelled advisory, with its word", () => {
    expect(panel(view({ advisory: "consistent" }))).toContain("Hermes (advisory): consistent");
    expect(panel(view({ advisory: "concerns" }))).toContain("Hermes (advisory): has concerns");
    expect(panel(view({ advisory: "pending" }))).toContain("Hermes (advisory): waiting");
    for (const advisory of ["consistent", "concerns", "pending"]) {
      const m = panel(view({ advisory }));
      expect(m).toContain("Hermes&#x27;s advisory review");
      expect(m).toContain('data-testid="engine-advisory"');
      expect(m).toContain("Advisory only: it never changes whether you can approve.");
    }
  });
  test("with no review the panel says nothing of it: no heading, no word, no note", () => {
    const m = panel(view({ advisory: "none", advisory_note: "a stray note" }));
    expect(m).not.toContain("advisory");
    expect(m).not.toContain("Advisory");
    expect(m).not.toContain("engine-advisory");
    expect(m).not.toContain("a stray note");
    expect(m).not.toContain("Hermes has not reviewed yet");
  });
  test("the note is drawn as text under the word, in its own line", () => {
    const m = panel(view({ advisory: "concerns", advisory_note: "The report names no test <b>for</b> the change." }));
    expect(m).toContain('data-testid="engine-advisory-note"');
    expect(m).toContain("The report names no test &lt;b&gt;for&lt;/b&gt; the change.");
    expect(m).not.toContain("<b>for</b>");
    expect(m.indexOf("Hermes (advisory): has concerns")).toBeLessThan(m.indexOf("The report names no test"));
  });
  test("a review with no note draws no note line", () => {
    expect(panel(view({ advisory: "consistent", advisory_note: null }))).not.toContain("engine-advisory-note");
  });
  test("the advisory is never styled as a gate: no tone, no button, away from Approve's reason", () => {
    const m = panel(view({ advisory: "concerns", advisory_note: "Worth a look.", tests: { state: "not-run", passed: null, failed: null } }));
    const at = m.indexOf('data-testid="engine-advisory"');
    const para = m.slice(m.lastIndexOf("<p", at), m.indexOf("</p>", at));
    expect(para).not.toContain("data-tone");
    expect(m).not.toContain("<button");
    expect(m.indexOf("engine-advisory-note")).toBeLessThan(m.indexOf("engine-approve-off"));
    // the advisory comes before the tests and the checks, so it never sits beside Approve
    expect(at).toBeLessThan(m.indexOf('data-testid="engine-tests"'));
  });
  test("Approve's reason is the same under every advisory word (AC-4)", () => {
    const base = { tests: { state: "not-run", passed: null, failed: null } } as Partial<EngineTaskView>;
    const reason = (advisory: string) => /Approve is off: [^<]*/.exec(panel(view({ ...base, advisory, advisory_note: "x" })))?.[0] ?? null;
    expect(reason("none")).toBe("Approve is off: The tests were not run.");
    for (const advisory of ["pending", "consistent", "concerns"]) expect(reason(advisory)).toBe(reason("none"));
    const ok = { tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "passed", findings: 0 } } as Partial<EngineTaskView>;
    for (const advisory of ["none", "pending", "consistent", "concerns"]) expect(panel(view({ ...ok, advisory, advisory_note: "x" }))).not.toContain("Approve is off");
  });
  test("the corrections are said in words, on their own line", () => {
    expect(panel(view({ corrections: 2 }))).toContain('data-testid="engine-corrections">2 corrections<');
    expect(panel(view({ corrections: 1 }))).toContain('data-testid="engine-corrections">1 correction<');
    expect(panel(view({ corrections: 0 }))).toContain('data-testid="engine-corrections">no corrections<');
  });
  test("an escalation is on its own line with its reason, as the PRD's rule 7 asks; none draws no line", () => {
    expect(panel(view({ escalation: { reason: "corrections-limit", at: 1 } }))).toContain('data-testid="engine-escalation">sent to a cloud model: the correction limit was reached<');
    expect(panel(view({ escalation: { reason: "too-large", at: 1 } }))).toContain("sent to a cloud model: the task was too large for the local model");
    expect(panel(view({ escalation: { reason: "captain", at: 1 } }))).toContain('data-testid="engine-escalation">sent to a cloud model by you<');
    expect(panel(view({ escalation: { reason: null, at: 1 } }))).toContain("sent to a cloud model: reason unknown");
    expect(panel(view())).not.toContain("engine-escalation");
  });
  test("what the lab could not say reads unknown, never blank or zero", () => {
    const m = panel(view({ model: null, harness: null, sandbox: null, activity: null }));
    expect(m).toContain("unknown · local · unknown · sandbox unknown");
    expect(m).toContain("tokens unknown");
  });
  test("tokens say reported or estimated", () => expect(panel(view({ tokens: { in: 18000, out: 2100, source: "estimated" } }))).toContain("18.0k in · 2.1k out · estimated"));
  test("tokens have a line of their own", () => expect(panel(view())).toContain('data-testid="engine-tokens">tokens unknown<'));
  test("the panel has no button in this slice", () => expect(panel(view())).not.toContain("<button"));
});

describe("Hermes's card", () => {
  const h = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
    name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: 1, checks: [], models: [], health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, allowlist: [], ...over,
  });
  const draw = (e: EngineHeaderView, tasks: CrewTask[] = []) => html(createElement(HermesCard, { engine: e, tasks }));
  test("running, with its counts", () => {
    const m = draw(h(), [task(view()), task(view({ lab_word: "queued", queue_position: 1 }), "queued")]);
    expect(m).toContain("running");
    expect(m).toContain("2 tasks · 1 waiting on the model");
  });
  test("down says not running, and a sign-in with days left says so from seven days", () => {
    expect(draw(h({ status: "down" }))).toContain("not running");
    expect(draw(h({ login_days_left: 5 }))).toContain("Hermes&#x27;s sign-in expires in 5 days: sign in again");
    expect(draw(h({ login_days_left: 20 }))).not.toContain("sign-in");
    expect(draw(h({ login_days_left: null }))).not.toContain("sign-in");
  });
  test("a release that is not the pinned one is named", () => expect(draw(h({ pinned: false, version: "0.24.0" }))).toContain("Hermes 0.24.0 is not the release this Kinas reads"));
});

describe("the worker's activity feed", () => {
  const lines = [
    { at: 1_796_590_001_000, kind: "prompt" as const, text: "brief sent" },
    { at: 1_796_590_100_000, kind: "tool" as const, text: "read a file" },
    { at: 1_796_590_300_000, kind: "test" as const, text: "12 passed, 0 failed" },
  ];
  const feed = (props: { lines: typeof lines; error?: string | null }) => html(createElement(WorkerFeed, { error: null, ...props }));

  test("each line shows its time, what kind it is and its words, oldest first", () => {
    const m = feed({ lines });
    expect(m).toContain('data-testid="engine-feed"');
    expect(m.indexOf("brief sent")).toBeLessThan(m.indexOf("read a file"));
    expect(m.indexOf("read a file")).toBeLessThan(m.indexOf("12 passed, 0 failed"));
    expect(m).toContain("tests");
    expect(m).toMatch(/\d{2}:\d{2}:\d{2}/);
  });
  test("a feed with nothing yet says so, in words, and does not draw an empty list", () => {
    const m = feed({ lines: [] });
    expect(m).toContain("No activity yet");
    expect(m).not.toContain("<li");
  });
  test("a feed that could not be read says why and keeps the lines it holds", () => {
    const m = feed({ lines, error: "the engine is not reachable" });
    expect(m).toContain("the engine is not reachable");
    expect(m).toContain("read a file");
  });
  test("a line's words are text, never markup", () => {
    const m = feed({ lines: [{ at: 1_796_590_001_000, kind: "text", text: "<img src=x onerror=alert(1)>" }] });
    expect(m).not.toContain("<img");
    expect(m).toContain("&lt;img");
  });
});

describe("Home's engine line and alerts (slice 10)", () => {
  const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
  const head = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
    name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 5, observed_at: NOW - 3000, checks: [],
    models: [{ id: "m-1", kind: "local", default: true, available: true }], health: { ram_used_pct: 72, cpu_pct: null, gpu: "49 GB of 64 GB used", model_busy: true }, allowlist: [], ...over,
  });
  const line = (h: EngineHeaderView, o: { failed?: boolean } = {}) => html(createElement(EngineHealthLine, { engine: h, tasks: [], now: NOW, readFailed: o.failed ?? false, readerError: false }));
  const alerts = (h: EngineHeaderView) => html(createElement(EngineAlerts, { engine: h }));

  test("the line carries its testid, the lab's estimates marked, and no stale mark while fresh", () => {
    const m = line(head());
    expect(m).toContain('data-testid="home-engine-line"');
    expect(m).toContain('data-part="gpu" data-basis="estimated"');
    expect(m).toContain('data-part="ram" data-basis="estimated"');
    expect(m).not.toContain('data-part="workers" data-basis');
    expect(m).toContain("RAM 72 % (estimated by the lab)");
    expect(m).not.toContain('data-stale="true"');
    expect(m).not.toContain("home-engine-stale");
  });
  test("an unreachable lab: the same line, every part marked stale, with the last reading's time and the note", () => {
    const m = line(head(), { failed: true });
    expect(m).toContain('data-testid="home-engine-line" data-stale="true"');
    expect((m.match(/data-part="/g) ?? []).length).toBe(7);
    expect((m.match(/data-stale="true"/g) ?? []).length).toBeGreaterThanOrEqual(9);
    expect(m).toContain('data-testid="home-engine-stale"');
    expect(m).toContain("The engine isn&#x27;t answering");
  });
  test("one alert element per alert, each with its testid and id; none when nothing is wrong", () => {
    const m = alerts(head({ login_days_left: 3, pinned: false, checks: [{ id: "gpu", ok: false, why: "no card found" }] }));
    expect((m.match(/data-testid="home-alerts"/g) ?? []).length).toBe(3);
    expect(m).toContain('data-alert="cloud-login"');
    expect(m).toContain("Nous Portal sign-in expires in 3 days");
    expect(m).toContain('data-alert="check-gpu"');
    expect(m).toContain('data-alert="unpinned"');
    expect(alerts(head({ login_days_left: 20 }))).toBe("");
  });
  test("no button: nothing on Home's engine line sends anything", () => expect(line(head()) + alerts(head({ login_days_left: 1 }))).not.toContain("<button"));
});
