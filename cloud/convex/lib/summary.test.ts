import { expect, test } from "bun:test";
import { CAPS, capsViolation, conforms, summary, type Summary } from "./summary.ts";

const good = (): Summary => ({
  v: 1,
  asOf: 1_700_000_000_000,
  label: "homelab",
  board: [{ task: "fix-login", project: "shop", title: "Fix the login", word: "working", kind: "ship", harness: "claude", elapsedS: 120, pr: null, checks: null }],
  waiting: [{ key: "fix-login@fix-login@1700000000000", task: "fix-login", project: "shop", title: "Fix the login", question: "Which license?", recommendation: null, since: 1_700_000_000_000 }],
  counts: { tasks: 1, working: 1, waiting: 1, blocked: 0, inReview: 0 },
  usage: { planWeekPct: 13, planSessionPct: null },
  host: { cpu: 3, memPct: 40, diskPct: 20 },
  heartbeatAt: 1_700_000_000_000,
  lanes: { free: 2, cap: 4 },
});

test("a summary of the allowed shape conforms", () => {
  expect(conforms(summary, good())).toBeNull();
});

test("an unknown field is refused at every level, so a path or a branch can't ride along", () => {
  const top = { ...good(), cwd: "/home/claude/projects/shop" };
  expect(conforms(summary, top)).toMatch(/field the store doesn't hold: cwd/);
  const task = good();
  (task.board[0] as Record<string, unknown>).branch = "fm/fix-login";
  expect(conforms(summary, task)).toMatch(/board\[0\] has a field the store doesn't hold: branch/);
  const item = good();
  (item.waiting[0] as Record<string, unknown>).transcript = "…";
  expect(conforms(summary, item)).toMatch(/waiting\[0\] has a field the store doesn't hold: transcript/);
  const host = good();
  (host.host as Record<string, unknown>).hostname = "homelab";
  expect(conforms(summary, host)).toMatch(/summary\.host has a field/);
});

test("a wrong type, a missing field and a word the board doesn't use are refused", () => {
  const a = good();
  (a as Record<string, unknown>).asOf = "now";
  expect(conforms(summary, a)).toMatch(/asOf is not a number/);
  const b = good() as Record<string, unknown>;
  delete b.host;
  expect(conforms(summary, b)).toMatch(/host is missing/);
  const c = good();
  (c.board[0] as Record<string, unknown>).word = "sleeping";
  expect(conforms(summary, c)).toMatch(/board\[0\]\.word matches none/);
  expect(conforms(summary, { ...good(), v: 2 })).toMatch(/is not 1/);
});

test("a string over its cap is refused, by the characters it holds", () => {
  expect(capsViolation(good())).toBeNull();
  const q = good();
  q.waiting[0]!.question = "x".repeat(CAPS.question + 1);
  expect(capsViolation(q)).toBe("question is over 2000 characters");
  const exact = good();
  exact.waiting[0]!.question = "é".repeat(CAPS.question);
  expect(capsViolation(exact)).toBeNull();
  const t = good();
  t.board[0]!.title = "t".repeat(CAPS.title + 1);
  expect(capsViolation(t)).toBe("title is over 200 characters");
  const r = good();
  r.waiting[0]!.recommendation = "r".repeat(CAPS.recommendation + 1);
  expect(capsViolation(r)).toBe("recommendation is over 500 characters");
});

// ---- the allow-list (Hermes and Pi, slice 8): the project names the phone may submit a task to ----

test("the summary's allow-list is one optional array of strings, and nothing else", () => {
  const field = ((summary as unknown as { json: { value: Record<string, { fieldType: unknown; optional: boolean }> } }).json.value as Record<string, { fieldType: unknown; optional: boolean }>).allowlist;
  expect(field).toEqual({ fieldType: { type: "array", value: { type: "string" } }, optional: true });
});

test("a summary without an allow-list conforms (an older companion keeps working), and one with names conforms", () => {
  expect(conforms(summary, good())).toBeNull();
  expect(capsViolation(good())).toBeNull();
  const s = { ...good(), allowlist: ["kinas", "shop-api", "a.b_c"] };
  expect(conforms(summary, s)).toBeNull();
  expect(capsViolation(s)).toBeNull();
  expect(conforms(summary, { ...good(), allowlist: [] })).toBeNull();
});

test("an allow-list that is not an array of strings is refused", () => {
  expect(conforms(summary, { ...good(), allowlist: "kinas" })).toMatch(/allowlist is not an array/);
  expect(conforms(summary, { ...good(), allowlist: [1] })).toMatch(/allowlist\[0\] is not a string/);
  expect(conforms(summary, { ...good(), allowlist: null })).toMatch(/allowlist is not an array/);
});

test("an allow-list holds at most 100 names, each 1 to 100 characters of a project's name, so a path or a sentence can't ride along", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
  expect(capsViolation({ ...good(), allowlist: names(100) })).toBeNull();
  expect(capsViolation({ ...good(), allowlist: names(101) })).toBe("allowlist is over 100 names");
  expect(capsViolation({ ...good(), allowlist: ["a".repeat(100)] })).toBeNull();
  expect(capsViolation({ ...good(), allowlist: ["a".repeat(101)] })).toBe("allowlist[0] is not a project's name");
  for (const bad of ["", "has space", "../etc", "/home/me/shop", ".hidden", "-lead", "a/b", "line\nbreak", "tab\t", "é", "name@host"]) {
    expect(capsViolation({ ...good(), allowlist: ["ok", bad] }), JSON.stringify(bad)).toBe("allowlist[1] is not a project's name");
  }
  expect(capsViolation({ ...good(), allowlist: ["_underscore-first", "9digits", "a.b-c_d"] })).toBeNull();
});
