// The companion's own settings file, `<state>/settings.json` (build spec §22 D7). One setting so far: `"advisory": true` turns on Hermes's advisory review of a ready
// report. Anything else, or no file, leaves it off: the file is read as strictly as a request, and a link is not followed.

import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "./paths.ts";

export function advisoryOn(paths: Pick<Paths, "state">): boolean {
  try {
    const file = join(paths.state, "settings.json");
    if (!lstatSync(file).isFile()) return false;
    const doc: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) && (doc as Record<string, unknown>).advisory === true;
  } catch {
    return false;
  }
}
