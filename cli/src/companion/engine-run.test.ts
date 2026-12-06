import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReading } from "@kinas/engine-contract";
import { HERMES_PIN, healthNow, pinnedVersion, readEngineOnce, readRunnerStatus, type EngineLoopDeps } from "./engine-run.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { companionPaths } from "./paths.ts";

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const fx = (f: string) => JSON.parse(readFileSync(join(FIX, f), "utf8"));
const NOW = 1_796_588_400_000;

function kanban(opts: { fail?: KanbanCall["call"]; version?: string } = {}): Kanban {
  const shows: Record<string, unknown> = { t_a1000001: fx("show.cto.synthetic.json"), t_b2000002: fx("show.review.synthetic.json"), t_c3000003: fx("show.ready.synthetic.json") };
  return {
    async run(call): Promise<KanbanResult> {
      if (opts.fail === call.call) return { ok: false, why: "failed" };
      if (call.call === "list") return { ok: true, json: fx("list.synthetic.json") };
      if (call.call === "show") return { ok: true, json: shows[call.id] };
      if (call.call === "version") return { ok: true, text: `Hermes Agent v${opts.version ?? HERMES_PIN} (2026.9.24) · stable · local a6d60eda2aa6\n` };
      return { ok: false, why: "failed" };
    },
  };
}

function world(k: Kanban = kanban()) {
  const dir = mkdtempSync(join(tmpdir(), "kinas-engine-run-"));
  const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
  const logs: string[] = [];
  const deps: EngineLoopDeps = { paths, version: "0.1.0", clock: () => NOW, log: (l) => logs.push(l), kanban: k };
  return { dir, paths, deps, logs, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const stored = (paths: { engineReading: string }) => JSON.parse(readFileSync(paths.engineReading, "utf8"));

describe("a reading now", () => {
  test("is written whole, parses as kinas-crew.v1, and says the engine is up on the pinned version", async () => {
    const w = world();
    try {
      expect(await readEngineOnce(w.deps, NOW - 3_600_000, null)).toMatchObject({ ok: true });
      const r = parseReading(readFileSync(w.paths.engineReading, "utf8"));
      if ("refused" in r) throw new Error(r.refused);
      expect(r.engine).toMatchObject({ name: "hermes", version: HERMES_PIN, pinned: true, status: "up" });
      expect(r.tasks.length).toBe(3);
      expect(existsSync(`${w.paths.engineReading}.${process.pid}.tmp`)).toBe(false);
    } finally {
      w.done();
    }
  });

  test("a Hermes that is not the pinned release is shown, as degraded and not pinned", async () => {
    const w = world(kanban({ version: "9.9.9" }));
    try {
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).engine).toMatchObject({ version: "9.9.9", pinned: false, status: "degraded" });
    } finally {
      w.done();
    }
  });

  test("when Kanban cannot be read after a good reading, the last one stays, marked degraded, with the reason as a check (ADR 0004)", async () => {
    const w = world();
    try {
      await readEngineOnce(w.deps, NOW, null);
      const before = stored(w.paths);
      const later = { ...w.deps, clock: () => NOW + 15_000, kanban: kanban({ fail: "list" }) };
      expect(await readEngineOnce(later, NOW, null)).toMatchObject({ ok: false });
      const after = stored(w.paths);
      expect(after.tasks).toEqual(before.tasks);
      expect(after.at).toBe(before.at);
      expect(after.engine.status).toBe("degraded");
      expect(after.companion.heartbeat_at).toBe(NOW + 15_000);
      expect(after.engine.checks.some((c: { ok: boolean }) => !c.ok)).toBe(true);
      expect(parseReading(JSON.stringify(after))).not.toHaveProperty("refused");
    } finally {
      w.done();
    }
  });

  test("with no good reading yet and Kanban unreadable, nothing is written", async () => {
    const w = world(kanban({ fail: "list" }));
    try {
      expect(await readEngineOnce(w.deps, NOW, null)).toMatchObject({ ok: false });
      expect(existsSync(w.paths.engineReading)).toBe(false);
      expect(w.logs.join("\n")).not.toContain("Hermes Agent");
    } finally {
      w.done();
    }
  });

  test("the log names no card, title or path", async () => {
    const w = world(kanban({ fail: "list" }));
    try {
      await readEngineOnce(w.deps, NOW, null);
      for (const l of w.logs) expect(l).not.toMatch(/t_[0-9a-f]{8}|\/|licence/);
    } finally {
      w.done();
    }
  });
});

describe("the pieces", () => {
  test("the pinned version is read from Hermes's own line", () => {
    expect(pinnedVersion("Hermes Agent v0.23.6 (2026.9.24) · stable · local a6d60eda2aa6\n")).toBe("0.23.6");
    expect(pinnedVersion("nothing")).toBeNull();
  });

  test("a runner's status is read only when it is a status", () => {
    const w = world();
    try {
      mkdirSync(w.paths.runnerDir, { recursive: true });
      writeFileSync(join(w.paths.runnerDir, "pi-local.status.json"), JSON.stringify({ v: 1, lane: "pi-local", task: "t_0a1b2c3d", phase: "working", last_event_at: 5, heartbeat_at: 6, activity: "x" }));
      writeFileSync(join(w.paths.runnerDir, "pi-cloud.status.json"), "not json");
      expect(readRunnerStatus(w.paths, "pi-local")).toMatchObject({ phase: "working" });
      expect(readRunnerStatus(w.paths, "pi-cloud")).toBeNull();
      expect(readRunnerStatus(w.paths, "cto")).toBeNull();
    } finally {
      w.done();
    }
  });

  test("health counts what this machine reports and says unknown for the rest", () => {
    const h = healthNow(null);
    expect(h.health.ram_used_pct).toBeGreaterThanOrEqual(0);
    expect(h.health.gpu).toBe("unknown");
    expect(h.health.model_busy).toBe("unknown");
    expect(h.health.cpu_pct).toBe("unknown");
    // A sample taken earlier, so there are ticks between the two: the share is a figure from 0 to 100.
    const cpu = healthNow({ idle: h.sample.idle - 100, total: h.sample.total - 200 }).health.cpu_pct;
    expect(typeof cpu === "number" && cpu >= 0 && cpu <= 100).toBe(true);
  });
});
