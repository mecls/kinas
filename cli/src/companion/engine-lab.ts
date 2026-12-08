// What the engine's pages say about the lab itself (build spec §24 D2): the cloud sign-in's days, the graphics card, the runner's model list, the limits and the
// checks that put them together. Pure where it can be; the one place that runs something is the card's `login` call in kanban.ts and `readGpu` here.
// A thing that cannot be read is the word unknown, or a check that says it could not be read: never a guess and never absent (PRD rules 3 and 17).

import { readFileSync } from "node:fs";
import { run } from "@kinas/context";
import { parseRunnerRegistry, type CrewReading, type EngineCheck, type EngineLimits, type Known, type RunnerRegistry } from "@kinas/engine-contract";
import type { Paths } from "./paths.ts";
import { STUCK } from "./words.ts";

/** The Pi release this build was proved against (the runner pins it too). */
export const PI_PIN = "0.85.1";
/** How long the sign-in is looked at between reads: Hermes's helper is cheap, but the answer moves by days. */
export const LOGIN_EVERY_MS = 10 * 60_000;
/** The alert's window: this many days left or fewer (PRD rule 17). */
export const LOGIN_ALERT_DAYS = 7;
/** A registry the runner wrote longer ago than this is not what it is using now (it writes about every 15 s). */
export const REGISTRY_FRESH_MS = 2 * 60_000;
/** One local model session at a time (PRD rule 8). */
export const LOCAL_SESSIONS = 1;
/** The runner's limit of corrections in a lane (Slice 9, D1). */
export const CORRECTIONS_LIMIT = 2;

export type LoginReading = { state: "signed-in"; daysLeft: number | null; relogin: boolean } | { state: "signed-out"; relogin: boolean } | { state: "unreadable" };

const DAY_MS = 86_400_000;

/** Hermes's answer, from the four fields the call prints, to what the page needs. A field of the wrong type is read as missing, never as true. */
export function normalizeLogin(json: unknown, now: number): LoginReading {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { state: "unreadable" };
  const o = json as Record<string, unknown>;
  const relogin = o.relogin_required === true;
  if (o.logged_in !== true) return o.logged_in === false ? { state: "signed-out", relogin } : { state: "unreadable" };
  const at = typeof o.grant_expires_at === "string" ? Date.parse(o.grant_expires_at) : Number.NaN;
  return { state: "signed-in", daysLeft: Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / DAY_MS)) : null, relogin };
}

export const loginDays = (l: LoginReading): Known<number> => (l.state === "signed-in" && l.daysLeft !== null ? l.daysLeft : "unknown");

/** The check the Home alert and Settings read: signed in with more than a week left is the only ok. */
export function loginCheck(l: LoginReading): EngineCheck {
  const bad = (why: string): EngineCheck => ({ id: "cloud-login", ok: false, why, version: null });
  if (l.state === "unreadable") return bad("the cloud sign-in could not be read");
  if (l.state === "signed-out") return bad(l.relogin ? "the cloud sign-in has to be done again" : "not signed in to the cloud provider");
  if (l.relogin) return bad("the cloud sign-in has to be done again");
  if (l.daysLeft === null) return bad("signed in, but when the sign-in ends could not be read");
  if (l.daysLeft <= LOGIN_ALERT_DAYS) return bad(l.daysLeft === 0 ? "the cloud sign-in ends today" : `the cloud sign-in ends in ${l.daysLeft} day${l.daysLeft === 1 ? "" : "s"}`);
  return { id: "cloud-login", ok: true, why: null, version: null };
}

/** The runner's registry file, if it is one, with the runner's own fresh-or-stale verdict. A damaged file is the same as none. */
export type RegistryRead = { state: "ok"; registry: RunnerRegistry; fresh: boolean } | { state: "missing" } | { state: "damaged" };

export const registryFile = (paths: Pick<Paths, "runnerDir">): string => `${paths.runnerDir}/registry.json`;
export const defaultModelFile = (paths: Pick<Paths, "runnerDir">): string => `${paths.runnerDir}/default-model.json`;

export function readRegistry(paths: Pick<Paths, "runnerDir">, now: number): RegistryRead {
  let text: string;
  try {
    text = readFileSync(registryFile(paths), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "damaged" };
  }
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { state: "damaged" };
  }
  const r = parseRunnerRegistry(o);
  if ("refused" in r) return { state: "damaged" };
  return { state: "ok", registry: r, fresh: now - r.at <= REGISTRY_FRESH_MS && r.at - now <= REGISTRY_FRESH_MS };
}

/** The reading's models: the registry's, with the runner's default; a stale registry lists them all as not available (the runner is not there to use them). */
export function modelsOf(r: RegistryRead): CrewReading["models"] {
  if (r.state !== "ok") return [];
  return r.registry.models.map((m) => ({ id: m.id, kind: m.kind, default: m.id === r.registry.default, available: r.fresh && m.available }));
}

export function limitsOf(r: RegistryRead): EngineLimits {
  const cap = r.state === "ok" && r.registry.limits.runtime_cap_s !== null ? Math.floor(r.registry.limits.runtime_cap_s / 60) : "unknown";
  return { local_sessions: LOCAL_SESSIONS, corrections: CORRECTIONS_LIMIT, stuck_minutes: Math.round(STUCK.idleSilenceMs / 60_000), longest_task_minutes: cap };
}

/** The runner, the worker harness and the model server, as one check each; they all come from the runner's own file. */
export function runnerChecks(r: RegistryRead, now: number): EngineCheck[] {
  if (r.state !== "ok") {
    const why = r.state === "missing" ? "the runner has not reported yet" : "the runner's report could not be read";
    return [
      { id: "runner", ok: false, why, version: null },
      { id: "worker-harness", ok: false, why: "unknown: the runner has not reported", version: null },
      { id: "model-server", ok: false, why: "unknown: the runner has not reported", version: null },
    ];
  }
  const g = r.registry;
  const minutes = Math.max(1, Math.round(Math.abs(now - g.at) / 60_000));
  const pi = g.pi_version;
  return [
    { id: "runner", ok: r.fresh, why: r.fresh ? null : `the runner has not reported for ${minutes} min`, version: null },
    { id: "worker-harness", ok: pi === PI_PIN, why: pi === null ? "the worker harness's release could not be read" : pi === PI_PIN ? null : `release ${pi} is not the pinned ${PI_PIN}`, version: pi },
    {
      id: "model-server", ok: g.model_server.up === true, version: g.model_server.version,
      why: g.model_server.up === true ? null : g.model_server.up === false ? "the model server is not answering" : "whether the model server answers could not be read",
    },
  ];
}

/** `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits` → one line, or null. */
export function gpuLine(csv: string): string | null {
  const row = csv.split("\n")[0]?.split(",").map((x) => x.trim());
  if (!row || row.length !== 4) return null;
  const [name, util, used, total] = row as [string, string, string, string];
  const n = (x: string) => (/^\d{1,9}$/.test(x) ? Number(x) : null);
  const u = n(util), mu = n(used), mt = n(total);
  if (name === "" || u === null || mu === null || mt === null || mt === 0 || /[\u0000-\u001f\u007f]/.test(name)) return null;
  const gb = (m: number) => (Math.round(m / 102.4) / 10).toFixed(1).replace(/\.0$/, "");
  return `${name.slice(0, 40)} · ${Math.min(100, u)} % · ${gb(mu)} of ${gb(mt)} GB`.slice(0, 80);
}

export const GPU_ARGV = ["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"];

/** The graphics card as one line, or null when `nvidia-smi` is not there or says nothing usable. Never throws. */
export async function readGpu(spawn: typeof run = run): Promise<string | null> {
  try {
    const r = await spawn(GPU_ARGV, { timeoutMs: 5_000, env: { PATH: "/usr/bin:/bin:/usr/local/bin", LANG: "C" } });
    return r.code === 0 ? gpuLine(r.stdout) : null;
  } catch {
    return null;
  }
}
