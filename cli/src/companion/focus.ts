// The Mac's focus spans on the companion (build spec §7 Focus spans, slice 11.2; PRD rule 19): the Mac reports when its window
// had focus (`focus-report`), and they are kept here, beside the factory's events, so "While you were away" is counted where
// both are. A span grows while the window keeps focus, so one reported again with a later end replaces the earlier; spans that
// ended more than a year before the newest are let go (they could not change a week the page shows). Written whole by a rename.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FOCUS_FILE = "focus-spans.json";
export const KEEP_MS = 366 * 86_400_000;

export type Span = [number, number];

const isSpan = (v: unknown): v is Span => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && Number.isSafeInteger(v[1]) && (v[0] as number) <= (v[1] as number);

/** The kept spans, oldest first; what is not a span is skipped and a file that is not JSON is none. */
export function loadSpans(state: string): Span[] {
  try {
    const j = JSON.parse(readFileSync(join(state, FOCUS_FILE), "utf8")) as unknown;
    return Array.isArray(j) ? j.filter(isSpan).map(([a, b]) => [a, b] as Span) : [];
  } catch {
    return [];
  }
}

/** The kept spans with the reported ones: the same start keeps the later end; oldest first; a year past the newest is let go. */
export function mergeSpans(kept: Span[], reported: Span[]): Span[] {
  const byStart = new Map<number, number>();
  for (const [a, b] of [...kept, ...reported]) byStart.set(a, Math.max(byStart.get(a) ?? b, b));
  const all = [...byStart.entries()].sort((x, y) => x[0] - y[0]).map(([a, b]) => [a, b] as Span);
  const newest = all.reduce((m, [, b]) => Math.max(m, b), 0);
  return all.filter(([, b]) => b >= newest - KEEP_MS);
}

/** Keep the reported spans with those already here; returns how many are held now. */
export function recordSpans(state: string, reported: Span[]): number {
  const next = mergeSpans(loadSpans(state), reported);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const tmp = join(state, `${FOCUS_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  renameSync(tmp, join(state, FOCUS_FILE));
  return next.length;
}
