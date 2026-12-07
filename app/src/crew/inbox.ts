import type { AnswerOutcome, CrewAnswered, CrewDecision, CrewSnapshot, SentAnswer } from "../api.ts";
import { clock } from "./detail.ts";
import { approveOff } from "./engine.ts";

// The Inbox's words (build spec §4 Inbox page; DESIGN.md 1.7; mockup inbox.html): pure, so inbox.test.ts holds them.

export interface InboxGroups {
  /** A worker's open decision, keyed. */
  decisions: CrewDecision[];
  /** A task Firstmate holds for the captain, keyed by its own id. */
  held: CrewDecision[];
  /** Information only (slice 9): never counted, never answered. */
  reconcile: string[];
}

/**
 * Why Approve is off for a decision, or null: only for a ready decision of the Hermes engine (its key names the tested commit), and only by the
 * engine's own facts for that task. The companion refuses the same things again at the moment of the merge; this is the captain seeing it first.
 */
export function approveOffFor(c: CrewSnapshot, d: CrewDecision): string | null {
  if (!/^ready-[0-9a-f]{40}$/.test(d.key)) return null;
  const engine = c.tasks.find((t) => t.id === d.task_id)?.engine;
  return engine ? approveOff(engine) : null;
}

/** Rust sends the open decisions newest first; the groups keep that order. */
export function inboxGroups(c: CrewSnapshot): InboxGroups {
  return {
    decisions: c.decisions.filter((d) => d.verb !== "captain-hold"),
    held: c.decisions.filter((d) => d.verb === "captain-hold"),
    reconcile: c.reconcile,
  };
}

/** "Copied 15:02 — paste it into the first mate's pane", or null before a copy. */
export function copiedText(copiedAt: number | null): string | null {
  return copiedAt === null ? null : `Copied ${clock(copiedAt)} — paste it into the first mate's pane`;
}

/**
 * With the agents on a Linux machine (slice 6.2; DESIGN.md 1.14): `Answered from the Mac at 14:05`, then `· read by the
 * first mate at 14:06`; null before an answer is delivered.
 */
export function answeredText(a: CrewAnswered | null): string | null {
  if (a === null) return null;
  const read = a.read_at === null ? "" : ` · read by the first mate at ${clock(a.read_at)}`;
  return `Answered from the ${a.from === "mac" ? "Mac" : "phone"} at ${clock(a.at)}${read}`;
}

/** The first mate's reply, on its own line under the answered one: `The first mate: <reply>`. */
export function replyText(a: CrewAnswered | null): string | null {
  return a?.reply ? `The first mate: ${a.reply}` : null;
}

/** The toast after a note (build spec §4): a delivery says so plainly; anything else is said in `--danger`. */
export function sentNotice(s: SentAnswer): { text: string; error: boolean } {
  switch (s.outcome) {
    case "delivered":
      return { text: s.woken ? "Sent to the first mate" : "Sent to the first mate — the first mate reads it at its next turn", error: false };
    case "already":
      return { text: s.answered_at === null ? "Already answered" : `Already answered at ${clock(s.answered_at)}`, error: true };
    case "not_open":
      return { text: "No longer waiting", error: true };
    case "unreachable":
      return { text: `Not delivered: ${s.why ?? "can't reach the Linux machine"}`, error: true };
  }
}

/** Whether the box closes: the question has its answer, or no longer waits. A door that failed keeps the words for a
 * resend, which Rust sends under the same request id (point 4). */
export const sentDone = (o: AnswerOutcome): boolean => o !== "unreachable";

/** "just now", "12 min ago", "5 h ago", "2 d ago". */
export function ageText(openedAt: number, now: number): string {
  const min = Math.max(0, Math.floor((now - openedAt) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** The task's title as filed, else its id. */
export const titleOf = (d: CrewDecision) => d.task_title ?? d.task_id;

/** A held item's quiet line (1.12): `Held for you · <title> · PR #12 · <age>`, the PR only when Firstmate names one. */
export const heldLine = (d: CrewDecision, now: number): string =>
  `Held for you · ${titleOf(d)}${d.pr_number !== null ? ` · PR #${d.pr_number}` : ""} · ${ageText(d.opened_at, now)}`;

/**
 * The Reconcile group's rows, in Rust's order, each with a key of its own. Rust prefixes a line with the task's title,
 * so two tasks of one title with the same trouble read the same; keyed by the line alone, React would draw one on top
 * of the other.
 */
export const reconcileRows = (lines: readonly string[]): { key: string; line: string }[] => lines.map((line, i) => ({ key: `${i}:${line}`, line }));
