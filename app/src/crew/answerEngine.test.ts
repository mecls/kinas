import { describe, expect, test } from "bun:test";
import {
  FROM_WORKER,
  answerFailure,
  answerNotice,
  answerWords,
  denyAction,
  denyOnEngine,
  engineKey,
  engineOffer,
  isEngineQuestion,
  nextAnswerId,
  recordTry,
  type AnswerTries,
} from "./answerEngine.ts";
import { MAX_WORDS_BYTES } from "./newTask.ts";

// Slice 8 of "the crew becomes Hermes and Pi" (build spec §20 D1 and D2): answering a worker's question on the Hermes engine.

const question = { verb: "blocked", key: "b4-1796590000" };
const held = { verb: "captain-hold", key: "b4-1796590000" };
const ready = { verb: "ready", key: `ready-${"a".repeat(40)}` };

describe("what the Inbox offers on the Hermes engine", () => {
  test("a worker's question is an answerable question: verb blocked, key b<run>-<seconds>", () => {
    expect(isEngineQuestion(question)).toBe(true);
    expect(isEngineQuestion({ verb: "blocked", key: "b12-3" })).toBe(true);
  });
  test("a held item, a ready item and a key of another shape are not questions", () => {
    expect(isEngineQuestion(held)).toBe(false);
    expect(isEngineQuestion(ready)).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "ready-" + "a".repeat(40) })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "b-1" })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "b4-" })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "b4-1796590000 " })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "xb4-1796590000" })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "b12345678901-1" })).toBe(false);
    expect(isEngineQuestion({ verb: "blocked", key: "b1-1234567890123" })).toBe(false);
    expect(isEngineQuestion({ verb: "captain-hold", key: "b4-1796590000" })).toBe(false);
  });
  test("a question offers Answer and Deny (Deny only says it is not built), never Approve", () => {
    expect(engineOffer(question)).toEqual({ approve: false, answer: true, deny: true });
  });
  test("a held item offers nothing: it shows its one line", () => {
    expect(engineOffer(held)).toEqual({ approve: false, answer: false, deny: false });
  });
  test("a ready-to-merge item offers Approve only", () => {
    expect(engineOffer(ready)).toEqual({ approve: true, answer: false, deny: false });
  });
  test("a decision of any other shape offers nothing: the companion could only refuse it", () => {
    expect(engineOffer({ verb: "blocked", key: "whatever" })).toEqual({ approve: false, answer: false, deny: false });
  });
  test("every question is labelled From the worker, and nothing says Hermes answered", () => {
    expect(FROM_WORKER).toBe("From the worker");
    expect(FROM_WORKER.toLowerCase()).not.toContain("hermes");
  });
});

describe("the words of an answer", () => {
  test("empty or blank words leave Send off, with nothing said", () => {
    expect(answerWords("")).toEqual({ on: false, words: null, off: null });
    expect(answerWords("  \n\t ")).toEqual({ on: false, words: null, off: null });
  });
  test("words are trimmed and Send is on", () => {
    expect(answerWords("  use the second one \n")).toEqual({ on: true, words: "use the second one", off: null });
  });
  test("new line, tab and carriage return are allowed inside", () => {
    expect(answerWords("a\nb\tc\r\nd").on).toBe(true);
  });
  test("a control character turns Send off and says why", () => {
    const r = answerWords("a\u0000b");
    expect(r.on).toBe(false);
    expect(r.off).toContain("control");
    expect(answerWords("a\u001bb").on).toBe(false);
  });
  test("8192 bytes is the most, counted in bytes not characters", () => {
    expect(answerWords("x".repeat(MAX_WORDS_BYTES)).on).toBe(true);
    const over = answerWords("x".repeat(MAX_WORDS_BYTES + 1));
    expect(over.on).toBe(false);
    expect(over.off).toContain("8192");
    expect(answerWords("é".repeat(MAX_WORDS_BYTES / 2)).on).toBe(true);
    expect(answerWords("é".repeat(MAX_WORDS_BYTES / 2 + 1)).on).toBe(false);
  });
});

describe("the request id of an answer", () => {
  let n = 0;
  const mint = () => `id-${++n}`;
  const first = (tries: AnswerTries = new Map()) => nextAnswerId(tries, "t1", "b4-1", "go", mint);

  test("a first answer mints an id", () => {
    expect(first().id).toMatch(/^id-/);
  });
  test("the same id is re-sent for the same task, key and words after a door failure", () => {
    const a = first();
    const tries = recordTry(new Map(), "t1", "b4-1", a, "door-failed");
    expect(nextAnswerId(tries, "t1", "b4-1", "go", mint)).toBe(a);
    // and again after a second failure
    expect(nextAnswerId(recordTry(tries, "t1", "b4-1", a, "door-failed"), "t1", "b4-1", "go", mint)).toBe(a);
  });
  test("a try that is not yet answered counts as a failed one (the sheet's rule)", () => {
    const a = first();
    expect(nextAnswerId(recordTry(new Map(), "t1", "b4-1", a, "door-failed"), "t1", "b4-1", "go", mint)).toBe(a);
  });
  // delivered, already, not_open and refused are all answers from the companion
  for (const outcome of ["delivered", "already", "not_open", "refused"]) {
    test(`a new id after ${outcome}`, () => {
      const a = first();
      const tries = recordTry(new Map(), "t1", "b4-1", a, "answered");
      const b = nextAnswerId(tries, "t1", "b4-1", "go", mint);
      expect(b.id).not.toBe(a.id);
      expect(outcome).toBeTruthy();
    });
  }
  test("a new id when the words, the key or the task change", () => {
    const a = first();
    const tries = recordTry(new Map(), "t1", "b4-1", a, "door-failed");
    expect(nextAnswerId(tries, "t1", "b4-1", "go on", mint).id).not.toBe(a.id);
    expect(nextAnswerId(tries, "t1", "b4-2", "go", mint).id).not.toBe(a.id);
    expect(nextAnswerId(tries, "t2", "b4-1", "go", mint).id).not.toBe(a.id);
  });
  test("one item's failure does not lend its id to another item", () => {
    const a = first();
    const tries = recordTry(new Map(), "t1", "b4-1", a, "door-failed");
    const other = nextAnswerId(tries, "t2", "b9-1", "go", mint);
    expect(other.id).not.toBe(a.id);
    // and A's id is still there for A
    expect(nextAnswerId(recordTry(tries, "t2", "b9-1", other, "door-failed"), "t1", "b4-1", "go", mint)).toBe(a);
  });
  test("task and key cannot run together into another pair", () => {
    const a = nextAnswerId(new Map(), "t1b", "4-1", "go", mint);
    const tries = recordTry(new Map(), "t1b", "4-1", a, "door-failed");
    expect(nextAnswerId(tries, "t1", "b4-1", "go", mint).id).not.toBe(a.id);
  });
  test("recordTry does not change the map it was given", () => {
    const base: AnswerTries = new Map();
    recordTry(base, "t1", "b4-1", first(), "answered");
    expect(base.size).toBe(0);
  });
});

describe("the wording of every outcome", () => {
  test("delivered: a toast, and the box closes", () => {
    expect(answerNotice({ outcome: "delivered", reason: null, why: null })).toEqual({ text: "Sent to the worker: it continues from your answer", error: false, close: true, problem: null });
  });
  test("already: it leaves", () => {
    expect(answerNotice({ outcome: "already", reason: null, why: null })).toEqual({ text: "Already answered", error: false, close: true, problem: null });
  });
  test("not_open: the question changed, so the item leaves as stale", () => {
    expect(answerNotice({ outcome: "not_open", reason: null, why: null })).toEqual({ text: "That question has changed: look at it again", error: true, close: true, problem: null });
  });
  test("refused: the companion's own sentence, the box stays open", () => {
    const n = answerNotice({ outcome: "refused", reason: "not-a-question", why: "That card is not waiting on a question." });
    expect(n).toEqual({ text: "Not sent: That card is not waiting on a question.", error: true, close: false, problem: "Not sent: That card is not waiting on a question." });
  });
  test("refused without a sentence still says it was not sent", () => {
    expect(answerNotice({ outcome: "refused", reason: null, why: null }).text).toBe("Not sent");
    expect(answerNotice({ outcome: "refused", reason: null, why: "  " }).close).toBe(false);
  });
  test("only the success and the stale outcomes close the box", () => {
    for (const [o, close] of [["delivered", true], ["already", true], ["not_open", true], ["refused", false]] as const) {
      expect(answerNotice({ outcome: o, reason: null, why: null }).close).toBe(close);
    }
  });
});

describe("a door failure", () => {
  test("unreachable says the door's own words at once and keeps the words", () => {
    expect(answerFailure("unreachable", "Can't reach the home lab: timed out. Nothing was sent; your words are kept.")).toBe("Can't reach the home lab: timed out. Nothing was sent; your words are kept.");
  });
  test("unreachable with no words says one line of its own", () => {
    expect(answerFailure("unreachable", "  ")).toContain("Nothing was sent");
  });
  test("not_hermes and engine_not_ready are the one fixed line", () => {
    expect(answerFailure("not_hermes", "x")).toBe("This machine isn't set to the Hermes engine.");
    expect(answerFailure("engine_not_ready", "y")).toBe("This machine isn't set to the Hermes engine.");
  });
  test("a bad_* code says it can't be sent, in the door's words", () => {
    expect(answerFailure("bad_task", "That is not a question of the Hermes engine")).toBe("That can't be sent: That is not a question of the Hermes engine");
    expect(answerFailure("bad_words", "The words are empty.")).toBe("That can't be sent: The words are empty.");
    expect(answerFailure("bad_request", "Not accepted.")).toBe("That can't be sent: Not accepted.");
  });
  test("any other failure is the door's message, else a line of ours", () => {
    expect(answerFailure("no_engine_address", "There is no engine address.")).toBe("There is no engine address.");
    expect(answerFailure("internal", "")).toContain("Nothing was sent");
    expect(answerFailure(null, "boom")).toBe("boom");
  });
});

describe("Deny on the Hermes engine", () => {
  test("it says it arrives with corrections and opens no box", () => {
    expect(denyOnEngine()).toBe("Deny arrives with corrections: for now, answer the question or leave it");
  });
  test("on the Hermes engine Deny is a notice; on Firstmate it is the box it always was", () => {
    expect(denyAction(true)).toBe("notice");
    expect(denyAction(false)).toBe("box");
  });
});

describe("the keys A, R and D on the Hermes engine follow what the item offers", () => {
  test("a question: R and D act, A does nothing", () => {
    const o = engineOffer(question);
    expect(engineKey("approve", o)).toBeNull();
    expect(engineKey("answer", o)).toBe("answer");
    expect(engineKey("deny", o)).toBe("deny");
  });
  test("a ready item: A acts, R and D do nothing", () => {
    const o = engineOffer(ready);
    expect(engineKey("approve", o)).toBe("approve");
    expect(engineKey("answer", o)).toBeNull();
    expect(engineKey("deny", o)).toBeNull();
  });
  test("a held item: nothing acts; no key at all is no action", () => {
    const o = engineOffer(held);
    for (const a of ["approve", "answer", "deny"] as const) expect(engineKey(a, o)).toBeNull();
    expect(engineKey(null, engineOffer(question))).toBeNull();
  });
});
