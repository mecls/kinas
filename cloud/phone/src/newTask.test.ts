import { describe, expect, test } from "bun:test";
import {
  EMPTY_DRAFT,
  EMPTY_LIST_LINE,
  MAX_WORDS_BYTES,
  NO_PROJECT_LINE,
  SEND_NOTE,
  chosenProject,
  checkWords,
  draftAfterAnswer,
  draftAfterDoorFailure,
  nextRequest,
  sendState,
  submissionRows,
  submittedLine,
  type SubmissionView,
  type TaskMemo,
} from "./newTask.ts";
import { mintRequestId } from "./model.ts";

const NOW = 1_780_000_000_000;
let n = 0;
const mint = () => `id-${++n}`;

describe("the words", () => {
  test("empty, or only blanks, cannot be sent", () => {
    expect(checkWords("")).toEqual({ ok: false, why: "empty" });
    expect(checkWords("  \n\t \r\n ")).toEqual({ ok: false, why: "empty" });
  });
  test("what is sent is what was typed, trimmed at both ends; new lines, tabs and carriage returns inside stay", () => {
    expect(checkWords("  fix the crash\n\n")).toEqual({ ok: true, words: "fix the crash" });
    expect(checkWords("one\n\ttwo\r\nthree")).toEqual({ ok: true, words: "one\n\ttwo\r\nthree" });
  });
  test("the limit is bytes, not characters, and is measured on what is sent", () => {
    expect(MAX_WORDS_BYTES).toBe(8192);
    expect(checkWords("a".repeat(8192)).ok).toBe(true);
    expect(checkWords("a".repeat(8193))).toEqual({ ok: false, why: "too-long" });
    expect(checkWords("é".repeat(4096)).ok).toBe(true);
    expect(checkWords("é".repeat(4097))).toEqual({ ok: false, why: "too-long" });
    expect(checkWords("😀".repeat(2048)).ok).toBe(true);
    expect(checkWords("😀".repeat(2049))).toEqual({ ok: false, why: "too-long" });
    expect(checkWords(`  ${"a".repeat(8192)}  `).ok).toBe(true);
  });
  test.each([["NUL", "a\u0000b"], ["escape", "a\u001bb"], ["bell", "a\u0007b"], ["delete", "a\u007fb"], ["a C1 control", "a\u0085b"], ["at the edge", "\u0000hello"]])("%s is refused, never trimmed away", (_n, text) => {
    expect(checkWords(text)).toEqual({ ok: false, why: "control" });
  });
});

describe("whether Send is on", () => {
  const ok = { projects: ["harbor", "shop"], project: "shop", words: "do it", sending: false };
  test("a project from the list, words, nothing in flight: on, with the words as they would go", () => {
    expect(sendState(ok)).toEqual({ on: true, words: "do it", off: null });
    expect(sendState({ ...ok, words: "  do it \n" }).words).toBe("do it");
  });
  test("in flight: off", () => expect(sendState({ ...ok, sending: true }).on).toBe(false));
  test("no project on the list: off, and it says why", () => {
    const s = sendState({ ...ok, projects: [], project: null });
    expect(s.on).toBe(false);
    expect(s.off).toBe(NO_PROJECT_LINE);
    expect(NO_PROJECT_LINE).toBe("No project is on the allow-list yet.");
  });
  test("a project that is not on the list, or none chosen: off", () => {
    expect(sendState({ ...ok, project: "other" }).on).toBe(false);
    expect(sendState({ ...ok, project: null }).on).toBe(false);
  });
  test("empty words: off, and quietly (the box is simply empty); words that can't be sent say why", () => {
    expect(sendState({ ...ok, words: "  " })).toEqual({ on: false, words: null, off: null });
    expect(sendState({ ...ok, words: "a".repeat(9000) })).toEqual({ on: false, words: null, off: "A task is at most 8192 bytes: shorten it." });
    expect(sendState({ ...ok, words: "a\u0000" })).toEqual({ on: false, words: null, off: "A task can't hold control characters." });
  });
});

describe("the project", () => {
  test("the chosen project stands while it is on the list; a lone project is chosen for you; else none", () => {
    expect(chosenProject(["harbor", "shop"], "shop")).toBe("shop");
    expect(chosenProject(["harbor", "shop"], null)).toBeNull();
    expect(chosenProject(["harbor", "shop"], "gone")).toBeNull();
    expect(chosenProject(["shop"], null)).toBe("shop");
    expect(chosenProject(["shop"], "gone")).toBe("shop");
    expect(chosenProject([], "shop")).toBeNull();
  });
});

describe("one request id per typed task", () => {
  test("a first send mints an id and remembers the project and words it was for", () => {
    n = 0;
    expect(nextRequest(null, "shop", "do it", null, mint)).toEqual({ id: "id-1", project: "shop", words: "do it" });
  });
  test("after a failure that never reached the store, the same project and words keep their id", () => {
    n = 0;
    const first = nextRequest(null, "shop", "do it", null, mint);
    expect(nextRequest(first, "shop", "do it", "door-failed", mint)).toBe(first);
    expect(n).toBe(1);
  });
  test("other words, another project, or any answer from the store makes a new id", () => {
    n = 0;
    const first = nextRequest(null, "shop", "do it", null, mint);
    expect(nextRequest(first, "shop", "do it differently", "door-failed", mint).id).toBe("id-2");
    expect(nextRequest(first, "harbor", "do it", "door-failed", mint).id).toBe("id-3");
    expect(nextRequest(first, "shop", "do it", "answered", mint).id).toBe("id-4");
    expect(nextRequest(first, "shop", "do it", null, mint).id).toBe("id-5");
  });
  test("an id minted for real is one the store accepts", () => {
    expect(nextRequest(null, "shop", "do it", null).id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/);
    expect(nextRequest(null, "shop", "do it", null, mintRequestId).id).toMatch(/^phone-[0-9a-f]{16}$/);
  });
});

describe("what the box keeps between visits to the tab", () => {
  const memo: TaskMemo = { id: "id-1", project: "shop", words: "do it" };
  const typed = { project: "shop", words: "do it", memo, last: null } as const;
  test("a sent task empties it", () => expect(draftAfterAnswer({ ...typed }, true)).toEqual(EMPTY_DRAFT));
  test("a refusal keeps the project and the words and forgets the id", () => {
    expect(draftAfterAnswer({ ...typed }, false)).toEqual({ project: "shop", words: "do it", memo: null, last: "answered" });
  });
  test("a door failure keeps the words and the id for the next try", () => {
    expect(draftAfterDoorFailure({ ...typed }, memo)).toEqual({ project: "shop", words: "do it", memo, last: "door-failed" });
  });
  test("the draft that is empty has no project, no words, no id", () => expect(EMPTY_DRAFT).toEqual({ project: null, words: "", memo: null, last: null }));
});

describe("what the store's answer to a send does to the box", () => {
  test("a task the store holds clears the box and says it is waiting", () => {
    const r = submittedLine({ status: "pending", requestId: "r" });
    expect(r.close).toBe(true);
    expect(r.problem).toBeNull();
    expect(r.done).toBe("Sent. Waiting for the home lab to pick it up.");
  });
  test("a replay of one already settled says what became of it", () => {
    expect(submittedLine({ status: "created", requestId: "r", task: "t_0a1b2c3d" })).toEqual({ close: true, done: "Sent to Hermes as a card.", problem: null });
    expect(submittedLine({ status: "already", requestId: "r" })).toEqual({ close: true, done: "Already sent.", problem: null });
  });
  test("a refusal keeps the box open and says why in the store's or the companion's own words, on one line", () => {
    expect(submittedLine({ refused: "not-on-allowlist", why: "That project isn't on the allow-list." })).toEqual({ close: false, done: null, problem: "That project isn't on the allow-list." });
    expect(submittedLine({ status: "refused", requestId: "r", why: "Hermes\nis   full" }).problem).toBe("Hermes is full");
    expect(submittedLine({ status: "refused", requestId: "r", reason: "queue-full" }).problem).toBe("Hermes refused this task (queue-full).");
    expect(submittedLine({ status: "refused", requestId: "r" }).problem).toBe("Hermes refused this task.");
    expect(submittedLine({ status: "expired", requestId: "r" })).toMatchObject({ close: false, problem: "Too old: the home lab didn't pick it up. Send it again." });
  });
  test("a refusal's why is at most 240 characters", () => {
    expect([...submittedLine({ status: "refused", requestId: "r", why: "x".repeat(500) }).problem!].length).toBe(240);
  });
});

describe("the phone's own list", () => {
  const row = (over: Partial<SubmissionView>): SubmissionView => ({ requestId: "r", project: "shop", status: "pending", task: null, reason: null, why: null, submittedAt: NOW - 3 * 60_000, ...over });
  test("each state in plain words, with the project, the card and the age", () => {
    const rows = submissionRows(
      [
        row({ requestId: "a", status: "pending" }),
        row({ requestId: "b", status: "created", task: "t_0a1b2c3d" }),
        row({ requestId: "c", status: "already" }),
        row({ requestId: "d", status: "refused", why: "Hermes has no room today." }),
        row({ requestId: "e", status: "refused", reason: "queue-full" }),
        row({ requestId: "f", status: "refused" }),
        row({ requestId: "g", status: "expired" }),
      ],
      NOW,
    );
    expect(rows.map((r) => [r.key, r.state, r.words])).toEqual([
      ["a", "waiting", "Waiting for the home lab"],
      ["b", "sent", "Sent as a card"],
      ["c", "already", "Already sent"],
      ["d", "refused", "Refused: Hermes has no room today."],
      ["e", "refused", "Refused (queue-full)"],
      ["f", "refused", "Refused"],
      ["g", "old", "Too old: not picked up. Send it again."],
    ]);
    expect(rows[0]!.meta).toBe("shop · 3 min ago");
    expect(rows[1]!.meta).toBe("shop · t_0a1b2c3d · 3 min ago");
  });
  test("the order is the store's (newest first), and nothing but the rows' own fields is shown", () => {
    const rows = submissionRows([row({ requestId: "new", submittedAt: NOW }), row({ requestId: "old", submittedAt: NOW - 1000 })], NOW);
    expect(rows.map((r) => r.key)).toEqual(["new", "old"]);
    expect(Object.keys(rows[0]!).sort()).toEqual(["key", "meta", "state", "words"]);
  });
  test("a refusal's reason or why that is longer than a line is cut to one", () => {
    expect(submissionRows([row({ status: "refused", why: "a\n\nb" })], NOW)[0]!.words).toBe("Refused: a b");
  });
  test("with nothing sent yet the list says so", () => expect(EMPTY_LIST_LINE).toBe("No tasks sent from this phone yet."));
});

test("the quiet line says where the words go and how long they stay, and no more", () => {
  expect(SEND_NOTE).toMatch(/Hermes/);
  expect(SEND_NOTE).toMatch(/words/i);
  expect(SEND_NOTE).toMatch(/after a day/);
  expect(SEND_NOTE.length).toBeLessThan(240);
});
