// `kinas companion rpc` (ADR 0024): one request on stdin, one JSON reply on stdout, then exit — 0 answered, 1 failed,
// 2 refused. The Mac's door (app/src-tauri/src/remote.rs) is the only caller. `hello`; `bundle`, the latest reading as
// the run loop left it plus the fleet ledger since the Mac's cursor; `refresh`, a reading now; `view`, Herdr's view now;
// and the Herdr actions
// (actions.ts) — `launch-first-mate`, `focus`, `open-workspace` — whose outcome is `{ done }` or `{ cannot }`, exit 0
// either way: "not there" is an answer the Mac puts in words, and a non-zero exit would lose it at the door. Since
// slice 4, `hello` carries setup's checks (setup.ts) and the client folders already cloned, and `install` (install.ts)
// answers the same way. Since slice 6, `answer` delivers the captain's answer as a note in Firstmate's inbox (answer.ts),
// and `bundle` carries what became of each answer, never its words. Since slice 11.2, `bundle` also carries the factory's events after the Mac's count.

import { readFile } from "node:fs/promises";
import { focusWorkspace, launchFirstMate, openWorkspace, viewNow } from "./actions.ts";
import { answersForBundle, deliver } from "./answer.ts";
import { readAllowlist, setAllowlist } from "./allowlist.ts";
import { decide, type DecideRequest } from "./decide.ts";
import { detectEngine } from "./engine.ts";
import { chunkSince } from "./factory.ts";
import { recordSpans } from "./focus.ts";
import type { Cloud } from "./cloud.ts";
import type { Firstmate } from "./firstmate.ts";
import type { Herdr } from "./herdr.ts";
import { install } from "./install.ts";
import { setDefaultModel } from "./model-default.ts";
import type { MergeDeps } from "./merge.ts";
import { submitTask, type SubmitDeps } from "./submit.ts";
import { pairStart, phonesOf } from "./pair.ts";
import type { Paths } from "./paths.ts";
import { eventsAfter } from "./reading.ts";
import { parseActivity, parseReading } from "@kinas/engine-contract";
import { ledgerSince } from "./run.ts";
import { scrub } from "./scrub.ts";
import { checks, folders, type SetupDeps } from "./setup.ts";
import { validate, type Cursor, type Request } from "./validate.ts";

export const RPC_VERSION = 1;
/** A request is a few hundred bytes; anything past this is not one. */
export const MAX_REQUEST_BYTES = 64 * 1024;

export interface RpcDeps {
  paths: Paths;
  version: string;
  /** `herdr --version` at `paths.herdr`, its first `x.y.z`; null when it is not there or says nothing readable. */
  herdrVersion: () => Promise<string | null>;
  /** One reading now (`run.ts` readOnce), for `refresh`. */
  readNow: () => Promise<void>;
  now: () => number;
  /** herdr.ts's runner on the `default` session, for the actions. */
  herdr: Herdr;
  /** What setup's checks and installs run with (slice 4). */
  setup: SetupDeps;
  /** Firstmate's runner, with the note's sandbox gate (ADR 0027), for `answer` (slice 6). */
  fm: Firstmate;
  /** One line per event, never an answer's words or a task's name. */
  log: (line: string) => void;
  /** The cloud store, when this machine has one (slice 8.1): pairing goes through it. */
  cloud?: Cloud | null;
  /** The phone page's address, for the pairing link; absent when `companion.env` names none. */
  phoneUrl?: string | null;
  /** What the Hermes engine's Approve needs: Kanban, GitHub's App and a pause. Absent on a machine that is not the Hermes engine. */
  merge?: MergeDeps;
  /** What a task's submission needs: Kanban, the App's tokens, the project folders. Absent on a machine that is not the Hermes engine. */
  submit?: SubmitDeps;
}

/** The first `major.minor.patch` in a version line (`herdr 0.9.5` → `0.9.5`), as the Mac's `tools::version_in`. */
export function versionIn(text: string): string | null {
  return /(?<![0-9.])(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null;
}

export interface RpcResult {
  reply: unknown;
  exit: 0 | 1 | 2;
}

export async function rpc(stdin: string, deps: RpcDeps): Promise<RpcResult> {
  if (stdin.length > MAX_REQUEST_BYTES) return { reply: { v: RPC_VERSION, error: "refused", why: "the request is too large" }, exit: 2 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdin);
  } catch {
    return { reply: { v: RPC_VERSION, error: "refused", why: "the request is not JSON" }, exit: 2 };
  }
  const request = validate(parsed);
  if ("refused" in request) return { reply: { v: RPC_VERSION, error: "refused", why: request.refused }, exit: 2 };
  return answer(request, deps);
}

async function answer(request: Request, deps: RpcDeps): Promise<RpcResult> {
  switch (request.verb) {
    case "hello": {
      // The machine's Herdr beside the Mac's (build spec §17, 2026-11-24 #4): the Reachable row says when they differ.
      const [herdr, rows] = await Promise.all([deps.herdrVersion(), checks(deps.setup)]);
      return {
        reply: {
          v: RPC_VERSION,
          companion: { version: deps.version },
          // ADR 0041: which engine this companion is, by what is installed here; the Mac refuses an address that is not the one it asked for.
          engine: detectEngine(deps.paths),
          herdr: herdr === null ? null : { version: herdr },
          // Slice 4: the rows, the client folders already in the projects folders (names only), and the login's name for the
          // linger command the captain runs.
          checks: rows,
          folders: [...new Set(deps.paths.projectRoots.flatMap((r) => folders(r)))].sort(),
          user: deps.setup.user,
        },
        exit: 0,
      };
    }
    case "bundle":
      return bundle(deps, request.cursor);
    case "reading":
      return reading(deps, request.cursor);
    case "worker-log":
      return workerLog(deps, request.task, request.after);
    case "decide":
      return decideNow(deps, request);
    case "submit-task":
      return submitNow(deps, request);
    case "set-allowlist":
      return allowlistNow(deps, request);
    case "set-default-model":
      return defaultModelNow(deps, request);
    case "refresh":
      try {
        await deps.readNow();
        return { reply: { v: RPC_VERSION, refreshed: true }, exit: 0 };
      } catch {
        return { reply: { v: RPC_VERSION, error: "reading-failed" }, exit: 1 };
      }
    case "view":
      return { reply: { v: RPC_VERSION, ...(await viewNow(deps)) }, exit: 0 };
    case "launch-first-mate":
      return { reply: { v: RPC_VERSION, ...(await launchFirstMate(deps)) }, exit: 0 };
    case "focus":
      return { reply: { v: RPC_VERSION, ...(await focusWorkspace(deps, request.workspace)) }, exit: 0 };
    case "open-workspace":
      return { reply: { v: RPC_VERSION, ...(await openWorkspace(deps, request.folder, request.label)) }, exit: 0 };
    case "answer":
      // Every outcome and refusal is an answer the Mac puts in words: exit 0, since the door drops a reply on any other.
      try {
        const reply = await deliver(
          { paths: deps.paths, fm: deps.fm, clock: deps.now, log: deps.log },
          { task: request.task, key: request.key, words: request.words, requestId: request.request_id, from: request.from },
        );
        return { reply: { v: RPC_VERSION, ...reply }, exit: 0 };
      } catch {
        deps.log("companion: answer failed (its record couldn't be written)");
        return { reply: { v: RPC_VERSION, error: "answer-failed" }, exit: 1 };
      }
    case "pair-start":
      return { reply: { v: RPC_VERSION, ...(await pairStart(deps.cloud ?? null, deps.phoneUrl ?? null, deps.now())) }, exit: 0 };
    case "phones": {
      if (!deps.cloud) return { reply: { v: RPC_VERSION, error: "no-cloud" }, exit: 0 };
      try {
        return { reply: { v: RPC_VERSION, phones: phonesOf(await deps.cloud.phones()) }, exit: 0 };
      } catch {
        return { reply: { v: RPC_VERSION, error: "cloud-failed" }, exit: 0 };
      }
    }
    case "test-notification": {
      if (!deps.cloud) return { reply: { v: RPC_VERSION, error: "no-cloud" }, exit: 0 };
      try {
        await deps.cloud.testNotification();
        return { reply: { v: RPC_VERSION, sent: true }, exit: 0 };
      } catch {
        return { reply: { v: RPC_VERSION, error: "cloud-failed" }, exit: 0 };
      }
    }
    case "focus-report":
      try {
        return { reply: { v: RPC_VERSION, kept: recordSpans(deps.paths.state, request.spans) }, exit: 0 };
      } catch {
        return { reply: { v: RPC_VERSION, error: "focus-failed" }, exit: 1 };
      }
    case "unpair": {
      if (!deps.cloud) return { reply: { v: RPC_VERSION, error: "no-cloud" }, exit: 0 };
      try {
        await deps.cloud.unpair(request.id);
        return { reply: { v: RPC_VERSION, phones: phonesOf(await deps.cloud.phones()) }, exit: 0 };
      } catch {
        return { reply: { v: RPC_VERSION, error: "cloud-failed" }, exit: 0 };
      }
    }
    case "install": {
      const { verb: _, ...req } = request;
      return { reply: { v: RPC_VERSION, ...(await install(req, deps.setup)) }, exit: 0 };
    }
  }
}

/** The captain's Approve (ADR 0036). Every outcome, a refusal included, is an answer with exit 0: the door drops a reply on any other. */
/** The typed request `decide` takes, from the validated line: each kind carries exactly what it has (an answer and a deny their words, a retry and an approve none). */
function decideRequestOf(r: Extract<Request, { verb: "decide" }>): DecideRequest {
  const common = { task: r.task, key: r.key, requestId: r.request_id };
  if (r.kind === "answer") return { ...common, kind: "answer", words: r.words, from: r.from };
  if (r.kind === "deny") return { ...common, kind: "deny", words: r.words, from: r.from };
  if (r.kind === "retry") return { ...common, kind: "retry", from: r.from };
  if (r.kind === "escalate") return { ...common, kind: "escalate", from: r.from };
  return { ...common, kind: "approve", from: r.from };
}

async function decideNow(deps: RpcDeps, request: Extract<Request, { verb: "decide" }>): Promise<RpcResult> {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  if (deps.merge === undefined) return { reply: { v: RPC_VERSION, error: "decide-unavailable" }, exit: 1 };
  try {
    const reply = await decide({ paths: deps.paths, merge: deps.merge, clock: deps.now, log: deps.log, allowlist: () => readAllowlist(deps.paths) }, decideRequestOf(request));
    return { reply: { v: RPC_VERSION, engine: "hermes", ...reply }, exit: 0 };
  } catch {
    deps.log("companion: decide failed");
    return { reply: { v: RPC_VERSION, error: "decide-failed" }, exit: 1 };
  }
}

const ALLOWLIST_WHY = {
  "bad-project": "That is not a project name.",
  "allowlist-damaged": "The allow-list file can't be read, so it was not changed: it needs a person to look at it.",
  "allowlist-full": "The allow-list is full.",
  "allowlist-unwritable": "The allow-list file can't be written on the engine's machine.",
} as const;

/** The captain's choice of the default local model (PRD rule 13, AC-11). A refusal is an answer with its sentence, exit 0, like `decide`'s. */
function defaultModelNow(deps: RpcDeps, request: Extract<Request, { verb: "set-default-model" }>): RpcResult {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  try {
    return { reply: { v: RPC_VERSION, engine: "hermes", ...setDefaultModel({ paths: deps.paths, clock: deps.now }, { id: request.id, requestId: request.request_id }) }, exit: 0 };
  } catch {
    deps.log("companion: default model failed");
    return { reply: { v: RPC_VERSION, error: "default-model-failed" }, exit: 1 };
  }
}

/** The captain's task (PRD rules 6, 15, 18). Every outcome, a refusal included, is an answer with exit 0, and none carries the words. */
async function submitNow(deps: RpcDeps, request: Extract<Request, { verb: "submit-task" }>): Promise<RpcResult> {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  if (deps.submit === undefined) return { reply: { v: RPC_VERSION, error: "submit-unavailable" }, exit: 1 };
  try {
    const reply = await submitTask(deps.submit, { project: request.project, words: request.words, requestId: request.request_id });
    return { reply: { v: RPC_VERSION, engine: "hermes", ...reply }, exit: 0 };
  } catch {
    deps.log("companion: submit failed");
    return { reply: { v: RPC_VERSION, error: "submit-failed" }, exit: 1 };
  }
}

/** The cloud allow-list, changed by the captain (PRD rule 6). A file that cannot be read is never overwritten. */
function allowlistNow(deps: RpcDeps, request: Extract<Request, { verb: "set-allowlist" }>): RpcResult {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  try {
    const out = setAllowlist(deps.paths, request.project, request.on);
    if ("refused" in out) return { reply: { v: RPC_VERSION, engine: "hermes", outcome: "refused", reason: out.refused, why: ALLOWLIST_WHY[out.refused] }, exit: 0 };
    return { reply: { v: RPC_VERSION, engine: "hermes", outcome: out.outcome, allowlist: out.projects }, exit: 0 };
  } catch {
    deps.log("companion: allow-list failed");
    return { reply: { v: RPC_VERSION, error: "allowlist-failed" }, exit: 1 };
  }
}

async function bundle(deps: RpcDeps, cursor: Cursor | null): Promise<RpcResult> {
  let text: string;
  try {
    text = await readFile(deps.paths.reading, "utf8");
  } catch {
    return { reply: { v: RPC_VERSION, error: "no-reading" }, exit: 1 };
  }
  try {
    const reading = JSON.parse(text) as { v?: unknown };
    if (reading.v !== RPC_VERSION) return { reply: { v: RPC_VERSION, error: "bad-reading" }, exit: 1 };
    // The ledger is read now, from the Mac's own cursor: the reading on disk is shared, the cursor is the Mac's.
    // `served_at`: this machine's clock now, so the Mac reads the heartbeat's age on one clock, never across two.
    // `answers`: what became of each answer (slice 6, point 7), from the companion's own record, without the words.
    return { reply: { ...reading, served_at: deps.now(), ledger: ledgerSince(deps.paths.home, cursor), answers: answersForBundle(deps.paths), factory: chunkSince(deps.paths.state, cursor?.events ?? 0) }, exit: 0 };
  } catch {
    return { reply: { v: RPC_VERSION, error: "bad-reading" }, exit: 1 };
  }
}

/** The Hermes engine's reading (ADR 0035), only from a companion that is one. The file is the engine loop's last reading; the cursor is the Mac's. */
async function reading(deps: RpcDeps, cursor: Cursor | null): Promise<RpcResult> {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  let text: string;
  try {
    text = await readFile(deps.paths.engineReading, "utf8");
  } catch {
    return { reply: { v: RPC_VERSION, engine: "hermes", reading: null }, exit: 0 };
  }
  const parsed = parseReading(text);
  if ("refused" in parsed) return { reply: { v: RPC_VERSION, error: "bad-reading" }, exit: 1 };
  return { reply: { v: RPC_VERSION, engine: "hermes", reading: { ...parsed, events: eventsAfter(parsed.events, cursor === null ? null : { epoch: cursor.epoch, offset: cursor.offset }) } }, exit: 0 };
}

/** Most lines one answer carries: a first read of a long feed is its tail, and `next` is the true total so the Mac's next ask is cheap. */
const WORKER_LOG_MAX = 200;

/**
 * A task's feed from the runner (`<runnerDir>/<card id>.events.jsonl`, one `ActivityLine` per line). The card id was validated
 * before this runs, so no path can be named; every line is parsed by the contract's parser and its text passes `scrub` again here,
 * because this is the door (rule 12). A damaged line is skipped and counted: a half-written last line never fails the read.
 * `after` counts the raw lines the Mac already holds, so a skipped line never shifts what comes next.
 */
async function workerLog(deps: RpcDeps, task: string, after: number | null): Promise<RpcResult> {
  const engine = detectEngine(deps.paths);
  if (engine !== "hermes") return { reply: { v: RPC_VERSION, error: "refused", why: `this machine is not the Hermes engine (${engine})` }, exit: 2 };
  let text = "";
  try {
    text = await readFile(`${deps.paths.runnerDir}/${task}.events.jsonl`, "utf8");
  } catch {
    // No feed yet is an answer, not an error.
  }
  const raw = text.split("\n").filter((l) => l !== "");
  const start = after === null ? Math.max(0, raw.length - WORKER_LOG_MAX) : Math.min(after, raw.length);
  const lines: { at: number; kind: string; text: string }[] = [];
  let skipped = 0;
  raw.forEach((l, i) => {
    let one: ReturnType<typeof parseActivity>;
    try {
      one = parseActivity([JSON.parse(l)]);
    } catch {
      one = { refused: "not json" };
    }
    if ("refused" in one) {
      skipped += 1;
      return;
    }
    if (i >= start) for (const a of one) lines.push({ at: a.at, kind: a.kind, text: scrub(a.text) });
  });
  return { reply: { v: RPC_VERSION, engine: "hermes", task, lines: lines.slice(-WORKER_LOG_MAX), next: raw.length, skipped }, exit: 0 };
}
