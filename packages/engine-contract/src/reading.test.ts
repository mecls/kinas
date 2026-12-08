import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CREW_READING_VERSION, parseReading } from "./reading.ts";
import { parseRunnerMetadata } from "./runner-metadata.ts";
import { parseActivity } from "./activity.ts";
import { validCardId, validProject, validRequestId } from "./ids.ts";
import { EVENT_WORDS, TASK_WORDS } from "./words.ts";

// The fixtures are shared with the Mac's Rust parser (app/src-tauri/src/readers/crew/neutral.rs): both sides read the same
// files and both assert the folder equals manifest.json, so a fixture added to one side only fails the other.
const DIR = join(import.meta.dir, "..", "..", "..", "fixtures", "engine");
const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as { file: string; kind: string; ok: boolean }[];
const text = (f: string) => readFileSync(join(DIR, f), "utf8");

describe("the fixtures", () => {
  test("the folder is exactly the manifest (the Rust side asserts the same list)", () => {
    const onDisk = readdirSync(DIR).filter((f) => f.endsWith(".synthetic.json")).sort();
    expect(onDisk).toEqual(manifest.map((m) => m.file).sort());
  });

  test("every fixture parses, or is refused, as the manifest says", () => {
    for (const m of manifest) {
      const out = m.kind === "reading" ? parseReading(text(m.file)) : m.kind === "runner-metadata" ? parseRunnerMetadata(JSON.parse(text(m.file))) : parseActivity(JSON.parse(text(m.file)));
      expect("refused" in (out as object), `${m.file}: ${JSON.stringify(out).slice(0, 120)}`).toBe(!m.ok);
    }
  });
});

describe("the reading", () => {
  test("the full fixture round-trips and carries every task word", () => {
    const r = parseReading(text("reading.full.synthetic.json"));
    if ("refused" in r) throw new Error(r.refused);
    expect(r.v).toBe(CREW_READING_VERSION);
    expect([...new Set(r.tasks.map((t) => t.word))].sort()).toEqual([...TASK_WORDS].sort());
    expect(JSON.parse(JSON.stringify(r))).toEqual(JSON.parse(text("reading.full.synthetic.json")));
  });

  test("the advisory review's note rides on the task: text of at most 600 characters, or null, and nothing else", () => {
    const r = parseReading(text("reading.full.synthetic.json")) as { tasks: { id: string; advisory: string; advisory_note: string | null }[] };
    expect(r.tasks.find((t) => t.id === "t_000000f0")!.advisory_note).toBe("The report says the tests passed but names no test for the new check.");
    expect(r.tasks.find((t) => t.id === "t_00000000")!.advisory_note).toBeNull();
    const raw = JSON.parse(text("reading.full.synthetic.json"));
    for (const bad of ["x".repeat(601), 7, "", true]) {
      raw.tasks[0].advisory_note = bad;
      expect(parseReading(JSON.stringify(raw)), String(bad).slice(0, 12)).toHaveProperty("refused");
    }
    raw.tasks[0].advisory_note = "x".repeat(600);
    expect(parseReading(JSON.stringify(raw))).not.toHaveProperty("refused");
    delete raw.tasks[0].advisory_note;
    expect(parseReading(JSON.stringify(raw)), "the key is required, null when there is no note").toHaveProperty("refused");
  });

  test("each check carries its release or null, and the engine carries its four limits: a check with no version key, or a limit left out or blank, is refused (Slice 10, D1)", () => {
    const full = JSON.parse(text("reading.full.synthetic.json"));
    expect(full.engine.checks.map((c: { version: string | null }) => c.version)).toEqual(["0.23.6", "2.3.0", null]);
    expect(full.engine.limits).toEqual({ local_sessions: 1, corrections: 2, stuck_minutes: 10, longest_task_minutes: 360 });
    const noVersion = structuredClone(full);
    delete noVersion.engine.checks[0].version;
    expect(parseReading(JSON.stringify(noVersion))).toHaveProperty("refused");
    const noLimits = structuredClone(full);
    delete noLimits.engine.limits;
    expect(parseReading(JSON.stringify(noLimits))).toHaveProperty("refused");
    const blank = structuredClone(full);
    blank.engine.limits.stuck_minutes = null;
    expect(parseReading(JSON.stringify(blank))).toHaveProperty("refused");
    const unknown = structuredClone(full);
    unknown.engine.limits.longest_task_minutes = "unknown";
    expect(parseReading(JSON.stringify(unknown))).not.toHaveProperty("refused");
  });

  test("a field the engine cannot give is the word unknown, and parses", () => {
    const r = parseReading(text("reading.unknowns.synthetic.json"));
    if ("refused" in r) throw new Error(r.refused);
    expect(r.engine.version).toBe("unknown");
    expect(r.health.model_busy).toBe("unknown");
  });

  test("a blank field is refused: null where a number or unknown is required (rule 3)", () => {
    const r = parseReading(text("refused.blank-field.synthetic.json"));
    expect(r).toHaveProperty("refused");
    expect((r as { refused: string }).refused).toContain("tests.passed");
  });

  test("an unknown field is refused, at any depth", () => {
    const r = parseReading(text("refused.extra-field.synthetic.json"));
    expect((r as { refused: string }).refused).toContain("branch");
  });

  test("another version is refused with one line", () => {
    const r = parseReading(text("refused.other-version.synthetic.json")) as { refused: string };
    expect(r.refused.split("\n")).toHaveLength(1);
    expect(r.refused).toContain("version");
  });

  test("a word outside the closed list is refused, never passed through", () => {
    expect(parseReading(text("refused.unknown-word.synthetic.json"))).toHaveProperty("refused");
  });

  test("a card id that is not a card id is refused", () => {
    expect(parseReading(text("refused.bad-id.synthetic.json"))).toHaveProperty("refused");
  });

  test("text that is not JSON is refused", () => {
    expect(parseReading("not json")).toHaveProperty("refused");
    expect(parseReading("[]")).toHaveProperty("refused");
  });

  test("the event words are the Factory's closed list", () => {
    expect(EVENT_WORDS).toContain("escalated");
    expect(EVENT_WORDS).toContain("tests-not-run");
  });
});

describe("the runner's report (rule 4 lives in the runner)", () => {
  const ok = () => JSON.parse(text("runner-metadata.ok.synthetic.json"));

  test("a complete report parses", () => {
    expect(parseRunnerMetadata(ok())).not.toHaveProperty("refused");
  });

  test("tests passed with no counts is refused", () => {
    expect(parseRunnerMetadata(JSON.parse(text("runner-metadata.refused.passed-no-counts.synthetic.json")))).toHaveProperty("refused");
  });

  test("tests passed with zero passing is refused", () => {
    const r = parseRunnerMetadata(JSON.parse(text("runner-metadata.refused.passed-zero.synthetic.json"))) as { refused: string };
    expect(r.refused).toContain("passed");
  });

  test("a tested commit that differs from the head still parses: the merge gate, not the report, refuses it", () => {
    expect(parseRunnerMetadata(JSON.parse(text("runner-metadata.ok.head-differs.synthetic.json")))).not.toHaveProperty("refused");
  });

  test("a run with no sandbox says so: kind none and no proof time; it parses, and a proof time with no sandbox does not", () => {
    expect(parseRunnerMetadata(JSON.parse(text("runner-metadata.ok.no-sandbox.synthetic.json")))).not.toHaveProperty("refused");
    const withTime = ok();
    withTime.sandbox = { kind: "none", proven_at: 1_796_589_000_000 };
    expect(parseRunnerMetadata(withTime)).toHaveProperty("refused");
    const bwrapNoTime = ok();
    bwrapNoTime.sandbox = { kind: "bwrap", proven_at: null };
    expect(parseRunnerMetadata(bwrapNoTime)).toHaveProperty("refused");
    const other = ok();
    other.sandbox = { kind: "docker", proven_at: 1 };
    expect(parseRunnerMetadata(other)).toHaveProperty("refused");
  });

  test("a sha that is not 40 hex digits is refused", () => {
    const m = ok();
    m.head_sha = "abc";
    expect(parseRunnerMetadata(m)).toHaveProperty("refused");
  });

  test("an extra field is refused", () => {
    const m = ok();
    m.diff_text = "+secret";
    expect(parseRunnerMetadata(m)).toHaveProperty("refused");
  });

  test("not-run tests with counts present is refused: a count belongs to a run", () => {
    const m = ok();
    m.tests = { state: "not-run", passed: 3, failed: 0, command_id: "bun-test" };
    expect(parseRunnerMetadata(m)).toHaveProperty("refused");
  });
});

describe("ids", () => {
  test("a card id is t_ and eight hex digits", () => {
    expect(validCardId("t_0a1b2c3d")).toBe(true);
    for (const bad of ["t_0A1B2C3D", "t_0a1b2c3", "x_0a1b2c3d", "t_0a1b2c3d ", "t_0a1b2c3d;ls", "", "../t_0a1b2c3d"]) expect(validCardId(bad), bad).toBe(false);
  });
  test("a request id and a project are plain words", () => {
    expect(validRequestId("req-12345678")).toBe(true);
    expect(validRequestId("short")).toBe(false);
    expect(validRequestId("a b c d e f g h")).toBe(false);
    expect(validProject("scratch-repo")).toBe(true);
    for (const bad of ["", "..", "a/b", "-x", "a b", "x".repeat(101)]) expect(validProject(bad), bad).toBe(false);
  });
});

describe("the activity feed", () => {
  test("a line is a time, a kind and short text", () => {
    expect(parseActivity([{ at: 1, kind: "tool", text: "x".repeat(301) }])).toHaveProperty("refused");
    expect(parseActivity([{ at: 1, kind: "shell", text: "x" }])).toHaveProperty("refused");
    expect(parseActivity("nope")).toHaveProperty("refused");
  });
});
