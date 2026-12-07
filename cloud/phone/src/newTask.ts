// The phone's New task tab (Hermes and Pi, slice 8; DESIGN.md 1.15, the Sheet's phone twin): what may be sent, when Send is
// on, the request id's life and the words of every state. Pure, so newTask.test.ts holds them and the view only draws. The
// rules are the Mac's (`app/src/crew/newTask.ts`), restated here because the phone is its own build.

import { WORDS_MAX_BYTES, type SubmissionStatus } from "../../convex/lib/submissions.ts";
import { ago, mintRequestId } from "./model.ts";

/** What the store and the companion accept of a task, in UTF-8 bytes, once trimmed. */
export const MAX_WORDS_BYTES = WORDS_MAX_BYTES;

/** What the tab says about itself, once, in the quiet line under the box. */
export const SEND_NOTE = "Goes to Hermes through the home lab. Only your words are sent. The store forgets them once the home lab has them, or after a day. Slow work: it waits first, then takes minutes to hours.";
export const EMPTY_LIST_LINE = "No tasks sent from this phone yet.";
export const NO_PROJECT_LINE = "No project is on the allow-list yet.";
const TOO_OLD = "Too old: the home lab didn't pick it up. Send it again.";

const bytes = (s: string) => new TextEncoder().encode(s).length;
/** NUL and every other control character except a new line, a tab and a carriage return. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export type WordsCheck = { ok: true; words: string } | { ok: false; why: "empty" | "too-long" | "control" };

/** The words as they would be sent (trimmed at both ends), or why they cannot be. The control check comes first: a hidden character is refused, never trimmed away. */
export function checkWords(typed: string): WordsCheck {
  if (CONTROL.test(typed)) return { ok: false, why: "control" };
  const words = typed.trim();
  if (words === "") return { ok: false, why: "empty" };
  if (bytes(words) > MAX_WORDS_BYTES) return { ok: false, why: "too-long" };
  return { ok: true, words };
}

const WORDS_OFF = {
  "too-long": `A task is at most ${MAX_WORDS_BYTES} bytes: shorten it.`,
  control: "A task can't hold control characters.",
} as const;

/** The project in use: the one picked while it is on the list, else the only one there is, else none. */
export function chosenProject(projects: readonly string[], picked: string | null): string | null {
  if (picked !== null && projects.includes(picked)) return picked;
  return projects.length === 1 ? projects[0]! : null;
}

/** Whether Send is on, the words it would send, and the one line that says why it is off when there is something to say. An empty box says nothing: it is simply empty. */
export function sendState(i: { projects: readonly string[]; project: string | null; words: string; sending: boolean }): { on: boolean; words: string | null; off: string | null } {
  if (i.projects.length === 0) return { on: false, words: null, off: NO_PROJECT_LINE };
  const checked = checkWords(i.words);
  if (!checked.ok) return { on: false, words: null, off: checked.why === "empty" ? null : WORDS_OFF[checked.why] };
  const chosen = i.project !== null && i.projects.includes(i.project);
  return { on: chosen && !i.sending, words: checked.words, off: null };
}

/** The id a send used, with the project and words it was for. */
export interface TaskMemo {
  id: string;
  project: string;
  words: string;
}
/** How the last try ended: the store answered (even with a refusal), or the call never got an answer. */
export type LastTry = "answered" | "door-failed" | null;

/**
 * The id the next send uses: the one the last try used, when that try never got an answer and the project and words are the
 * same, so the store sees one task however many times Send is pressed. After any answer, or with other words or another
 * project, a new id: the next send is a new task.
 */
export function nextRequest(prev: TaskMemo | null, project: string, words: string, last: LastTry, mint: () => string = mintRequestId): TaskMemo {
  if (prev && last === "door-failed" && prev.project === project && prev.words === words) return prev;
  return { id: mint(), project, words };
}

/** What the tab keeps between visits, in memory only, until the words are sent. */
export interface Draft {
  project: string | null;
  words: string;
  memo: TaskMemo | null;
  last: LastTry;
}
export const EMPTY_DRAFT: Draft = { project: null, words: "", memo: null, last: null };

/** The store answered: a held task empties the draft; a refusal keeps the project and the words and forgets the id. */
export const draftAfterAnswer = (d: Draft, closed: boolean): Draft => (closed ? EMPTY_DRAFT : { project: d.project, words: d.words, memo: null, last: "answered" });
/** The call failed before any answer: the words and the id are kept for the next try. */
export const draftAfterDoorFailure = (d: Draft, memo: TaskMemo): Draft => ({ project: d.project, words: d.words, memo, last: "door-failed" });

/** What `submitTask` hands back: a refusal as a value, or where the submission stands. */
export type SubmitResult =
  | { refused: string; why: string }
  | { status: SubmissionStatus; requestId: string; task?: string; reason?: string; why?: string };

/** A sentence on one line, at most 240 characters (the contract's own cap). */
const oneLine = (s: string) => [...s.replace(/\s+/g, " ").trim()].slice(0, 240).join("");

/** What the answer does to the tab: closes the box with a line of its own, or keeps it with the refusal's sentence. */
export function submittedLine(r: SubmitResult): { close: boolean; done: string | null; problem: string | null } {
  if ("refused" in r) return { close: false, done: null, problem: oneLine(r.why) };
  switch (r.status) {
    case "pending":
      return { close: true, done: "Sent. Waiting for the home lab to pick it up.", problem: null };
    case "created":
      return { close: true, done: "Sent to Hermes as a card.", problem: null };
    case "already":
      return { close: true, done: "Already sent.", problem: null };
    case "expired":
      return { close: false, done: null, problem: TOO_OLD };
    case "refused": {
      const why = r.why === undefined ? "" : oneLine(r.why);
      return { close: false, done: null, problem: why !== "" ? why : r.reason ? `Hermes refused this task (${oneLine(r.reason)}).` : "Hermes refused this task." };
    }
  }
}

/** One of this phone's submissions as the store lists it: where it stands, never the words. */
export interface SubmissionView {
  requestId: string;
  project: string;
  status: SubmissionStatus;
  task: string | null;
  reason: string | null;
  why: string | null;
  submittedAt: number;
}
export interface SubmissionRowView {
  key: string;
  state: "waiting" | "sent" | "already" | "refused" | "old";
  words: string;
  meta: string;
}

function stateOf(s: SubmissionView): Pick<SubmissionRowView, "state" | "words"> {
  switch (s.status) {
    case "pending":
      return { state: "waiting", words: "Waiting for the home lab" };
    case "created":
      return { state: "sent", words: "Sent as a card" };
    case "already":
      return { state: "already", words: "Already sent" };
    case "expired":
      return { state: "old", words: "Too old: not picked up. Send it again." };
    case "refused": {
      const why = s.why === null ? "" : oneLine(s.why);
      return { state: "refused", words: why !== "" ? `Refused: ${why}` : s.reason ? `Refused (${oneLine(s.reason)})` : "Refused" };
    }
  }
}

/** The list the tab draws, in the store's order (newest first): a line for the state, a line for project, card and age. */
export function submissionRows(list: readonly SubmissionView[], now: number): SubmissionRowView[] {
  return list.map((s) => ({
    key: s.requestId,
    ...stateOf(s),
    meta: [s.project, s.status === "created" ? s.task : null, ago(s.submittedAt, now)].filter((x): x is string => x !== null && x !== "").join(" · "),
  }));
}
