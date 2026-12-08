import { weekStart } from "@kinas/factory";
import type { CrewTask, EngineHeaderView } from "../api.ts";
import { checkPart } from "./engineChecks.ts";
import { unpinnedText, WARN_DAYS } from "./engine.ts";
import { ageText } from "./inbox.ts";
import { clock } from "./detail.ts";

// Home's engine line and alerts (DESIGN.md 1.15, slice 10; PRD rules 3, 16, 17, 18; build spec §24 D6). Pure, so engineHome.test.ts holds them and
// Home only draws. The lab decides every fact: a number it could not give is the word unknown, a figure it estimates is labelled so, and a
// reading that cannot be refreshed is the last one, marked stale (ADR 0004). Nothing here is for the Firstmate path.

/** How old the engine's reading may be before Home calls it stale: the companion writes it every 15 s, and Crew's lane reading uses the same 120 s. */
export const STALE_MS = 120_000;

export type PartKey = "hermes" | "workers" | "model" | "gpu" | "ram" | "cloud" | "cloud-tasks";

export interface EnginePart {
  key: PartKey;
  text: string;
  /** A figure the lab measured and Kinas cannot check: the line says so. */
  estimated: boolean;
  stale: boolean;
}

export interface EngineLine {
  stale: boolean;
  /** The time of the engine's last reading. */
  asOf: number;
  parts: EnginePart[];
  /** The line's lead: `Engine`, or `Engine · 09:12 · stale` with the last reading's time. */
  head: string;
  /** The whole line as the captain reads it. */
  text: string;
  /** When stale: the one quiet line under it. */
  note: string | null;
}

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/** The cloud sign-in's state from what the lab sent: a failing `cloud-login` check that says "not signed in" is a missing login, not an unknown one. */
type Cloud = { kind: "signed-in"; days: number } | { kind: "expired" } | { kind: "missing" } | { kind: "unknown" };
function cloudOf(h: EngineHeaderView): Cloud {
  const d = h.login_days_left;
  if (d !== null) return d <= 0 ? { kind: "expired" } : { kind: "signed-in", days: d };
  const check = h.checks.find((c) => c.id === "cloud-login");
  return check && !check.ok && /^\s*not signed in/i.test(check.why ?? "") ? { kind: "missing" } : { kind: "unknown" };
}

/** The local model the line names: the default local one, else the first available local one; null when the registry names none. */
function localModel(h: EngineHeaderView): string | null {
  const local = h.models.filter((m) => m.kind === "local");
  return (local.find((m) => m.default) ?? local.find((m) => m.available))?.id ?? null;
}

const MARK = (s: string) => `${s} (stale)`;

export function engineLine(h: EngineHeaderView, tasks: readonly CrewTask[], now: number, o: { readFailed: boolean; readerError: boolean }): EngineLine {
  const stale = o.readFailed || o.readerError || now - h.observed_at > STALE_MS;
  const own = tasks.filter((t) => t.engine != null);
  const open = own.filter((t) => t.word !== "done" && t.word !== "gone");
  const working = open.filter((t) => t.word === "working" || t.word === "testing").length;
  const stuck = open.filter((t) => t.word === "stuck").length;
  const model = localModel(h);
  const busy = h.health.model_busy === null ? "unknown" : h.health.model_busy ? "busy" : "idle";
  const cloud = cloudOf(h);
  const week = weekStart(now);
  const thisWeek = own.filter((t) => t.first_seen_at >= week);
  const toCloud = thisWeek.filter((t) => t.engine?.model_kind === "cloud").length;
  const cloudWords =
    cloud.kind === "signed-in" ? `Cloud signed in, ${days(cloud.days)} left` : cloud.kind === "expired" ? "Cloud sign-in expired" : cloud.kind === "missing" ? "Cloud not signed in" : "Cloud unknown";

  const base: Omit<EnginePart, "stale">[] = [
    // When stale, the engine's own word is not claimed: it was the last one seen.
    { key: "hermes", text: stale ? `Hermes unknown · last seen ${h.status}` : `Hermes ${h.status}`, estimated: false },
    { key: "workers", text: `Pi workers ${working} working, ${stuck} stuck`, estimated: false },
    { key: "model", text: model === null ? "Local model unknown" : `Local model ${model} ${busy}`, estimated: false },
    { key: "gpu", text: `GPU ${h.health.gpu ?? "unknown"}`, estimated: true },
    { key: "ram", text: `RAM ${h.health.ram_used_pct === null ? "unknown" : `${Math.round(h.health.ram_used_pct)} %`} (estimated by the lab)`, estimated: true },
    { key: "cloud", text: cloudWords, estimated: false },
    { key: "cloud-tasks", text: thisWeek.length === 0 ? "no tasks this week" : `${toCloud} of ${thisWeek.length} ${thisWeek.length === 1 ? "task" : "tasks"} went to the cloud this week`, estimated: false },
  ];
  const parts: EnginePart[] = base.map((p) => ({ ...p, text: stale && p.key !== "hermes" ? MARK(p.text) : p.text, stale }));
  const head = stale ? `Engine · ${clock(h.observed_at)} · stale` : "Engine";
  return {
    stale,
    asOf: h.observed_at,
    parts,
    head,
    text: [head, ...parts.map((p) => p.text)].join(" · "),
    note: stale ? `The engine isn't answering. Last reading ${clock(h.observed_at)} (${ageText(h.observed_at, now)}). Everything here is the last reading, marked stale.` : null,
  };
}

export interface EngineAlert {
  id: string;
  tone: "warn" | "danger";
  text: string;
}

/**
 * What Home warns of, in order: the cloud sign-in (7 days or fewer left, expired, or missing), every other failing check with its own words, and
 * an engine that is not the pinned release. The sign-in is said once: the check that fails because of it is the countdown's. An unknown number of
 * days raises no countdown, since there is no number to say; the failing check says why it cannot be read.
 */
export function engineAlerts(h: EngineHeaderView): EngineAlert[] {
  const out: EngineAlert[] = [];
  const d = h.login_days_left;
  const cloud = cloudOf(h);
  let signInSaid = false;
  if (d !== null && d <= 0) {
    out.push({ id: "cloud-login", tone: "danger", text: "Nous Portal sign-in has expired. Hermes cannot reach the cloud now; local work would continue. Sign in again on the lab." });
    signInSaid = true;
  } else if (d !== null && d <= WARN_DAYS) {
    out.push({ id: "cloud-login", tone: "warn", text: `Nous Portal sign-in expires in ${days(d)} (it lasts 30 days and needs you). Hermes will stop reaching the cloud then; local work would continue. Sign in again on the lab.` });
    signInSaid = true;
  } else if (cloud.kind === "missing") {
    out.push({ id: "cloud-login-missing", tone: "danger", text: "Hermes is not signed in to Nous Portal. It cannot reach the cloud; local work would continue. Sign in on the lab." });
    signInSaid = true;
  }
  for (const c of h.checks) {
    if (c.ok || (c.id === "cloud-login" && signInSaid)) continue;
    out.push({ id: `check-${c.id}`, tone: "warn", text: `${checkPart(c.id)}: ${c.why !== null && c.why.trim() !== "" ? c.why : "no reason given"}` });
  }
  if (!h.pinned) out.push({ id: "unpinned", tone: "warn", text: `${unpinnedText(h)}.` });
  return out;
}
