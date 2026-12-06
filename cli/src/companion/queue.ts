// The line for the one local model (PRD rule 8): a place, and an honest estimate that is only ever an estimate. Pure.

import type { KanbanCard } from "./kanban.ts";

/** Who waits for the local model: ready cards on the local lane, by priority (higher first), then age, then id. */
export function queuePosition(cards: readonly KanbanCard[], id: string): number | null {
  const line = cards
    .filter((c) => c.assignee === "pi-local" && c.status === "ready")
    .sort((a, b) => b.priority - a.priority || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const at = line.findIndex((c) => c.id === id);
  return at < 0 ? null : at + 1;
}

/** Seconds until a card at `position` starts: its place times the median of the recent local tasks' durations. Three samples or fewer-than-three means no estimate. */
export function waitEstimate(position: number, recentSeconds: readonly number[]): number | null {
  if (!Number.isInteger(position) || position < 1 || recentSeconds.length < 3) return null;
  const sorted = [...recentSeconds].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(position * median);
}
