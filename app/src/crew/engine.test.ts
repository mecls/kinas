import { describe, expect, test } from "bun:test";
import type { CrewTask, EngineHeaderView, EngineTaskView } from "../api.ts";
import { advisoryView, approveOff, correctionsText, decideDone, decideNotice, escalationText, FEED_MAX, feedLabel, feedTime, hermesLine, mergeFeed, kindTag, ordinal, securityTag, testsTag, tokensText, waitText, WARN_DAYS } from "./engine.ts";

// The Crew page's rules for the Hermes engine (DESIGN.md 1.15, PRD rules 3, 4, 7, 8, 9). The lab sends the word; these only say it.

const view = (over: Partial<EngineTaskView> = {}): EngineTaskView => ({
  lab_word: "working", lane: "pi-local", model_kind: "local", queue_position: null, wait_estimate_s: null, tests: { state: "unknown", passed: null, failed: null },
  security: { state: "unknown", findings: null }, advisory: "none", advisory_note: null, corrections: 0, escalation: null, tokens: { in: null, out: null, source: "unknown" },
  last_activity_at: null, model: null, harness: null, sandbox: null, worktree: null, activity: null, run_status: null, ...over,
});

describe("the line for the model (PRD rule 8)", () => {
  test.each([[1, "1st"], [2, "2nd"], [3, "3rd"], [4, "4th"], [11, "11th"], [12, "12th"], [13, "13th"], [21, "21st"], [22, "22nd"], [101, "101st"]])("%i is %s", (n, want) => expect(ordinal(n)).toBe(want));

  test("a place and an estimate: the estimate is labelled an estimate", () => {
    expect(waitText(view({ lab_word: "queued", queue_position: 1, wait_estimate_s: 2100 }))).toBe("waiting for the model · 1st · est. wait ~35 min (estimate)");
  });
  test("a place with no estimate says only the place: never a guessed wait", () => {
    expect(waitText(view({ lab_word: "queued", queue_position: 2 }))).toBe("waiting for the model · 2nd");
  });
  test("waiting for the model's first word, with no place in line, says so", () => {
    expect(waitText(view({ lab_word: "waiting-model" }))).toBe("waiting for the model");
  });
  test("a working task has no wait line", () => expect(waitText(view())).toBeNull());
  test("an hour or more reads in hours", () => expect(waitText(view({ lab_word: "queued", queue_position: 3, wait_estimate_s: 5400 }))).toBe("waiting for the model · 3rd · est. wait ~1 h 30 min (estimate)"));
});

describe("tests, in the warning colour when they were not run (PRD rule 4)", () => {
  test("passed and failed counts, from the report", () => expect(testsTag(view({ tests: { state: "passed", passed: 214, failed: 0 } }))).toEqual({ text: "tests 214 passed · 0 failed", tone: "ok" }));
  test("failed shows its counts in the danger tone", () => expect(testsTag(view({ tests: { state: "failed", passed: 10, failed: 2 } }))).toEqual({ text: "tests 10 passed · 2 failed", tone: "danger" }));
  test("not run, once the work claims to be over, is the warning tone, in those words", () => {
    for (const lab_word of ["worker-says-done", "reviewing", "ready", "merged"]) expect(testsTag(view({ lab_word, tests: { state: "not-run", passed: null, failed: null } })), lab_word).toEqual({ text: "tests: not run", tone: "warn" });
  });
  test("not run while the work is still going is no warning: the tests have not been asked for yet", () => {
    for (const lab_word of ["queued", "planning", "working", "waiting-model", "testing", "needs-you", "interrupted", "stuck"]) {
      expect(testsTag(view({ lab_word, tests: { state: "not-run", passed: null, failed: null } })), lab_word).toEqual({ text: "tests: not run yet", tone: "ok" });
    }
  });
  test("unknown before a report is no tag, and unknown after the work says so", () => {
    expect(testsTag(view({ lab_word: "working" }))).toBeNull();
    expect(testsTag(view({ lab_word: "ready" }))).toEqual({ text: "tests: unknown", tone: "warn" });
    expect(testsTag(view({ lab_word: "worker-says-done" }))).toEqual({ text: "tests: unknown", tone: "warn" });
  });
  test("a count the lab could not give is the word unknown, never zero", () => {
    expect(testsTag(view({ tests: { state: "passed", passed: null, failed: 0 } }))?.text).toBe("tests unknown passed · 0 failed");
  });
});

describe("security checks (the runner's own, ADR 0040)", () => {
  test("flagged warns, failed is danger, passed and the rest say nothing on the card", () => {
    expect(securityTag(view({ security: { state: "flagged", findings: 1 } }))).toEqual({ text: "security: flagged", tone: "warn" });
    expect(securityTag(view({ security: { state: "failed", findings: 2 } }))).toEqual({ text: "security: failed", tone: "danger" });
    for (const state of ["passed", "not-run", "unknown"]) expect(securityTag(view({ security: { state, findings: null } })), state).toBeNull();
  });
});

describe("why Approve is off (a worker's word is never enough)", () => {
  test("no test run, failed tests, a failed security check, or no result at all each say so", () => {
    expect(approveOff(view({ tests: { state: "not-run", passed: null, failed: null } }))).toBe("The tests were not run.");
    expect(approveOff(view({ tests: { state: "failed", passed: 1, failed: 1 } }))).toBe("The tests failed.");
    expect(approveOff(view({ tests: { state: "unknown", passed: null, failed: null } }))).toBe("There is no test result.");
    expect(approveOff(view({ tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "failed", findings: 1 } }))).toBe("A security check failed.");
  });
  test("passed tests and no failed check leave it on, flagged included (the captain sees the flag at Approve)", () => {
    expect(approveOff(view({ sandbox: "bwrap", tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "flagged", findings: 1 } }))).toBeNull();
    expect(approveOff(view({ sandbox: "bwrap", tests: { state: "passed", passed: 3, failed: 0 } }))).toBeNull();
  });
});

describe("the rest of a worker's facts", () => {
  test("local or cloud", () => {
    expect(kindTag(view())).toBe("local");
    expect(kindTag(view({ model_kind: "cloud" }))).toBe("cloud");
  });
  test("corrections count", () => {
    expect(correctionsText(0)).toBeNull();
    expect(correctionsText(1)).toBe("1 correction");
    expect(correctionsText(2)).toBe("2 corrections");
  });
  test("an escalation says why, in words, and unknown when it is not known (PRD rule 7)", () => {
    expect(escalationText(view({ escalation: { reason: "corrections-limit", at: 1 } }))).toBe("sent to a cloud model: the correction limit was reached");
    expect(escalationText(view({ escalation: { reason: "too-large", at: 1 } }))).toBe("sent to a cloud model: the task was too large for the local model");
    expect(escalationText(view({ escalation: { reason: "captain", at: 1 } }))).toBe("sent to a cloud model by you");
    expect(escalationText(view({ escalation: { reason: "local-failed", at: 1 } }))).toBe("sent to a cloud model: the local model could not finish it");
    expect(escalationText(view({ escalation: { reason: "model-unavailable", at: 1 } }))).toBe("sent to a cloud model: the local model was unavailable");
    expect(escalationText(view({ escalation: { reason: null, at: 1 } }))).toBe("sent to a cloud model: reason unknown");
    expect(escalationText(view())).toBeNull();
  });
  test("a reason this Kinas has no words for is shown as unknown, never guessed or shown raw", () => {
    const text = escalationText(view({ escalation: { reason: "something-new", at: 1 } }));
    expect(text).toBe("sent to a cloud model: reason unknown");
    expect(text).not.toContain("something-new");
  });
  test("tokens say whether they were reported or estimated (PRD rule 16)", () => {
    expect(tokensText(view({ tokens: { in: 18000, out: 2100, source: "reported" } }))).toBe("18.0k in · 2.1k out · reported");
    expect(tokensText(view({ tokens: { in: 40000, out: 5200, source: "estimated" } }))).toBe("40.0k in · 5.2k out · estimated");
    expect(tokensText(view({ tokens: { in: 12, out: 7, source: "reported" } }))).toBe("12 in · 7 out · reported");
    expect(tokensText(view())).toBe("tokens unknown");
  });
});

const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: 1000, checks: [], models: [], health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, allowlist: [], ...over,
});
const task = (word: CrewTask["word"], engine: Partial<EngineTaskView> = {}) => ({ word, engine: view(engine) }) as unknown as CrewTask;

describe("Hermes's card", () => {
  test("up and running: a count of tasks, those waiting on the model and those waiting on you", () => {
    const line = hermesLine(header(), [task("working"), task("queued", { lab_word: "queued", queue_position: 1 }), task("needs decision"), task("done")]);
    expect(line.badge).toBe("running");
    expect(line.counts).toBe("3 tasks · 1 waiting on the model · 1 waiting on you");
  });
  test("no tasks says so", () => expect(hermesLine(header(), []).counts).toBe("no tasks"));
  test("down and degraded keep their words, and a degraded engine says why from its checks", () => {
    expect(hermesLine(header({ status: "down" }), []).badge).toBe("not-running");
    const d = hermesLine(header({ status: "degraded", checks: [{ id: "kanban", ok: false, why: "a card could not be read" }] }), []);
    expect(d.badge).toBe("degraded");
    expect(d.problem).toBe("kanban: a card could not be read");
  });
  test("the sign-in warns from seven days before, and never says a number it does not know", () => {
    expect(WARN_DAYS).toBe(7);
    expect(hermesLine(header({ login_days_left: 8 }), []).signIn).toBeNull();
    expect(hermesLine(header({ login_days_left: 7 }), []).signIn).toEqual({ text: "Hermes's sign-in expires in 7 days: sign in again", tone: "warn" });
    expect(hermesLine(header({ login_days_left: 1 }), []).signIn?.text).toBe("Hermes's sign-in expires in 1 day: sign in again");
    expect(hermesLine(header({ login_days_left: 0 }), []).signIn).toEqual({ text: "Hermes's sign-in has expired: sign in again", tone: "danger" });
    expect(hermesLine(header({ login_days_left: null }), []).signIn).toBeNull();
  });
  test("a failing check names which check, and one with no reason still says it is not ok", () => {
    expect(hermesLine(header({ checks: [{ id: "sandbox", ok: false, why: "not proven yet" }] }), []).problem).toBe("sandbox: not proven yet");
    expect(hermesLine(header({ checks: [{ id: "colibri", ok: false, why: null }] }), []).problem).toBe("colibri: not ok");
    expect(hermesLine(header({ checks: [{ id: "gateway", ok: true, why: null }] }), []).problem).toBeNull();
  });
  test("a release that is not the pinned one is shown", () => expect(hermesLine(header({ pinned: false, version: "0.24.0" }), []).problem).toBe("Hermes 0.24.0 is not the release this Kinas reads"));
});

describe("the worker feed (DESIGN.md 1.15, the worker panel's activity)", () => {
  const l = (n: number, text = `step ${n}`, kind: "tool" | "test" = "tool") => ({ at: 1_796_590_000_000 + n * 1000, kind, text });
  const empty = { lines: [], next: 0 };

  test("a first read fills the feed and remembers where to continue", () => {
    expect(mergeFeed(empty, { lines: [l(1), l(2)], next: 2 })).toEqual({ lines: [l(1), l(2)], next: 2 });
  });
  test("a later read appends only what is new", () => {
    const first = mergeFeed(empty, { lines: [l(1), l(2)], next: 2 });
    expect(mergeFeed(first, { lines: [l(3)], next: 3 })).toEqual({ lines: [l(1), l(2), l(3)], next: 3 });
    expect(mergeFeed(first, { lines: [], next: 2 })).toEqual(first);
  });
  test("a feed that got shorter is a new run: it replaces what was held, never mixes with it", () => {
    const held = mergeFeed(empty, { lines: [l(1), l(2), l(3)], next: 3 });
    expect(mergeFeed(held, { lines: [l(9)], next: 1 })).toEqual({ lines: [l(9)], next: 1 });
  });
  test("only the newest FEED_MAX lines are kept", () => {
    const many = Array.from({ length: FEED_MAX + 30 }, (_, i) => l(i));
    const out = mergeFeed(empty, { lines: many, next: many.length });
    expect(out.lines).toHaveLength(FEED_MAX);
    expect(out.lines[0]).toEqual(l(30));
    expect(out.next).toBe(FEED_MAX + 30);
  });
  test("the words a line shows: a kind the panel names, a time that is the clock's and never a guess", () => {
    expect(feedLabel("test")).toBe("tests");
    expect(feedLabel("question")).toBe("question");
    expect(feedLabel("prompt")).toBe("prompt");
    expect(feedTime(Date.UTC(2026, 11, 7, 9, 5, 7))).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(feedTime(Number.NaN)).toBe("--:--:--");
  });
});


describe("what the Mac says of an Approve on the Hermes engine (Slice 6)", () => {
  test("delivered says merged, already says so without alarm, and a refusal says why in the engine's own sentence", () => {
    expect(decideNotice({ outcome: "delivered", reason: null, why: null })).toEqual({ text: "Merged", error: false });
    expect(decideNotice({ outcome: "already", reason: null, why: "That was done already." })).toEqual({ text: "Already merged", error: false });
    expect(decideNotice({ outcome: "not_open", reason: null, why: "The task changed after you looked at it." })).toEqual({ text: "That changed since you looked: look at it again before approving", error: true });
    expect(decideNotice({ outcome: "refused", reason: "tests-not-run", why: "The tests were not run." })).toEqual({ text: "Not merged: The tests were not run.", error: true });
    expect(decideNotice({ outcome: "refused", reason: "busy", why: "An approval for this task is already running." })).toEqual({ text: "Not merged: An approval for this task is already running.", error: true });
  });

  test("a decision is done once it is merged, already merged or no longer open; a refusal leaves it where it was", () => {
    expect(decideDone({ outcome: "delivered", reason: null, why: null })).toBe(true);
    expect(decideDone({ outcome: "already", reason: null, why: "x" })).toBe(true);
    expect(decideDone({ outcome: "not_open", reason: null, why: "x" })).toBe(true);
    expect(decideDone({ outcome: "refused", reason: "blocked", why: "x" })).toBe(false);
  });

  test("a refusal that arrives with no sentence is still said, never blank", () => {
    expect(decideNotice({ outcome: "refused", reason: "blocked", why: null })).toEqual({ text: "Not merged", error: true });
  });
});

describe("Hermes's advisory review (build spec §22 D7)", () => {
  test("none says nothing at all", () => {
    expect(advisoryView(view({ advisory: "none" }))).toBeNull();
    expect(advisoryView(view({ advisory: "none", advisory_note: "ignored: there is no review" }))).toBeNull();
  });
  test("each word reads as advisory, in the words of the panel", () => {
    expect(advisoryView(view({ advisory: "consistent" }))?.line).toBe("Hermes (advisory): consistent");
    expect(advisoryView(view({ advisory: "concerns" }))?.line).toBe("Hermes (advisory): has concerns");
    expect(advisoryView(view({ advisory: "pending" }))?.line).toBe("Hermes (advisory): waiting");
  });
  test("the note is its own field, trimmed; a blank or missing note is null", () => {
    expect(advisoryView(view({ advisory: "concerns", advisory_note: "  The report names no test for the change.\n" }))?.note).toBe("The report names no test for the change.");
    expect(advisoryView(view({ advisory: "consistent", advisory_note: "   " }))?.note).toBeNull();
    expect(advisoryView(view({ advisory: "consistent", advisory_note: null }))?.note).toBeNull();
  });
  test("a note longer than the companion's 600 characters is cut at 600", () => {
    expect(advisoryView(view({ advisory: "concerns", advisory_note: "x".repeat(900) }))?.note?.length).toBe(600);
  });
  test("a word this Kinas does not know is shown as unknown, not as nothing", () => {
    expect(advisoryView(view({ advisory: "maybe" }))?.line).toBe("Hermes (advisory): unknown");
  });
});

describe("the advisory never decides whether Approve is on (AC-4)", () => {
  const states = [
    { tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "passed", findings: 0 }, sandbox: "bwrap" },
    { tests: { state: "failed", passed: 1, failed: 1 }, security: { state: "passed", findings: 0 }, sandbox: "bwrap" },
    { tests: { state: "not-run", passed: null, failed: null }, security: { state: "unknown", findings: null }, sandbox: null },
    { tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "failed", findings: 2 }, sandbox: "bwrap" },
    { tests: { state: "passed", passed: 3, failed: 0 }, security: { state: "passed", findings: 0 }, sandbox: "unknown" },
  ];
  for (const [i, base] of states.entries()) {
    test(`state ${i}: Approve is on or off the same under every advisory word and note`, () => {
      const expected = approveOff(view({ ...base, advisory: "none" }));
      for (const advisory of ["none", "pending", "consistent", "concerns", "maybe"]) {
        for (const advisory_note of [null, "all fine", "The report does not match the request."]) {
          expect(approveOff(view({ ...base, advisory, advisory_note }))).toBe(expected);
        }
      }
    });
  }
});
