import type { EngineDecision } from "../api.ts";
import { MAX_WORDS_BYTES, NOT_HERMES_LINE, checkWords, nextRequestId, type RequestMemo } from "./newTask.ts";

// Answering a worker's question on the Hermes engine (build spec §20 D1 and D2; PRD rule 10 as revised; DESIGN.md 1.15). Pure, so
// answerEngine.test.ts holds the rules and the Inbox and the task panel only draw them. Nothing here is for the Firstmate path.

/** A worker's question: the companion maps it to the verb `blocked`, its key is `b<run id>-<seconds>`. */
const QUESTION_KEY = /^b[0-9]{1,10}-[0-9]{1,12}$/;
/** A ready-to-merge decision: its key names the commit that was tested. */
const READY_KEY = /^ready-[0-9a-f]{40}$/;

type Shape = { verb: string; key: string };

export const isEngineQuestion = (d: Shape): boolean => d.verb === "blocked" && QUESTION_KEY.test(d.key);

/**
 * The actions an item offers on the Hermes engine. A question is answered (Deny is there only to say it is not built yet); a ready item is
 * approved and nothing else; a held item ("failed, needs you") shows its one line and offers nothing, since no answer would unblock it.
 */
export function engineOffer(d: Shape): { approve: boolean; answer: boolean; deny: boolean } {
  if (isEngineQuestion(d)) return { approve: false, answer: true, deny: true };
  if (d.verb !== "captain-hold" && READY_KEY.test(d.key)) return { approve: true, answer: false, deny: false };
  return { approve: false, answer: false, deny: false };
}

/** What a pressed A, R or D does on the Hermes engine: only what the item offers; anything else is nothing. */
export function engineKey(action: "approve" | "answer" | "deny" | null, offer: { approve: boolean; answer: boolean; deny: boolean }): "approve" | "answer" | "deny" | null {
  return action !== null && offer[action] ? action : null;
}

/** Every worker question goes straight to the captain: nothing says Hermes answered (PRD rule 10). */
export const FROM_WORKER = "From the worker";

/** Whether Send is on, the words it would send, and the one line that says why it is off when there is something to say (an empty box says nothing). */
export function answerWords(typed: string): { on: boolean; words: string | null; off: string | null } {
  const checked = checkWords(typed);
  if (checked.ok) return { on: true, words: checked.words, off: null };
  if (checked.why === "too-long") return { on: false, words: null, off: `An answer is at most ${MAX_WORDS_BYTES} bytes: shorten it.` };
  if (checked.why === "control") return { on: false, words: null, off: "An answer can't hold control characters." };
  return { on: false, words: null, off: null };
}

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

/** Deny is not built on the Hermes engine: it arrives with corrections (build spec §20 D2). */
export const denyOnEngine = (): string => "Deny arrives with corrections: for now, answer the question or leave it";

/** What Deny does: on the Hermes engine a notice and no box; on Firstmate the box it always opened. */
export const denyAction = (engine: boolean): "notice" | "box" => (engine ? "notice" : "box");
