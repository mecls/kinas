import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryEvent } from "@kinas/factory";
import { SETTLE_MS, dueTokens, encodeCwd, taskTokens, tokensIn } from "./task-usage.ts";

// Tokens per task (PRD rule 19; build spec §17, decided 2026-12-02): a worker's tokens are the assistant lines of Claude Code's
// transcripts for the worktree the task was launched in, between the task's dispatch and the end of its life. Counted once per
// message (the largest each field reaches), cache reads left out, and a task with nothing found has no figure.

const WORKTREE = "/home/claude/.treehouse/shop-a1/2/shop";
const FROM = Date.parse("2026-12-01T10:00:00.000Z");
const TO = Date.parse("2026-12-01T12:00:00.000Z");

const line = (id: string, ts: string, usage: Record<string, number>, over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "assistant", timestamp: ts, cwd: WORKTREE, message: { id, model: "claude-opus-5", usage }, ...over });

function transcripts(files: Record<string, string[]>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kinas-taskusage-")));
  const dir = join(root, encodeCwd(WORKTREE));
  for (const [name, lines] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, lines.join("\n") + "\n");
  }
  return root;
}

test("a project folder is named for its worktree the way Claude Code names it", () => {
  expect(encodeCwd(WORKTREE)).toBe("-home-claude--treehouse-shop-a1-2-shop");
  expect(encodeCwd("/home/claude/my_work tree/x")).toBe("-home-claude-my-work-tree-x");
});

test("a message counts its input, its cache writes and its output, and not its cache reads", () => {
  const root = transcripts({ "s1.jsonl": [line("m1", "2026-12-01T10:30:00.000Z", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 20 })] });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(35);
});

test("the same message told again counts once, at the most each of its fields reached", () => {
  const root = transcripts({
    "s1.jsonl": [
      line("m1", "2026-12-01T10:30:00.000Z", { input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 8 }),
      line("m1", "2026-12-01T10:30:01.000Z", { input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 40 }),
      line("m1", "2026-12-01T10:30:02.000Z", { input_tokens: 2, cache_creation_input_tokens: 1, output_tokens: 12 }),
    ],
    "s2.jsonl": [line("m1", "2026-12-01T10:30:03.000Z", { input_tokens: 1, cache_creation_input_tokens: 0, output_tokens: 3 })],
  });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(55);
});

test("only the task's own hours count, both ends included", () => {
  const root = transcripts({
    "s1.jsonl": [
      line("before", "2026-12-01T09:59:59.999Z", { input_tokens: 1000 }),
      line("start", "2026-12-01T10:00:00.000Z", { input_tokens: 1 }),
      line("end", "2026-12-01T12:00:00.000Z", { input_tokens: 2 }),
      line("after", "2026-12-01T12:00:00.001Z", { input_tokens: 1000 }),
    ],
  });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(3);
});

test("a line from another folder, a synthetic one, a user line and a broken line are left out", () => {
  const root = transcripts({
    "s1.jsonl": [
      line("elsewhere", "2026-12-01T10:30:00.000Z", { input_tokens: 500 }, { cwd: "/home/claude/.treehouse/other-b2/1/other" }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:31:00.000Z", cwd: WORKTREE, message: { id: "syn", model: "<synthetic>", usage: { input_tokens: 500 } } }),
      line("user", "2026-12-01T10:32:00.000Z", { input_tokens: 500 }, { type: "user" }),
      "{not json",
      JSON.stringify({ type: "assistant", timestamp: "never", cwd: WORKTREE, message: { id: "badtime", usage: { input_tokens: 500 } } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:33:00.000Z", cwd: WORKTREE, message: { usage: { input_tokens: 500 } } }),
      line("mine", "2026-12-01T10:34:00.000Z", { input_tokens: 7, output_tokens: 3 }),
    ],
  });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(10);
});

test("a line with no cwd of its own is taken from the folder it is in", () => {
  const root = transcripts({ "s1.jsonl": [JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:30:00.000Z", message: { id: "m1", usage: { input_tokens: 4 } } })] });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(4);
});

test("a subagent's transcript, in a folder below the session's, counts too", () => {
  const root = transcripts({
    "s1.jsonl": [line("m1", "2026-12-01T10:30:00.000Z", { input_tokens: 4 })],
    "s1/subagents/agent-a.jsonl": [line("m2", "2026-12-01T10:40:00.000Z", { output_tokens: 6 })],
  });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(10);
});

test("a float count is cut to its whole part and a negative or missing one is nothing", () => {
  const root = transcripts({ "s1.jsonl": [line("m1", "2026-12-01T10:30:00.000Z", { input_tokens: 4.9, output_tokens: -3 })] });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBe(4);
});

test("no folder, or nothing in the task's hours, is no figure and not a zero", () => {
  expect(tokensIn(realpathSync(mkdtempSync(join(tmpdir(), "kinas-taskusage-"))), WORKTREE, FROM, TO)).toBeNull();
  const root = transcripts({ "s1.jsonl": [line("old", "2026-11-01T10:30:00.000Z", { input_tokens: 50 })] });
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBeNull();
});

test("a folder that is not a regular one is not read", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kinas-taskusage-")));
  writeFileSync(join(root, encodeCwd(WORKTREE)), "a file where the folder should be");
  expect(tokensIn(root, WORKTREE, FROM, TO)).toBeNull();
});

const T = 1_795_700_000_000;
const ev = (task: string, event: FactoryEvent["event"], at: number, extra: Partial<FactoryEvent> = {}): FactoryEvent => ({ task, project: "shop", event, at, ...extra });

test("a task is due once it is merged and its place is cleaned up: from its dispatch to its cleaning", () => {
  const events = [ev("t1", "dispatched", T), ev("t1", "merged", T + 3_600_000), ev("t1", "cleaned_up", T + 3_700_000)];
  expect(dueTokens(events, T + 3_700_001, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T + 3_700_000 }]);
});

test("a merged task whose place was never cleaned is due after it has settled, to its merge", () => {
  const events = [ev("t1", "dispatched", T), ev("t1", "merged", T + 3_600_000)];
  expect(SETTLE_MS).toBe(900_000);
  expect(dueTokens(events, T + 3_600_000 + 899_999, new Set())).toEqual([]);
  expect(dueTokens(events, T + 3_600_000 + 900_000, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T + 3_600_000 }]);
});

test("the end is never before the merge, and a task never merged, never dispatched, counted or tried is not due", () => {
  expect(dueTokens([ev("t1", "dispatched", T), ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 50)], T + 1_000, new Set())[0]?.to).toBe(T + 100);
  expect(dueTokens([ev("t1", "dispatched", T), ev("t1", "cleaned_up", T + 50)], T + 1e9, new Set())).toEqual([]);
  expect(dueTokens([ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 150)], T + 1e9, new Set())).toEqual([]);
  expect(dueTokens([ev("t1", "dispatched", T), ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 150), ev("t1", "tokens", T + 150, { value: 9 })], T + 1e9, new Set())).toEqual([]);
  expect(dueTokens([ev("t1", "dispatched", T), ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 150)], T + 1e9, new Set(["t1"]))).toEqual([]);
});

test("a task that ends before it began is not due, and each task is judged on its own events", () => {
  expect(dueTokens([ev("t1", "dispatched", T + 500), ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 150)], T + 1e9, new Set())).toEqual([]);
  const two = [ev("a", "dispatched", T), ev("a", "merged", T + 10), ev("a", "cleaned_up", T + 20), ev("b", "dispatched", T), ev("b", "merged", T + 10), ev("b", "cleaned_up", T + 30), ev("b", "tokens", T + 30, { value: 1 })];
  expect(dueTokens(two, T + 1e9, new Set()).map((d) => d.task)).toEqual(["a"]);
});

test("the first dispatch, merge and cleaning of a task are the ones that bound it", () => {
  const events = [ev("t1", "dispatched", T + 10), ev("t1", "dispatched", T), ev("t1", "merged", T + 200), ev("t1", "merged", T + 100), ev("t1", "cleaned_up", T + 400), ev("t1", "cleaned_up", T + 300)];
  expect(dueTokens(events, T + 1e9, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T + 300 }]);
});

test("a task's tokens are found through its launch record's worktree, and without a record there is no figure", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kinas-taskusage-")));
  const claudeHome = join(home, ".claude");
  mkdirSync(join(claudeHome, "projects", encodeCwd(WORKTREE)), { recursive: true });
  writeFileSync(join(claudeHome, "projects", encodeCwd(WORKTREE), "s1.jsonl"), line("m1", "2026-12-01T10:30:00.000Z", { input_tokens: 6, output_tokens: 4 }) + "\n");
  const workers = join(home, "workers");
  mkdirSync(workers, { recursive: true });
  writeFileSync(join(workers, "t1.launch.json"), JSON.stringify({ v: 1, worktree: WORKTREE, deny: [], firstmate_local: null }));
  writeFileSync(join(workers, "t2.launch.json"), "{not json");
  expect(taskTokens({ workers, claudeHome }, "t1", FROM, TO)).toBe(10);
  expect(taskTokens({ workers, claudeHome }, "t2", FROM, TO)).toBeNull();
  expect(taskTokens({ workers, claudeHome }, "nope", FROM, TO)).toBeNull();
});

test("the first of a task's events is its bound whatever order they are told in", () => {
  const events = [ev("t1", "dispatched", T), ev("t1", "dispatched", T + 10), ev("t1", "merged", T + 100), ev("t1", "merged", T + 200), ev("t1", "cleaned_up", T + 300), ev("t1", "cleaned_up", T + 400)];
  expect(dueTokens(events, T + 1e9, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T + 300 }]);
});

test("a task whose hours are one instant is due, over that instant", () => {
  expect(dueTokens([ev("t1", "dispatched", T), ev("t1", "merged", T), ev("t1", "cleaned_up", T)], T, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T }]);
});

test("with no cleaning, the first merge ends the task's hours however many are told", () => {
  const events = [ev("t1", "dispatched", T), ev("t1", "merged", T + 100), ev("t1", "merged", T + 200)];
  expect(dueTokens(events, T + 200 + SETTLE_MS, new Set())).toEqual([{ task: "t1", project: "shop", from: T, to: T + 100 }]);
});
