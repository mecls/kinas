// `kinas-crew.v1`: the one reading the companion of the Hermes engine publishes and the Mac parses (ADR 0035). A field the
// engine cannot give is the word `unknown`, never blank or null (PRD rule 3). Every object is closed: an unknown field is
// refused, so a Hermes release that adds one is stopped on the lab by the companion's own parse of its output, never on the Mac.

import { Refused, bool, int, known, list, lit, nonEmpty, nullable, run, shape, str, valid, word, type V } from "./check.ts";
import { validCardId, validPrUrl, validProject } from "./ids.ts";
import {
  ADVISORY_STATES, DECISION_KINDS, ENGINE_STATUSES, ESCALATION_REASONS, EVENT_WORDS, LANES, MODEL_KINDS, SECURITY_STATES, TASK_WORDS, TESTS_STATES, TOKEN_SOURCES, WORKER_STATUSES,
  type AdvisoryState, type DecisionKind, type EngineStatus, type EscalationReason, type EventWord, type Known, type Lane, type ModelKind, type SecurityState, type TaskWord, type TestsState, type TokenSource, type WorkerStatus,
} from "./words.ts";

export const CREW_READING_VERSION = 1 as const;

/** One part the engine depends on: its name, whether it is right, why not (one line), and its release when it has one (null for a part with none, such as the graphics card). */
export interface EngineCheck { id: string; ok: boolean; why: string | null; version: string | null }
/** The limits the engine works under, as the lab states them (Settings shows them and changes none): a limit the lab cannot give is the word unknown. */
export interface EngineLimits {
  local_sessions: Known<number>;
  corrections: Known<number>;
  stuck_minutes: Known<number>;
  longest_task_minutes: Known<number>;
}
export interface EngineInfo {
  name: "hermes";
  version: Known<string>;
  pinned: boolean;
  status: EngineStatus;
  /** Days left on Hermes's 30-day cloud sign-in (PRD rule 17). */
  login_days_left: Known<number>;
  checks: EngineCheck[];
  limits: EngineLimits;
}
export interface PrOut { url: string; number: number; checks_total: number; checks_failed: number }
export interface TaskOut {
  id: string;
  project: string;
  /** Scrubbed words, never a path. */
  title: string;
  word: TaskWord;
  lane: Lane;
  kind: ModelKind;
  queue_position: number | null;
  wait_estimate_s: number | null;
  started_at: number | null;
  ended_at: number | null;
  last_activity_at: Known<number>;
  pr: PrOut | null;
  tests: { state: TestsState; passed: Known<number>; failed: Known<number> };
  security: { state: SecurityState; findings: Known<number> };
  /** Hermes's report-only review: advisory, never a gate (ADR 0040). */
  advisory: AdvisoryState;
  /** The advisory review's words, scrubbed, at most 600 characters; null when there is none. Never read for a decision. */
  advisory_note: string | null;
  corrections: number;
  escalation: { reason: Known<EscalationReason>; at: number } | null;
  tokens: { in: Known<number>; out: Known<number>; source: TokenSource };
}
export interface WorkerOut {
  run_id: number;
  task: string;
  model: Known<string>;
  kind: ModelKind;
  harness: Known<string>;
  sandbox: Known<"bwrap">;
  status: WorkerStatus;
  /** A name, never a path. */
  worktree: Known<string>;
  /** One scrubbed line. */
  activity: Known<string>;
  started_at: number;
  ended_at: number | null;
}
export interface DecisionOut {
  task: string;
  /** For a question, the `blocked` event id as text; for a ready pull request, `ready`. */
  key: string;
  kind: DecisionKind;
  /** Scrubbed, before it leaves the lab. */
  summary: string;
  opened_at: number;
}
export interface EventOut { task: string; project: string; word: EventWord; at: number; value: number | null }
export interface ModelOut { id: string; kind: ModelKind; default: boolean; available: boolean }
export interface CrewReading {
  v: typeof CREW_READING_VERSION;
  kind: "kinas-crew";
  at: number;
  companion: { version: string; since: number; heartbeat_at: number };
  engine: EngineInfo;
  tasks: TaskOut[];
  workers: WorkerOut[];
  decisions: DecisionOut[];
  events: { epoch: string; offset: number; items: EventOut[] };
  models: ModelOut[];
  health: { ram_used_pct: Known<number>; cpu_pct: Known<number>; gpu: Known<string>; model_busy: Known<boolean> };
  allowlist: string[];
}

const text = (n: number) => str(n);
const card = valid(validCardId, "a card id (t_ and eight hex digits)");
const project = valid(validProject, "a project name");
const pr = valid(validPrUrl, "a GitHub pull request address");

/** A test result is coherent: passed means some passed and none failed; a count only belongs to a run (PRD rule 4). */
export function testsCoherent(state: string, passed: unknown, failed: unknown): string | null {
  if (state === "passed") return typeof passed === "number" && passed > 0 && failed === 0 ? null : "passed means at least one test passed and none failed";
  if (state === "failed") return typeof passed === "number" && typeof failed === "number" && failed > 0 ? null : "failed means at least one test failed, with counts";
  return null;
}

const taskShape = shape<TaskOut>({
  id: card, project, title: text(200), word: word(TASK_WORDS), lane: word(LANES), kind: word(MODEL_KINDS),
  queue_position: nullable(int), wait_estimate_s: nullable(int), started_at: nullable(int), ended_at: nullable(int), last_activity_at: known(int),
  pr: nullable(shape<PrOut>({ url: pr, number: int, checks_total: int, checks_failed: int })),
  tests: (x, at) => {
    const t = shape<TaskOut["tests"]>({ state: word(TESTS_STATES), passed: known(int), failed: known(int) })(x, at);
    const why = testsCoherent(t.state, t.passed, t.failed);
    if (why) throw new Refused(`${at}: ${why}`);
    return t;
  },
  security: shape<TaskOut["security"]>({ state: word(SECURITY_STATES), findings: known(int) }),
  advisory: word(ADVISORY_STATES), advisory_note: nullable(nonEmpty(600)), corrections: int,
  escalation: nullable(shape<NonNullable<TaskOut["escalation"]>>({ reason: known(word(ESCALATION_REASONS)), at: int })),
  tokens: shape<TaskOut["tokens"]>({ in: known(int), out: known(int), source: word(TOKEN_SOURCES) }),
});

/** PRD rule 4: a task is ready or merged only with tests recorded as passed; a worker's word is never enough (AC-4). */
const task: V<TaskOut> = (x, at) => {
  const t = taskShape(x, at);
  if ((t.word === "ready" || t.word === "merged") && t.tests.state !== "passed") throw new Refused(`${at}.word: ${t.word} needs tests recorded as passed (a worker that says done with no tests is worker-says-done)`);
  return t;
};

const worker = shape<WorkerOut>({
  run_id: int, task: card, model: known(nonEmpty(80)), kind: word(MODEL_KINDS), harness: known(nonEmpty(80)), sandbox: known(lit("bwrap")),
  status: word(WORKER_STATUSES), worktree: known(nonEmpty(80)), activity: known(text(300)), started_at: int, ended_at: nullable(int),
});

const reading: V<CrewReading> = shape<CrewReading>({
  v: lit(CREW_READING_VERSION), kind: lit("kinas-crew"), at: int,
  companion: shape({ version: nonEmpty(40), since: int, heartbeat_at: int }),
  engine: shape<EngineInfo>({
    name: lit("hermes"), version: known(nonEmpty(40)), pinned: bool, status: word(ENGINE_STATUSES), login_days_left: known(int),
    checks: list(shape<EngineCheck>({ id: nonEmpty(40), ok: bool, why: nullable(text(200)), version: nullable(nonEmpty(40)) }), 40),
    limits: shape<EngineLimits>({ local_sessions: known(int), corrections: known(int), stuck_minutes: known(int), longest_task_minutes: known(int) }),
  }),
  tasks: list(task, 500), workers: list(worker, 100),
  decisions: list(shape<DecisionOut>({ task: card, key: nonEmpty(100), kind: word(DECISION_KINDS), summary: text(2000), opened_at: int }), 100),
  events: shape({ epoch: nonEmpty(40), offset: int, items: list(shape<EventOut>({ task: card, project, word: word(EVENT_WORDS), at: int, value: nullable(int) }), 2000) }),
  models: list(shape<ModelOut>({ id: nonEmpty(80), kind: word(MODEL_KINDS), default: bool, available: bool }), 40),
  health: shape({ ram_used_pct: known(int), cpu_pct: known(int), gpu: known(nonEmpty(80)), model_busy: known(bool) }),
  allowlist: list(project, 100),
});

/** One reading, or `{ refused }` with one line saying where and why. Another version is refused with one line and the last good reading stays (ADR 0004). */
export function parseReading(input: string): CrewReading | { refused: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return { refused: "the reading is not JSON" };
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "v" in parsed && (parsed as { v: unknown }).v !== CREW_READING_VERSION) {
    return { refused: `reading version ${JSON.stringify((parsed as { v: unknown }).v)} is not one this build reads (it reads version ${CREW_READING_VERSION})` };
  }
  return run(reading, parsed);
}
