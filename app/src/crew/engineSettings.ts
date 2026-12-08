import { durationWords } from "@kinas/factory";
import type { EngineDecision, EngineHeaderView, EngineLimits } from "../api.ts";
import { NOT_HERMES_LINE, nextRequestId, type RequestMemo } from "./newTask.ts";

// Settings → The engine: the model registry with its confirmation, the last change of the default, and the limits (DESIGN.md 1.15, slice 10;
// PRD rules 3, 13, 17, 18; build spec §24 D4, D6; keymap.md "The default-model confirmation"). Pure, so engineSettings.test.ts holds the words and
// the keys and the card only draws them. The lab's registry says which models exist; no model is named here (PRD rule 13, AC-11).

type Model = EngineHeaderView["models"][number];

export interface ModelRow {
  id: string;
  kind: Model["kind"];
  /** Where it runs, as the table says it. */
  where: "local" | "cloud";
  isDefault: boolean;
  available: boolean;
  /** `default · available`, `available` or `not available`. */
  state: string;
  /** Change… is offered: a local model that is available and is not the default (the cloud's is Hermes's, not the captain's to set). */
  canChange: boolean;
}

export function modelRows(engine: EngineHeaderView): ModelRow[] {
  return engine.models.map((m) => ({
    id: m.id,
    kind: m.kind,
    where: m.kind,
    isDefault: m.default,
    available: m.available,
    state: [m.default ? "default" : null, m.available ? "available" : "not available"].filter(Boolean).join(" · "),
    canChange: m.kind === "local" && m.available && !m.default,
  }));
}

/** The model the registry marks as the default, or null when none is. */
export const defaultModelId = (engine: EngineHeaderView): string | null => engine.models.find((m) => m.default)?.id ?? null;

/** What the confirmation says (PRD rule 13): the consequence, and that a running task is not touched. With no known default it does not say "instead of" what. */
export const confirmSentence = (next: string, current: string | null): string =>
  `The next task will run on ${next}${current === null ? "" : ` instead of ${current}`}. Tasks already running are not changed.`;

type KeyEvent = { key: string; repeat: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean };

/**
 * What a key does in the dialog (keymap.md). Enter confirms, unless it is a repeat (the Enter that pressed Change… held down must not confirm) or
 * Cancel has the focus (then it is Cancel's own press); Esc cancels; Tab and ⇧Tab move between the stops. Anything else is nothing here.
 */
export function dialogKey(e: KeyEvent, focus: "cancel" | "other"): "confirm" | "cancel" | "tab" | "shift-tab" | null {
  if (e.key === "Escape") return "cancel";
  if (e.key === "Enter") return e.repeat || e.metaKey || e.ctrlKey || e.altKey || focus === "cancel" ? null : "confirm";
  if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return e.shiftKey ? "shift-tab" : "tab";
  return null;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);

/** What the companion's answer does: the notice, whether the dialog closes, and the line to keep in the open dialog (a refusal's own sentence). */
export function setModelNotice(d: EngineDecision): { text: string; error: boolean; close: boolean; problem: string | null } {
  switch (d.outcome) {
    case "delivered":
      return { text: "Default model changed", error: false, close: true, problem: null };
    case "already":
      return { text: "That model is already the default", error: false, close: true, problem: null };
    case "not_open":
      return { text: "That changed since you looked: look at the models again", error: true, close: true, problem: null };
    case "refused": {
      const why = d.why === null ? "" : oneLine(d.why);
      const line = why !== "" ? `Not changed: ${why}` : "Not changed";
      return { text: line, error: true, close: false, problem: line };
    }
  }
}

/** What a door failure says (a CrewError): nothing reached the engine. */
export function modelFailure(code: string | null, message: string): string {
  if (code === "not_hermes" || code === "engine_not_ready") return NOT_HERMES_LINE;
  const said = oneLine(message);
  if (code !== null && code.startsWith("bad_")) return `That can't be sent: ${said}`;
  return said !== "" ? said : "Can't reach the home lab. Nothing was changed.";
}

/**
 * The id the next Change uses (PRD rule 18): the one the last try used, when it never reached the companion (a door failure) and the model is the
 * same, so the companion sees one change however many times the captain confirms; after any answer, or for another model, a new one.
 */
export function nextModelId(prev: RequestMemo | null, model: string, last: "answered" | "door-failed" | null, mint?: () => string): RequestMemo {
  return nextRequestId(prev, "default-model", model, last, mint);
}

/** The line under the registry: when the default last changed, from what Kinas recorded. `format` is the caller's, so the words do not depend on the machine's zone. */
export function lastChangeLine(change: EngineHeaderView["model_changed"], format: (ms: number) => string): string | null {
  if (change == null) return null;
  return `Default changed from ${change.from ?? "unknown"} to ${change.to} on ${format(change.at)}`;
}

const MIN = 60_000;
const minutes = (n: number | null) => (n === null ? "unknown" : durationWords(n * MIN));

/** The engine's four limits, read-only: each its number and unit, or the word unknown (an absent field, from a reading before slice 10, is unknown too). */
export function limitRows(limits: EngineLimits | undefined): { id: keyof EngineLimits; label: string; value: string }[] {
  const n = (v: number | null | undefined) => (v === null || v === undefined ? "unknown" : String(v));
  return [
    { id: "local_sessions", label: "Local sessions at once", value: n(limits?.local_sessions) },
    { id: "corrections", label: "Corrections before escalating", value: n(limits?.corrections) },
    { id: "stuck_minutes", label: "Stuck after no activity and an idle model", value: minutes(limits?.stuck_minutes ?? null) },
    { id: "longest_task_minutes", label: "Longest task", value: minutes(limits?.longest_task_minutes ?? null) },
  ];
}
