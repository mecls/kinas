// A task's status word, decided once, here, from what the lab can see (the captain, 2026-12-06): the Mac and the phone draw the
// word and never derive it, and Firstmate's own derivation (the Mac's `word.rs`) is untouched. Pure. A missing input is the word
// `unknown`, never a best guess (the advisor's rule, build spec §11.0). The stuck numbers are architecture §8's, from the measured
// local speed: a prefill of a fresh session takes minutes and a busy model is never stuck (PRD rule 9, AC-8).

import type { Known, RunnerMetadata, RunnerStatus, TaskWord } from "@kinas/engine-contract";
import { latestLoop, type KanbanCard, type KanbanDetail } from "./kanban.ts";

export const STUCK = {
  /** No worker event for this long while the model is idle: the next request should have come seconds ago. */
  idleSilenceMs: 10 * 60_000,
  /** The same, when the lab cannot tell whether the model is busy: the longer, honest rule. */
  unknownSilenceMs: 25 * 60_000,
  /** The runner's own timer did not beat: the runner, not the worker, is gone. */
  heartbeatLostMs: 2 * 60_000,
} as const;

export interface WordInput {
  card: KanbanCard;
  detail: KanbanDetail | null;
  /** The newest review run's report, already judged by `parseRunnerMetadata`; null when there is none or it was refused. */
  meta: RunnerMetadata | null;
  /** The runner's status file, or null when there is none. */
  runner: RunnerStatus | null;
  model_busy: Known<boolean>;
  now: number;
}

const isPlanner = (c: KanbanCard) => c.assignee === "cto";

/** Whether a card is a task of its own. A planner's card whose work has been split into children is not: the children are. */
export function isShown(card: KanbanCard, detail: KanbanDetail | null): boolean {
  if (card.status === "archived") return false;
  if (isPlanner(card) && detail !== null && detail.children.length > 0 && card.status !== "blocked" && card.status !== "running") return false;
  return true;
}

export function taskWord(i: WordInput): TaskWord {
  const { card } = i;
  switch (card.status) {
    case "archived":
      return "closed";
    case "blocked":
      return "needs-you";
    case "triage":
    case "todo":
    case "scheduled":
    case "ready":
      // Hermes holds a card in triage after a second block of one kind: it needs the captain, and it is not waiting for the model.
      if (card.status === "triage" && i.detail !== null && latestLoop(i.detail) !== null) return "needs-you";
      return isPlanner(card) ? "planning" : "queued";
    case "done":
      return isPlanner(card) ? "closed" : i.meta?.pr ? "merged" : "closed";
    case "review":
      return reviewWord(i.meta);
    case "running":
      return isPlanner(card) ? "planning" : runningWord(i);
  }
}

function reviewWord(m: RunnerMetadata | null): TaskWord {
  if (m === null) return "reviewing";
  if (m.tests.state === "not-run") return "worker-says-done";
  if (m.tests.state === "failed" || m.security.state === "failed") return "failed";
  if (m.pr === null || m.tested_sha !== m.head_sha) return "reviewing";
  return "ready";
}

function runningWord(i: WordInput): TaskWord {
  const { card, runner, detail, now } = i;
  if (runner === null || runner.task !== card.id) return "unknown";
  const openRun = detail?.runs.some((r) => r.ended_at === null) ?? true;
  if (!openRun || runner.phase === "idle") return "interrupted";
  if (now - runner.heartbeat_at > STUCK.heartbeatLostMs) return "stuck";
  const since = runner.last_event_at ?? card.started_at ?? now;
  const silent = now - since;
  if (i.model_busy === false && silent > STUCK.idleSilenceMs) return "stuck";
  if (i.model_busy === "unknown" && silent > STUCK.unknownSilenceMs) return "stuck";
  switch (runner.phase) {
    case "testing":
    case "publishing":
      return "testing";
    case "waiting-model":
      return "waiting-model";
    default:
      return "working";
  }
}
