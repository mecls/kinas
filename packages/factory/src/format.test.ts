import { expect, test } from "bun:test";
import { cycleDetail, durationWords, figureWords, mergedDetail, shareWords, tokenWords, waitingDetail, weekLabel, weekTitle } from "./format.ts";
import type { Figure } from "./week.ts";

// The words the Factory page and the phone's tab share (DESIGN.md 1.14, slice 12): every figure is a number and its detail, a
// figure with fewer than three behind it is `—` with `n = 2`, and a duration is written in its two largest units.
const MIN = 60_000;
const H = 60 * MIN;
const fig = (value: number | null, n: number): Figure => ({ value, n });

test("durationWords: minutes under an hour, hours and minutes under a day, then days and hours", () => {
  expect(durationWords(0)).toBe("0 min");
  expect(durationWords(29_999)).toBe("0 min");
  expect(durationWords(30_000)).toBe("1 min");
  expect(durationWords(18 * MIN)).toBe("18 min");
  expect(durationWords(59 * MIN + 29_000)).toBe("59 min");
  expect(durationWords(59 * MIN + 31_000)).toBe("1 h");
  expect(durationWords(H)).toBe("1 h");
  expect(durationWords(2 * H + 40 * MIN)).toBe("2 h 40 min");
  expect(durationWords(9 * H + 5 * MIN)).toBe("9 h 5 min");
  expect(durationWords(23 * H + 59 * MIN)).toBe("23 h 59 min");
  expect(durationWords(24 * H)).toBe("1 d");
  expect(durationWords(30 * H)).toBe("1 d 6 h");
  expect(durationWords(5 * 24 * H + 12 * MIN)).toBe("5 d");
});

test("figureWords: the number, or `—` under three tasks", () => {
  expect(figureWords(fig(2 * H, 5), durationWords)).toBe("2 h");
  expect(figureWords(fig(null, 2), durationWords)).toBe("—");
  expect(figureWords(fig(null, 0), durationWords)).toBe("—");
});

test("shareWords: a whole percent, or `—`", () => {
  expect(shareWords(fig(0.2857, 7))).toBe("29 %");
  expect(shareWords(fig(0, 4))).toBe("0 %");
  expect(shareWords(fig(1, 3))).toBe("100 %");
  expect(shareWords(fig(null, 2))).toBe("—");
});

test("the Merged detail names the week before", () => {
  expect(mergedDetail(11)).toBe("11 the week before");
  expect(mergedDetail(0)).toBe("0 the week before");
});

test("the Cycle time detail: the 90th percentile and the definition, or the n", () => {
  expect(cycleDetail({ median: fig(2 * H + 40 * MIN, 14), p90: fig(9 * H + 5 * MIN, 14) })).toBe("90th percentile 9 h 5 min · dispatch → merge");
  expect(cycleDetail({ median: fig(null, 2), p90: fig(null, 2) })).toBe("n = 2");
  expect(cycleDetail({ median: fig(null, 0), p90: fig(null, 0) })).toBe("n = 0");
});

test("the Waiting on you detail: the day, the longest and the questions, or the n", () => {
  expect(waitingDetail({ median: fig(18 * MIN, 9), longest: fig(2 * H + 10 * MIN, 9), questions: 9 })).toBe("09:00–21:00 · longest 2 h 10 min · 9 questions");
  expect(waitingDetail({ median: fig(18 * MIN, 5), longest: fig(H, 5), questions: 1 })).toBe("09:00–21:00 · longest 1 h · 1 question");
  expect(waitingDetail({ median: fig(null, 2), longest: fig(null, 2), questions: 2 })).toBe("n = 2 in the day · 2 questions");
  expect(waitingDetail({ median: fig(null, 0), longest: fig(null, 0), questions: 0 })).toBe("n = 0 in the day · 0 questions");
});

test("weekLabel: the week's Monday to Sunday as the mockup writes it", () => {
  // Mon 16 Nov 2026 00:00 Lisbon to Mon 23 Nov: `16–22 Nov`; a week across a month `26 Oct–1 Nov`; across a year `28 Dec–3 Jan`.
  expect(weekLabel(Date.UTC(2026, 10, 16), Date.UTC(2026, 10, 23))).toBe("16–22 Nov");
  expect(weekLabel(Date.UTC(2026, 9, 26), Date.UTC(2026, 10, 2))).toBe("26 Oct–1 Nov");
  expect(weekLabel(Date.UTC(2026, 11, 28), Date.UTC(2027, 0, 4))).toBe("28 Dec–3 Jan");
});

test("weekTitle: This week for the current one, That week for another", () => {
  expect(weekTitle(true)).toBe("This week");
  expect(weekTitle(false)).toBe("That week");
});

test("tokenWords: the count as the mockup writes it, 820, 2.4k, 410k, 1.2M", () => {
  expect(tokenWords(0)).toBe("0");
  expect(tokenWords(820)).toBe("820");
  expect(tokenWords(999)).toBe("999");
  expect(tokenWords(1_000)).toBe("1k");
  expect(tokenWords(2_449)).toBe("2.4k");
  expect(tokenWords(2_450)).toBe("2.5k");
  expect(tokenWords(9_949)).toBe("9.9k");
  expect(tokenWords(9_950)).toBe("10k");
  expect(tokenWords(10_000)).toBe("10k");
  expect(tokenWords(410_400)).toBe("410k");
  expect(tokenWords(999_499)).toBe("999k");
  expect(tokenWords(999_500)).toBe("1M");
  expect(tokenWords(1_000_000)).toBe("1M");
  expect(tokenWords(1_240_000)).toBe("1.2M");
  expect(tokenWords(9_949_999)).toBe("9.9M");
  expect(tokenWords(9_950_000)).toBe("10M");
  expect(tokenWords(48_300_000)).toBe("48M");
});

test("a figure of tokens is `—` under three tasks and the count in words otherwise", () => {
  expect(figureWords(fig(null, 2), tokenWords)).toBe("—");
  expect(figureWords(fig(410_000, 5), tokenWords)).toBe("410k");
});
