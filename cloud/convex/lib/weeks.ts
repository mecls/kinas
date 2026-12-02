// The factory's weeks as the phone reads them (build spec §11.2, slice 12.2): the companion counts them from its events and
// the Mac's focus spans (packages/factory) and sends only the figures — never a task, a title, a project or a path — so the
// store holds numbers and nothing that names the work. This file is the one list of their fields, as Convex validators.

import { v, type Infer, type Validator } from "convex/values";

export const MAX_WEEKS = 8;
/** 1 Jan 2020 in milliseconds: no week starts before it. */
const EARLIEST = 1_577_836_800_000;

const nullable = <T extends Validator<any, any, any>>(x: T) => v.union(x, v.null());
const figure = v.object({ value: nullable(v.number()), n: v.number() });

export const weekRow = v.object({
  start: v.number(),
  end: v.number(),
  merged: v.number(),
  mergedPrev: v.number(),
  cycle: v.object({ median: figure, p90: figure }),
  waiting: v.object({ median: figure, longest: figure, questions: v.number() }),
  neededYou: figure,
  wentRed: figure,
  away: figure,
  // Added with the tokens (2026-12-02): optional, because the row the store already holds was written without it.
  tokensPerTask: v.optional(figure),
});

export const weeksPayload = v.object({ v: v.literal(1), asOf: v.number(), weeks: v.array(weekRow) });

export type WeeksPayload = Infer<typeof weeksPayload>;

const whole = (x: number) => Number.isSafeInteger(x) && x >= 0;

/** Why a payload that has the right shape must still be refused, or null. */
export function weeksViolation(p: WeeksPayload): string | null {
  if (p.weeks.length > MAX_WEEKS) return `too many weeks (${p.weeks.length})`;
  const count = (...xs: number[]) => (xs.every(whole) ? null : "a count is not a whole number");
  const figures = (fs: { value: number | null; n: number }[], kind: "share" | "duration" | "tokens") => {
    for (const f of fs) {
      const bad = count(f.n);
      if (bad) return bad;
      if (f.value === null) continue;
      if (kind === "share" && !(f.value >= 0 && f.value <= 1)) return "a share is outside 0 to 1";
      if (kind === "duration" && !(f.value >= 0)) return "a duration is negative";
      if (kind === "tokens" && !(f.value >= 0)) return "a token count is negative";
    }
    return null;
  };
  for (const w of p.weeks) {
    if (!Number.isSafeInteger(w.start) || w.start < EARLIEST) return "a week does not start at a time";
    if (!Number.isSafeInteger(w.end) || w.end <= w.start) return "a week does not end after it starts";
    const why =
      count(w.merged, w.mergedPrev, w.waiting.questions) ??
      figures([w.cycle.median, w.cycle.p90, w.waiting.median, w.waiting.longest], "duration") ??
      figures([w.neededYou, w.wentRed, w.away], "share") ??
      figures(w.tokensPerTask ? [w.tokensPerTask] : [], "tokens");
    if (why) return why;
  }
  return null;
}
