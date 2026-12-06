import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ADR 0034, 0035, PRD rule 2: the Firstmate-era path stays byte for byte as it was until the cleanup, so switching back stays
// possible. These hashes are the files at the base commit the Hermes engine was cut from. A file changing here is not a failure
// of the file but of the rule: the cleanup record (a new ADR, after the cut-over and a verified backup) updates this list.
const ROOT = join(import.meta.dir, "..");
const lock = JSON.parse(readFileSync(join(ROOT, "fixtures", "engine", "old-crew-path.lock.json"), "utf8")) as Record<string, string>;

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** The locked files whose bytes are not the locked ones (or are gone). `read` returns a file's bytes or null. */
export function changedFiles(locked: Record<string, string>, read: (file: string) => Uint8Array | null): string[] {
  return Object.entries(locked).filter(([file, want]) => {
    const bytes = read(file);
    return bytes === null || sha(bytes) !== want;
  }).map(([file]) => file);
}

const fromDisk = (file: string): Uint8Array | null => {
  try {
    return readFileSync(join(ROOT, file));
  } catch {
    return null;
  }
};

test("the Firstmate-era parsers, mirrors, answer path and migrations are exactly as they were", () => {
  expect(changedFiles(lock, fromDisk), "these changed or went missing: the old path is untouched until the cleanup record").toEqual([]);
});

test("the guard finds a changed file, a deleted one, and passes an identical one (negative control)", () => {
  const files = Object.keys(lock);
  expect(files.length).toBeGreaterThan(40);
  const victim = files[0]!;
  expect(changedFiles(lock, (f) => (f === victim ? Buffer.from("one byte more") : fromDisk(f)))).toEqual([victim]);
  expect(changedFiles(lock, (f) => (f === victim ? null : fromDisk(f)))).toEqual([victim]);
  expect(changedFiles({ [victim]: lock[victim]! }, fromDisk)).toEqual([]);
});

test("the lock lists every migration up to 0011 and the answer path's files", () => {
  for (const must of ["migrations/0005_crew.sql", "migrations/0011_crew_local_moved.sql", "cli/src/companion/answer.ts", "app/src-tauri/src/crew/answer.rs", "app/src-tauri/src/readers/crew/word.rs"]) expect(lock[must], must).toBeDefined();
});
