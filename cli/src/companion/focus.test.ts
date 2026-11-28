import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOCUS_FILE, KEEP_MS, loadSpans, mergeSpans, recordSpans } from "./focus.ts";

// Slice 11.2: the Mac reports when its window had focus; the companion keeps them (build spec §7 Focus spans) so "While you
// were away" can be counted where the factory's events are. A span grows while the window keeps focus, so a span reported
// again with a later end replaces the earlier one; nothing else is rewritten, and spans older than a year are let go.
const T0 = 1_795_600_000_000;
const MIN = 60_000;
const state = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kinas-focus-")));
  mkdirSync(join(dir, "state"));
  return join(dir, "state");
};

test("mergeSpans: a span reported again with a later end replaces the earlier one, an earlier end changes nothing", () => {
  expect(mergeSpans([[T0, T0 + MIN]], [[T0, T0 + 5 * MIN]])).toEqual([[T0, T0 + 5 * MIN]]);
  expect(mergeSpans([[T0, T0 + 5 * MIN]], [[T0, T0 + MIN]])).toEqual([[T0, T0 + 5 * MIN]]);
});

test("mergeSpans: new spans are added and the list stays oldest first", () => {
  expect(mergeSpans([[T0 + 10 * MIN, T0 + 12 * MIN]], [[T0, T0 + MIN], [T0 + 20 * MIN, T0 + 21 * MIN]])).toEqual([[T0, T0 + MIN], [T0 + 10 * MIN, T0 + 12 * MIN], [T0 + 20 * MIN, T0 + 21 * MIN]]);
});

test("mergeSpans: a span that ended more than a year before the newest one is let go", () => {
  const old: [number, number] = [T0 - KEEP_MS - 2 * MIN, T0 - KEEP_MS - MIN];
  expect(mergeSpans([old], [[T0, T0 + MIN]])).toEqual([[T0, T0 + MIN]]);
  expect(mergeSpans([[T0 - KEEP_MS + MIN, T0 - KEEP_MS + 2 * MIN]], [[T0, T0 + MIN]])).toHaveLength(2);
});

test("recordSpans writes the file whole by a rename, and loadSpans reads it back", () => {
  const dir = state();
  expect(loadSpans(dir)).toEqual([]);
  recordSpans(dir, [[T0, T0 + MIN]]);
  recordSpans(dir, [[T0, T0 + 3 * MIN], [T0 + 10 * MIN, T0 + 11 * MIN]]);
  expect(loadSpans(dir)).toEqual([[T0, T0 + 3 * MIN], [T0 + 10 * MIN, T0 + 11 * MIN]]);
  expect(readFileSync(join(dir, FOCUS_FILE), "utf8").endsWith("\n")).toBe(true);
});

test("loadSpans skips what is not a span and survives a file that is not JSON", () => {
  const dir = state();
  writeFileSync(join(dir, FOCUS_FILE), JSON.stringify([[T0, T0 + MIN], [5], "x", [T0 + 5, T0], [1.5, 2.5], null]));
  expect(loadSpans(dir)).toEqual([[T0, T0 + MIN]]);
  writeFileSync(join(dir, FOCUS_FILE), "not json");
  expect(loadSpans(dir)).toEqual([]);
});
