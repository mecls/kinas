// The Hermes engine's loop (ADR 0034): a reading every few seconds, written whole and served by `rpc reading`. One failed
// reading never empties the Crew page: the last good one stays, marked degraded, with the reason as a check (ADR 0004). The
// log gets one line per event and never a card, a title or a path. The cloud store is not touched here: until the cut-over the
// old companion is its only consumer (the captain, 2026-12-06, option A).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { parseReading, parseRunnerStatus, type CrewReading, type Known, type Lane, type RunnerStatus } from "@kinas/engine-contract";
import type { Kanban, KanbanDetail } from "./kanban.ts";
import type { Paths } from "./paths.ts";
import { buildReading } from "./reading.ts";
import { readModelBusy, readRecentTaskSeconds } from "./runner-files.ts";
import { runnerCheck } from "./runner-link.ts";
import { scrub } from "./scrub.ts";

/** The one Hermes release this build reads (ADR 0012: pinned; a bump is a lab update and a re-recorded fixture). */
export const HERMES_PIN = "0.23.6";
export const READ_EVERY_MS = 15_000;

export function pinnedVersion(line: string): string | null {
  return /Hermes Agent v?(\d+\.\d+\.\d+)/.exec(line.slice(0, 200))?.[1] ?? null;
}

export function readRunnerStatus(paths: Pick<Paths, "runnerDir">, lane: Lane): RunnerStatus | null {
  if (lane === "cto") return null;
  try {
    const s = parseRunnerStatus(JSON.parse(readFileSync(`${paths.runnerDir}/${lane}.status.json`, "utf8")));
    return "refused" in s ? null : s;
  } catch {
    return null;
  }
}

export interface CpuSample { idle: number; total: number }

/** This machine's memory and CPU, as a figure, and the local model's state as the runner last wrote it; what it cannot tell is `unknown` (the GPU still is). */
export function healthNow(prev: CpuSample | null, modelBusy: Known<boolean> = "unknown"): { health: CrewReading["health"]; sample: CpuSample } {
  let idle = 0;
  let total = 0;
  for (const c of cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  const sample = { idle, total };
  const dTotal = prev === null ? 0 : total - prev.total;
  const cpu = prev !== null && dTotal > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - (idle - prev.idle) / dTotal)))) : "unknown";
  return { health: { ram_used_pct: Math.round(100 * (1 - freemem() / totalmem())), cpu_pct: cpu, gpu: "unknown", model_busy: modelBusy }, sample };
}

export interface EngineLoopDeps {
  paths: Paths;
  version: string;
  clock: () => number;
  log: (line: string) => void;
  kanban: Kanban;
  /** The dedicated user the runner and this companion run as: what the sandbox's proof is read against. Default: this process's. */
  uid?: number;
  /** That user's home, which no box may write. Default: this process's. */
  home?: string;
}

export interface EngineLoopState { cache: Map<string, { key: string; detail: KanbanDetail }>; cpu: CpuSample | null }
export const freshEngineState = (): EngineLoopState => ({ cache: new Map(), cpu: null });

function writeWhole(paths: Paths, reading: CrewReading): void {
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const tmp = `${paths.engineReading}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(reading), { mode: 0o600 });
  renameSync(tmp, paths.engineReading);
}

function lastGood(paths: Paths): CrewReading | null {
  try {
    const r = parseReading(readFileSync(paths.engineReading, "utf8"));
    return "refused" in r ? null : r;
  } catch {
    return null;
  }
}

const SANDBOX_LANES = ["pi-local", "pi-cloud"] as const;

/**
 * The `sandbox` check (build spec test 21): the runner's own proof, read against /proc. The local lane is always asked about; the cloud
 * lane only once the runner has a file for it. The first lane that fails names itself and why; the reason is one line.
 */
function sandboxCheck(d: EngineLoopDeps, now: number, reading: CrewReading): CrewReading["engine"]["checks"][number] {
  const uid = d.uid ?? process.getuid?.() ?? -1;
  const home = d.home ?? homedir();
  const lanes = SANDBOX_LANES.filter((l) => l === "pi-local" || existsSync(`${d.paths.runnerDir}/${l}.sandbox.json`) || existsSync(`${d.paths.runnerDir}/${l}.status.json`));
  for (const lane of lanes) {
    const held = readRunnerStatus(d.paths, lane)?.task ?? null;
    const run = held === null ? undefined : reading.workers.find((w) => w.task === held && w.ended_at === null);
    const r = runnerCheck({ paths: d.paths, uid, home, now, lane, runStartedAt: run?.started_at ?? null });
    if (!r.ok) return { id: "sandbox", ok: false, why: `${lane === "pi-local" ? "" : `${lane}: `}${r.why}`.slice(0, 200) };
  }
  return { id: "sandbox", ok: true, why: null };
}

export async function readEngineOnce(d: EngineLoopDeps, since: number, state: EngineLoopState | null): Promise<{ ok: true } | { ok: false; why: string }> {
  const st = state ?? freshEngineState();
  const now = d.clock();
  const v = await d.kanban.run({ call: "version" });
  const version = v.ok && "text" in v ? pinnedVersion(v.text) : null;
  const pinned = version === HERMES_PIN;
  const modelBusy = readModelBusy(d.paths, "pi-local", now);
  const { health, sample } = healthNow(st.cpu, modelBusy);
  st.cpu = sample;
  const checks = [{ id: "hermes", ok: pinned, why: pinned ? null : version === null ? "the release could not be read" : `release ${version} is not the pinned ${HERMES_PIN}` }];
  const built = await buildReading({
    kanban: d.kanban, now: d.clock, companion: { version: d.version, since, heartbeat_at: now }, runner: (lane) => readRunnerStatus(d.paths, lane), modelBusy: () => modelBusy,
    health: () => health, engine: { version: version ?? "unknown", pinned, status: pinned ? "up" : "degraded", login_days_left: "unknown", checks },
    models: [], allowlist: [], recentTaskSeconds: readRecentTaskSeconds(d.paths, "pi-local"), scrub, cursor: null, cache: st.cache,
  });
  if (built.ok) {
    const engine = { ...built.reading.engine, checks: [...built.reading.engine.checks, sandboxCheck(d, now, built.reading)] };
    writeWhole(d.paths, { ...built.reading, engine });
    return { ok: true };
  }
  // One line, no card and no path: the reason is a fixed phrase from the normalizers.
  d.log(`engine: reading failed (${built.why.slice(0, 120)})`);
  const good = lastGood(d.paths);
  if (good !== null) {
    writeWhole(d.paths, {
      ...good,
      companion: { ...good.companion, heartbeat_at: now },
      engine: { ...good.engine, status: "degraded", checks: [...good.engine.checks.filter((c) => c.id !== "kanban"), { id: "kanban", ok: false, why: built.why.slice(0, 200) }] },
    });
  }
  return { ok: false, why: built.why };
}

/** The loop: a reading now, then every READ_EVERY_MS after the last finished. Never returns. */
export async function engineLoop(d: EngineLoopDeps, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<never> {
  const since = d.clock();
  const state = freshEngineState();
  for (;;) {
    try {
      await readEngineOnce(d, since, state);
    } catch {
      d.log("engine: a reading threw");
    }
    await sleep(READ_EVERY_MS);
  }
}
