import type { EngineDecision } from "../api.ts";
import { NOT_HERMES_LINE, type RequestMemo } from "./newTask.ts";
import { recordTry, nextAnswerId, type AnswerTries } from "./answerEngine.ts";

// Deny on a ready item, Retry and Escalate on a held one, on the Hermes engine (build spec §22 D2, D6, D8; DESIGN.md 1.15). Pure, so
// engineActions.test.ts holds the words of every outcome and the request id's life, and the Inbox, the task panel and Home only draw them.
// Nothing here is for the Firstmate path.

/** The three typed requests this slice adds to the door: Deny carries the captain's note, the other two carry no words. */
export type EngineVerb = "deny" | "retry" | "escalate";

/** The sentence of a refusal, one line, no longer than the contract's 240 characters. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);

const WORDS: Record<EngineVerb, { delivered: string; already: string; refused: string }> = {
  deny: { delivered: "Sent back to the worker as a correction", already: "Already sent back", refused: "Not sent" },
  retry: { delivered: "Retrying: the worker starts again", already: "Already retried", refused: "Not retried" },
  escalate: { delivered: "Sent to a cloud model", already: "Already sent to a cloud model", refused: "Not sent" },
};
const CHANGED = "That item has changed: look at it again";

/**
 * What the companion's answer does: the toast, whether the box closes (for Retry and Escalate, whether the request is done with), and the
 * line to keep (a refusal's own sentence: under the open box for a Deny, under the item for the other two). Only a refusal keeps them.
 */
export function actionNotice(action: EngineVerb, d: EngineDecision): { text: string; error: boolean; close: boolean; problem: string | null } {
  const w = WORDS[action];
  switch (d.outcome) {
    case "delivered":
      return { text: w.delivered, error: false, close: true, problem: null };
    case "already":
      return { text: w.already, error: false, close: true, problem: null };
    case "not_open":
      return { text: CHANGED, error: true, close: true, problem: null };
    case "refused": {
      const why = d.why === null ? "" : oneLine(d.why);
      const line = why !== "" ? `${w.refused}: ${why}` : w.refused;
      return { text: line, error: true, close: false, problem: line };
    }
  }
}

// Retry and Escalate on one held item are two requests and never share an id: the verb leads the name of the item the try is kept under.
const itemOf = (action: EngineVerb, key: string) => `${action}\u0000${key}`;

/**
 * The id the next press uses (PRD rule 18, the same as an answer's): the one the last try of this verb on this task and key used, when it never
 * reached the companion and the words are the same (Retry and Escalate have none); any answer from the companion, or other words, a new one.
 */
export function nextActionId(tries: AnswerTries, action: EngineVerb, task: string, key: string, words: string, mint?: () => string): RequestMemo {
  return nextAnswerId(tries, task, itemOf(action, key), words, mint);
}

/** The tries with this one noted: as a door failure before the call goes, and as answered once the companion replies. */
export function recordActionTry(tries: AnswerTries, action: EngineVerb, task: string, key: string, memo: RequestMemo, last: "answered" | "door-failed"): AnswerTries {
  return recordTry(tries, task, itemOf(action, key), memo, last);
}

/** What a door failure says (a CrewError). Nothing reached the engine; Deny's box keeps the words. */
export function actionFailure(action: EngineVerb, code: string | null, message: string): string {
  if (code === "not_hermes" || code === "engine_not_ready") return NOT_HERMES_LINE;
  const said = oneLine(message);
  if (code !== null && code.startsWith("bad_")) return `That can't be sent: ${said}`;
  if (said !== "") return said;
  return action === "deny" ? "Can't reach the home lab. Nothing was sent; your words are kept." : "Can't reach the home lab. Nothing was sent.";
}
