import { expect, test } from "bun:test";
import {
  PENDING_MAX,
  RECENT_MAX,
  SUBMISSION_TTL_MS,
  TAKE_MAX,
  TASK_REFUSAL_WORDS,
  judgeTask,
  recentOf,
  requestIdOk,
  settleViolation,
  takeOf,
  taskWordsOk,
  type SubmissionRow,
} from "./submissions.ts";

const NOW = 50_000_000;
const base = { project: "shop", words: "Fix the login page", requestId: "phone-0123456789abcdef", allowlist: ["shop", "harbor"] as readonly string[] | null, pending: 0, existing: null };
const row = (over: Partial<SubmissionRow> = {}): SubmissionRow => ({ requestId: "r-1", project: "shop", words: "Fix it", status: "pending", submittedAt: NOW - 1_000, ...over });

test("the limits are the contract's", () => {
  expect([PENDING_MAX, TAKE_MAX, RECENT_MAX]).toEqual([20, 20, 20]);
  expect(SUBMISSION_TTL_MS).toBe(24 * 60 * 60 * 1000);
});

test("a task for a project on the list, with fair words and a fair id, is let through", () => {
  expect(judgeTask(base)).toEqual({ ok: true });
});

test("a project off the list, or with no list known, is refused as not on the allow-list, and nothing is stored", () => {
  expect(judgeTask({ ...base, project: "other" })).toEqual({ refused: "not-on-allowlist", why: TASK_REFUSAL_WORDS["not-on-allowlist"] });
  expect(judgeTask({ ...base, allowlist: null })).toMatchObject({ refused: "not-on-allowlist" });
  expect(judgeTask({ ...base, allowlist: [] })).toMatchObject({ refused: "not-on-allowlist" });
  // A name is the whole name: a prefix, another case, or a path to it is not on the list.
  for (const p of ["sho", "Shop", "shop/", "../shop", "shop "]) expect(judgeTask({ ...base, project: p }), p).toMatchObject({ refused: expect.stringMatching(/bad-project|not-on-allowlist/) });
});

test("a project is 1 to 100 characters of the project-name pattern", () => {
  const long = "a".repeat(100);
  expect(judgeTask({ ...base, project: long, allowlist: [long] })).toEqual({ ok: true });
  expect(judgeTask({ ...base, project: long + "a", allowlist: [long + "a"] })).toMatchObject({ refused: "bad-project" });
  for (const p of ["", ".hidden", "-lead", "a b", "a/b", "é", "a\nb"]) expect(judgeTask({ ...base, project: p, allowlist: [p] }), JSON.stringify(p)).toMatchObject({ refused: "bad-project" });
  expect(judgeTask({ ...base, project: "_a.b-c9", allowlist: ["_a.b-c9"] })).toEqual({ ok: true });
});

test("the words are 1 to 8192 bytes, counted in UTF-8, with no control character but a new line, a tab and a carriage return", () => {
  expect(taskWordsOk("a")).toBe(true);
  expect(taskWordsOk("")).toBe(false);
  expect(taskWordsOk("a".repeat(8192))).toBe(true);
  expect(taskWordsOk("a".repeat(8193))).toBe(false);
  expect(taskWordsOk("é".repeat(4096))).toBe(true);
  expect(taskWordsOk("é".repeat(4097))).toBe(false);
  expect(taskWordsOk("😀".repeat(2048))).toBe(true);
  expect(taskWordsOk("😀".repeat(2049))).toBe(false);
  expect(taskWordsOk("one\n\ttwo\r\nthree")).toBe(true);
  for (const c of ["\u0000", "\u0007", "\u001b", "\u007f", "\u0085", "\u009f"]) expect(taskWordsOk(`a${c}b`), JSON.stringify(c)).toBe(false);
  expect(judgeTask({ ...base, words: "" })).toEqual({ refused: "bad-words", why: TASK_REFUSAL_WORDS["bad-words"] });
  expect(judgeTask({ ...base, words: "a\u0000b" })).toMatchObject({ refused: "bad-words" });
});

test("a request id is a letter or digit then up to 95 of letters, digits and . _ : -", () => {
  expect(requestIdOk("mac-1700000000000-3-0f2a")).toBe(true);
  expect(requestIdOk("a".repeat(96))).toBe(true);
  expect(requestIdOk("a".repeat(97))).toBe(false);
  for (const id of ["", "-a", ".a", "a b", "a/b", "a\n", "é"]) expect(requestIdOk(id), JSON.stringify(id)).toBe(false);
  expect(judgeTask({ ...base, requestId: "bad id" })).toEqual({ refused: "bad-request-id", why: TASK_REFUSAL_WORDS["bad-request-id"] });
});

test("the same request id again is the same submission, whatever the words say now, and whatever the list or the count says now", () => {
  const was = { requestId: base.requestId, project: "shop", status: "created" as const, task: "t_0a1b2c3d", reason: null, why: null, mine: true };
  expect(judgeTask({ ...base, existing: was })).toEqual({ replay: was });
  expect(judgeTask({ ...base, existing: was, words: "other words", project: "elsewhere", allowlist: null, pending: PENDING_MAX })).toEqual({ replay: was });
});

test("another phone's request id is refused and reveals nothing of the row", () => {
  const theirs = { requestId: base.requestId, project: "shop", status: "created" as const, task: "t_0a1b2c3d", reason: null, why: null, mine: false };
  expect(judgeTask({ ...base, existing: theirs })).toEqual({ refused: "bad-request-id", why: TASK_REFUSAL_WORDS["bad-request-id"] });
});

test("a phone with 20 submissions waiting is refused a 21st, and 19 waiting is not", () => {
  expect(judgeTask({ ...base, pending: PENDING_MAX - 1 })).toEqual({ ok: true });
  expect(judgeTask({ ...base, pending: PENDING_MAX })).toEqual({ refused: "too-many-pending", why: TASK_REFUSAL_WORDS["too-many-pending"] });
});

test("every refusal has words for the phone to show, and none names a table, a key or a path", () => {
  for (const [k, w] of Object.entries(TASK_REFUSAL_WORDS)) {
    expect(w.length, k).toBeGreaterThan(0);
    expect(w, k).not.toMatch(/[/\\]|convex|token|secret/i);
  }
});

test("the companion takes the oldest waiting first, at most 20, each with the words and nothing the phone holds", () => {
  const rows = Array.from({ length: 25 }, (_, i) => row({ requestId: `r-${i}`, submittedAt: NOW - 100_000 + i }));
  const taken = takeOf([...rows].reverse(), NOW);
  expect(taken).toHaveLength(TAKE_MAX);
  expect(taken.map((t) => t.requestId)).toEqual(rows.slice(0, 20).map((r) => r.requestId));
  expect(Object.keys(taken[0]!).sort()).toEqual(["project", "requestId", "submittedAt", "words"]);
});

test("a settled row is never taken, and nor is a waiting one past its day", () => {
  expect(takeOf([row({ status: "created", words: "" }), row({ status: "refused", words: "" })], NOW)).toEqual([]);
  const stale = row({ requestId: "old", submittedAt: NOW - SUBMISSION_TTL_MS - 1 });
  const edge = row({ requestId: "edge", submittedAt: NOW - SUBMISSION_TTL_MS });
  expect(takeOf([stale, edge], NOW).map((t) => t.requestId)).toEqual(["edge"]);
});

test("the phone's recent list is its last 20, newest first, and never a word of what was typed", () => {
  const rows = Array.from({ length: 25 }, (_, i) => row({ requestId: `r-${i}`, submittedAt: NOW - 100_000 + i, words: "SECRET WORDS" }));
  const shown = recentOf(rows);
  expect(shown).toHaveLength(RECENT_MAX);
  expect(shown[0]!.requestId).toBe("r-24");
  expect(shown[19]!.requestId).toBe("r-5");
  expect(JSON.stringify(shown)).not.toContain("SECRET");
  expect(Object.keys(shown[0]!).sort()).toEqual(["project", "reason", "requestId", "status", "submittedAt", "task", "why"]);
  expect(recentOf([row({ status: "created", task: "t_0a1b2c3d", reason: undefined, why: undefined })])[0]).toMatchObject({ status: "created", task: "t_0a1b2c3d", reason: null, why: null });
});

test("a settlement's card id is `t_` and eight hex, its reason kebab case of 1 to 40, its why at most 240 characters", () => {
  const ok = { outcome: "created" as const, at: NOW, task: "t_0a1b2c3d", reason: "queue-full", why: "x".repeat(240) };
  expect(settleViolation(ok)).toBeNull();
  expect(settleViolation({ outcome: "already", at: NOW })).toBeNull();
  for (const task of ["t_0A1B2C3D", "t_0a1b2c3", "t_0a1b2c3de", "x_0a1b2c3d", "t_0a1b2c3g", "", "../t_0a1b2c3d"]) expect(settleViolation({ ...ok, task }), task).toMatch(/card id/);
  expect(settleViolation({ ...ok, reason: "a".repeat(40) })).toBeNull();
  for (const reason of ["", "a".repeat(41), "Not-Kebab", "has space", "-lead", "trail-", "double--dash", "under_score", "not on the list"]) expect(settleViolation({ ...ok, reason }), reason).toMatch(/reason/);
  expect(settleViolation({ ...ok, why: "x".repeat(241) })).toMatch(/why/);
  expect(settleViolation({ ...ok, why: "é".repeat(240) })).toBeNull();
  expect(settleViolation({ ...ok, at: Number.NaN })).toMatch(/time/);
});
