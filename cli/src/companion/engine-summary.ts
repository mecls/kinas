// What the phone is told of the Hermes engine (build spec §20 D4; ADR 0023, ADR 0035): the same summary the phone has always had, so the store's own word list
// does not change. Hermes's fifteen words are drawn in the phone's thirteen (the same grouping the Mac's page word makes); a decision is a waiting item; the
// allow-list's names go along, so the phone can offer New task. Everything that is text goes through the scrubber and the store's own caps: a title or a question
// may have been written by a model, and a model may name a path, a branch or a key.

import type { CrewReading, DecisionOut, TaskOut, TaskWord } from "@kinas/engine-contract";
import type { CrewWord } from "@kinas/commands/crew-words";
import { BOARD_CAP, CAPS, WAITING_CAP, clamp, type Summary, type SummaryItem, type SummaryTask } from "./cloud.ts";
import { scrub } from "./scrub.ts";

/** The phone's thirteen words (`packages/commands`' CrewWord; the store's validator lists the same). */
export const PHONE_WORDS = ["queued", "working", "needs decision", "blocked", "in review", "CI red", "PR open", "ready", "done", "failed", "paused", "unknown", "gone"] as const satisfies readonly CrewWord[];

/** One Hermes word as the phone says it. `needs-you` is a decision when the card asks a question and blocked when it is held with a reason. */
export function phoneWord(word: TaskWord, decision: DecisionOut["kind"] | null): CrewWord {
  switch (word) {
    case "queued":
      return "queued";
    case "planning":
    case "working":
    case "waiting-model":
    case "testing":
      return "working";
    case "reviewing":
    case "worker-says-done":
      return "in review";
    case "needs-you":
      return decision === "question" ? "needs decision" : "blocked";
    case "ready":
      return "ready";
    case "merged":
      return "done";
    case "closed":
      return "gone";
    case "failed":
      return "failed";
    case "interrupted":
    case "stuck":
      return "paused";
    case "unknown":
      return "unknown";
  }
}

const GONE: ReadonlySet<TaskWord> = new Set(["merged", "closed"]);

function checksOf(t: TaskOut): string | null {
  if (t.tests.state === "passed" && typeof t.tests.passed === "number") return `tests ${t.tests.passed} passed`;
  if (t.tests.state === "failed" && typeof t.tests.failed === "number") return `tests ${t.tests.failed} failed`;
  return null;
}

/** The phone's summary with the allow-list's names (an optional field of the store's validator: a phone that sees none offers no New task). `Summary` itself belongs to the Firstmate era and does not have it. */
export type EngineSummary = Summary & { allowlist: string[] };

/** A task's elapsed time is told in whole minutes: the phone shows minutes for work that takes hours, and a figure that moves every few seconds would be a store write every reading. */
const stepMinutes = (ms: number): number => Math.max(0, Math.floor(ms / 60_000)) * 60;

/** A host figure to the nearest ten, within 0 and 100 (see `stepMinutes`: a figure that moves every reading is a store write every reading). */
const tens = (n: number): number => Math.min(100, Math.max(0, Math.round(n / 10) * 10));

export interface EngineHost {
  cpu: number;
  memPct: number;
  diskPct: number;
}

export function summaryOfEngine(r: CrewReading, label: string, now: number, host: EngineHost): EngineSummary {
  const kindOfTask = new Map<string, DecisionOut["kind"]>();
  for (const d of r.decisions) kindOfTask.set(d.task, d.kind);
  const projectOf = new Map(r.tasks.map((t) => [t.id, t.project]));
  const titleOf = new Map(r.tasks.map((t) => [t.id, t.title]));
  const runOf = new Map(r.workers.filter((w) => w.ended_at === null).map((w) => [w.task, w]));

  const board: SummaryTask[] = r.tasks
    .filter((t) => !GONE.has(t.word))
    .slice(0, BOARD_CAP)
    .map((t) => {
      const run = runOf.get(t.id);
      return {
        task: t.id,
        project: clamp(t.project, CAPS.project),
        title: clamp(scrub(t.title).trim(), CAPS.title) || "untitled",
        word: phoneWord(t.word, kindOfTask.get(t.id) ?? null),
        kind: t.kind,
        harness: run !== undefined && run.harness !== "unknown" ? clamp(run.harness, CAPS.harness) : null,
        elapsedS: run !== undefined ? stepMinutes(now - run.started_at) : null,
        pr: t.pr === null ? null : t.pr.number,
        checks: checksOf(t),
      };
    });

  const waiting: SummaryItem[] = r.decisions.slice(0, WAITING_CAP).map((d) => ({
    key: clamp(d.key, CAPS.key),
    task: d.task,
    project: clamp(projectOf.get(d.task) ?? "unknown", CAPS.project),
    title: clamp(scrub(titleOf.get(d.task) ?? "").trim(), CAPS.title) || "untitled",
    question: clamp(scrub(d.summary).trim(), CAPS.question),
    recommendation: null,
    since: d.opened_at,
  }));

  const words = board.map((t) => t.word);
  const count = (w: CrewWord) => words.filter((x) => x === w).length;
  return {
    v: 1,
    asOf: r.at,
    label,
    board,
    waiting,
    counts: { tasks: board.length, working: count("working"), waiting: waiting.length, blocked: count("blocked"), inReview: count("in review") },
    usage: { planWeekPct: null, planSessionPct: null },
    host: { cpu: tens(host.cpu), memPct: tens(host.memPct), diskPct: tens(host.diskPct) },
    heartbeatAt: now,
    lanes: null,
    allowlist: [...r.allowlist],
  };
}
