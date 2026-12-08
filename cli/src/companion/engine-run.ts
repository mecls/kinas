// The Hermes engine's loop (ADR 0034): a reading every few seconds, written whole and served by `rpc reading`. One failed
// reading never empties the Crew page: the last good one stays, marked degraded, with the reason as a check (ADR 0004). The
// log gets one line per event and never a card, a title or a path. The cloud store is not touched here: until the cut-over the
// old companion is its only consumer (the captain, 2026-12-06, option A).

import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { parseReading, parseRunnerStatus, type CrewReading, type Known, type Lane, type RunnerStatus } from "@kinas/engine-contract";
import type { Kanban, KanbanDetail } from "./kanban.ts";
import type { Paths } from "./paths.ts";
import { buildReading } from "./reading.ts";
import { freshAdvisory, tendAdvisories, type AdvisoryState } from "./advisory.ts";
import { readAllowlist } from "./allowlist.ts";
import { LOGIN_EVERY_MS, limitsOf, loginCheck, loginDays, modelsOf, normalizeLogin, readRegistry, runnerChecks, type LoginReading } from "./engine-lab.ts";
import { freshTend, type TendState } from "./cloud.ts";
import type { DecideDeps } from "./decide.ts";
import { enginePhoneLoop } from "./engine-phone.ts";
import { tendEngineCloud, type EngineCloud } from "./engine-cloud.ts";
import { summaryOfEngine } from "./engine-summary.ts";
import type { SubmitDeps } from "./submit.ts";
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
  /**
   * The store this machine has, if any (cloud option A: the lab has none until the cut-over). With one, each reading tells it a beat and the summary of the
   * reading in the phone's words, and the loop takes the phone's answers and task submissions.
   */
  cloud?: { cloud: EngineCloud; label: string };
  /** What delivering a phone's answer or Approve needs; with `submit`, what its task needs. Without them the store is told the reading and takes nothing. */
  decide?: DecideDeps;
  submit?: SubmitDeps;
  /** Hermes's advisory review of a ready report (build spec §22 D7): off unless the companion's settings turn it on, since each is a turn on Hermes's own model. */
  advisory?: boolean;
  /** The graphics card as one line, or null (`readGpu`); without it the card is `unknown`. */
  gpu?: () => Promise<string | null>;
}

export interface EngineLoopState {
  cache: Map<string, { key: string; detail: KanbanDetail }>;
  cpu: CpuSample | null;
  /** When a card off the allow-list was last asked to be held, so a Hermes that will not take the block is not asked every reading. */
  blockTried: Map<string, number>;
  /** The cards whose failed block has been said in the log once. */
  blockSaid: Set<string>;
  /** When the store was last told of the reading and of a beat. */
  tend: TendState;
  advisory: AdvisoryState;
  /** The cloud sign-in as last read, and when: Hermes's helper is asked every LOGIN_EVERY_MS, not every reading. */
  login: { at: number; value: LoginReading } | null;
}
export const freshEngineState = (): EngineLoopState => ({ cache: new Map(), cpu: null, blockTried: new Map(), blockSaid: new Set(), tend: freshTend(), advisory: freshAdvisory(), login: null });

/** This machine's disk as a percentage used (the phone's summary has one); 0 when it cannot be read, as the Firstmate summary does. */
function diskPct(home: string): number {
  try {
    const s = statfsSync(home);
    return s.blocks > 0 ? Math.round(100 * (1 - s.bavail / s.blocks)) : 0;
  } catch {
    return 0;
  }
}

/** A card Hermes would not hold is asked again no sooner than this. */
export const BLOCK_RETRY_MS = 10 * 60_000;
const OFF_LIST_REASON = "This task's project isn't on the cloud allow-list, so nothing was sent.";

/**
 * PRD rule 6, the second of its three checks: a card that has not started, whose project is not on the list, is held with the reason. The first check is
 * `submit-task`; the third is the runner, which will not claim it. Only a list that can be read is acted on: a missing or damaged file holds nothing here
 * (the runner already claims nothing), so one bad edit never blocks the whole board.
 */
async function holdOffList(d: EngineLoopDeps, st: EngineLoopState, now: number, reading: CrewReading, projects: readonly string[]): Promise<void> {
  for (const t of reading.tasks) {
    if (t.word !== "queued" && t.word !== "planning") continue;
    if (t.project !== "unknown" && projects.includes(t.project)) continue;
    const last = st.blockTried.get(t.id);
    if (last !== undefined && now - last < BLOCK_RETRY_MS) continue;
    st.blockTried.set(t.id, now);
    const r = await d.kanban.run({ call: "block", id: t.id, kind: "capability", reason: OFF_LIST_REASON });
    if (!r.ok && !st.blockSaid.has(t.id)) {
      st.blockSaid.add(t.id);
      d.log("engine: a card off the allow-list could not be held");
    }
  }
}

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
    if (!r.ok) return { id: "sandbox", ok: false, why: `${lane === "pi-local" ? "" : `${lane}: `}${r.why}`.slice(0, 200), version: null };
  }
  return { id: "sandbox", ok: true, why: null, version: null };
}

/** The cloud sign-in: asked at most every LOGIN_EVERY_MS (a failed read is kept for as long, so a missing helper is not run every reading). */
async function loginNow(d: EngineLoopDeps, st: EngineLoopState, now: number): Promise<LoginReading> {
  if (st.login !== null && now - st.login.at < LOGIN_EVERY_MS && now >= st.login.at) return st.login.value;
  const r = await d.kanban.run({ call: "login" });
  const value: LoginReading = r.ok && "json" in r ? normalizeLogin(r.json, now) : { state: "unreadable" };
  st.login = { at: now, value };
  return value;
}

export async function readEngineOnce(d: EngineLoopDeps, since: number, state: EngineLoopState | null): Promise<{ ok: true } | { ok: false; why: string }> {
  const st = state ?? freshEngineState();
  const now = d.clock();
  const v = await d.kanban.run({ call: "version" });
  const version = v.ok && "text" in v ? pinnedVersion(v.text) : null;
  const pinned = version === HERMES_PIN;
  const modelBusy = readModelBusy(d.paths, "pi-local", now);
  const { health: base, sample } = healthNow(st.cpu, modelBusy);
  st.cpu = sample;
  const gpu = d.gpu === undefined ? null : await d.gpu();
  const health = { ...base, gpu: gpu ?? "unknown" };
  const login = await loginNow(d, st, now);
  const registry = readRegistry(d.paths, now);
  const checks = [
    { id: "hermes", ok: pinned, why: pinned ? null : version === null ? "the release could not be read" : `release ${version} is not the pinned ${HERMES_PIN}`, version },
    ...runnerChecks(registry, now),
    { id: "gpu", ok: gpu !== null, why: gpu !== null ? null : "the graphics card could not be read", version: null },
    loginCheck(login),
  ];
  const list = readAllowlist(d.paths);
  const projects = list.state === "ok" ? list.projects : [];
  const built = await buildReading({
    kanban: d.kanban, now: d.clock, companion: { version: d.version, since, heartbeat_at: now }, runner: (lane) => readRunnerStatus(d.paths, lane), modelBusy: () => modelBusy,
    health: () => health, engine: { version: version ?? "unknown", pinned, status: pinned ? "up" : "degraded", login_days_left: loginDays(login), checks, limits: limitsOf(registry) },
    models: modelsOf(registry), allowlist: projects, recentTaskSeconds: readRecentTaskSeconds(d.paths, "pi-local"), scrub, cursor: null, cache: st.cache,
  });
  if (built.ok) {
    const extra = [sandboxCheck(d, now, built.reading), ...(list.state === "damaged" ? [{ id: "allowlist", ok: false, why: `${list.why}: nothing is held or sent until it is put right`.slice(0, 200), version: null }] : [])];
    const engine = { ...built.reading.engine, checks: [...built.reading.engine.checks, ...extra] };
    const whole = { ...built.reading, engine };
    writeWhole(d.paths, whole);
    if (d.cloud) {
      const known = (n: unknown): number => (typeof n === "number" ? n : 0);
      const summary = summaryOfEngine(whole, d.cloud.label, now, { cpu: known(health.cpu_pct), memPct: known(health.ram_used_pct), diskPct: diskPct(d.home ?? homedir()) });
      await tendEngineCloud(d.cloud.cloud, summary, d.cloud.label, d.version, st.tend, now, d.log);
    }
    if (list.state === "ok") await holdOffList(d, st, now, built.reading, list.projects);
    if (d.advisory === true) await tendAdvisories({ kanban: d.kanban, scrub, log: d.log }, st.advisory, built.reading);
    return { ok: true };
  }
  // One line, no card and no path: the reason is a fixed phrase from the normalizers.
  d.log(`engine: reading failed (${built.why.slice(0, 120)})`);
  const good = lastGood(d.paths);
  if (good !== null) {
    writeWhole(d.paths, {
      ...good,
      companion: { ...good.companion, heartbeat_at: now },
      engine: { ...good.engine, status: "degraded", checks: [...good.engine.checks.filter((c) => c.id !== "kanban"), { id: "kanban", ok: false, why: built.why.slice(0, 200), version: null }] },
    });
  }
  return { ok: false, why: built.why };
}

/** The loop: a reading now, then every READ_EVERY_MS after the last finished. Never returns. */
export async function engineLoop(d: EngineLoopDeps, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<never> {
  const since = d.clock();
  if (d.cloud && d.decide && d.submit) void enginePhoneLoop({ cloud: d.cloud.cloud, decide: d.decide, submit: d.submit, clock: d.clock, log: d.log });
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
