// The runner's live state for the one card it holds, as `status.json` (ADR 0034). The runner writes it; the companion reads
// it to tell working from waiting for the model from stuck (PRD rules 8 and 9). Kanban keeps the lifecycle; this keeps the activity.

import { int, nullable, run, shape, str, valid, word, lit } from "./check.ts";
import { validCardId } from "./ids.ts";
import { LANES, type Lane } from "./words.ts";

export const RUNNER_PHASES = ["idle", "claimed", "waiting-model", "working", "testing", "publishing"] as const;
export type RunnerPhase = (typeof RUNNER_PHASES)[number];

export interface RunnerStatus {
  v: 1;
  lane: Lane;
  /** The card the runner holds, or null when it holds none. */
  task: string | null;
  phase: RunnerPhase;
  /** The last event from the worker, in ms; null before the first. */
  last_event_at: number | null;
  /** The runner's own timer: it beats whether or not the worker says anything. */
  heartbeat_at: number;
  /** One scrubbed line. */
  activity: string;
}

const status = shape<RunnerStatus>({
  v: lit(1), lane: word(LANES), task: nullable(valid(validCardId, "a card id")), phase: word(RUNNER_PHASES),
  last_event_at: nullable(int), heartbeat_at: int, activity: str(300),
});

export function parseRunnerStatus(v: unknown): RunnerStatus | { refused: string } {
  return run(status, v);
}
