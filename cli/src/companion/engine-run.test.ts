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

describe("what the runner's two small files add to a reading (Slice 4)", () => {
  const model = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, lane: "pi-local", at: NOW - 2_000, busy: true, active: 1, queued: 0, ...over });
  const speed = (...seconds: number[]) => JSON.stringify({ v: 1, lane: "pi-local", runs: seconds.map((s, i) => ({ task: `t_de18430${i}`, ended_at: NOW - 1000, seconds: s, first_token_s: 80, tokens_in: 9000, tokens_out: 250, outcome: "review" })) });
  const queued = (paths: { engineReading: string }) => stored(paths).tasks.find((t: { id: string }) => t.id === "t_c3000003");

  test("a fresh model file puts the model's state in the health line, and a stale one leaves it unknown", async () => {
    const w = world();
    try {
      mkdirSync(w.paths.runnerDir, { recursive: true });
      writeFileSync(join(w.paths.runnerDir, "pi-local.model.json"), model());
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).health.model_busy).toBe(true);
      writeFileSync(join(w.paths.runnerDir, "pi-local.model.json"), model({ at: NOW - 3_600_000 }));
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).health.model_busy).toBe("unknown");
    } finally {
      w.done();
    }
  });

  test("a queued local card has a wait from the median of three runs, and none from two", async () => {
    const w = world();
    try {
      mkdirSync(w.paths.runnerDir, { recursive: true });
      writeFileSync(join(w.paths.runnerDir, "pi-local.speed.json"), speed(181, 174, 394));
      await readEngineOnce(w.deps, NOW, null);
      expect(queued(w.paths)).toMatchObject({ word: "queued", queue_position: 1, wait_estimate_s: 181 });
      writeFileSync(join(w.paths.runnerDir, "pi-local.speed.json"), speed(181, 174));
      await readEngineOnce(w.deps, NOW, null);
      expect(queued(w.paths)).toMatchObject({ word: "queued", wait_estimate_s: null });
    } finally {
      w.done();
    }
  });

  test("with neither file the reading is as before: the model unknown and no wait", async () => {
    const w = world();
    try {
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).health.model_busy).toBe("unknown");
      expect(queued(w.paths).wait_estimate_s).toBeNull();
    } finally {
      w.done();
    }
  });
});

describe("a long silence is waiting for the model only while the model is busy (AC-8)", () => {
  const id = "t_c3000003";
  // The recorded local card, made a running one: an open run, and a runner that holds it and last heard from the worker 15 minutes ago
  // (past the idle limit of 10, inside the unknown limit of 25), its own timer beating.
  function running(): Kanban {
    const list = fx("list.synthetic.json").map((c: { id: string }) => (c.id === id ? { ...c, status: "running", started_at: NOW / 1000 - 1800 } : c));
    const show = fx("show.ready.synthetic.json");
    show.task = { ...show.task, status: "running", started_at: NOW / 1000 - 1800 };
    show.runs = [{ id: 7, profile: "pi-local", step_key: null, status: "running", outcome: null, summary: null, error: null, metadata: null, worker_pid: null, started_at: NOW / 1000 - 1800, ended_at: null }];
    const base = kanban();
    return {
      async run(call) {
        if (call.call === "list") return { ok: true, json: list };
        if (call.call === "show" && call.id === id) return { ok: true, json: show };
        return base.run(call);
      },
    };
  }
  const wordOf = async (modelFile: string | null) => {
    const w = world(running());
    try {
      mkdirSync(w.paths.runnerDir, { recursive: true });
      writeFileSync(join(w.paths.runnerDir, "pi-local.status.json"), JSON.stringify({ v: 1, lane: "pi-local", task: id, phase: "waiting-model", last_event_at: NOW - 15 * 60_000, heartbeat_at: NOW - 2_000, activity: "waiting for the model" }));
      if (modelFile !== null) writeFileSync(join(w.paths.runnerDir, "pi-local.model.json"), modelFile);
      await readEngineOnce(w.deps, NOW, null);
      return stored(w.paths).tasks.find((t: { id: string }) => t.id === id).word;
    } finally {
      w.done();
    }
  };
  const model = (busy: unknown) => JSON.stringify({ v: 1, lane: "pi-local", at: NOW - 2_000, busy, active: busy === true ? 1 : 0, queued: 0 });

  test("busy: waiting for the model; idle: stuck; not known: still waiting, the longer rule", async () => {
    expect(await wordOf(model(true))).toBe("waiting-model");
    expect(await wordOf(model(false))).toBe("stuck");
    expect(await wordOf(model("unknown"))).toBe("waiting-model");
    expect(await wordOf(null)).toBe("waiting-model");
  });
});
