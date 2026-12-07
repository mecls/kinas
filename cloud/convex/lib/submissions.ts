// A phone's task (Hermes and Pi, slice 8; build spec §20 D4): the captain's own words, held in the store only until the
// companion settles the submission, then erased. What a phone may submit, what the companion may take and settle, and what
// the phone may see back are pure here, so each rule is tested without a deployment.

import { CAPS, PROJECT_NAME } from "./summary.ts";

export type SubmissionStatus = "pending" | "created" | "already" | "refused" | "expired";
export type Outcome = Exclude<SubmissionStatus, "pending">;

/** Waiting submissions one phone may hold. */
export const PENDING_MAX = 20;
/** The most the companion is handed in one take. */
export const TAKE_MAX = 20;
/** The most a phone is shown of its own. */
export const RECENT_MAX = 20;
/** The words in bytes (UTF-8): the Mac's own cap. */
export const WORDS_MAX_BYTES = 8192;
export const WHY_MAX = 240;
/** A waiting submission the companion never took within a day is expired by the store, and its words erased. */
export const SUBMISSION_TTL_MS = 24 * 60 * 60 * 1000;

export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
/** A card's id: `t_` and eight lower-case hex digits. */
export const CARD_ID = /^t_[0-9a-f]{8}$/;
/** A reason, kebab case: lower-case words joined by single dashes, 1 to 40 characters. */
export const REASON = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** NUL and every other control character except a new line, a tab and a carriage return. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const bytes = (s: string) => new TextEncoder().encode(s).length;

export const requestIdOk = (id: string): boolean => REQUEST_ID.test(id);

/** 1 to 8192 bytes of UTF-8, and no control character but a new line, a tab and a carriage return. */
export function taskWordsOk(words: string): boolean {
  if (CONTROL.test(words)) return false;
  const n = bytes(words);
  return n >= 1 && n <= WORDS_MAX_BYTES;
}

export type TaskRefusal = "bad-project" | "bad-words" | "bad-request-id" | "not-on-allowlist" | "too-many-pending";

/** The phone shows these as they are; none carries a value the phone didn't type. */
export const TASK_REFUSAL_WORDS: Record<TaskRefusal, string> = {
  "bad-project": "That isn't a project name Hermes can use.",
  "bad-words": "The task is empty, too long, or holds a character that can't be sent.",
  "bad-request-id": "That request number was not accepted. Try again.",
  "not-on-allowlist": "That project isn't on the allow-list.",
  "too-many-pending": "Too many tasks are waiting to be picked up. Wait for some to be sent.",
};

/** What a stored submission says of itself: the row without its words. */
export interface SubmissionFacts {
  requestId: string;
  project: string;
  status: SubmissionStatus;
  task: string | null;
  reason: string | null;
  why: string | null;
  /** Whether it is this phone's own. */
  mine: boolean;
}

export type TaskJudgement = { ok: true } | { replay: SubmissionFacts } | { refused: TaskRefusal; why: string };

const refuse = (refused: TaskRefusal): TaskJudgement => ({ refused, why: TASK_REFUSAL_WORDS[refused] });

/**
 * `existing` is the row already stored under this request id, if any; `allowlist` the one the companion last sent (null when
 * none is known); `pending` this phone's submissions still waiting. The same id again is the same submission, so a resend
 * after a lost reply is one task; another phone's id is refused without saying anything of the row it names.
 */
export function judgeTask(a: { project: string; words: string; requestId: string; allowlist: readonly string[] | null; pending: number; existing: SubmissionFacts | null }): TaskJudgement {
  if (a.existing) return a.existing.mine ? { replay: a.existing } : refuse("bad-request-id");
  if (!requestIdOk(a.requestId)) return refuse("bad-request-id");
  if (a.project.length < 1 || a.project.length > CAPS.project || !PROJECT_NAME.test(a.project)) return refuse("bad-project");
  if (!taskWordsOk(a.words)) return refuse("bad-words");
  if (a.allowlist === null || !a.allowlist.includes(a.project)) return refuse("not-on-allowlist");
  if (a.pending >= PENDING_MAX) return refuse("too-many-pending");
  return { ok: true };
}

export interface SubmissionRow {
  requestId: string;
  project: string;
  words: string;
  status: SubmissionStatus;
  submittedAt: number;
  task?: string;
  reason?: string;
  why?: string;
}

/** What the companion takes: the waiting ones the store hasn't expired, oldest first, at most 20. */
export function takeOf(rows: SubmissionRow[], now: number): { requestId: string; project: string; words: string; submittedAt: number }[] {
  return rows
    .filter((r) => r.status === "pending" && now - r.submittedAt <= SUBMISSION_TTL_MS)
    .sort((a, b) => a.submittedAt - b.submittedAt || a.requestId.localeCompare(b.requestId))
    .slice(0, TAKE_MAX)
    .map(({ requestId, project, words, submittedAt }) => ({ requestId, project, words, submittedAt }));
}

export interface SubmissionView {
  requestId: string;
  project: string;
  status: SubmissionStatus;
  task: string | null;
  reason: string | null;
  why: string | null;
  submittedAt: number;
}

/** A phone's own last 20, newest first. The words are not copied: a pending row's are the store's, and a settled row has none. */
export function recentOf(rows: SubmissionRow[]): SubmissionView[] {
  return [...rows]
    .sort((a, b) => b.submittedAt - a.submittedAt || b.requestId.localeCompare(a.requestId))
    .slice(0, RECENT_MAX)
    .map((r) => ({ requestId: r.requestId, project: r.project, status: r.status, task: r.task ?? null, reason: r.reason ?? null, why: r.why ?? null, submittedAt: r.submittedAt }));
}

/** Why a settlement is refused, or null: a card id, a kebab reason of 1 to 40 characters, a why of at most 240. */
export function settleViolation(s: { outcome: Outcome; at: number; task?: string; reason?: string; why?: string }): string | null {
  if (!Number.isFinite(s.at)) return "the time is not a number";
  if (s.task !== undefined && !CARD_ID.test(s.task)) return "the task is not a card id";
  if (s.reason !== undefined && (s.reason.length < 1 || s.reason.length > 40 || !REASON.test(s.reason))) return "the reason is not kebab case of 1 to 40 characters";
  if (s.why !== undefined && [...s.why].length > WHY_MAX) return `the why is over ${WHY_MAX} characters`;
  return null;
}
