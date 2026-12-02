import { expect, test } from "bun:test";
import { conforms } from "./summary.ts";
import { MAX_WEEKS, weeksPayload, weeksViolation, type WeeksPayload } from "./weeks.ts";

// The factory's weeks as the phone reads them (slice 12.2): numbers the companion counted, never a task, a title or a path.
const fig = (value: number | null, n: number) => ({ value, n });
const week = (start: number): WeeksPayload["weeks"][number] => ({
  start,
  end: start + 7 * 86_400_000,
  merged: 6,
  mergedPrev: 1,
  cycle: { median: fig(28_800_000, 6), p90: fig(432_000_000, 6) },
  waiting: { median: fig(3_600_000, 3), longest: fig(32_400_000, 4), questions: 4 },
  neededYou: fig(0.5, 6),
  wentRed: fig(2 / 7, 7),
  away: fig(null, 2),
  tokensPerTask: fig(410_000, 5),
});
const good = (n = 8): WeeksPayload => ({ v: 1, asOf: 1_795_700_000_000, weeks: Array.from({ length: n }, (_, i) => week(1_795_000_000_000 + i * 604_800_000)) });

test("a payload of up to eight weeks of figures conforms and passes", () => {
  expect(conforms(weeksPayload, good(), "weeks")).toBeNull();
  expect(weeksViolation(good())).toBeNull();
  expect(weeksViolation(good(0))).toBeNull();
  expect(MAX_WEEKS).toBe(8);
});

test("a week from before tokens were counted, with no such figure, still conforms: the row already stored has none", () => {
  const { tokensPerTask: _none, ...old } = week(1_795_000_000_000);
  const payload = { ...good(0), weeks: [old] };
  expect(conforms(weeksPayload, payload, "weeks")).toBeNull();
  expect(weeksViolation(payload as WeeksPayload)).toBeNull();
});

test("more than eight weeks is refused", () => {
  expect(weeksViolation(good(9))).toBe("too many weeks (9)");
});

test("a field the store doesn't hold is refused whole: no project, task, title or path can ride along", () => {
  expect(conforms(weeksPayload, { ...good(1), extra: "x" }, "weeks")).toContain("extra");
  const w = { ...week(1_795_000_000_000), byProject: [{ project: "shop" }] };
  expect(conforms(weeksPayload, { ...good(0), weeks: [w] }, "weeks")).toContain("byProject");
  expect(conforms(weeksPayload, { ...good(0), weeks: [{ ...week(1_795_000_000_000), title: "secret" }] }, "weeks")).toContain("title");
});

test("a number that is not a number, or a missing figure, is refused", () => {
  const w = week(1_795_000_000_000);
  expect(conforms(weeksPayload, { ...good(0), weeks: [{ ...w, merged: "6" }] }, "weeks")).toContain("merged");
  const { away: _away, ...without } = w;
  expect(conforms(weeksPayload, { ...good(0), weeks: [without] }, "weeks")).toContain("away");
});

test("a count or a figure out of range is refused: negative counts, a share outside 0–1, a time that is not a time", () => {
  const bad = (over: Record<string, unknown>) => weeksViolation({ ...good(0), weeks: [{ ...week(1_795_000_000_000), ...over }] as WeeksPayload["weeks"] });
  expect(bad({ merged: -1 })).toBe("a count is not a whole number");
  expect(bad({ merged: 1.5 })).toBe("a count is not a whole number");
  expect(bad({ mergedPrev: -1 })).toBe("a count is not a whole number");
  expect(bad({ neededYou: fig(1.2, 6) })).toBe("a share is outside 0 to 1");
  expect(bad({ wentRed: fig(-0.1, 6) })).toBe("a share is outside 0 to 1");
  expect(bad({ away: fig(2, 6) })).toBe("a share is outside 0 to 1");
  expect(bad({ cycle: { median: fig(-5, 6), p90: fig(1, 6) } })).toBe("a duration is negative");
  expect(bad({ waiting: { median: fig(1, 3), longest: fig(-1, 3), questions: 3 } })).toBe("a duration is negative");
  expect(bad({ waiting: { median: fig(1, 3), longest: fig(1, 3), questions: -2 } })).toBe("a count is not a whole number");
  expect(bad({ cycle: { median: fig(1, -1), p90: fig(1, 6) } })).toBe("a count is not a whole number");
  expect(bad({ tokensPerTask: fig(-1, 5) })).toBe("a token count is negative");
  expect(bad({ tokensPerTask: fig(0, 5) })).toBeNull();
  expect(bad({ tokensPerTask: fig(1, 1.5) })).toBe("a count is not a whole number");
  expect(bad({ start: 5 })).toBe("a week does not start at a time");
  expect(bad({ end: 1_795_000_000_000 })).toBe("a week does not end after it starts");
});
