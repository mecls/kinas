import type { EngineDecision } from "../api.ts";
import { inboxKey } from "../ui/inboxKeys.ts";
import { MAX_WORDS_BYTES, NOT_HERMES_LINE, checkWords, nextRequestId, type RequestMemo } from "./newTask.ts";

// Answering a worker's question on the Hermes engine (build spec §20 D1 and D2; PRD rule 10 as revised; DESIGN.md 1.15). Pure, so
// answerEngine.test.ts holds the rules and the Inbox and the task panel only draw them. Nothing here is for the Firstmate path.

/** A worker's question: the companion maps it to the verb `blocked`, its key is `b<run id>-<seconds>`. */
const QUESTION_KEY = /^b[0-9]{1,10}-[0-9]{1,12}$/;
/** A ready-to-merge decision: its key names the commit that was tested. */
const READY_KEY = /^ready-[0-9a-f]{40}$/;

type Shape = { verb: string; key: string; repo?: string | null };

export const isEngineQuestion = (d: Shape): boolean => d.verb === "blocked" && QUESTION_KEY.test(d.key);

/** Which actions an item offers on the Hermes engine (DESIGN.md 1.15, slices 8 and 9). */
export interface EngineOffer {
  approve: boolean;
  answer: boolean;
  deny: boolean;
  /** A held item (a block of the runner's, key `b...`): try the card again. */
  retry: boolean;
  /** A held item whose project is on the cloud allow-list: send it to a cloud model. */
  escalate: boolean;
}
const NONE: EngineOffer = { approve: false, answer: false, deny: false, retry: false, escalate: false };

/**
 * The actions an item offers on the Hermes engine. A question is answered (Deny is there only to say what to do instead); a ready item is
 * approved or sent back with a note; a held item (`failed, needs you`, a block the runner made, key `b...`) is retried, and escalated when its
 * project is on the cloud allow-list. The Mac only hides Escalate: the companion refuses an off-list project too. A card Hermes parked
 * (key `l...`) offers nothing, since Retry and Escalate could not act on it.
 */
export function engineOffer(d: Shape, allowlist: readonly string[] | null = null): EngineOffer {
  if (isEngineQuestion(d)) return { ...NONE, answer: true, deny: true };
  if (d.verb === "captain-hold") {
    if (!QUESTION_KEY.test(d.key)) return NONE;
    return { ...NONE, retry: true, escalate: d.repo != null && allowlist !== null && allowlist.includes(d.repo) };
  }
  if (READY_KEY.test(d.key)) return { ...NONE, approve: true, deny: true };
  return NONE;
}

export type EngineAction = "approve" | "answer" | "deny" | "retry" | "escalate";

/**
 * What a pressed key does on the Hermes engine (keymap.md): A approves, R answers (on a held item, retries: there is no answer box there),
 * D denies, E escalates; only what the item offers, and nothing while its box is open, on an answered item, or with a modifier.
 */
export function engineKeyFor(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, item: { boxOpen: boolean; answered?: boolean }, offer: EngineOffer): EngineAction | null {
  const pressed = inboxKey(e, item);
  if (pressed === "approve") return offer.approve ? "approve" : null;
  if (pressed === "answer") return offer.answer ? "answer" : offer.retry ? "retry" : null;
  if (pressed === "deny") return offer.deny ? "deny" : null;
  if (item.boxOpen || item.answered || e.metaKey || e.ctrlKey || e.altKey) return null;
  return (e.key === "e" || e.key === "E") && offer.escalate ? "escalate" : null;
}

/** Every worker question goes straight to the captain: nothing says Hermes answered (PRD rule 10). */
export const FROM_WORKER = "From the worker";

/** Whether Send is on, the words it would send, and the one line that says why it is off when there is something to say (an empty box says nothing). */
export function answerWords(typed: string, noun: "answer" | "note" = "answer"): { on: boolean; words: string | null; off: string | null } {
  const checked = checkWords(typed);
  const A = noun === "note" ? "A note" : "An answer";
  if (checked.ok) return { on: true, words: checked.words, off: null };
  if (checked.why === "too-long") return { on: false, words: null, off: `${A} is at most ${MAX_WORDS_BYTES} bytes: shorten it.` };
  if (checked.why === "control") return { on: false, words: null, off: `${A} can't hold control characters.` };
  return { on: false, words: null, off: null };
}

/** The words of whichever box is open: a Deny's is a note, a question's an answer. */
export const boxWords = (typed: string, box: "answer" | "deny") => answerWords(typed, box === "deny" ? "note" : "answer");

/** How an answer's last try ended, and the id it used. */
export interface AnswerTry {
  memo: RequestMemo;
  last: "answered" | "door-failed";
}
/** The last try of every item, by task and key. */
export type AnswerTries = ReadonlyMap<string, AnswerTry>;

// The two names never run together into another pair: a NUL is neither in a task id nor in a key.
const itemOf = (task: string, key: string) => `${task}\u0000${key}`;

/**
 * The id the next Send uses (PRD rule 18, the New task sheet's rule): the one the last try for this task and key used, when that try never
 * reached the companion and the words are the same; any answer from the companion, or other words, a new one.
 */
export function nextAnswerId(tries: AnswerTries, task: string, key: string, words: string, mint?: () => string): RequestMemo {
  const prev = tries.get(itemOf(task, key));
  return nextRequestId(prev?.memo ?? null, itemOf(task, key), words, prev?.last ?? null, mint);
}

/** The tries with this one noted. Noted as a door failure before the call goes, and as answered once the companion replies. */
export function recordTry(tries: AnswerTries, task: string, key: string, memo: RequestMemo, last: AnswerTry["last"]): AnswerTries {
  return new Map(tries).set(itemOf(task, key), { memo, last });
}

/** The sentence of a refusal, one line, no longer than the contract's 240 characters. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);

/** What the companion's answer does: the toast, whether the box closes, and the line to keep in the open box (a refusal's own sentence). */
export function answerNotice(d: EngineDecision): { text: string; error: boolean; close: boolean; problem: string | null } {
  switch (d.outcome) {
    case "delivered":
      return { text: "Sent to the worker: it continues from your answer", error: false, close: true, problem: null };
    case "already":
      return { text: "Already answered", error: false, close: true, problem: null };
    case "not_open":
      return { text: "That question has changed: look at it again", error: true, close: true, problem: null };
    case "refused": {
      const why = d.why === null ? "" : oneLine(d.why);
      const line = why !== "" ? `Not sent: ${why}` : "Not sent";
      return { text: line, error: true, close: false, problem: line };
    }
  }
}

/** What a door failure says (a CrewError). Nothing reached the engine, and the box keeps the words. */
export function answerFailure(code: string | null, message: string): string {
  if (code === "not_hermes" || code === "engine_not_ready") return NOT_HERMES_LINE;
  const said = oneLine(message);
  if (code !== null && code.startsWith("bad_")) return `That can't be sent: ${said}`;
  return said !== "" ? said : "Can't reach the home lab. Nothing was sent; your words are kept.";
}

/** What Deny says on a worker's question: "no" is an answer, so the captain says what the worker should do instead (build spec §22 D2). */
export const denyOnEngine = (): string => "Answer in words: say what the worker should do instead";

/** What Deny does: on the Hermes engine a note box for a ready item and a notice for anything else (a question); on Firstmate the box it always opened. */
export const denyAction = (engine: boolean, key: string): "notice" | "box" => (!engine || READY_KEY.test(key) ? "box" : "notice");
