import type { AllowlistChange } from "../api.ts";

// The cloud allow-list card in Settings (PRD rule 6; DESIGN.md 1.15). Hermes thinks at a cloud provider, so a project on this list
// may have its task text and code excerpts sent there. Removing a project is safe and takes one press; adding one takes two, the
// second naming what it allows. Pure, so allowlist.test.ts holds what each button does and the card is only drawing.

export const ALLOWLIST_NOTE =
  "Hermes thinks at a cloud provider: a project on this list may have its task text and code excerpts sent there. Nothing from any other project leaves the lab.";
export const ADD_LABEL = "Add to the allow-list";
export const CONFIRM_LABEL = "Confirm: its task text and code may then go to a cloud model";

/** The Mac's known project folders that are not on the list yet, each once, sorted. */
export function addable(known: readonly string[], allowlist: readonly string[]): string[] {
  const on = new Set(allowlist);
  return [...new Set(known)].filter((p) => !on.has(p)).sort((a, b) => a.localeCompare(b));
}

/** Where Add is: not asked yet, or asked once for one project. */
export type AddStep = { step: "idle" } | { step: "confirm"; project: string };
export const IDLE: AddStep = { step: "idle" };

/** The step as the chosen project sees it: a confirmation belongs to the project it was asked for, and choosing another ends it. */
export const shownStep = (step: AddStep, project: string | null): AddStep => (step.step === "confirm" && step.project === project ? step : IDLE);

/** A press on Add: the first asks for confirmation and calls nothing; the second, on the same offered project, calls the door to switch it on. */
export function pressAdd(step: AddStep, project: string | null, offered: readonly string[]): { step: AddStep; call: { project: string; on: true } | null } {
  if (project === null || !offered.includes(project)) return { step: IDLE, call: null };
  if (shownStep(step, project).step === "confirm") return { step: IDLE, call: { project, on: true } };
  return { step: { step: "confirm", project }, call: null };
}

/** The Add button: its label says what a press will do, and it is off with nothing chosen or while a change is on its way. */
export function addButton(step: AddStep, project: string | null, busy: boolean): { label: string; disabled: boolean; kind: "primary" | "secondary" } {
  const confirming = shownStep(step, project).step === "confirm";
  return { label: confirming ? CONFIRM_LABEL : ADD_LABEL, disabled: project === null || busy, kind: confirming ? "primary" : "secondary" };
}

/** A press on Remove: one press, no confirm step; null for a project that is not on the list. */
export const pressRemove = (project: string, allowlist: readonly string[]): { project: string; on: false } | null => (allowlist.includes(project) ? { project, on: false } : null);

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);

/** What the companion's answer says on the card: its own sentence for a refusal, in the problem style; a short line for the rest. */
export function changeLine(c: AllowlistChange, project: string, on: boolean): { text: string; error: boolean } {
  if (c.outcome === "changed") return { text: on ? `${project} added to the allow-list` : `${project} removed from the allow-list`, error: false };
  if (c.outcome === "unchanged") return { text: on ? `${project} is already on the allow-list` : `${project} is already off the allow-list`, error: false };
  const why = c.why === null ? "" : oneLine(c.why);
  return { text: why !== "" ? why : c.reason ? `Hermes refused that change (${oneLine(c.reason)}).` : "Hermes refused that change.", error: true };
}

/** How long a reply may stand in for the reading: the companion rewrites its reading every 15 s, so a minute is generous and never stale for long. */
export const ALLOW_REPLY_MS = 60_000;

/** The list a change's answer carried (the new full list), with when it came and what the reading said then. */
export interface AllowReply {
  list: string[];
  at: number;
  readingAtThatTime: string[];
}

/** A reply from an answer that held (changed or unchanged); a refusal carries an empty list and makes none, and with no reading there is nothing to overlay. */
export function replyFrom(c: AllowlistChange, reading: readonly string[] | undefined, now: number): AllowReply | null {
  if (c.outcome === "refused" || reading === undefined) return null;
  return { list: [...c.allowlist], at: now, readingAtThatTime: [...reading] };
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** The reply, if it still stands: the reading has not changed since it came, it is under a minute old, and the engine has a reading at all. Otherwise null — the reading wins, for good. */
export function settleReply(reading: readonly string[] | undefined, reply: AllowReply | null, now: number): AllowReply | null {
  if (reply === null || reading === undefined) return null;
  if (now - reply.at >= ALLOW_REPLY_MS || !same(reading, reply.readingAtThatTime)) return null;
  return reply;
}

/**
 * The allow-list in force, for the Settings card and the New task sheet alike: the reply's list while the reading is what it was when the
 * reply came (the reading lags a change by up to 15 s), and the reading once it changes or a minute passes. Undefined with no reading: the
 * engine is Firstmate. A reading that changes and then changes back needs `settleReply` to have dropped the reply when it first changed.
 */
export function effectiveAllowlist(reading: readonly string[] | undefined, reply: AllowReply | null, now: number): string[] | undefined {
  if (reading === undefined) return undefined;
  return [...(settleReply(reading, reply, now)?.list ?? reading)];
}
