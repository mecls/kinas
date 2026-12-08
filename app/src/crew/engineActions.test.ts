import { describe, expect, test } from "bun:test";
import { actionFailure, actionNotice, nextActionId, recordActionTry } from "./engineActions.ts";
import type { AnswerTries } from "./answerEngine.ts";

// Slice 9 of "the crew becomes Hermes and Pi" (build spec §22 D2, D6, D8): Deny on a ready item, Retry and Escalate on a held one.
// The words of every outcome, the request id's life, and what a door failure says.

const o = (outcome: "delivered" | "already" | "not_open" | "refused", why: string | null = null) => ({ outcome, reason: null, why });

describe("what Deny says for each outcome", () => {
  test("delivered: a toast, and the box closes", () => {
    expect(actionNotice("deny", o("delivered"))).toEqual({ text: "Sent back to the worker as a correction", error: false, close: true, problem: null });
  });
  test("already: it leaves", () => {
    expect(actionNotice("deny", o("already"))).toEqual({ text: "Already sent back", error: false, close: true, problem: null });
  });
  test("not_open: the item changed, so it leaves as stale", () => {
    expect(actionNotice("deny", o("not_open"))).toEqual({ text: "That item has changed: look at it again", error: true, close: true, problem: null });
  });
  test("refused: the companion's own sentence, the box and the words stay", () => {
    expect(actionNotice("deny", o("refused", "That card is not waiting for you."))).toEqual({
      text: "Not sent: That card is not waiting for you.",
      error: true,
      close: false,
      problem: "Not sent: That card is not waiting for you.",
    });
  });
  test("a refusal's sentence is one line, at most 240 characters", () => {
    const n = actionNotice("deny", o("refused", `one\n\n two ${"x".repeat(300)}`));
    expect(n.text.startsWith("Not sent: one two xxx")).toBe(true);
    expect(n.text.length).toBe("Not sent: ".length + 240);
    expect(n.text).not.toContain("\n");
  });
  test("a refusal with no sentence still says it was not sent", () => {
    expect(actionNotice("deny", o("refused")).text).toBe("Not sent");
    expect(actionNotice("deny", o("refused", "  ")).close).toBe(false);
  });
});

describe("what Retry says for each outcome", () => {
  test("delivered", () => {
    expect(actionNotice("retry", o("delivered"))).toEqual({ text: "Retrying: the worker starts again", error: false, close: true, problem: null });
  });
  test("already", () => {
    expect(actionNotice("retry", o("already"))).toEqual({ text: "Already retried", error: false, close: true, problem: null });
  });
  test("not_open", () => {
    expect(actionNotice("retry", o("not_open"))).toEqual({ text: "That item has changed: look at it again", error: true, close: true, problem: null });
  });
  test("refused: the companion's own sentence under the item", () => {
    expect(actionNotice("retry", o("refused", "That card is not held for a failure."))).toEqual({
      text: "Not retried: That card is not held for a failure.",
      error: true,
      close: false,
      problem: "Not retried: That card is not held for a failure.",
    });
    expect(actionNotice("retry", o("refused")).text).toBe("Not retried");
  });
});

describe("what Escalate says for each outcome", () => {
  test("delivered", () => {
    expect(actionNotice("escalate", o("delivered"))).toEqual({ text: "Sent to a cloud model", error: false, close: true, problem: null });
  });
  test("already", () => {
    expect(actionNotice("escalate", o("already"))).toEqual({ text: "Already sent to a cloud model", error: false, close: true, problem: null });
  });
  test("not_open", () => {
    expect(actionNotice("escalate", o("not_open"))).toEqual({ text: "That item has changed: look at it again", error: true, close: true, problem: null });
  });
  test("refused: the companion's own sentence, say a project that is not on the allow-list", () => {
    expect(actionNotice("escalate", o("refused", "example-project is not on the cloud allow-list."))).toEqual({
      text: "Not sent: example-project is not on the cloud allow-list.",
      error: true,
      close: false,
      problem: "Not sent: example-project is not on the cloud allow-list.",
    });
    expect(actionNotice("escalate", o("refused")).text).toBe("Not sent");
  });
});

describe("only a refusal keeps the box and the item's buttons", () => {
  for (const action of ["deny", "retry", "escalate"] as const) {
    test(`${action}: delivered, already and not_open close; refused does not`, () => {
      for (const [out, close] of [["delivered", true], ["already", true], ["not_open", true], ["refused", false]] as const) {
        expect(actionNotice(action, o(out)).close).toBe(close);
      }
    });
  }
});

describe("the request id of Deny, Retry and Escalate", () => {
  let n = 0;
  const mint = () => `id-${++n}`;
  const none: AnswerTries = new Map();

  test("a first try mints an id", () => {
    expect(nextActionId(none, "deny", "t1", "ready-a", "fix it", mint).id).toMatch(/^id-/);
  });
  test("the same words, task and key after a door failure keep the id, however many times", () => {
    const a = nextActionId(none, "deny", "t1", "ready-a", "fix it", mint);
    const tries = recordActionTry(none, "deny", "t1", "ready-a", a, "door-failed");
    expect(nextActionId(tries, "deny", "t1", "ready-a", "fix it", mint)).toBe(a);
    expect(nextActionId(recordActionTry(tries, "deny", "t1", "ready-a", a, "door-failed"), "deny", "t1", "ready-a", "fix it", mint)).toBe(a);
  });
  test("other words after a door failure are another correction: a new id", () => {
    const a = nextActionId(none, "deny", "t1", "ready-a", "fix it", mint);
    const tries = recordActionTry(none, "deny", "t1", "ready-a", a, "door-failed");
    expect(nextActionId(tries, "deny", "t1", "ready-a", "fix it please", mint).id).not.toBe(a.id);
  });
  test("any answer from the companion ends the id's life", () => {
    const a = nextActionId(none, "retry", "t1", "b4-1", "", mint);
    const tries = recordActionTry(none, "retry", "t1", "b4-1", a, "answered");
    expect(nextActionId(tries, "retry", "t1", "b4-1", "", mint).id).not.toBe(a.id);
  });
  test("Retry has no words: the same press after a door failure reuses its id", () => {
    const a = nextActionId(none, "retry", "t1", "b4-1", "", mint);
    const tries = recordActionTry(none, "retry", "t1", "b4-1", a, "door-failed");
    expect(nextActionId(tries, "retry", "t1", "b4-1", "", mint)).toBe(a);
  });
  test("Retry and Escalate on one held item never lend each other an id", () => {
    const r = nextActionId(none, "retry", "t1", "b4-1", "", mint);
    const tries = recordActionTry(none, "retry", "t1", "b4-1", r, "door-failed");
    const e = nextActionId(tries, "escalate", "t1", "b4-1", "", mint);
    expect(e.id).not.toBe(r.id);
    // and Retry's id is still there for Retry
    expect(nextActionId(recordActionTry(tries, "escalate", "t1", "b4-1", e, "door-failed"), "retry", "t1", "b4-1", "", mint)).toBe(r);
  });
  test("one item's failure does not lend its id to another task or key", () => {
    const a = nextActionId(none, "escalate", "t1", "b4-1", "", mint);
    const tries = recordActionTry(none, "escalate", "t1", "b4-1", a, "door-failed");
    expect(nextActionId(tries, "escalate", "t2", "b4-1", "", mint).id).not.toBe(a.id);
    expect(nextActionId(tries, "escalate", "t1", "b9-1", "", mint).id).not.toBe(a.id);
  });
  test("recordActionTry does not change the map it was given", () => {
    const base: AnswerTries = new Map();
    recordActionTry(base, "deny", "t1", "ready-a", nextActionId(base, "deny", "t1", "ready-a", "x", mint), "answered");
    expect(base.size).toBe(0);
  });
  test("a request id keeps the contract's shape", () => {
    expect(nextActionId(none, "deny", "t1", "ready-a", "x").id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
  });
});

describe("a door failure", () => {
  test("unreachable says the door's own words", () => {
    expect(actionFailure("deny", "unreachable", "Can't reach the home lab: timed out. Nothing was sent; your words are kept.")).toBe("Can't reach the home lab: timed out. Nothing was sent; your words are kept.");
  });
  test("with no words from the door, Deny says the words are kept, Retry and Escalate do not talk of words", () => {
    expect(actionFailure("deny", "unreachable", " ")).toBe("Can't reach the home lab. Nothing was sent; your words are kept.");
    expect(actionFailure("retry", "unreachable", " ")).toBe("Can't reach the home lab. Nothing was sent.");
    expect(actionFailure("escalate", "internal", "")).toBe("Can't reach the home lab. Nothing was sent.");
  });
  test("not_hermes and engine_not_ready are the one fixed line", () => {
    for (const a of ["deny", "retry", "escalate"] as const) {
      expect(actionFailure(a, "not_hermes", "x")).toBe("This machine isn't set to the Hermes engine.");
      expect(actionFailure(a, "engine_not_ready", "y")).toBe("This machine isn't set to the Hermes engine.");
    }
  });
  test("a bad_* code says it can't be sent, in the door's words", () => {
    expect(actionFailure("retry", "bad_task", "That is not a task of the Hermes engine")).toBe("That can't be sent: That is not a task of the Hermes engine");
    expect(actionFailure("deny", "bad_words", "The words are empty.")).toBe("That can't be sent: The words are empty.");
  });
  test("any other failure is the door's message, one line", () => {
    expect(actionFailure("escalate", "no_engine_address", "There is no engine address.")).toBe("There is no engine address.");
    expect(actionFailure("retry", null, "boom\n  more")).toBe("boom more");
  });
});
