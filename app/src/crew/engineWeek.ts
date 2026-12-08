import type { EngineFactoryTask } from "../api.ts";

// Which week a Hermes task belongs to (build spec §24 D5, D6). The weeks themselves are `@kinas/factory`'s (weekStart, weekEnd): Monday 00:00 to
// the next, in the captain's zone. A task that ended belongs to the week it ended in; one still open, to the week the engine first saw it.

/** The moment that places a task in a week. */
export const stamp = (t: EngineFactoryTask): number => (t.outcome !== "open" && t.ended_at !== null ? t.ended_at : t.first_seen_at);

/** Whether the task belongs to the week [start, end). */
export const inWeek = (t: EngineFactoryTask, start: number, end: number): boolean => stamp(t) >= start && stamp(t) < end;

/** The tasks that finished in the week (merged, closed or failed): what the Factory's numbers count. */
export const completedIn = (tasks: readonly EngineFactoryTask[], start: number, end: number): EngineFactoryTask[] => tasks.filter((t) => t.outcome !== "open" && inWeek(t, start, end));
