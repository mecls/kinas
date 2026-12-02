// The Factory's words, for the Mac's page and the phone's tab alike (DESIGN.md 1.14, slice 12): a figure is a number and its
// one detail line; a figure with fewer than three tasks behind it is `—` and says `n = 2`.

import { ZONE, type Figure, type Week } from "./week.ts";

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const NONE = "—";

/** A span of time in its two largest units: `18 min`, `2 h 40 min`, `1 d 6 h`; whole minutes, rounded. */
export function durationWords(ms: number): string {
  const total = Math.round(ms / MIN);
  if (total < 60) return `${total} min`;
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours < 24) return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
}

/** A figure's number in `say`'s words, or `—` when too few tasks stand behind it. */
export const figureWords = (f: Figure, say: (v: number) => string): string => (f.value === null ? NONE : say(f.value));

/** A share as a whole percent: `29 %`. */
export const shareWords = (f: Figure): string => figureWords(f, (v) => `${Math.round(v * 100)} %`);

/** `n` in thousands or millions: one decimal under ten (`2.4k`, `1.2M`), whole above (`410k`), counted in tenths so a half rounds up. */
function scaled(n: number, unit: number, suffix: string): string {
  const tenths = Math.round(n / (unit / 10));
  if (tenths >= 100) return `${Math.round(n / unit)}${suffix}`;
  return `${tenths % 10 === 0 ? tenths / 10 : (tenths / 10).toFixed(1)}${suffix}`;
}

/** A count of tokens as the mockup writes it: `820`, `2.4k`, `410k`, `1.2M`. */
export const tokenWords = (n: number): string => (n < 1_000 ? String(Math.round(n)) : n < 999_500 ? scaled(n, 1_000, "k") : scaled(n, 1_000_000, "M"));

export const mergedDetail = (before: number): string => `${before} the week before`;

export function cycleDetail(c: Week["cycle"]): string {
  return c.p90.value === null ? `n = ${c.p90.n}` : `90th percentile ${durationWords(c.p90.value)} · dispatch → merge`;
}

export function waitingDetail(w: Week["waiting"]): string {
  const questions = `${w.questions} ${w.questions === 1 ? "question" : "questions"}`;
  if (w.median.value === null || w.longest.value === null) return `n = ${w.median.n} in the day · ${questions}`;
  return `09:00–21:00 · longest ${durationWords(w.longest.value)} · ${questions}`;
}

const day = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, day: "numeric" });
const month = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, month: "short" });

/** A week, Monday to Sunday, as the mockup writes it: `16–22 Nov`, `26 Oct–1 Nov`, `28 Dec–3 Jan`. */
export function weekLabel(start: number, end: number): string {
  const last = end - 1;
  const [d1, d2] = [day.format(start), day.format(last)];
  const [m1, m2] = [month.format(start), month.format(last)];
  return m1 === m2 ? `${d1}–${d2} ${m1}` : `${d1} ${m1}–${d2} ${m2}`;
}

export const weekTitle = (current: boolean): string => (current ? "This week" : "That week");
