// The factory's events on the companion (build spec §11.3 B, slice 11.2; PRD rules 18–21): after each reading the new events
// are derived (packages/factory), appended to `events.jsonl` in the state folder, and sent to the cloud store. The file only
// grows: a line is added once per task, event and time, and none is ever rewritten or removed. The cloud keeps each once too,
// so a restart can tell it the whole record again. A cloud that fails costs nothing: the events are in the file, and go next time.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { eventsFrom, ledgerEventsOf, weekStart, weeks, type AnswerEvent, type FactoryEvent, type View } from "@kinas/factory";
import { CloudError, type Cloud, type Summary } from "./cloud.ts";
import { loadSpans } from "./focus.ts";
import { dueTokens } from "./task-usage.ts";

export const EVENTS_FILE = "events.jsonl";
/** One call to the cloud carries at most this many (`cloud/convex/lib/factory.ts` MAX_EVENTS). */
const BATCH = 200;
const MAX_TASK = 128;
const MAX_PROJECT = 100;
const NAMES = new Set(["dispatched", "pr_ready", "merged", "cleaned_up", "held", "answered", "hold_closed", "red", "tokens"]);

export interface FactoryDeps {
  paths: { state: string };
  /** The cloud store, when this machine has one; without it the events are only kept. */
  cloud: Cloud | null;
  log: (line: string) => void;
  /** The fleet ledger from a cursor, or null when there is none (run.ts `ledgerSince`). */
  ledger: (cursor: { epoch: string; offset: number } | null) => { epoch: string; to: number; text: string } | null;
  /** The answers this companion delivered, as events (the new view names each task's project). */
  answers: (view: View) => AnswerEvent[];
  /** A finished task's tokens between two times, from its worktree's transcripts; null when there are none to count (task-usage.ts). */
  tokensFor?: (task: string, from: number, to: number) => number | null;
}

export interface FactoryState {
  loaded: boolean;
  seen: Set<string>;
  unsent: FactoryEvent[];
  prev: View | null;
  cursor: { epoch: string; offset: number } | null;
  /** Every event in the log, for the tasks whose tokens are due. */
  events: FactoryEvent[];
  /** Tasks whose tokens were asked for in this run: counted or not, a task is not asked again until a restart (the log says which were counted). */
  tried: Set<string>;
}

export const freshFactory = (): FactoryState => ({ loaded: false, seen: new Set(), unsent: [], prev: null, cursor: null, events: [], tried: new Set() });

const idOf = (e: FactoryEvent): string => `${e.task}\u0000${e.event}\u0000${e.at}`;

/** The summary's board and waiting items: all the factory reads of a reading. */
export function viewOf(s: Pick<Summary, "asOf" | "board" | "waiting">): View {
  return {
    asOf: s.asOf,
    board: s.board.map((t) => ({ task: t.task, project: t.project, word: t.word })),
    waiting: s.waiting.map((w) => ({ key: w.key, task: w.task, project: w.project, since: w.since })),
  };
}

/** The events among these lines; a line that is not one is skipped. */
function parseEvents(lines: string[]): FactoryEvent[] {
  const out: FactoryEvent[] = [];
  for (const line of lines) {
    try {
      const j = JSON.parse(line) as Record<string, unknown>;
      if (typeof j.task !== "string" || typeof j.project !== "string" || typeof j.event !== "string" || !NAMES.has(j.event) || !Number.isSafeInteger(j.at)) continue;
      out.push({ task: j.task, project: j.project, event: j.event as FactoryEvent["event"], at: j.at as number, ...(typeof j.value === "number" ? { value: j.value } : {}) });
    } catch {
      // not an event
    }
  }
  return out;
}

/** The events in the log; a line that is not one is skipped, and no file is no events. */
export function loadEvents(state: string): FactoryEvent[] {
  try {
    return parseEvents(readFileSync(join(state, EVENTS_FILE), "utf8").split("\n").filter((l) => l !== ""));
  } catch {
    return [];
  }
}

/** Add the events not yet in the log (by task, event and time), each as one whole line; returns the ones added. */
export function appendEvents(state: string, seen: Set<string>, events: FactoryEvent[]): FactoryEvent[] {
  const fresh: FactoryEvent[] = [];
  for (const e of events) {
    const id = idOf(e);
    if (seen.has(id)) continue;
    seen.add(id);
    fresh.push(e);
  }
  if (fresh.length > 0) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    appendFileSync(join(state, EVENTS_FILE), fresh.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
  }
  return fresh;
}

/** The `tokens` events now due: one per finished task, at the end of its hours, so telling it again makes the same event. */
function countTokens(deps: FactoryDeps, st: FactoryState, now: number): FactoryEvent[] {
  const count = deps.tokensFor;
  if (!count) return [];
  const out: FactoryEvent[] = [];
  for (const d of dueTokens(st.events, now, st.tried)) {
    st.tried.add(d.task);
    try {
      const value = count(d.task, d.from, d.to);
      if (value !== null) out.push({ task: d.task, project: d.project, event: "tokens", at: d.to, value });
    } catch {
      // a task whose transcripts cannot be read has no figure; the rest of the reading goes on
    }
  }
  return out;
}

const clamp = (e: FactoryEvent): FactoryEvent => ({ ...e, task: e.task.slice(0, MAX_TASK), project: e.project.slice(0, MAX_PROJECT) });

/** After one reading: derive, keep, and send. Never throws: a cloud that fails is logged by its status alone. */
export async function tendFactory(deps: FactoryDeps, view: View, st: FactoryState): Promise<void> {
  if (!st.loaded) {
    for (const e of loadEvents(deps.paths.state)) {
      st.seen.add(idOf(e));
      st.events.push(e);
      if (deps.cloud) st.unsent.push(e);
    }
    st.loaded = true;
  }
  let chunk: ReturnType<FactoryDeps["ledger"]> = null;
  try {
    chunk = deps.ledger(st.cursor);
  } catch {
    chunk = null;
  }
  const derived = eventsFrom(st.prev, view, chunk ? ledgerEventsOf(chunk.text) : [], deps.answers(view)).map(clamp);
  st.prev = view;
  if (chunk) st.cursor = { epoch: chunk.epoch, offset: chunk.to };
  const fresh = appendEvents(deps.paths.state, st.seen, derived);
  st.events.push(...fresh);
  fresh.push(...appendEvents(deps.paths.state, st.seen, countTokens(deps, st, view.asOf).map(clamp)));
  if (fresh.length > 0) {
    deps.log(`companion: factory ${fresh.length} new events`);
    if (deps.cloud) st.unsent.push(...fresh);
  }
  if (!deps.cloud || st.unsent.length === 0) return;
  try {
    while (st.unsent.length > 0) {
      const batch = st.unsent.slice(0, BATCH);
      await deps.cloud.appendFactory(batch);
      st.unsent.splice(0, batch.length);
    }
  } catch (e) {
    deps.log(`companion: cloud failed (${e instanceof CloudError ? e.status : "error"})`);
  }
}

/** The most events one bundle carries; the Mac takes the rest on its next one. */
export const CHUNK_CAP = 1000;

export interface FactoryChunk {
  /** The line this chunk begins at: the Mac's count, or 0 when the file is shorter than that (another file). */
  from: number;
  /** How many lines of the file it covers, counting any that were not events: the Mac's next count is `from + taken`. */
  taken: number;
  events: FactoryEvent[];
}

/** The events from line `from` of the log on, for `rpc bundle`: the log only grows, so the Mac's count is a place in it. */
export function chunkSince(state: string, from: number, cap = CHUNK_CAP): FactoryChunk {
  let text: string;
  try {
    text = readFileSync(join(state, EVENTS_FILE), "utf8");
  } catch {
    return { from: 0, taken: 0, events: [] };
  }
  const lines = text.split("\n").filter((l) => l !== "");
  const start = Number.isSafeInteger(from) && from >= 0 && from <= lines.length ? from : 0;
  const slice = lines.slice(start, start + cap);
  return { from: start, taken: slice.length, events: parseEvents(slice) };
}

// ---- the weeks for the phone (slice 12.2) ----

/** The weeks the phone's Factory tab shows: this many, ending with the current one. */
const WEEKS_SENT = 8;
/** The weeks are sent when they changed, and no more often than this. */
const WEEKS_MIN_GAP_MS = 60_000;

/** One week as the store holds it: figures only. The by-project rows and the plan are not sent; the tokens only as their one median. */
export type WeekOut = Omit<ReturnType<typeof weeks>[number], "byProject" | "planPeak">;

export interface WeeksPayload {
  v: 1;
  asOf: number;
  weeks: WeekOut[];
}

/** The eight weeks up to the one `now` falls in, counted from the events and the Mac's spans; oldest first. */
export function weeksPayloadOf(events: FactoryEvent[], spans: [number, number][], now: number, asOf: number): WeeksPayload {
  const counted = weeks(events, spans, [], weekStart(now), WEEKS_SENT);
  return {
    v: 1,
    asOf,
    weeks: counted.map(({ start, end, merged, mergedPrev, cycle, waiting, neededYou, wentRed, away, tokensPerTask }) => ({ start, end, merged, mergedPrev, cycle, waiting, neededYou, wentRed, away, tokensPerTask })),
  };
}

export interface WeeksState {
  hash: string | null;
  at: number;
}

export const freshWeeks = (): WeeksState => ({ hash: null, at: 0 });

/** After a reading: count the weeks from what is on disk, and send them when they differ from what was last sent. */
export async function tendWeeks(deps: FactoryDeps, st: WeeksState, now: number): Promise<void> {
  if (!deps.cloud || now - st.at < WEEKS_MIN_GAP_MS) return;
  const events = loadEvents(deps.paths.state);
  if (events.length === 0) return;
  const payload = weeksPayloadOf(events, loadSpans(deps.paths.state), now, now);
  const hash = createHash("sha256").update(JSON.stringify(payload.weeks)).digest("hex");
  if (hash === st.hash) return;
  try {
    await deps.cloud.replaceWeeks(payload);
    st.hash = hash;
    st.at = now;
  } catch (e) {
    st.at = now;
    deps.log(`companion: cloud failed (${e instanceof CloudError ? e.status : "error"})`);
  }
}
