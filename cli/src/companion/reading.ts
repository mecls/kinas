// The Hermes engine's reading (ADR 0035): Kanban's own JSON, the runner's status files and the lab's health, joined into one
// `kinas-crew.v1` object and parsed by the contract before it is served, so a Hermes release that changes a field is caught
// here, on the lab, and the Mac never sees it. Every free-text field passes `scrub`. A task's word comes from `taskWord` and
// nowhere else. What cannot be told is the word `unknown`.

import {
  ESCALATION_REASONS, parseReading, parseRunnerMetadata, type CrewReading, type DecisionOut, type EngineCheck, type EngineInfo, type EscalationReason, type EventOut, type EventWord, type Known, type Lane, type ModelOut,
  type RunnerMetadata, type RunnerStatus, type TaskOut, type WorkerOut,
} from "@kinas/engine-contract";
import { latestBlock, latestLoop, normalizeCard, normalizeShow, type Block, type Kanban, type KanbanCard, type KanbanDetail, type KanbanRun } from "./kanban.ts";
import { advisoryOf, isAdvisoryCard, parseAdvisory } from "./advisory.ts";
import { queuePosition, waitEstimate } from "./queue.ts";
import { isShown, taskWord } from "./words.ts";

export interface EngineReadDeps {
  kanban: Kanban;
  now: () => number;
  companion: { version: string; since: number; heartbeat_at: number };
  /** The runner's status for a lane, or null when there is none. */
  runner: (lane: Lane) => RunnerStatus | null;
  modelBusy: () => Known<boolean>;
  health: () => CrewReading["health"];
  engine: Omit<EngineInfo, "name">;
  models: ModelOut[];
  allowlist: string[];
  /** Seconds the last few local tasks took, for the wait estimate. */
  recentTaskSeconds: number[];
  scrub: (text: string) => string;
  /** The Mac's cursor into the events, or null. */
  cursor: { epoch: string; offset: number } | null;
  /** Full cards by id, kept between readings so a finished card is not asked for again; absent, every card is asked for each time. */
  cache?: Map<string, { key: string; detail: KanbanDetail }>;
}

/** The events after the Mac's cursor: all of them when it names another epoch (this companion restarted), and the offset always the end. */
export function eventsAfter(chunk: CrewReading["events"], cursor: { epoch: string; offset: number } | null): CrewReading["events"] {
  const total = chunk.offset;
  const from = cursor !== null && cursor.epoch === chunk.epoch ? Math.min(cursor.offset, chunk.items.length) : 0;
  // `offset` counts every event the companion keeps; `items` holds them all when the reading is stored, so a position in one is a position in the other.
  return { epoch: chunk.epoch, offset: total, items: chunk.items.slice(from) };
}

export type BuildResult = { ok: true; reading: CrewReading } | { ok: false; why: string };

const LANE_OF: Record<string, Lane> = { cto: "cto", "pi-local": "pi-local", "pi-cloud": "pi-cloud" };
const MAX_EVENTS = 2_000;
const DAY = 86_400_000;

/** A finished card changes no more; a card another status or time is asked for again. A planner's card, whose children grow, and a running one are always asked for. */
const cacheKey = (c: KanbanCard) => `${c.status}|${c.started_at}|${c.completed_at}`;
const always = (c: KanbanCard) => c.status === "running" || (c.assignee === "cto" && (c.status === "ready" || c.status === "blocked"));

/** The ready decision's key: it names the commit that was tested, so an Approve given against an older view is a different key (`not_open`), never a merge of something newer. */
export const readyKey = (m: Pick<RunnerMetadata, "head_sha">): string => `ready-${m.head_sha}`;

/** The newest run that carries a report, and the report if the contract accepts it; `meta` is null for a report it refused. */
export function reviewOf(d: KanbanDetail): { run: KanbanRun; meta: RunnerMetadata | null } | null {
  for (const r of [...d.runs].sort((a, b) => b.id - a.id)) {
    if (r.metadata === null || r.metadata === undefined) continue;
    const m = parseRunnerMetadata(r.metadata);
    return { run: r, meta: "refused" in m ? null : m };
  }
  return null;
}

function metaOf(d: KanbanDetail): RunnerMetadata | null {
  return reviewOf(d)?.meta ?? null;
}

/**
 * Why a card went to the cloud (PRD rule 7, build spec §22 D5): the AUTHOR of the newest comment named `escalate:<reason>`, with a reason from the contract's closed
 * list. The author is a structured field the runner and this companion write; the text of a comment is never read for it. No such comment, or a reason outside the
 * list, is `unknown`: it is still an escalation, shown and counted as one.
 */
function escalationReasonOf(d: KanbanDetail): EscalationReason | "unknown" {
  for (const c of [...d.comments].reverse()) {
    const m = /^escalate:([a-z-]+)$/.exec(c.author);
    if (m === null) continue;
    return (ESCALATION_REASONS as readonly string[]).includes(m[1]!) ? (m[1] as EscalationReason) : "unknown";
  }
  return "unknown";
}

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export async function buildReading(d: EngineReadDeps): Promise<BuildResult> {
  const now = d.now();
  const list = await d.kanban.run({ call: "list" });
  if (!list.ok || !("json" in list) || !Array.isArray(list.json)) return { ok: false, why: "Kanban's list could not be read" };
  const cards: KanbanCard[] = [];
  for (const raw of list.json) {
    const c = normalizeCard(raw);
    if ("refused" in c) return { ok: false, why: c.refused };
    cards.push(c);
  }

  const details = new Map<string, KanbanDetail>();
  for (const c of cards) {
    if (c.status === "archived" || (c.status === "done" && c.completed_at !== null && now - c.completed_at > 7 * DAY)) continue;
    const key = cacheKey(c);
    const hit = d.cache?.get(c.id);
    if (hit && hit.key === key && !always(c)) {
      details.set(c.id, hit.detail);
      continue;
    }
    const shown = await d.kanban.run({ call: "show", id: c.id });
    if (!shown.ok || !("json" in shown)) return { ok: false, why: "a card could not be read" };
    const detail = normalizeShow(shown.json);
    if ("refused" in detail) return { ok: false, why: detail.refused };
    details.set(c.id, detail);
    d.cache?.set(c.id, { key, detail });
  }

  const tasks: TaskOut[] = [];
  const workers: WorkerOut[] = [];
  const decisions: DecisionOut[] = [];
  const events: (EventOut & { rank: number })[] = [];
  const busy = d.modelBusy();
  const runners = new Map<Lane, RunnerStatus | null>();
  const runnerFor = (lane: Lane) => {
    if (!runners.has(lane)) runners.set(lane, d.runner(lane));
    return runners.get(lane) ?? null;
  };

  // The planner's advisory cards (D7) are not tasks: they stay off the board, and each one's answer goes on the task it reviewed, for the commit it reviewed.
  const advisories = new Map<string, { card: KanbanCard; detail: KanbanDetail; sha7: string }[]>();
  for (const c of cards) {
    const of = advisoryOf(c);
    const detail = details.get(c.id);
    if (of === null || detail === undefined) continue;
    advisories.set(of.task, [...(advisories.get(of.task) ?? []), { card: c, detail, sha7: of.sha7 }]);
  }
  const advisoryFor = (task: string, head: string | null): { state: TaskOut["advisory"]; note: string | null } => {
    const mine = (advisories.get(task) ?? []).filter((a) => head !== null && a.sha7 === head.slice(0, 7)).sort((x, y) => y.card.created_at - x.card.created_at);
    const a = mine[0];
    if (a === undefined || a.card.status === "archived") return { state: "none", note: null };
    if (a.card.status !== "done") return { state: "pending", note: null };
    const parsed = parseAdvisory(a.detail.latest_summary, d.scrub);
    return parsed === null ? { state: "none", note: null } : { state: parsed.state, note: parsed.note };
  };

  for (const card of cards) {
    if (isAdvisoryCard(card)) continue;
    const lane = card.assignee === null ? undefined : LANE_OF[card.assignee];
    const detail = details.get(card.id) ?? null;
    if (lane === undefined || detail === null || !isShown(card, detail)) continue;
    const project = card.tenant ?? "unknown";
    const meta = metaOf(detail);
    const advisory = advisoryFor(card.id, meta?.head_sha ?? null);
    const runner = runnerFor(lane);
    const word = taskWord({ card, detail, meta, runner, model_busy: busy, now });
    const holds = runner !== null && runner.task === card.id;
    const position = word === "queued" ? queuePosition(cards, card.id) : null;
    const lastEvent = detail.events.reduce((m, e) => Math.max(m, e.at), 0);
    const runStart = detail.runs.find((r) => r.profile === "pi-cloud")?.started_at ?? null;
    const escalated = lane === "pi-cloud" && detail.runs.some((r) => r.profile === "pi-local");
    const title = cap(d.scrub(card.title).trim(), 200) || "untitled";

    tasks.push({
      id: card.id, project, title, word, lane, kind: lane === "pi-local" ? "local" : "cloud",
      queue_position: position, wait_estimate_s: position === null ? null : waitEstimate(position, d.recentTaskSeconds),
      started_at: card.started_at, ended_at: card.completed_at,
      last_activity_at: holds ? (runner!.last_event_at ?? runner!.heartbeat_at) : lastEvent > 0 ? lastEvent : "unknown",
      pr: meta?.pr ? { url: meta.pr.url, number: meta.pr.number, checks_total: 0, checks_failed: 0 } : null,
      tests: meta ? { state: meta.tests.state, passed: meta.tests.passed ?? "unknown", failed: meta.tests.failed ?? "unknown" } : { state: "unknown", passed: "unknown", failed: "unknown" },
      security: meta ? { state: meta.security.state, findings: meta.security.findings } : { state: "unknown", findings: "unknown" },
      advisory: advisory.state, advisory_note: advisory.note,
      corrections: detail.runs.filter((r) => parseRunnerMetadata(r.metadata) && (parseRunnerMetadata(r.metadata) as RunnerMetadata).trigger === "correction").length,
      escalation: escalated ? { reason: escalationReasonOf(detail), at: runStart ?? now } : null,
      tokens: meta ? { in: meta.tokens.in ?? "unknown", out: meta.tokens.out ?? "unknown", source: meta.tokens.source } : { in: "unknown", out: "unknown", source: "unknown" },
    });

    const open = detail.runs.find((r) => r.ended_at === null);
    if (card.status === "running" && open && lane !== "cto") {
      workers.push({
        run_id: open.id, task: card.id, model: card.model_override ?? meta?.model ?? "unknown", kind: lane === "pi-local" ? "local" : "cloud",
        harness: meta ? `pi ${meta.harness.version}` : "unknown", sandbox: meta?.sandbox.kind === "bwrap" ? "bwrap" : "unknown",
        status: !holds ? "claimed" : runner!.phase === "waiting-model" ? "waiting-model" : runner!.phase === "claimed" || runner!.phase === "idle" ? "claimed" : "working",
        worktree: meta?.worktree ?? "unknown", activity: holds && runner!.activity ? cap(d.scrub(runner!.activity), 300) : "unknown", started_at: open.started_at, ended_at: null,
      });
    }

    // A card waiting for review, or done, has no open run, and the Mac reads a task's sandbox from its newest run: the finished run is told too, from its
    // report, so a ready task's sandbox is known (an unproven or absent one is `unknown`, never a guess). Rust keeps a run by its id, so this is the same run
    // that was open while the worker worked, now ended.
    else if ((card.status === "review" || card.status === "done") && lane !== "cto") {
      const done = reviewOf(detail);
      if (done !== null && done.meta !== null) {
        workers.push({
          run_id: done.run.id, task: card.id, model: card.model_override ?? done.meta.model, kind: lane === "pi-local" ? "local" : "cloud",
          harness: `pi ${done.meta.harness.version}`, sandbox: done.meta.sandbox.kind === "bwrap" ? "bwrap" : "unknown", status: "finished",
          worktree: done.meta.worktree || "unknown", activity: "unknown", started_at: done.run.started_at, ended_at: done.run.ended_at ?? done.meta.ended_at,
        });
      }
    }

    const block: Block | null = latestBlock(detail);
    const loop: Block | null = block === null ? latestLoop(detail) : null;
    // Only a block that asks for a human DECISION is a question the captain can answer; a failure, a refusal or a limit is held with its one-line reason.
    if (block && block.kind === "needs_input") decisions.push({ task: card.id, key: block.key, kind: "question", summary: cap(d.scrub(block.reason), 2000) || "A worker has a question", opened_at: block.at });
    else if (block) decisions.push({ task: card.id, key: block.key, kind: "failed-needs-you", summary: cap(d.scrub(block.reason), 2000) || "A task is held and needs you", opened_at: block.at });
    else if (loop) decisions.push({ task: card.id, key: loop.key, kind: "failed-needs-you", summary: cap(`This task asked a second question, and Hermes holds a task to one: ${d.scrub(loop.reason)}`, 2000), opened_at: loop.at });
    else if (word === "ready") decisions.push({ task: card.id, key: meta ? readyKey(meta) : "ready", kind: "ready-to-merge", summary: "A pull request is ready to merge", opened_at: meta?.ended_at ?? card.completed_at ?? now });
    else if (word === "failed") decisions.push({ task: card.id, key: "failed", kind: "failed-needs-you", summary: "A task failed and needs you", opened_at: meta?.ended_at ?? card.completed_at ?? now });

    for (const e of detail.events) {
      const make = (w: EventWord, value: number | null = null, rank = 0) => events.push({ task: card.id, project, word: w, at: e.at, value, rank });
      if (e.kind === "created" && lane === "cto") make("submitted");
      else if (e.kind === "claimed") make("claimed");
      else if (e.kind === "blocked") make("held");
      else if (e.kind === "unblocked") make("answered");
      else if (e.kind === "review_requested" && meta) {
        make(meta.tests.state === "passed" ? "tests-passed" : meta.tests.state === "failed" ? "tests-failed" : "tests-not-run", meta.tests.state === "passed" ? meta.tests.passed : meta.tests.state === "failed" ? meta.tests.failed : null);
        if (word === "ready") make("ready", null, 1);
      } else if (e.kind === "completed") make(meta?.pr ? "merged" : "closed");
      else if (e.kind === "gave_up" || e.kind === "timed_out") make("failed");
      else if (e.kind === "crashed") make("interrupted");
    }
  }

  events.sort((a, b) => a.at - b.at || (a.task < b.task ? -1 : a.task > b.task ? 1 : 0) || a.rank - b.rank || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  const epoch = `e${d.companion.since}`;
  const all = events.slice(-MAX_EVENTS).map(({ rank: _rank, ...e }) => e);

  const reading: CrewReading = {
    v: 1, kind: "kinas-crew", at: now, companion: d.companion, engine: { name: "hermes", ...d.engine }, tasks, workers, decisions,
    events: eventsAfter({ epoch, offset: all.length, items: all }, d.cursor), models: d.models, health: d.health(), allowlist: d.allowlist,
  };
  // The companion judges its own output: a shape the Mac would refuse is refused here, and the engine reads as degraded.
  const checked = parseReading(JSON.stringify(reading));
  return "refused" in checked ? { ok: false, why: `the reading failed its own contract: ${checked.refused}` } : { ok: true, reading: checked };
}

export type { EngineCheck };
