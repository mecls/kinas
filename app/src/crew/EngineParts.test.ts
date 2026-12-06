import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CrewTask, EngineHeaderView, EngineTaskView } from "../api.ts";
import { EngineCardLines, EnginePanelBody, HermesCard } from "./EngineParts.tsx";

// What the captain reads on the Crew page for a Hermes task, drawn to markup: the words, the tones, and that nothing here sends anything.

const view = (over: Partial<EngineTaskView> = {}): EngineTaskView => ({
  lab_word: "working", lane: "pi-local", model_kind: "local", queue_position: null, wait_estimate_s: null, tests: { state: "unknown", passed: null, failed: null },
  security: { state: "unknown", findings: null }, advisory: "none", corrections: 0, escalation: null, tokens: { in: null, out: null, source: "unknown" },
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
  test("Hermes's review is always labelled advisory", () => {
    expect(panel(view({ advisory: "consistent" }))).toContain("Hermes (advisory): consistent");
    expect(panel(view({ advisory: "concerns" }))).toContain("Hermes (advisory): has concerns");
    expect(panel(view({ advisory: "none" }))).toContain("Hermes has not reviewed yet.");
  });
  test("what the lab could not say reads unknown, never blank or zero", () => {
    const m = panel(view({ model: null, harness: null, sandbox: null, activity: null }));
    expect(m).toContain("unknown · local · unknown · sandbox unknown");
    expect(m).toContain("tokens unknown");
  });
  test("tokens say reported or estimated", () => expect(panel(view({ tokens: { in: 18000, out: 2100, source: "estimated" } }))).toContain("18.0k in · 2.1k out · estimated"));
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
