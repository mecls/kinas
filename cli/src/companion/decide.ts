// The captain's decision, delivered to the Hermes engine (ADR 0036; build spec §10 `decide`, §11.4 "Approve and merge"). One typed request: today
// `approve`; an answer arrives with Slice 8 and a deny with the corrections. It is delivered once (a request id is its own idempotency key), only
// while the decision it names is still the one on the card (the ready key names the tested commit), and never twice at the same time (one lock per
// task). A refusal is an answer, not an error, and is not remembered: the same tap can be made again once what stopped it is put right.
//
// What is kept is the outcome of a request that was delivered: no token, no words, owner-only. The merge itself is `merge.ts`.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync, constants } from "node:fs";
import { join } from "node:path";
import { validCardId } from "@kinas/engine-contract";
import { requestId } from "./answer.ts";
import type { AllowlistRead } from "./allowlist.ts";
import { latestBlock, normalizeShow } from "./kanban.ts";
import { reviewOf } from "./reading.ts";
import { mergeReady, type MergeDeps, type MergeReason } from "./merge.ts";
import { validWords } from "./submit.ts";
import type { Paths } from "./paths.ts";
import { writeWhole } from "./written.ts";

interface DecideCommon {
  task: string;
  requestId: string;
}
/** An Approve: the key is `ready-<the tested commit>`. */
export interface ApproveRequest extends DecideCommon {
  key: string;
  kind: "approve";
  /** The phone's Approve arrives through the cloud store, never the door. */
  from: "mac" | "phone";
}
/** The captain's answer to a worker's question: the key is the question's block, `b<run>-<seconds>`. The phone's arrives through the cloud store (`from: "phone"`), never the door. */
export interface AnswerRequest extends DecideCommon {
  key: string;
  kind: "answer";
  words: string;
  from: "mac" | "phone";
}
/** The captain's Deny of a ready pull request, with the note the worker is sent back with: the key is the ready key, `ready-<the tested commit>`. Mac only. */
export interface DenyRequest extends DecideCommon {
  key: string;
  kind: "deny";
  words: string;
  from: "mac";
}
/** Retry of a card held for a failure: the key is the block, `b<run>-<seconds>`. Mac only. */
export interface RetryRequest extends DecideCommon {
  key: string;
  kind: "retry";
  from: "mac";
}
/** Escalate a held card to the cloud lane: the key is the block, `b<run>-<seconds>`. Mac only; only for a project on the allow-list. */
export interface EscalateRequest extends DecideCommon {
  key: string;
  kind: "escalate";
  from: "mac";
}
export type DecideRequest = ApproveRequest | AnswerRequest | DenyRequest | RetryRequest | EscalateRequest;

export type DecideOutcome = "delivered" | "already" | "not_open" | "refused";
export type DecideReply = { outcome: "delivered" } | { outcome: "already"; why: string } | { outcome: "not_open"; why: string } | { outcome: "refused"; reason: MergeReason | "busy" | "bad-request" | "not-a-question" | "not-held" | "off-list" | "already-cloud" | "kanban-failed"; why: string };

export interface DecideDeps {
  paths: Pick<Paths, "state">;
  merge: MergeDeps;
  clock: () => number;
  log: (line: string) => void;
  /** The cloud allow-list, read when an Escalate needs it (PRD rule 6). Without it nothing is escalated: a project is never guessed to be allowed. */
  allowlist?: () => AllowlistRead;
}

/** A lock older than this belonged to an approve that died; one approve takes seconds. */
export const LOCK_STALE_MS = 120_000;

const READY_KEY = /^ready-([0-9a-f]{40})$/;
const folder = (paths: Pick<Paths, "state">) => join(paths.state, "decisions");

function remembered(dir: string, id: string): boolean {
  try {
    readFileSync(join(dir, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

/** One approve per task at a time: a file made with O_EXCL holding the time it was made. */
function takeLock(dir: string, task: string, now: number): { release: () => void } | null {
  const file = join(dir, `${task}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, String(now));
      } finally {
        closeSync(fd);
      }
      return { release: () => rmSync(file, { force: true }) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let since = Number.NaN;
    try {
      since = Number(readFileSync(file, "utf8"));
    } catch {
      // gone between the two calls: try again
    }
    if (Number.isFinite(since) && now - since <= LOCK_STALE_MS) return null;
    rmSync(file, { force: true });
  }
  return null;
}

export async function decide(d: DecideDeps, r: DecideRequest): Promise<DecideReply> {
  if (r.kind === "answer") return answerQuestion(d, r);
  if (r.kind === "deny") return denyReady(d, r);
  if (r.kind === "retry") return retryHeld(d, r);
  if (r.kind === "escalate") return escalateHeld(d, r);
  if (!validCardId(r.task) || !requestId(r.requestId)) return { outcome: "refused", reason: "bad-request", why: "That request cannot be read." };
  const dir = folder(d.paths);
  if (remembered(dir, r.requestId)) return { outcome: "already", why: "That was done already." };
  const head = READY_KEY.exec(r.key)?.[1];
  if (head === undefined) return { outcome: "not_open", why: "That decision is no longer open." };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: "An approval for this task is already running." };
  try {
    const m = await mergeReady(d.merge, r.task, head);
    if ("cannot" in m) {
      if (m.cannot === "changed") return { outcome: "not_open", why: m.why };
      return { outcome: "refused", reason: m.cannot, why: m.why };
    }
    try {
      writeWhole(join(dir, `${r.requestId}.json`), `${JSON.stringify({ v: 1, task: r.task, key: r.key, kind: r.kind, outcome: m.already ? "already" : "delivered", at: d.clock() })}\n`, 0o600);
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will ask GitHub again");
    }
    return m.already ? { outcome: "already", why: "That was done already." } : { outcome: "delivered" };
  } finally {
    lock.release();
  }
}

// ---- the captain's answer (build spec §20 D2) ----

const QUESTION_KEY = /^b[0-9]{1,10}-[0-9]{1,12}$/;
const WHY = {
  badRequest: "That request cannot be read.",
  gone: "That question is no longer open.",
  done: "That question was answered already.",
  notQuestion: "That isn't a question: it needs a person to look at it, not an answer.",
  kanban: "The engine could not take the answer.",
  busy: "An answer for this task is already being written.",
} as const;

interface Record_ {
  task: string;
  key: string;
  outcome?: string;
  stage?: string;
}

/** What a request id left behind: a finished outcome, or the stage a write reached (the comment is written, the unblock is not). Nothing of the words. */
function readRecord(dir: string, id: string): Record_ | null {
  try {
    const doc = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Record<string, unknown>;
    return typeof doc.task === "string" && typeof doc.key === "string" ? { task: doc.task, key: doc.key, ...(typeof doc.outcome === "string" ? { outcome: doc.outcome } : {}), ...(typeof doc.stage === "string" ? { stage: doc.stage } : {}) } : null;
  } catch {
    return null;
  }
}

const keep = (dir: string, id: string, body: Record<string, unknown>) => writeWhole(join(dir, `${id}.json`), `${JSON.stringify({ v: 1, ...body })}\n`, 0o600);

/** What was already done for a task, kept per task and kind (`answered`, `denied`, `retried`): a second request for the same decision, whoever sends it, finds the first one standing. */
const markFile = (dir: string, task: string, what: string) => join(dir, `${task}.${what}`);
function markedKey(dir: string, task: string, what: string): string | null {
  try {
    return (JSON.parse(readFileSync(markFile(dir, task, what), "utf8")) as { key?: unknown }).key as string;
  } catch {
    return null;
  }
}
const answeredFile = (dir: string, task: string) => markFile(dir, task, "answered");
const answeredKey = (dir: string, task: string) => markedKey(dir, task, "answered");

async function answerQuestion(d: DecideDeps, r: AnswerRequest): Promise<DecideReply> {
  if (!validCardId(r.task) || !requestId(r.requestId) || !validWords(r.words)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  const dir = folder(d.paths);
  const earlier = readRecord(dir, r.requestId);
  if (earlier !== null && earlier.outcome !== undefined) return { outcome: "already", why: WHY.done };
  if (earlier !== null && (earlier.task !== r.task || earlier.key !== r.key)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  if (!QUESTION_KEY.test(r.key)) return { outcome: "not_open", why: WHY.gone };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: WHY.busy };
  try {
    const shown = await d.merge.kanban.run({ call: "show", id: r.task });
    const detail = shown.ok && "json" in shown ? normalizeShow(shown.json) : null;
    if (detail === null || "refused" in detail || detail.card.id !== r.task) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    const block = latestBlock(detail);
    const open = block !== null && block.key === r.key;
    const resuming = earlier !== null && earlier.stage === "commented";
    if (!open) {
      // The card moved on. A question this companion already answered, or a write this request had already begun, is done; anything else is a stale answer.
      if (resuming || answeredKey(dir, r.task) === r.key) {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "answer", outcome: "already", at: d.clock() });
        return { outcome: "already", why: WHY.done };
      }
      return { outcome: "not_open", why: WHY.gone };
    }
    if (block.kind !== "needs_input") return { outcome: "refused", reason: "not-a-question", why: WHY.notQuestion };

    if (!resuming) {
      const wrote = await d.merge.kanban.run({ call: "comment", id: r.task, words: r.words });
      if (!wrote.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
      try {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "answer", stage: "commented", at: d.clock() });
      } catch {
        d.log("decide: a half-written answer could not be recorded; a retry may comment twice");
      }
    }
    const freed = await d.merge.kanban.run({ call: "unblock", id: r.task });
    if (!freed.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    try {
      writeWhole(answeredFile(dir, r.task), `${JSON.stringify({ v: 1, key: r.key, requestId: r.requestId })}\n`, 0o600);
      keep(dir, r.requestId, { task: r.task, key: r.key, kind: "answer", outcome: "delivered", at: d.clock() });
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will find the card moved on");
    }
    return { outcome: "delivered" };
  } finally {
    lock.release();
  }
}

// ---- the captain's Deny and Retry (build spec §22 D2 and D6) ----

const DONE = {
  denied: "That was sent back already.",
  retried: "That was retried already.",
  goneDeny: "That decision is no longer open.",
  goneRetry: "That held task is no longer held.",
  question: "That needs an answer, not a retry.",
  questionEsc: "That needs an answer, not the cloud.",
  escalated: "That was sent to the cloud already.",
  offList: "That project isn't on the cloud allow-list, so it can't go to a cloud model.",
  cloud: "That task is on the cloud model already.",
  busyDeny: "A decision for this task is already being written.",
} as const;

/** `Deny`: the note is a comment by the captain, then `reopen-review` sends the card back to the runner as a correction. Counted by the runner, never refused by a limit. */
async function denyReady(d: DecideDeps, r: DenyRequest): Promise<DecideReply> {
  if (!validCardId(r.task) || !requestId(r.requestId) || !validWords(r.words)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  const dir = folder(d.paths);
  const earlier = readRecord(dir, r.requestId);
  if (earlier !== null && earlier.outcome !== undefined) return { outcome: "already", why: DONE.denied };
  if (earlier !== null && (earlier.task !== r.task || earlier.key !== r.key)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  const head = READY_KEY.exec(r.key)?.[1];
  if (head === undefined) return { outcome: "not_open", why: DONE.goneDeny };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: DONE.busyDeny };
  try {
    const shown = await d.merge.kanban.run({ call: "show", id: r.task });
    const detail = shown.ok && "json" in shown ? normalizeShow(shown.json) : null;
    if (detail === null || "refused" in detail || detail.card.id !== r.task) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    const open = detail.card.status === "review" && reviewOf(detail)?.meta?.head_sha === head;
    const resuming = earlier !== null && earlier.stage === "commented";
    if (!open) {
      if (resuming || markedKey(dir, r.task, "denied") === r.key) {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "deny", outcome: "already", at: d.clock() });
        return { outcome: "already", why: DONE.denied };
      }
      return { outcome: "not_open", why: DONE.goneDeny };
    }
    if (!resuming) {
      const wrote = await d.merge.kanban.run({ call: "comment", id: r.task, words: r.words });
      if (!wrote.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
      try {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "deny", stage: "commented", at: d.clock() });
      } catch {
        d.log("decide: a half-written correction could not be recorded; a retry may comment twice");
      }
    }
    const back = await d.merge.kanban.run({ call: "reopen_review", id: r.task });
    if (!back.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    try {
      writeWhole(markFile(dir, r.task, "denied"), `${JSON.stringify({ v: 1, key: r.key, requestId: r.requestId })}\n`, 0o600);
      keep(dir, r.requestId, { task: r.task, key: r.key, kind: "deny", outcome: "delivered", at: d.clock() });
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will find the card moved on");
    }
    return { outcome: "delivered" };
  } finally {
    lock.release();
  }
}

/** `Retry`: a card held for a failure (not a question) goes back to `ready`. No words: nothing is said to the worker, it simply tries again. */
async function retryHeld(d: DecideDeps, r: RetryRequest): Promise<DecideReply> {
  if (!validCardId(r.task) || !requestId(r.requestId)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  const dir = folder(d.paths);
  const earlier = readRecord(dir, r.requestId);
  if (earlier !== null && earlier.outcome !== undefined) return { outcome: "already", why: DONE.retried };
  if (earlier !== null && (earlier.task !== r.task || earlier.key !== r.key)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  if (!QUESTION_KEY.test(r.key)) return { outcome: "not_open", why: DONE.goneRetry };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: DONE.busyDeny };
  try {
    const shown = await d.merge.kanban.run({ call: "show", id: r.task });
    const detail = shown.ok && "json" in shown ? normalizeShow(shown.json) : null;
    if (detail === null || "refused" in detail || detail.card.id !== r.task) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    const block = latestBlock(detail);
    if (block === null || block.key !== r.key) {
      if (markedKey(dir, r.task, "retried") === r.key) {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "retry", outcome: "already", at: d.clock() });
        return { outcome: "already", why: DONE.retried };
      }
      return { outcome: "not_open", why: DONE.goneRetry };
    }
    if (block.kind === "needs_input") return { outcome: "refused", reason: "not-held", why: DONE.question };
    const freed = await d.merge.kanban.run({ call: "unblock", id: r.task });
    if (!freed.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    try {
      writeWhole(markFile(dir, r.task, "retried"), `${JSON.stringify({ v: 1, key: r.key, requestId: r.requestId })}\n`, 0o600);
      keep(dir, r.requestId, { task: r.task, key: r.key, kind: "retry", outcome: "delivered", at: d.clock() });
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will find the card moved on");
    }
    return { outcome: "delivered" };
  } finally {
    lock.release();
  }
}

/**
 * `Escalate` (PRD rules 6 and 7): a card held for a failure goes to the cloud lane, once, for a project on the allow-list. The order is the one that leaves no moment
 * in which the local lane could claim the card (verified on Hermes 0.23.6): the reason as a comment authored `escalate:captain`, then `assign pi-cloud` while the card is
 * still blocked, then `unblock`. A write that stopped half way is resumed by the same request, never repeated.
 */
async function escalateHeld(d: DecideDeps, r: EscalateRequest): Promise<DecideReply> {
  if (!validCardId(r.task) || !requestId(r.requestId)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  const dir = folder(d.paths);
  const earlier = readRecord(dir, r.requestId);
  if (earlier !== null && earlier.outcome !== undefined) return { outcome: "already", why: DONE.escalated };
  if (earlier !== null && (earlier.task !== r.task || earlier.key !== r.key)) return { outcome: "refused", reason: "bad-request", why: WHY.badRequest };
  if (!QUESTION_KEY.test(r.key)) return { outcome: "not_open", why: DONE.goneRetry };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: DONE.busyDeny };
  try {
    const shown = await d.merge.kanban.run({ call: "show", id: r.task });
    const detail = shown.ok && "json" in shown ? normalizeShow(shown.json) : null;
    if (detail === null || "refused" in detail || detail.card.id !== r.task) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    const stage = earlier?.stage;
    const block = latestBlock(detail);
    if (block === null || block.key !== r.key) {
      if (stage === "assigned" || markedKey(dir, r.task, "escalated") === r.key) {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "escalate", outcome: "already", at: d.clock() });
        return { outcome: "already", why: DONE.escalated };
      }
      return { outcome: "not_open", why: DONE.goneRetry };
    }
    if (block.kind === "needs_input") return { outcome: "refused", reason: "not-held", why: DONE.questionEsc };
    const list = d.allowlist?.();
    const project = detail.card.tenant;
    if (list === undefined || list.state !== "ok" || project === null || !list.projects.includes(project)) return { outcome: "refused", reason: "off-list", why: DONE.offList };
    if (detail.card.assignee === "pi-cloud" && stage === undefined) return { outcome: "refused", reason: "already-cloud", why: DONE.cloud };

    if (stage === undefined) {
      const noted = await d.merge.kanban.run({ call: "escalate_note", id: r.task, reason: "captain" });
      if (!noted.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
      try {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "escalate", stage: "commented", at: d.clock() });
      } catch {
        d.log("decide: a half-written escalation could not be recorded; a retry may comment twice");
      }
    }
    if (stage !== "assigned") {
      const moved = await d.merge.kanban.run({ call: "assign", id: r.task, profile: "pi-cloud" });
      if (!moved.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
      try {
        keep(dir, r.requestId, { task: r.task, key: r.key, kind: "escalate", stage: "assigned", at: d.clock() });
      } catch {
        d.log("decide: a half-written escalation could not be recorded; a retry may assign twice");
      }
    }
    const freed = await d.merge.kanban.run({ call: "unblock", id: r.task });
    if (!freed.ok) return { outcome: "refused", reason: "kanban-failed", why: WHY.kanban };
    try {
      writeWhole(markFile(dir, r.task, "escalated"), `${JSON.stringify({ v: 1, key: r.key, requestId: r.requestId })}\n`, 0o600);
      keep(dir, r.requestId, { task: r.task, key: r.key, kind: "escalate", outcome: "delivered", at: d.clock() });
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will find the card moved on");
    }
    return { outcome: "delivered" };
  } finally {
    lock.release();
  }
}
