import type { CrewTask, EngineDecision, EngineHeaderView, EngineTaskView, FeedLine } from "../api.ts";

// The Crew page's rules for the Hermes engine (DESIGN.md 1.15; PRD rules 3, 4, 7, 8, 9, 16, 17). Pure, so engine.test.ts holds
// them. The lab decides every status word and Rust maps it; what is here only turns the engine's facts into the card's words.
// A fact the lab could not give is null and is drawn as the word unknown: never as zero, never as blank.

export type Tone = "ok" | "warn" | "danger";

const SUFFIX = ["th", "st", "nd", "rd"];
/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th, 21st. */
export function ordinal(n: number): string {
  const v = n % 100;
  return `${n}${SUFFIX[(v - 20) % 10] ?? SUFFIX[v] ?? SUFFIX[0]}`;
}

function span(seconds: number): string {
  const min = Math.max(1, Math.round(seconds / 60));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${String(min % 60)} min` : ""}`;
}

/** "waiting for the model · 1st · est. wait ~35 min (estimate)" (PRD rule 8): only for a card that waits on the model. */
export function waitText(e: EngineTaskView): string | null {
  const waiting = e.lab_word === "queued" || e.lab_word === "waiting-model";
  if (!waiting) return null;
  const parts = ["waiting for the model"];
  if (e.queue_position !== null) parts.push(ordinal(e.queue_position));
  if (e.queue_position !== null && e.wait_estimate_s !== null) parts.push(`est. wait ~${span(e.wait_estimate_s)} (estimate)`);
  return parts.join(" · ");
}

const after = ["reviewing", "ready", "worker-says-done", "merged"];

/** The tests tag (PRD rule 4): the counts, `tests: not run` in the warning tone, or `tests: unknown` once the work claims to be over. */
export function testsTag(e: EngineTaskView): { text: string; tone: Tone } | null {
  const n = (v: number | null) => (v === null ? "unknown" : String(v));
  switch (e.tests.state) {
    case "passed":
      return { text: `tests ${n(e.tests.passed)} passed · ${n(e.tests.failed)} failed`, tone: "ok" };
    case "failed":
      return { text: `tests ${n(e.tests.passed)} passed · ${n(e.tests.failed)} failed`, tone: "danger" };
    case "not-run":
      // The warning is for a worker that says it is done with no test run (PRD rule 4); before that the tests have not been asked for.
      return after.includes(e.lab_word) ? { text: "tests: not run", tone: "warn" } : { text: "tests: not run yet", tone: "ok" };
    default:
      return after.includes(e.lab_word) ? { text: "tests: unknown", tone: "warn" } : null;
  }
}

/** The runner's own security checks: a flag warns and a failure is danger; a pass says nothing on the card. */
export function securityTag(e: EngineTaskView): { text: string; tone: Tone } | null {
  if (e.security.state === "flagged") return { text: "security: flagged", tone: "warn" };
  if (e.security.state === "failed") return { text: "security: failed", tone: "danger" };
  return null;
}

/** Why Approve is off, or null when it may be on: a worker's word is never enough (PRD rule 4, AC-4). A flagged check shows at Approve and does not block it. */
export function approveOff(e: EngineTaskView): string | null {
  if (e.tests.state === "not-run") return "The tests were not run.";
  if (e.tests.state === "failed") return "The tests failed.";
  if (e.tests.state !== "passed") return "There is no test result.";
  if (e.security.state === "failed") return "A security check failed.";
  // The task's own sandbox was proven or it was not: "unknown" is not a yes (the merge gate in the companion refuses it too).
  if (e.sandbox !== "bwrap") return "The worker's sandbox was not proven.";
  return null;
}

/** Whether the decision has left the Inbox: merged, already merged, or no longer the one on the card. A refusal keeps it, so the captain can try again. */
export const decideDone = (d: EngineDecision): boolean => d.outcome !== "refused";

/** The toast for an Approve on the Hermes engine: the companion's own sentence for a refusal, a short word for each other outcome. */
export function decideNotice(d: EngineDecision): { text: string; error: boolean } {
  switch (d.outcome) {
    case "delivered":
      return { text: "Merged", error: false };
    case "already":
      return { text: "Already merged", error: false };
    case "not_open":
      return { text: "That changed since you looked: look at it again before approving", error: true };
    case "refused":
      return { text: d.why ? `Not merged: ${d.why}` : "Not merged", error: true };
  }
}

export const kindTag = (e: EngineTaskView): "local" | "cloud" => e.model_kind;

export function correctionsText(n: number): string | null {
  return n <= 0 ? null : n === 1 ? "1 correction" : `${n} corrections`;
}

const WHY: Record<string, string> = {
  "corrections-limit": "the correction limit was reached",
  "local-failed": "the local model could not finish it",
  "too-large": "the task was too large for the local model",
  "model-unavailable": "the local model was unavailable",
};

/**
 * Every escalation is visible, with its reason or the word unknown (PRD rule 7). A reason this Kinas has no words for is unknown too, and never
 * shown raw. The captain's own press is said as theirs: "sent to a cloud model by you".
 */
export function escalationText(e: EngineTaskView): string | null {
  if (e.escalation === null) return null;
  const reason = e.escalation.reason;
  if (reason === "captain") return "sent to a cloud model by you";
  return `sent to a cloud model: ${escalationWhy(reason)}`;
}

/** An escalation's reason in words, for the card and for the Factory's list alike: the captain's own press is said as theirs, a reason Kinas has no words for is unknown, never shown raw. */
export function escalationWhy(reason: string | null): string {
  if (reason === "captain") return "you sent it";
  return reason === null ? "reason unknown" : (WHY[reason] ?? "reason unknown");
}

/** The longest note the companion keeps of Hermes's advisory review. */
const ADVISORY_NOTE_MAX = 600;
const ADVISORY_WORD: Record<string, string> = { consistent: "consistent", concerns: "has concerns", pending: "waiting" };

/**
 * Hermes's advisory review, as the panel says it (build spec §22 D7; PRD rule 4, AC-4): always labelled advisory, its word and its note. Null when
 * there is no review, and then nothing is drawn. Nothing here feeds `approveOff`: the review never turns Approve on or off.
 */
export function advisoryView(e: EngineTaskView): { line: string; note: string | null } | null {
  if (e.advisory === "none") return null;
  const note = e.advisory_note?.trim().slice(0, ADVISORY_NOTE_MAX).trim() ?? "";
  return { line: `Hermes (advisory): ${ADVISORY_WORD[e.advisory] ?? "unknown"}`, note: note === "" ? null : note };
}

const count = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Tokens, with whether the provider reported them or Kinas estimated them (PRD rule 16); never a bare number. */
export function tokensText(e: EngineTaskView): string {
  if (e.tokens.in === null || e.tokens.out === null || e.tokens.source === "unknown") return "tokens unknown";
  return `${count(e.tokens.in)} in · ${count(e.tokens.out)} out · ${e.tokens.source}`;
}

/** Hermes's card (PRD §4): its status, what it is working on, and the sign-in's days left from seven days before. */
export const WARN_DAYS = 7;

/** What the Crew card and Home's alert say of an engine that is not the pinned release: one sentence, so the two cannot disagree. */
export const unpinnedText = (h: EngineHeaderView): string => `Hermes ${h.version ?? "unknown"} is not the release this Kinas reads`;

export function hermesLine(h: EngineHeaderView, tasks: readonly CrewTask[]): {
  badge: "running" | "degraded" | "not-running";
  counts: string;
  problem: string | null;
  signIn: { text: string; tone: Tone } | null;
} {
  const own = tasks.filter((t) => t.engine);
  const open = own.filter((t) => t.word !== "done" && t.word !== "gone");
  const modelWaits = open.filter((t) => t.engine && waitText(t.engine) !== null).length;
  const needYou = open.filter((t) => t.word === "needs decision").length;
  const counts = open.length === 0 ? "no tasks" : [`${open.length} ${open.length === 1 ? "task" : "tasks"}`, modelWaits > 0 ? `${modelWaits} waiting on the model` : null, needYou > 0 ? `${needYou} waiting on you` : null].filter(Boolean).join(" · ");
  const failing = h.checks.find((c) => !c.ok);
  const problem = !h.pinned ? unpinnedText(h) : failing ? `${failing.id}: ${failing.why ?? "not ok"}` : null;
  const d = h.login_days_left;
  const signIn =
    d === null || d > WARN_DAYS
      ? null
      : d <= 0
        ? { text: "Hermes's sign-in has expired: sign in again", tone: "danger" as const }
        : { text: `Hermes's sign-in expires in ${d} ${d === 1 ? "day" : "days"}: sign in again`, tone: "warn" as const };
  return { badge: h.status === "up" ? "running" : h.status === "degraded" ? "degraded" : "not-running", counts, problem, signIn };
}

/** How many feed lines the panel keeps: the companion sends at most this many at once, and a panel shows a tail. */
export const FEED_MAX = 200;

/**
 * Folds one `crew_worker_log` answer into what the panel holds. The feed only grows, so an answer whose `next` is lower than the
 * held count is a new run's feed (a restart wrote a new file): it replaces what was held and never mixes with it.
 */
export function mergeFeed(held: { lines: FeedLine[]; next: number }, reply: { lines: FeedLine[]; next: number }): { lines: FeedLine[]; next: number } {
  const lines = reply.next < held.next ? reply.lines : [...held.lines, ...reply.lines];
  return { lines: lines.slice(-FEED_MAX), next: reply.next };
}

const FEED_LABEL: Record<FeedLine["kind"], string> = { prompt: "prompt", tool: "tool", text: "worker", test: "tests", note: "note", question: "question", state: "state" };
export const feedLabel = (k: FeedLine["kind"]): string => FEED_LABEL[k];

/** The clock time of a feed line, in the viewer's zone; a time that is not one reads as dashes, never as midnight. */
export function feedTime(at: number): string {
  if (!Number.isFinite(at)) return "--:--:--";
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
