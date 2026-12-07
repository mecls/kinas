import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWLIST_MAX, allowlistFile, eligible, readAllowlist, setAllowlist } from "./allowlist.ts";

// PRD rule 6 and build spec §11.5 test 16: what may leave the lab is a list, and the file the runner reads is `<runner folder>/allowlist.json`, `{"v":1,"projects":[…]}`.
// The companion is its only writer. A file it cannot read is never overwritten: that is the captain's data, and a damaged one is said, not replaced.

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "kinas-allowlist-"));
  const paths = { runnerDir: join(dir, "runner") };
  return { dir, paths, put: (text: string) => (mkdirSync(paths.runnerDir, { recursive: true }), writeFileSync(allowlistFile(paths), text)), done: () => rmSync(dir, { recursive: true, force: true }) };
}
const doc = (projects: unknown, over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, projects, ...over });

describe("reading the file the runner reads", () => {
  test("is where the runner looks, and a good file is its names in order", () => {
    const r = rig();
    try {
      expect(allowlistFile(r.paths).endsWith("/runner/allowlist.json")).toBe(true);
      r.put(doc(["kinas", "scratch-repo"]));
      expect(readAllowlist(r.paths)).toEqual({ state: "ok", projects: ["kinas", "scratch-repo"] });
      r.put(doc([]));
      expect(readAllowlist(r.paths)).toEqual({ state: "ok", projects: [] });
    } finally {
      r.done();
    }
  });

  test("no file is missing; a file that is not exactly the runner's shape is damaged, whatever else it holds (the runner refuses all of it)", () => {
    const r = rig();
    try {
      expect(readAllowlist(r.paths)).toEqual({ state: "missing" });
      const bad: [string, string][] = [
        ["not json", "{nope"], ["an array", "[]"], ["another version", doc(["a"], { v: 2 })], ["an extra field", doc(["a"], { extra: 1 })], ["no projects", '{"v":1}'],
        ["projects not a list", doc("a")], ["a name that is not a name", doc(["a", "b c"])], ["a path", doc(["../x"])], ["a number", doc([1])], ["a duplicate", doc(["a", "a"])],
        [`more than ${ALLOWLIST_MAX}`, doc(Array.from({ length: ALLOWLIST_MAX + 1 }, (_, i) => `p${i}`))],
      ];
      for (const [name, text] of bad) {
        r.put(text);
        const got = readAllowlist(r.paths);
        expect(got.state, name).toBe("damaged");
        expect(got.state === "damaged" && got.why.length).toBeGreaterThan(0);
      }
      r.put(doc(Array.from({ length: ALLOWLIST_MAX }, (_, i) => `p${i}`)));
      expect(readAllowlist(r.paths).state).toBe("ok");
    } finally {
      r.done();
    }
  });

  test("a file that is far too large, or a link, is not read", () => {
    const r = rig();
    try {
      // A file past the limit is damaged even when it would parse as a good list.
      r.put(`${doc(["a"])}${" ".repeat(40_000)}`);
      expect(readAllowlist(r.paths)).toMatchObject({ state: "damaged", why: expect.stringMatching(/too large/) });
      // A link is not followed, whatever it points at.
      rmSync(allowlistFile(r.paths));
      writeFileSync(join(r.dir, "elsewhere.json"), doc(["a"]));
      symlinkSync(join(r.dir, "elsewhere.json"), allowlistFile(r.paths));
      expect(readAllowlist(r.paths)).toMatchObject({ state: "damaged", why: expect.stringMatching(/plain file/) });
      expect(setAllowlist(r.paths, "b", true)).toMatchObject({ refused: "allowlist-damaged" });
      expect(readFileSync(join(r.dir, "elsewhere.json"), "utf8")).toBe(doc(["a"]));
    } finally {
      r.done();
    }
  });
});

describe("changing it (set-allowlist)", () => {
  test("adding a project writes it whole, owner-only, in order, and says changed; adding it again says unchanged and writes nothing new", () => {
    const r = rig();
    try {
      expect(setAllowlist(r.paths, "scratch-repo", true)).toEqual({ outcome: "changed", projects: ["scratch-repo"] });
      expect(statSync(r.paths.runnerDir).mode & 0o777).toBe(0o700);
      expect(setAllowlist(r.paths, "kinas", true)).toEqual({ outcome: "changed", projects: ["kinas", "scratch-repo"] });
      expect(JSON.parse(readFileSync(allowlistFile(r.paths), "utf8"))).toEqual({ v: 1, projects: ["kinas", "scratch-repo"] });
      expect(statSync(allowlistFile(r.paths)).mode & 0o777).toBe(0o600);
      expect(setAllowlist(r.paths, "kinas", true)).toEqual({ outcome: "unchanged", projects: ["kinas", "scratch-repo"] });
      expect(readdirSync(r.paths.runnerDir)).toEqual(["allowlist.json"]);
    } finally {
      r.done();
    }
  });

  test("removing a project takes it out, and removing one that is not there is unchanged", () => {
    const r = rig();
    try {
      r.put(doc(["kinas", "scratch-repo"]));
      expect(setAllowlist(r.paths, "kinas", false)).toEqual({ outcome: "changed", projects: ["scratch-repo"] });
      expect(setAllowlist(r.paths, "kinas", false)).toEqual({ outcome: "unchanged", projects: ["scratch-repo"] });
      expect(setAllowlist(r.paths, "scratch-repo", false)).toEqual({ outcome: "changed", projects: [] });
      expect(JSON.parse(readFileSync(allowlistFile(r.paths), "utf8"))).toEqual({ v: 1, projects: [] });
    } finally {
      r.done();
    }
  });

  test("removing from a list with no file is unchanged and makes no file", () => {
    const r = rig();
    try {
      expect(setAllowlist(r.paths, "kinas", false)).toEqual({ outcome: "unchanged", projects: [] });
      expect(existsSync(allowlistFile(r.paths))).toBe(false);
    } finally {
      r.done();
    }
  });

  test("a damaged file is never overwritten: a change is refused and says why, and the file is as it was", () => {
    const r = rig();
    try {
      r.put("{not json: the captain's own edit");
      for (const on of [true, false]) {
        expect(setAllowlist(r.paths, "kinas", on)).toMatchObject({ refused: "allowlist-damaged" });
      }
      expect(readFileSync(allowlistFile(r.paths), "utf8")).toBe("{not json: the captain's own edit");
    } finally {
      r.done();
    }
  });

  test("a name that is not a project name is refused before anything is written, and the list holds at most the limit", () => {
    const r = rig();
    try {
      for (const bad of ["", "..", "a/b", "-x", "a b", "x".repeat(101)]) expect(setAllowlist(r.paths, bad, true), bad).toMatchObject({ refused: "bad-project" });
      expect(existsSync(r.paths.runnerDir)).toBe(false);
      r.put(doc(Array.from({ length: ALLOWLIST_MAX }, (_, i) => `p${i}`)));
      expect(setAllowlist(r.paths, "one-more", true)).toMatchObject({ refused: "allowlist-full" });
      expect(setAllowlist(r.paths, "p0", true)).toMatchObject({ outcome: "unchanged" });
      expect(setAllowlist(r.paths, "p0", false)).toMatchObject({ outcome: "changed" });
    } finally {
      r.done();
    }
  });

  test("a folder the companion cannot write is a refusal that says so, not a throw", () => {
    const r = rig();
    try {
      r.put(doc(["a"]));
      chmodSync(r.paths.runnerDir, 0o500);
      const out = setAllowlist(r.paths, "b", true);
      chmodSync(r.paths.runnerDir, 0o700);
      if (process.getuid?.() === 0) return;
      expect(out).toMatchObject({ refused: "allowlist-unwritable" });
      expect(JSON.parse(readFileSync(allowlistFile(r.paths), "utf8"))).toEqual({ v: 1, projects: ["a"] });
      expect(readdirSync(r.paths.runnerDir)).toEqual(["allowlist.json"]);
    } finally {
      r.done();
    }
  });
});

describe("whether a project may be submitted", () => {
  test("only a name on the list is eligible, exactly, by the whole name and with its case", () => {
    const list = ["kinas", "scratch-repo"];
    expect(eligible("kinas", list)).toBe(true);
    for (const p of ["Kinas", "kina", "kinas2", "scratch", "kinas ", "", "unknown"]) expect(eligible(p, list), p).toBe(false);
    expect(eligible("kinas", [])).toBe(false);
  });
});
