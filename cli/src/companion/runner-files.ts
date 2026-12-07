// The two small files the runner keeps for the local lane next to `<lane>.status.json` (build spec §15, Slice 4): `<lane>.model.json`,
// whether the local model is serving a request, and `<lane>.speed.json`, how long the last runs took. The runner writes both whole;
// this reads them. Anything it cannot trust is `unknown` or nothing, never a guess: a model that is not known to be idle is not idle (PRD rule 8).

import { readFileSync } from "node:fs";
import { validCardId, type Known, type Lane } from "@kinas/engine-contract";
import type { Paths } from "./paths.ts";

/** The runner refreshes the model file every 5 s while it lives; a file older than this (or from this far in the future) is a runner that died or a clock that is wrong. */
export const MODEL_FRESH_MS = 60_000;
/** The runner keeps ten runs; so does this, however many a file holds. */
export const SPEED_KEEP = 10;

const object = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function readJson(path: string): Record<string, unknown> | null {
  try {
    return object(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** Whether the local model is serving a request. Only the local lane has a model to ask about; everything else is `unknown`. */
export function readModelBusy(paths: Pick<Paths, "runnerDir">, lane: Lane, now: number): Known<boolean> {
  if (lane !== "pi-local") return "unknown";
  const m = readJson(`${paths.runnerDir}/${lane}.model.json`);
  if (m === null || m.v !== 1 || m.lane !== lane || !whole(m.at)) return "unknown";
  if (Math.abs(now - m.at) > MODEL_FRESH_MS) return "unknown";
  return typeof m.busy === "boolean" ? m.busy : "unknown";
}

/**
 * The seconds the last local tasks took, oldest first: only the runs that ended in review, since a question, a failure, a cap or a
 * lost claim ends for reasons that say nothing about how long a task takes. A damaged entry is skipped; a damaged file is none.
 */
export function readRecentTaskSeconds(paths: Pick<Paths, "runnerDir">, lane: Lane): number[] {
  if (lane !== "pi-local") return [];
  const s = readJson(`${paths.runnerDir}/${lane}.speed.json`);
  if (s === null || s.v !== 1 || s.lane !== lane || !Array.isArray(s.runs)) return [];
  const out: number[] = [];
  for (const raw of s.runs.slice(-SPEED_KEEP)) {
    const r = object(raw);
    if (r !== null && r.outcome === "review" && typeof r.task === "string" && validCardId(r.task) && whole(r.seconds)) out.push(r.seconds);
  }
  return out;
}
