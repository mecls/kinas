import { cycleDetail, durationWords, figureWords, mergedDetail, shareWords, tokenWords, waitingDetail, weekEnd, weekLabel, weekStart, weekTitle, weeks, type FactoryEvent, type Week } from "@kinas/factory";

// The Factory page's model (DESIGN.md 1.14, slice 12; PRD rules 18–21): what the page says for a week, counted by
// `packages/factory` from the events and the focus spans the Mac keeps. Pure: the page only draws it.

/** What `crew_factory_data` (crew/engine_cutover.rs, the guarded twin of `factory_data` in crew/factory.rs) hands the webview. */
export interface FactoryData {
  events: FactoryEvent[];
  spans: [number, number][];
  /** When the crew reader last read, and whether its last attempt worked. */
  as_of: number | null;
  fresh?: boolean;
}

export interface FigureView {
  key: "merged" | "cycle" | "waiting";
  title: string;
  value: string;
  unit: string;
  detail: string;
}

export interface ProjectRowView {
  project: string;
  merged: string;
  cycle: string;
  waiting: string;
  needed: string;
  red: string;
  away: string;
  tokens: string;
}

export interface WeekRowView {
  start: number;
  label: string;
  merged: string;
  cycle: string;
  waiting: string;
  red: string;
  away: string;
  tokens: string;
  selected: boolean;
}

export interface FactoryView {
  empty: boolean;
  emptyLine: string;
  emptyAction: string;
  current: boolean;
  label: string;
  title: string;
  caption: string;
  canNewer: boolean;
  canOlder: boolean;
  figures: FigureView[];
  projects: ProjectRowView[];
  weeks: WeekRowView[];
}

const EMPTY_LINE = "The factory counts from Firstmate's fleet ledger, and it is off.";
const EMPTY_ACTION = "Turn on the fleet ledger by asking the first mate.";
/** The list under the figures. */
export const WEEKS_SHOWN = 8;

const unitOf = (value: string, unit: string): string => (value === "—" ? "" : unit);

/** The week `offset` weeks before the current one, `now` being the page's clock. */
export function chosenStart(now: number, offset: number): number {
  let start = weekStart(now);
  for (let i = 0; i < offset; i++) start = weekStart(start - 1);
  return start;
}

function rowOf(w: Week["byProject"][number]): ProjectRowView {
  return {
    project: w.project,
    merged: String(w.merged),
    cycle: figureWords(w.cycle.median, durationWords),
    waiting: figureWords(w.waiting.median, durationWords),
    needed: shareWords(w.neededYou),
    red: shareWords(w.wentRed),
    away: shareWords(w.away),
    tokens: figureWords(w.tokensPerTask, tokenWords),
  };
}

export function factoryView(data: FactoryData, now: number, offset: number, clock: (ms: number) => string): FactoryView {
  const start = chosenStart(now, offset);
  const all = weeks(data.events, data.spans, [], start, WEEKS_SHOWN);
  const week = all[all.length - 1]!;
  const first = data.events.reduce((m, e) => Math.min(m, e.at), Infinity);
  const merged = String(week.merged);
  const cycle = figureWords(week.cycle.median, durationWords);
  const waiting = figureWords(week.waiting.median, durationWords);
  const caption = data.as_of === null ? "reading…" : data.fresh === false ? `as of ${clock(data.as_of)} · stale` : `as of ${clock(data.as_of)} · from the fleet ledger`;
  return {
    empty: data.events.length === 0,
    emptyLine: EMPTY_LINE,
    emptyAction: EMPTY_ACTION,
    current: offset === 0,
    label: weekLabel(week.start, week.end),
    title: weekTitle(offset === 0),
    caption,
    canNewer: offset > 0,
    canOlder: Number.isFinite(first) && start > weekStart(first),
    figures: [
      { key: "merged", title: "Merged", value: merged, unit: week.merged === 1 ? "task" : "tasks", detail: mergedDetail(week.mergedPrev) },
      { key: "cycle", title: "Cycle time", value: cycle, unit: unitOf(cycle, "median"), detail: cycleDetail(week.cycle) },
      { key: "waiting", title: "Waiting on you", value: waiting, unit: unitOf(waiting, "median"), detail: waitingDetail(week.waiting) },
    ],
    projects: week.byProject.map(rowOf),
    weeks: [...all].reverse().map((w) => ({
      start: w.start,
      label: weekLabel(w.start, w.end),
      merged: String(w.merged),
      cycle: figureWords(w.cycle.median, durationWords),
      waiting: figureWords(w.waiting.median, durationWords),
      red: shareWords(w.wentRed),
      away: shareWords(w.away),
      tokens: figureWords(w.tokensPerTask, tokenWords),
      selected: w.start === week.start,
    })),
  };
}

/** The end of the current week: the page asks the core for every event before it. */
export const readUntil = (now: number): number => weekEnd(weekStart(now));
