import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReading } from "@kinas/engine-contract";
import { HERMES_PIN, freshEngineState, healthNow, pinnedVersion, readEngineOnce, readRunnerStatus, type EngineLoopDeps } from "./engine-run.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { CloudError, freshTend } from "./cloud.ts";
import { engineFileCloud } from "./engine-cloud.ts";
import { fakeProc } from "./fake-proc.ts";
import { companionPaths } from "./paths.ts";
import { NOW as S_NOW, UID, record, tree, idleTree } from "./runner-link.test-support.ts";
import { LOGIN_EVERY_MS, registryFile } from "./engine-lab.ts";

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

describe("the sandbox check in the reading (build spec test 21, slice 5)", () => {
  const id = "t_c3000003";
  const RUN_S = S_NOW / 1000 - 600; // the run began ten minutes ago, in the seconds Kanban keeps
  function running(other = false): Kanban {
    const list = fx("list.synthetic.json").map((c: { id: string }) => (c.id === id ? { ...c, status: "running", started_at: RUN_S } : other && c.id === "t_b2000002" ? { ...c, status: "running", started_at: RUN_S - 7200 } : c));
    const show = fx("show.ready.synthetic.json");
    show.task = { ...show.task, status: "running", started_at: RUN_S };
    show.runs = [{ id: 7, profile: "pi-local", step_key: null, status: "running", outcome: null, summary: null, error: null, metadata: null, worker_pid: null, started_at: RUN_S, ended_at: null }];
    const second = fx("show.review.synthetic.json");
    second.task = { ...second.task, status: "running", started_at: RUN_S - 7200 };
    second.runs = [{ id: 6, profile: "pi-local", step_key: null, status: "running", outcome: null, summary: null, error: null, metadata: null, worker_pid: null, started_at: RUN_S - 7200, ended_at: null }];
    const base = kanban();
    return {
      async run(call) {
        if (call.call === "list") return { ok: true, json: list };
        if (call.call === "show" && call.id === id) return { ok: true, json: show };
        if (call.call === "show" && other && call.id === "t_b2000002") return { ok: true, json: second };
        return base.run(call);
      },
    };
  }
  async function sandboxCheck(opts: { record?: (home: string) => unknown; procs?: ReturnType<typeof tree>; holding?: boolean; second?: boolean }) {
    const w = world(opts.holding ? running(opts.second) : kanban());
    try {
      const deps = { ...w.deps, clock: () => S_NOW, uid: UID, home: join(w.dir, "home") };
      mkdirSync(w.paths.runnerDir, { recursive: true });
      if (opts.record !== undefined) writeFileSync(join(w.paths.runnerDir, "pi-local.sandbox.json"), JSON.stringify(opts.record(join(w.dir, "home"))));
      if (opts.holding) writeFileSync(join(w.paths.runnerDir, "pi-local.status.json"), JSON.stringify({ v: 1, lane: "pi-local", task: id, phase: "working", last_event_at: S_NOW - 5_000, heartbeat_at: S_NOW - 2_000, activity: "x" }));
      fakeProc(w.paths.proc, opts.procs ?? [], UID);
      expect(await readEngineOnce(deps, S_NOW - 3_600_000, null)).toMatchObject({ ok: true });
      const r = parseReading(readFileSync(w.paths.engineReading, "utf8"));
      if ("refused" in r) throw new Error(r.refused);
      return { checks: r.engine.checks, status: r.engine.status };
    } finally {
      w.done();
    }
  }
  const sandbox = (checks: { id: string; why: string | null }[]) => checks.find((c) => c.id === "sandbox");
  const whyOf = (checks: { id: string; why: string | null }[]) => sandbox(checks)?.why ?? "";

  test("with no record the reading says so, as a failed check beside the release check, and the engine stays up", async () => {
    const { checks, status } = await sandboxCheck({});
    expect(sandbox(checks)).toMatchObject({ id: "sandbox", ok: false });
    expect(whyOf(checks)).toMatch(/no sandbox record/);
    expect(checks.find((c) => c.id === "hermes")).toMatchObject({ ok: true });
    expect(status).toBe("up");
  });

  test("a proven record and a runner holding nothing is a passing check with no reason", async () => {
    const { checks } = await sandboxCheck({ record: () => record(), procs: idleTree() });
    expect(sandbox(checks)).toMatchObject({ id: "sandbox", ok: true, why: null });
  });

  // Kanban keeps seconds and the record keeps milliseconds: a proof made a second before the run began is good, one made a minute after is not.
  test("a card in flight is judged by when its run began, in the right unit", async () => {
    const good = await sandboxCheck({ record: () => record({ proven_at: RUN_S * 1000 - 1000 }), procs: tree(), holding: true });
    expect(sandbox(good.checks)).toMatchObject({ ok: true, why: null });
    const late = await sandboxCheck({ record: () => record({ proven_at: RUN_S * 1000 + 60_000 }), procs: tree(), holding: true });
    expect(sandbox(late.checks)).toMatchObject({ ok: false });
    expect(whyOf(late.checks)).toMatch(/after the run began/);
  });

  test("a Pi outside the box makes the check fail with the reason, and the rest of the reading is untouched", async () => {
    const procs = [...tree(), { pid: 4900, ppid: 4001, exe: "/opt/node/bin/node", cmdline: ["node", "pi.js", "--mode", "rpc"], env: {} }];
    const { checks } = await sandboxCheck({ record: () => record({ proven_at: RUN_S * 1000 - 1000 }), procs, holding: true });
    expect(sandbox(checks)).toMatchObject({ ok: false });
    expect(whyOf(checks)).toMatch(/pid 4900.*outside the box/);
    expect(checks.find((c) => c.id === "hermes")).toMatchObject({ ok: true });
  });

  test("the reason is one line of at most 200 characters", async () => {
    const { checks } = await sandboxCheck({ record: () => ({ ...record(), v: 2, junk: "x".repeat(500) }) });
    const why = whyOf(checks);
    expect(why.length).toBeLessThanOrEqual(200);
    expect(why).not.toContain("\n");
  });

  test("the run that counts is the one the runner holds, not another running card's", async () => {
    // A second local card shows a run that began two hours before the runner's own: a proof made between the two is good for the runner's and would be late for the other's.
    const r = await sandboxCheck({ record: () => record({ proven_at: RUN_S * 1000 - 1000 }), procs: tree(), holding: true, second: true });
    expect(sandbox(r.checks)).toMatchObject({ ok: true, why: null });
  });

  test("the user's home is the one the box may not write: a pattern that reaches its .ssh is too wide", async () => {
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const r = await sandboxCheck({ record: (home) => record({ roles: { ...record().roles, gitdir: `^${esc(`${home}/.ssh`)}$` } }), procs: idleTree() });
    expect(whyOf(r.checks)).toMatch(/roles\.gitdir matches .*too wide/);
  });
});

describe("the cloud allow-list in the reading, and a card off it (Slice 7; PRD rule 6: the allow-list is checked three times)", () => {
  const LIST = (...projects: string[]) => JSON.stringify({ v: 1, projects });
  /** The recorded cards with the given tenants and statuses; every `block` call is recorded and answered as Hermes does (text, exit 0). */
  function cards(changes: Record<string, Record<string, unknown>>, blockOk = true) {
    const base = kanban();
    const list = fx("list.synthetic.json").map((c: { id: string }) => ({ ...c, ...(changes[c.id] ?? {}) }));
    const blocks: KanbanCall[] = [];
    const k: Kanban = {
      async run(call): Promise<KanbanResult> {
        if (call.call === "list") return { ok: true, json: list };
        if (call.call === "block") {
          blocks.push(call);
          return blockOk ? { ok: true, text: "blocked" } : { ok: false, why: "failed" };
        }
        return base.run(call);
      },
    };
    return { k, blocks };
  }
  const put = (w: ReturnType<typeof world>, text: string) => (mkdirSync(w.paths.runnerDir, { recursive: true }), writeFileSync(join(w.paths.runnerDir, "allowlist.json"), text));

  test("the reading carries the names on the file, in its order, and none when there is no file", async () => {
    const w = world();
    try {
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).allowlist).toEqual([]);
      put(w, LIST("kinas", "scratch-repo"));
      await readEngineOnce(w.deps, NOW, null);
      expect(stored(w.paths).allowlist).toEqual(["kinas", "scratch-repo"]);
      expect(parseReading(readFileSync(w.paths.engineReading, "utf8"))).not.toHaveProperty("refused");
    } finally {
      w.done();
    }
  });

  test("a file that cannot be read is shown as a failed check with its reason, the list is empty, and no card is blocked for it", async () => {
    const { k, blocks } = cards({ t_c3000003: { tenant: "scratch-repo" } });
    const w = world(k);
    try {
      put(w, "{the captain's own edit");
      await readEngineOnce(w.deps, NOW, null);
      const r = stored(w.paths);
      expect(r.allowlist).toEqual([]);
      const check = r.engine.checks.find((c: { id: string }) => c.id === "allowlist");
      expect(check).toMatchObject({ ok: false });
      expect(check.why).toMatch(/allow-list/i);
      expect(blocks).toEqual([]);
    } finally {
      w.done();
    }
  });

  test("a card that has not started, on a project that is not on the list, is blocked once, with the reason and without the project's name", async () => {
    const { k, blocks } = cards({ t_c3000003: { tenant: "client-portal" }, t_a1000001: { tenant: "kinas" } });
    const w = world(k);
    try {
      put(w, LIST("kinas"));
      await readEngineOnce(w.deps, NOW, null);
      expect(blocks).toEqual([{ call: "block", id: "t_c3000003", kind: "capability", reason: "This task's project isn't on the cloud allow-list, so nothing was sent." }]);
      expect(JSON.stringify(blocks)).not.toContain("client-portal");
    } finally {
      w.done();
    }
  });

  test("the planner's own card is held too, and a card with no project cannot be shown to be on the list, so it is held", async () => {
    const { k, blocks } = cards({ t_a1000001: { tenant: "client-portal" }, t_c3000003: { tenant: null } });
    const w = world(k);
    try {
      put(w, LIST("kinas"));
      await readEngineOnce(w.deps, NOW, null);
      expect(blocks.map((b) => (b.call === "block" ? b.id : "")).sort()).toEqual(["t_a1000001", "t_c3000003"]);
    } finally {
      w.done();
    }
  });

  test("a card on the list, a card already in review, and a card running or done are not touched", async () => {
    const { k, blocks } = cards({ t_a1000001: { tenant: "kinas" }, t_b2000002: { tenant: "client-portal", status: "review" }, t_c3000003: { tenant: "client-portal", status: "running", started_at: NOW / 1000 } });
    const w = world(k);
    try {
      put(w, LIST("kinas"));
      await readEngineOnce(w.deps, NOW, null);
      expect(blocks).toEqual([]);
      const done = cards({ t_a1000001: { tenant: "kinas" }, t_c3000003: { tenant: "client-portal", status: "done" } });
      const w2 = world(done.k);
      try {
        put(w2, LIST("kinas"));
        await readEngineOnce(w2.deps, NOW, null);
        expect(done.blocks).toEqual([]);
      } finally {
        w2.done();
      }
    } finally {
      w.done();
    }
  });

  test("a project literally named unknown on the list does not make a card with no project pass", async () => {
    const { k, blocks } = cards({ t_c3000003: { tenant: null } });
    const w = world(k);
    try {
      put(w, LIST("unknown", "kinas"));
      await readEngineOnce(w.deps, NOW, null);
      expect(blocks.map((b) => (b.call === "block" ? b.id : ""))).toContain("t_c3000003");
    } finally {
      w.done();
    }
  });

  test("a block that Hermes would not take is tried again only after ten minutes, said once in the log, and never stops the reading", async () => {
    const { k, blocks } = cards({ t_a1000001: { tenant: "kinas" }, t_c3000003: { tenant: "client-portal" } }, false);
    const w = world(k);
    try {
      put(w, LIST("kinas"));
      const state = freshEngineState();
      const at = (t: number) => ({ ...w.deps, clock: () => t });
      expect(await readEngineOnce(at(NOW), NOW, state)).toMatchObject({ ok: true });
      await readEngineOnce(at(NOW + 15_000), NOW, state);
      await readEngineOnce(at(NOW + 600_000 - 1), NOW, state);
      expect(blocks.length).toBe(1);
      await readEngineOnce(at(NOW + 600_000), NOW, state);
      expect(blocks.length).toBe(2);
      expect(w.logs.filter((l) => l.includes("allow-list")).length).toBe(1);
      expect(w.logs.join("\n")).not.toContain("client-portal");
      expect(existsSync(w.paths.engineReading)).toBe(true);
    } finally {
      w.done();
    }
  });
});

describe("the advisory review in the loop (Slice 9, D7): off unless the companion's settings say so", () => {
  /** The recorded cards with the review card carrying a full report, so a pull request is ready; every `create` is recorded. */
  function ready() {
    const base = kanban();
    const list = fx("list.synthetic.json").map((c: { id: string }) => (c.id === "t_b2000002" ? { ...c, tenant: "scratch-repo" } : c));
    const meta = JSON.parse(readFileSync(join(FIX, "..", "runner-metadata.ok.synthetic.json"), "utf8"));
    const show = fx("show.review.synthetic.json");
    show.task.tenant = "scratch-repo";
    show.runs[1].metadata = meta;
    const creates: KanbanCall[] = [];
    const k: Kanban = {
      async run(call): Promise<KanbanResult> {
        if (call.call === "list") return { ok: true, json: list };
        if (call.call === "show" && call.id === "t_b2000002") return { ok: true, json: show };
        if (call.call === "create") {
          creates.push(call);
          return { ok: true, json: {} };
        }
        return base.run(call);
      },
    };
    return { k, creates, sha: meta.head_sha as string };
  }

  test("on: a ready pull request makes one advisory card for its commit, and a second reading makes no other", async () => {
    const { k, creates, sha } = ready();
    const w = world(k);
    try {
      const state = freshEngineState();
      await readEngineOnce({ ...w.deps, advisory: true }, NOW, state);
      await readEngineOnce({ ...w.deps, advisory: true }, NOW, state);
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({ call: "create", project: "scratch-repo", key: `kinas-adv-t_b2000002-${sha}`, title: `ADVISORY t_b2000002 ${sha.slice(0, 7)}` });
    } finally {
      w.done();
    }
  });

  test("off, the default: nothing is asked of the planner, however many readings", async () => {
    const { k, creates } = ready();
    const w = world(k);
    try {
      await readEngineOnce(w.deps, NOW, null);
      await readEngineOnce({ ...w.deps, advisory: false }, NOW, null);
      expect(creates).toEqual([]);
    } finally {
      w.done();
    }
  });
});

describe("the engine's companion and the cloud store (Slice 8; cloud option A)", () => {
  const storeFile = () => join(mkdtempSync(join(tmpdir(), "kinas-engine-store-")), "cloud.jsonl");
  const ops = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string; summary?: { board: { task: string; word: string }[]; waiting: unknown[]; allowlist: string[]; label: string } }) : []);

  test("with no store, nothing is sent anywhere: the reading is written and that is all (the lab until the cut-over)", async () => {
    const w = world();
    try {
      await readEngineOnce(w.deps, NOW, null);
      expect(existsSync(w.paths.engineReading)).toBe(true);
      expect(w.logs.filter((l) => /cloud/.test(l))).toEqual([]);
    } finally {
      w.done();
    }
  });

  test("with a store, each reading tells it a beat and the summary in the phone's own words, and the allow-list's names", async () => {
    const w = world();
    try {
      const file = storeFile();
      const deps = { ...w.deps, cloud: { cloud: engineFileCloud(file), label: "lab" } };
      mkdirSync(w.paths.runnerDir, { recursive: true });
      writeFileSync(join(w.paths.runnerDir, "allowlist.json"), '{"v":1,"projects":["kinas"]}');
      const state = freshEngineState();
      await readEngineOnce(deps, NOW, state);
      const [beat, reading] = ops(file);
      expect(beat!.op).toBe("heartbeat");
      expect(reading!.op).toBe("replaceReading");
      expect(reading!.summary!.label).toBe("lab");
      expect(reading!.summary!.allowlist).toEqual(["kinas"]);
      expect(reading!.summary!.board.map((t) => t.task).sort()).toEqual(["t_a1000001", "t_b2000002", "t_c3000003"]);
      // The same reading a moment later is not told again.
      await readEngineOnce({ ...deps, clock: () => NOW + 15_000 }, NOW, state);
      expect(ops(file).length).toBe(2);
    } finally {
      w.done();
    }
  });

  test("a store that fails is logged by its word alone and never stops the reading from being written", async () => {
    const w = world();
    try {
      const file = storeFile();
      const down = { ...engineFileCloud(file), heartbeat: async () => { throw new CloudError("unreachable"); } };
      await readEngineOnce({ ...w.deps, cloud: { cloud: down, label: "lab" } }, NOW, null);
      expect(existsSync(w.paths.engineReading)).toBe(true);
      expect(w.logs).toContain("companion: cloud failed (unreachable)");
    } finally {
      w.done();
    }
  });

  test("the summary the store is told holds nothing the store must not see: no path, branch, link or key from the cards", async () => {
    const w = world();
    try {
      const file = storeFile();
      await readEngineOnce({ ...w.deps, cloud: { cloud: engineFileCloud(file), label: "lab" } }, NOW, null);
      const text = readFileSync(file, "utf8");
      for (const bad of ["/work/example", "wt/x", "https://", "worktree", "ghp_"]) expect(text, bad).not.toContain(bad);
    } finally {
      w.done();
    }
  });
});

describe("the lab's own facts in the reading (Slice 10, D2): the sign-in, the models, the limits, the card and the checks", () => {
  const DAY = 86_400_000;
  const registry = (over: Record<string, unknown> = {}) => ({
    v: 1, at: NOW - 5_000, default: "local-default", default_source: "registry",
    models: [{ id: "local-default", kind: "local", available: true }, { id: "local-second", kind: "local", available: true }],
    pi_version: "0.85.1", model_server: { name: "Example model server", version: "2.3.0", up: true }, limits: { runtime_cap_s: 21_600 }, ...over,
  });
  const put = (paths: { runnerDir: string }, reg: unknown) => (mkdirSync(paths.runnerDir, { recursive: true }), writeFileSync(registryFile(paths), JSON.stringify(reg)));
  const loginKanban = (login: unknown, calls: { n: number }): Kanban => {
    const base = kanban();
    return { async run(call) { if (call.call === "login") { calls.n++; return login === null ? { ok: false, why: "failed" } : { ok: true, json: login }; } return base.run(call); } };
  };
  const checkOf = (r: { engine: { checks: { id: string }[] } }, id: string) => r.engine.checks.find((c) => c.id === id) as { id: string; ok: boolean; why: string | null; version: string | null };

  test("a healthy lab: the days left, the card, the runner's models with its default, the limits, and a passing check for every part", async () => {
    const calls = { n: 0 };
    const w = world(loginKanban({ logged_in: true, grant_expires_at: new Date(NOW + 22 * DAY).toISOString(), relogin_required: false, has_refresh_token: true }, calls));
    try {
      put(w.paths, registry());
      w.deps.gpu = async () => "Example GPU · 72 % · 4 of 6 GB";
      await readEngineOnce(w.deps, NOW, null);
      const r = stored(w.paths);
      expect(parseReading(JSON.stringify(r))).not.toHaveProperty("refused");
      expect(r.engine.login_days_left).toBe(22);
      expect(r.engine.limits).toEqual({ local_sessions: 1, corrections: 2, stuck_minutes: 10, longest_task_minutes: 360 });
      expect(r.health.gpu).toBe("Example GPU · 72 % · 4 of 6 GB");
      expect(r.models).toEqual([{ id: "local-default", kind: "local", default: true, available: true }, { id: "local-second", kind: "local", default: false, available: true }]);
      for (const id of ["hermes", "runner", "worker-harness", "model-server", "gpu", "cloud-login"]) expect(checkOf(r, id), id).toMatchObject({ ok: true, why: null });
      expect(checkOf(r, "hermes").version).toBe(HERMES_PIN);
      expect(checkOf(r, "worker-harness").version).toBe("0.85.1");
      expect(checkOf(r, "model-server").version).toBe("2.3.0");
    } finally {
      w.done();
    }
  });

  test("a lab that says nothing: unknown days, no models, unknown card and cap, and a failed check that says why for each part, so nothing is blank (rule 3)", async () => {
    const calls = { n: 0 };
    const w = world(loginKanban(null, calls));
    try {
      await readEngineOnce(w.deps, NOW, null);
      const r = stored(w.paths);
      expect(parseReading(JSON.stringify(r))).not.toHaveProperty("refused");
      expect(r.engine.login_days_left).toBe("unknown");
      expect(r.engine.limits.longest_task_minutes).toBe("unknown");
      expect(r.health.gpu).toBe("unknown");
      expect(r.models).toEqual([]);
      for (const id of ["runner", "worker-harness", "model-server", "gpu", "cloud-login"]) expect(checkOf(r, id), id).toMatchObject({ ok: false });
      expect(checkOf(r, "gpu").why).toBe("the graphics card could not be read");
      expect(checkOf(r, "cloud-login").why).toBe("the cloud sign-in could not be read");
    } finally {
      w.done();
    }
  });

  test("five days left fails the sign-in check with the days in its words (the Home alert's source), and does not make the engine degraded", async () => {
    const w = world(loginKanban({ logged_in: true, grant_expires_at: new Date(NOW + 5 * DAY).toISOString() }, { n: 0 }));
    try {
      put(w.paths, registry());
      await readEngineOnce(w.deps, NOW, null);
      const r = stored(w.paths);
      expect(r.engine.login_days_left).toBe(5);
      expect(checkOf(r, "cloud-login")).toMatchObject({ ok: false, why: "the cloud sign-in ends in 5 days" });
      expect(r.engine.status).toBe("up");
    } finally {
      w.done();
    }
  });

  test("Hermes's helper is asked once in ten minutes, not every reading; a reading after the window asks again, and a clock that went back asks again", async () => {
    const calls = { n: 0 };
    const w = world(loginKanban({ logged_in: true, grant_expires_at: new Date(NOW + 20 * DAY).toISOString() }, calls));
    try {
      const st = freshEngineState();
      let now = NOW;
      const deps = { ...w.deps, clock: () => now };
      await readEngineOnce(deps, NOW, st);
      now = NOW + 15_000;
      await readEngineOnce(deps, NOW, st);
      now = NOW + LOGIN_EVERY_MS - 1;
      await readEngineOnce(deps, NOW, st);
      expect(calls.n).toBe(1);
      now = NOW + LOGIN_EVERY_MS;
      await readEngineOnce(deps, NOW, st);
      expect(calls.n).toBe(2);
      now = NOW - 1;
      await readEngineOnce(deps, NOW, st);
      expect(calls.n).toBe(3);
    } finally {
      w.done();
    }
  });

  test("a stale registry lists its models as not available, and the runner's check says for how long", async () => {
    const w = world(loginKanban(null, { n: 0 }));
    try {
      put(w.paths, registry({ at: NOW - 6 * 60_000 }));
      await readEngineOnce(w.deps, NOW, null);
      const r = stored(w.paths);
      expect(r.models.map((m: { available: boolean }) => m.available)).toEqual([false, false]);
      expect(checkOf(r, "runner")).toMatchObject({ ok: false, why: "the runner has not reported for 6 min" });
    } finally {
      w.done();
    }
  });

  test("the log and the reading carry no path and no sign-in field beyond the days", async () => {
    const w = world(loginKanban({ logged_in: true, grant_expires_at: new Date(NOW + 20 * DAY).toISOString(), has_refresh_token: true, relogin_required: false }, { n: 0 }));
    try {
      put(w.paths, registry());
      await readEngineOnce(w.deps, NOW, null);
      const text = readFileSync(w.paths.engineReading, "utf8");
      for (const bad of ["refresh", "grant_expires", "portal", w.dir]) expect(text, bad).not.toContain(bad);
      expect(w.logs.join("\n")).not.toContain(w.dir);
    } finally {
      w.done();
    }
  });
});
