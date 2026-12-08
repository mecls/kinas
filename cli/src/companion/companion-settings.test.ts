import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisoryOn } from "./companion-settings.ts";

// Build spec §22 D7: the advisory review is OFF unless this file says `"advisory": true`, spelled exactly so. A file that is missing, unreadable, not JSON or not that
// value leaves it off: a turn on Hermes's own model is never switched on by a guess.

const state = () => mkdtempSync(join(tmpdir(), "kinas-settings-"));
const put = (dir: string, text: string) => writeFileSync(join(dir, "settings.json"), text);

describe("the advisory review's setting", () => {
  test("off with no file, and on only for the exact true", () => {
    const dir = state();
    expect(advisoryOn({ state: dir })).toBe(false);
    put(dir, '{"advisory": true}');
    expect(advisoryOn({ state: dir })).toBe(true);
    put(dir, '{"v": 1, "other": "x", "advisory": true}');
    expect(advisoryOn({ state: dir })).toBe(true);
  });

  test.each(['{"advisory": "true"}', '{"advisory": 1}', '{"advisory": false}', '{"advisory": null}', "{}", "[]", "true", "not json", "", '{"advisory": true', '{"Advisory": true}'])(
    "off for %s",
    (text) => {
      const dir = state();
      put(dir, text);
      expect(advisoryOn({ state: dir })).toBe(false);
    },
  );

  test("off when the file is a link, or a folder", () => {
    const dir = state();
    const real = join(dir, "real.json");
    writeFileSync(real, '{"advisory": true}');
    symlinkSync(real, join(dir, "settings.json"));
    expect(advisoryOn({ state: dir })).toBe(false);
    const other = state();
    mkdirSync(join(other, "settings.json"));
    expect(advisoryOn({ state: other })).toBe(false);
  });
});
