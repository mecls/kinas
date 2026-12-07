import { describe, expect, test } from "bun:test";
import type { RunnerMetadata, RunnerStatus } from "@kinas/engine-contract";
import type { KanbanCard, KanbanDetail, KanbanRun } from "./kanban.ts";
import { isShown, STUCK, taskWord, type WordInput } from "./words.ts";

// The one place a task's status word is decided (the captain, 2026-12-06: derived on the lab; the Mac and the phone draw it).
// A table: one row per rule, and a missing input is `unknown`, never a best guess.

const NOW = 1_796_600_000_000;
const MIN = 60_000;

const card = (over: Partial<KanbanCard> = {}): KanbanCard => ({
  id: "t_0a1b2c3d", title: "A task", body: "", assignee: "pi-local", tenant: "scratch-repo", status: "ready", priority: 0, created_at: NOW - 60 * MIN, started_at: null, completed_at: null,
  workspace_kind: "worktree", branch_name: null, max_runtime_seconds: null, model_override: null, provider_override: null, completion_contract: "local-only", last_failure_error: null, ...over,
});
const run = (over: Partial<KanbanRun> = {}): KanbanRun => ({ id: 1, profile: "pi-local", status: "running", outcome: null, started_at: NOW - 30 * MIN, ended_at: null, summary: null, error: null, metadata: null, worker_pid: null, ...over });
const detail = (c: KanbanCard, runs: KanbanRun[] = [], children: string[] = []): KanbanDetail => ({ card: c, comments: [], events: [], runs, latest_summary: null, parents: [], children });
const runner = (over: Partial<RunnerStatus> = {}): RunnerStatus => ({ v: 1, lane: "pi-local", task: "t_0a1b2c3d", phase: "working", last_event_at: NOW - 1 * MIN, heartbeat_at: NOW - 10_000, activity: "editing", ...over });
const meta = (over: Partial<RunnerMetadata> = {}): RunnerMetadata => ({
  v: 1, branch: "wt/a", head_sha: "a".repeat(40), pr: { url: "https://github.com/example-owner/scratch-repo/pull/8", number: 8 },
  tests: { state: "passed", passed: 12, failed: 0, command_id: "bun-test" }, security: { state: "passed", checks: ["plants"], findings: 0 }, tested_sha: "a".repeat(40), trigger: "initial",
  diff: { files: 1, added: 1, removed: 0 }, model: "local-default", kind: "local", thinking: "off", harness: { name: "pi", version: "0.85.1" }, sandbox: { kind: "bwrap", proven_at: NOW - 100 * MIN },
  tokens: { in: 1, out: 1, source: "reported" }, worktree: "wt-a", started_at: NOW - 30 * MIN, ended_at: NOW - MIN, ...over,
});
const input = (over: Partial<WordInput> = {}): WordInput => ({ card: card(), detail: detail(card()), meta: null, runner: null, model_busy: false, now: NOW, ...over });
const running = (over: Partial<WordInput> = {}, c: Partial<KanbanCard> = {}) => input({ card: card({ status: "running", ...c }), detail: detail(card({ status: "running", ...c }), [run()]), runner: runner(), ...over });
const inReview = (m: RunnerMetadata | null) => input({ card: card({ status: "review" }), detail: detail(card({ status: "review" }), [run({ status: "review", ended_at: NOW - MIN })]), meta: m });

describe("the planner's card", () => {
  test.each([["ready", "planning"], ["running", "planning"], ["blocked", "needs-you"], ["done", "closed"]] as const)("cto %s is %s", (status, want) => {
    expect(taskWord(input({ card: card({ assignee: "cto", status }) }))).toBe(want);
  });
});

describe("waiting for a worker", () => {
  test.each(["triage", "todo", "scheduled", "ready"] as const)("a worker's card that is %s is queued", (status) => {
    expect(taskWord(input({ card: card({ status }) }))).toBe("queued");
  });
});

// Real Hermes 0.23.6 sends a card to `triage`, not `blocked`, when it is blocked a second time for the same kind (a block recurs at most twice): the card
// carries a `block_loop_detected` event with the reason. Such a card is not queued work; it needs the captain.
describe("a card Hermes held after a second block of one kind", () => {
  const loop = (c: KanbanCard) => ({ ...detail(c), events: [{ kind: "block_loop_detected", at: NOW - MIN, run_id: 3, reason: "Which Python version?", block_kind: null }] });
  test("in triage with the loop event is needs-you, whoever its lane is", () => {
    for (const assignee of ["pi-local", "pi-cloud"]) {
      const c = card({ status: "triage", assignee });
      expect(taskWord(input({ card: c, detail: loop(c) })), assignee).toBe("needs-you");
    }
  });
  test("in triage with no such event is still queued, and the event on a card that is not in triage changes nothing", () => {
    const c = card({ status: "triage" });
    expect(taskWord(input({ card: c, detail: detail(c) }))).toBe("queued");
    const ready = card({ status: "ready" });
    expect(taskWord(input({ card: ready, detail: loop(ready) }))).toBe("queued");
  });
  test("a planner's card in triage with the loop event is needs-you too", () => {
    const c = card({ status: "triage", assignee: "cto" });
    expect(taskWord(input({ card: c, detail: loop(c) }))).toBe("needs-you");
  });
  test("no detail at all is queued: nothing is guessed", () => {
    expect(taskWord(input({ card: card({ status: "triage" }), detail: null }))).toBe("queued");
  });
});

describe("running", () => {
  test("with no runner reading, the word is unknown, never a guess", () => {
    expect(taskWord(running({ runner: null }))).toBe("unknown");
  });
  test("a runner that holds a different card is no reading of this one: unknown", () => {
    expect(taskWord(running({ runner: runner({ task: "t_ffffffff" }) }))).toBe("unknown");
  });
  test("no open run behind a running card is interrupted", () => {
    const c = card({ status: "running" });
    expect(taskWord(running({ detail: detail(c, [run({ ended_at: NOW - MIN })]) }))).toBe("interrupted");
  });
  test("a runner that has gone idle while the card runs is interrupted", () => {
    expect(taskWord(running({ runner: runner({ phase: "idle", task: "t_0a1b2c3d" }) }))).toBe("interrupted");
  });
  test("a recent event is working", () => {
    expect(taskWord(running())).toBe("working");
  });
  test("a silent worker on a BUSY model is working at any silence, never stuck (AC-8)", () => {
    for (const mins of [11, 30, 90]) expect(taskWord(running({ model_busy: true, runner: runner({ last_event_at: NOW - mins * MIN }) })), `${mins} min`).toBe("working");
  });
  test("waiting for the model's first word, with the model busy, is waiting-model", () => {
    expect(taskWord(running({ model_busy: true, runner: runner({ phase: "waiting-model", last_event_at: NOW - 3 * MIN }) }))).toBe("waiting-model");
  });
  test("silence on an IDLE model is stuck only past the threshold", () => {
    expect(taskWord(running({ model_busy: false, runner: runner({ last_event_at: NOW - (STUCK.idleSilenceMs - MIN) }) }))).toBe("working");
    expect(taskWord(running({ model_busy: false, runner: runner({ last_event_at: NOW - (STUCK.idleSilenceMs + MIN) }) }))).toBe("stuck");
  });
  test("with the model's state unknown, only the longer silence is stuck", () => {
    expect(taskWord(running({ model_busy: "unknown", runner: runner({ last_event_at: NOW - 20 * MIN }) }))).toBe("working");
    expect(taskWord(running({ model_busy: "unknown", runner: runner({ last_event_at: NOW - (STUCK.unknownSilenceMs + MIN) }) }))).toBe("stuck");
  });
  test("a lost runner heartbeat is stuck whatever the model does", () => {
    expect(taskWord(running({ model_busy: true, runner: runner({ heartbeat_at: NOW - (STUCK.heartbeatLostMs + MIN) }) }))).toBe("stuck");
  });
  test("testing and publishing read as testing", () => {
    expect(taskWord(running({ runner: runner({ phase: "testing" }) }))).toBe("testing");
    expect(taskWord(running({ runner: runner({ phase: "publishing" }) }))).toBe("testing");
  });
  test("a worker with no event yet counts its silence from the claim, not from nothing", () => {
    expect(taskWord(running({ model_busy: false, runner: runner({ phase: "claimed", last_event_at: null }) }))).toBe("working");
  });
});

describe("blocked", () => {
  test("a worker's blocked card needs the captain", () => {
    expect(taskWord(input({ card: card({ status: "blocked" }) }))).toBe("needs-you");
  });
});

describe("in review: the runner's own report decides, never the worker's word (PRD rule 4)", () => {
  test("no report yet is reviewing", () => expect(taskWord(inReview(null))).toBe("reviewing"));
  test("tests not run is worker-says-done", () => expect(taskWord(inReview(meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "none" } })))).toBe("worker-says-done"));
  test("tests passed, security passed, a pull request: ready", () => expect(taskWord(inReview(meta()))).toBe("ready"));
  test("a flagged security result is still ready: the flag shows at Approve, it does not block (captain's default)", () => expect(taskWord(inReview(meta({ security: { state: "flagged", checks: ["protected-paths"], findings: 1 } })))).toBe("ready"));
  test("tests failed is failed", () => expect(taskWord(inReview(meta({ tests: { state: "failed", passed: 1, failed: 2, command_id: "bun-test" } })))).toBe("failed"));
  test("a failed security check is failed", () => expect(taskWord(inReview(meta({ security: { state: "failed", checks: ["secrets"], findings: 1 } })))).toBe("failed"));
  test("tests passed but no pull request yet is reviewing", () => expect(taskWord(inReview(meta({ pr: null })))).toBe("reviewing"));
  test("a report whose tested commit is not the head is reviewing, not ready (the merge gate would refuse it)", () => expect(taskWord(inReview(meta({ tested_sha: "b".repeat(40) })))).toBe("reviewing"));
});

describe("finished", () => {
  test("done with a pull request is merged; without one, closed", () => {
    const done = card({ status: "done" });
    expect(taskWord(input({ card: done, detail: detail(done), meta: meta() }))).toBe("merged");
    expect(taskWord(input({ card: done, detail: detail(done), meta: meta({ pr: null }) }))).toBe("closed");
    expect(taskWord(input({ card: done, detail: detail(done), meta: null }))).toBe("closed");
  });
  test("archived is closed", () => expect(taskWord(input({ card: card({ status: "archived" }) }))).toBe("closed"));
});

describe("which cards are tasks", () => {
  test("a planner's card with children is not shown: its children are the tasks", () => {
    const root = card({ assignee: "cto", status: "done" });
    expect(isShown(root, detail(root, [], ["t_0a1b2c3e"]))).toBe(false);
  });
  test("a planner's card with no children is shown, and so is a blocked or running one with children", () => {
    const root = card({ assignee: "cto", status: "ready" });
    expect(isShown(root, detail(root))).toBe(true);
    const blocked = card({ assignee: "cto", status: "blocked" });
    expect(isShown(blocked, detail(blocked, [], ["t_0a1b2c3e"]))).toBe(true);
  });
  test("a worker's card is shown", () => expect(isShown(card(), detail(card()))).toBe(true));
});
