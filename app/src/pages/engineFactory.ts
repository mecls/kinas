import { durationWords, weekEnd, weekLabel, weekStart, weekTitle } from "@kinas/factory";
import type { EngineFactory, EngineFactoryTask } from "../api.ts";
import { escalationWhy } from "../crew/engine.ts";
import { completedIn, inWeek, stamp } from "../crew/engineWeek.ts";
import { hasUnknownTokens, tokenFigures, type UsageFigure } from "../usage/engineUsage.ts";
import { chosenStart } from "./factory.ts";

// The Factory page on the Hermes engine (DESIGN.md 1.15, slice 10; PRD rules 7, 11, 16; build spec §24 D6; mockup factory.html): the week's numbers from
// the engine's own tasks (`crew_engine_factory`), counted with `@kinas/factory`'s weeks. Pure: the page only draws. A figure that is not known is the
// word unknown or not reported, never zero, and a total of tokens that mixes reported and estimated is two lines (usage/engineUsage.ts).

export const EMPTY_WEEK_LINE = "Nothing yet this week. The numbers fill in as the first tasks finish.";
export const COST_LINE = "Cost per task: not reported";
export const REGRESSIONS_LINE = "Regressions: not shown. The engine has no source for them yet.";

export type FigureKey = "completed" | "merged" | "first-run" | "average" | "waiting" | "failed" | "corrections";

export interface FigureView {
  key: FigureKey;
  title: string;
  value: string;
  unit: string;
  detail: string;
}

export interface ModelRowView {
  model: string;
  where: "local" | "cloud";
  tasks: string;
  firstRun: string;
  /** Tokens by source: one figure for each, never added together. */
  tokens: UsageFigure[];
  /** Some task of this model has tokens with no known source: the page says the word unknown beside the figures. */
  tokensUnknown: boolean;
}

export interface EscalationView {
  id: string;
  project: string;
  reason: string;
  at: number;
}

export interface EngineFactoryView {
  current: boolean;
  label: string;
  title: string;
  caption: string;
  canNewer: boolean;
  canOlder: boolean;
  /** Nothing finished this week and nothing was escalated: the page says so in one line and draws no numbers. */
  empty: boolean;
  emptyLine: string;
  figures: FigureView[];
  /** Local against cloud, in one sentence. */
  where: string;
  models: ModelRowView[];
  escalations: EscalationView[];
  costLine: string;
  regressionsLine: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** How long a task took: from when it was asked for to its end. Null without both, or when the end is before the start: never from `first_seen_at`, which is when the Mac saw it. */
function took(t: EngineFactoryTask): number | null {
  if (t.requested_at === null || t.ended_at === null || t.ended_at < t.requested_at) return null;
  return t.ended_at - t.requested_at;
}

/** The mean of the durations that can be known; null when none can. */
function mean(tasks: readonly EngineFactoryTask[]): number | null {
  const known = tasks.map(took).filter((d): d is number => d !== null);
  return known.length === 0 ? null : known.reduce((s, d) => s + d, 0) / known.length;
}

/** The average completion time as two lines: the local figure, and the cloud one with a note of what was left out. Never a zero it did not measure. */
function average(local: readonly EngineFactoryTask[], cloud: readonly EngineFactoryTask[]): { value: string; detail: string } {
  const all = [...local, ...cloud];
  const left = all.filter((t) => took(t) === null).length;
  if (all.length > 0 && left === all.length) return { value: "unknown", detail: "no start time recorded" };
  const side = (tasks: readonly EngineFactoryTask[], word: string) => {
    if (tasks.length === 0) return `no ${word} tasks`;
    const m = mean(tasks);
    return m === null ? `unknown ${word}` : `${durationWords(m)} ${word}`;
  };
  const note = left > 0 ? ` · ${plural(left, "task", "tasks")} without a start time left out` : "";
  return { value: side(local, "local"), detail: `${side(cloud, "cloud")}${note}` };
}

function waiting(done: readonly EngineFactoryTask[]): { value: string; detail: string } {
  const known = done.filter((t) => t.waiting_ms !== null);
  const missing = done.length - known.length;
  const total = known.reduce((s, t) => s + (t.waiting_ms ?? 0), 0);
  if (done.length > 0 && known.length === 0) return { value: "unknown", detail: `${plural(missing, "task's waiting time is", "tasks' waiting times are")} unknown` };
  if (missing > 0) return { value: `at least ${durationWords(total)}`, detail: `${plural(missing, "task's waiting time is", "tasks' waiting times are")} unknown` };
  return { value: durationWords(total), detail: `across ${plural(done.length, "task", "tasks")}` };
}

export function engineFactoryView(data: EngineFactory, now: number, offset: number, clock: (ms: number) => string): EngineFactoryView {
  const start = chosenStart(now, offset);
  const end = weekEnd(start);
  const done = completedIn(data.tasks, start, end);
  const inThisWeek = data.tasks.filter((t) => inWeek(t, start, end));
  const merged = done.filter((t) => t.outcome === "merged");
  const failed = done.filter((t) => t.outcome === "failed");
  const firstRun = done.filter((t) => t.first_run_success);
  const local = done.filter((t) => t.model_kind === "local");
  const cloud = done.filter((t) => t.model_kind === "cloud");
  const avg = average(local, cloud);
  const fixes = done.reduce((s, t) => s + t.corrections, 0);
  const wait = waiting(done);
  const escalations = inThisWeek
    .filter((t) => t.escalation !== null)
    .sort((a, b) => a.escalation!.at - b.escalation!.at)
    .map((t) => ({ id: t.id, project: t.project, reason: escalationWhy(t.escalation!.reason), at: t.escalation!.at }));

  const groups = new Map<string, { model: string; where: "local" | "cloud"; tasks: EngineFactoryTask[] }>();
  for (const t of done) {
    const model = t.model ?? "unknown model";
    const key = `${model}\u0000${t.model_kind}`;
    const g = groups.get(key) ?? { model, where: t.model_kind, tasks: [] };
    g.tasks.push(t);
    groups.set(key, g);
  }
  const models = [...groups.values()]
    .sort((a, b) => a.model.localeCompare(b.model) || a.where.localeCompare(b.where))
    .map((g) => ({
      model: g.model,
      where: g.where,
      tasks: String(g.tasks.length),
      firstRun: `${g.tasks.filter((t) => t.first_run_success).length} of ${g.tasks.length}`,
      tokens: tokenFigures(g.model, g.tasks, `factory:${g.model}:${g.where}`),
      tokensUnknown: hasUnknownTokens(g.tasks),
    }));

  const caption = data.as_of === null ? "reading…" : data.fresh ? `as of ${clock(data.as_of)} · from the engine's tasks` : `as of ${clock(data.as_of)} · stale`;
  const earliest = data.tasks.reduce((m, t) => Math.min(m, stamp(t)), Infinity);
  return {
    current: offset === 0,
    label: weekLabel(start, end),
    title: weekTitle(offset === 0),
    caption,
    canNewer: offset > 0,
    canOlder: Number.isFinite(earliest) && earliest < start,
    empty: done.length === 0 && escalations.length === 0,
    emptyLine: EMPTY_WEEK_LINE,
    figures: [
      { key: "completed", title: "Tasks completed", value: String(done.length), unit: done.length === 1 ? "task" : "tasks", detail: "merged, closed or failed" },
      { key: "merged", title: "Merged", value: String(merged.length), unit: merged.length === 1 ? "task" : "tasks", detail: "the pull request landed" },
      { key: "first-run", title: "First-run success", value: `${firstRun.length} of ${done.length}`, unit: "", detail: "passed its tests with no correction" },
      { key: "average", title: "Average completion time", value: avg.value, unit: "", detail: avg.detail },
      { key: "waiting", title: "Time waiting for your decisions", value: wait.value, unit: "", detail: wait.detail },
      { key: "failed", title: "Failed tasks", value: String(failed.length), unit: failed.length === 1 ? "task" : "tasks", detail: "ended without a pull request" },
      { key: "corrections", title: "Corrections", value: String(fixes), unit: "", detail: done.length === 0 ? "none" : `${Number((fixes / done.length).toFixed(1))} a task` },
    ],
    where: `${plural(done.length, "task", "tasks")}: ${local.length} local, ${cloud.length} went to a cloud model.`,
    models,
    escalations,
    costLine: COST_LINE,
    regressionsLine: REGRESSIONS_LINE,
  };
}
