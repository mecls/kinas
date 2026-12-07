import { describe, expect, test } from "bun:test";
import type { Submitted } from "../api.ts";
import {
  checkWords,
  draftAfterAnswer,
  draftAfterDoorFailure,
  doorFailureLine,
  emptyLine,
  NO_FOLDER_LINE,
  EMPTY_DRAFT,
  EMPTY_ALLOWLIST_LINE,
  makeRequestId,
  MAX_WORDS_BYTES,
  nextRequestId,
  NOT_HERMES_LINE,
  projectsToOffer,
  REQUEST_ID,
  sendState,
  sheetKey,
  submittedLine,
  tabTarget,
  type RequestMemo,
} from "./newTask.ts";

// The New task sheet's rules (PRD §3.1, rules 6, 15, 18; build spec test 30). Pure, so the sheet is only drawing.

describe("the projects the sheet offers (test 30: only the allow-list)", () => {
  test("only projects on the allow-list, sorted", () => {
    expect(projectsToOffer(["scratch-repo", "example-owner", "kinas"], [])).toEqual(["example-owner", "kinas", "scratch-repo"]);
  });
  test("a project the Mac does not know as a folder is not offered, once the Mac knows its folders", () => {
    expect(projectsToOffer(["kinas", "elsewhere", "scratch-repo"], ["scratch-repo", "kinas", "other-folder"])).toEqual(["kinas", "scratch-repo"]);
  });
  test("a folder the Mac knows is not offered unless the allow-list names it", () => {
    expect(projectsToOffer(["kinas"], ["kinas", "not-listed"])).toEqual(["kinas"]);
  });
  test("an empty allow-list offers nothing, whatever the Mac knows", () => {
    expect(projectsToOffer([], ["kinas"])).toEqual([]);
  });
  test("a name twice is offered once", () => {
    expect(projectsToOffer(["kinas", "kinas"], [])).toEqual(["kinas"]);
  });
  test("the input is not changed", () => {
    const list = ["b", "a"];
    projectsToOffer(list, []);
    expect(list).toEqual(["b", "a"]);
  });
});

describe("what the sheet says when it offers nothing", () => {
  test("an empty allow-list says so, and where to add one", () => {
    expect(emptyLine([], ["kinas"])).toBe(EMPTY_ALLOWLIST_LINE);
    expect(emptyLine([], [])).toBe(EMPTY_ALLOWLIST_LINE);
  });
  test("a list none of whose projects is a folder this Mac knows says that instead: the list is not empty", () => {
    expect(NO_FOLDER_LINE).toBe("None of the projects on the cloud allow-list is a project folder on this Mac.");
    expect(emptyLine(["elsewhere"], ["kinas"])).toBe(NO_FOLDER_LINE);
  });
  test("when something is offered there is nothing to say", () => {
    expect(emptyLine(["kinas"], ["kinas"])).toBeNull();
    expect(emptyLine(["kinas"], [])).toBeNull();
  });
});

describe("the words (rule 6's text box)", () => {
  test("empty, or only blanks, cannot be sent", () => {
    expect(checkWords("")).toEqual({ ok: false, why: "empty" });
    expect(checkWords("  \n\t \r\n ")).toEqual({ ok: false, why: "empty" });
  });
  test("what is sent is what was typed, trimmed at both ends", () => {
    expect(checkWords("  fix the crash\n\n")).toEqual({ ok: true, words: "fix the crash" });
  });
  test("new lines, tabs and carriage returns inside the words are fine", () => {
    expect(checkWords("one\n\ttwo\r\nthree")).toEqual({ ok: true, words: "one\n\ttwo\r\nthree" });
  });
  test("the limit is bytes, not characters: 8192 bytes pass, 8193 do not", () => {
    expect(MAX_WORDS_BYTES).toBe(8192);
    expect(checkWords("a".repeat(8192)).ok).toBe(true);
    expect(checkWords("a".repeat(8193))).toEqual({ ok: false, why: "too-long" });
  });
  test("a two-byte character counts twice: 4096 pass, 4097 do not", () => {
    expect(checkWords("é".repeat(4096)).ok).toBe(true);
    expect(checkWords("é".repeat(4097))).toEqual({ ok: false, why: "too-long" });
  });
  test("a four-byte character counts four times", () => {
    expect(checkWords("😀".repeat(2048)).ok).toBe(true);
    expect(checkWords("😀".repeat(2049))).toEqual({ ok: false, why: "too-long" });
  });
  test("the length is measured after the trim, on what is sent", () => {
    expect(checkWords(`  ${"a".repeat(8192)}  `).ok).toBe(true);
  });
  test.each([["NUL", "a\u0000b"], ["escape", "a\u001bb"], ["bell", "a\u0007b"], ["delete", "a\u007fb"], ["a C1 control", "a\u0085b"]])("%s is refused", (_n, text) => {
    expect(checkWords(text)).toEqual({ ok: false, why: "control" });
  });
  test("a control character at the edge is not trimmed away silently: it is still refused", () => {
    expect(checkWords("\u0000hello")).toEqual({ ok: false, why: "control" });
  });
});

describe("whether Send is on", () => {
  const ok = { projects: ["kinas"], project: "kinas", words: "do it", sending: false };
  test("a project, words, and nothing in flight: on", () => expect(sendState(ok)).toEqual({ on: true, words: "do it", off: null }));
  test("while sending: off", () => expect(sendState({ ...ok, sending: true }).on).toBe(false));
  test("no project on the allow-list: off, and it says why", () => {
    expect(sendState({ ...ok, projects: [], project: null })).toEqual({ on: false, words: null, off: EMPTY_ALLOWLIST_LINE });
  });
  test("a project that is not among the offered: off", () => expect(sendState({ ...ok, project: "other" }).on).toBe(false));
  test("no project chosen: off", () => expect(sendState({ ...ok, project: null }).on).toBe(false));
  test("empty words: off, with no complaint (the box is simply empty)", () => expect(sendState({ ...ok, words: "  " })).toEqual({ on: false, words: null, off: null }));
  test("words that cannot be sent: off, and it says why", () => {
    expect(sendState({ ...ok, words: "a".repeat(9000) })).toEqual({ on: false, words: null, off: "A task is at most 8192 bytes: shorten it." });
    expect(sendState({ ...ok, words: "a\u0000b" })).toEqual({ on: false, words: null, off: "A task can't hold control characters." });
  });
  test("the empty allow-list sentence is the one the brief gives", () => {
    expect(EMPTY_ALLOWLIST_LINE).toBe("No project is on the cloud allow-list yet. Add one in Settings, The engine.");
  });
});

describe("the request id (rule 18: the same task is one task, even after a failed try)", () => {
  test("minted as mac-<ms>-<counter>-<4 hex>", () => {
    expect(makeRequestId(1733500000000, 7, 0xa3f9)).toBe("mac-1733500000000-7-a3f9");
    expect(makeRequestId(1733500000000, 7, 0xf)).toBe("mac-1733500000000-7-000f");
  });
  test("it always matches the companion's pattern", () => {
    for (const n of [0, 1, 65535, 70000]) expect(makeRequestId(Date.now(), n, n)).toMatch(REQUEST_ID);
    expect(makeRequestId(1733500000000, 1, 0xffff).length).toBeLessThanOrEqual(96);
  });
  test("two ids in the same millisecond differ by their counter", () => {
    expect(makeRequestId(5, 1, 9)).not.toBe(makeRequestId(5, 2, 9));
  });

  let n = 0;
  const mint = () => `id-${++n}`;
  const memo = (over: Partial<RequestMemo> = {}): RequestMemo => ({ id: "kept", project: "kinas", words: "do it", ...over });

  test("the first send makes an id", () => {
    n = 0;
    expect(nextRequestId(null, "kinas", "do it", null, mint)).toEqual({ id: "id-1", project: "kinas", words: "do it" });
  });
  test("after a door failure, the same project and words keep the same id", () => {
    n = 0;
    expect(nextRequestId(memo(), "kinas", "do it", "door-failed", mint)).toEqual(memo());
    expect(n).toBe(0);
  });
  test("after a door failure, other words make a new id", () => {
    n = 0;
    expect(nextRequestId(memo(), "kinas", "do it differently", "door-failed", mint)).toEqual({ id: "id-1", project: "kinas", words: "do it differently" });
  });
  test("after a door failure, another project makes a new id", () => {
    n = 0;
    expect(nextRequestId(memo(), "scratch-repo", "do it", "door-failed", mint).id).toBe("id-1");
  });
  test("after any answer from the companion, even for the same project and words, a new id", () => {
    n = 0;
    expect(nextRequestId(memo(), "kinas", "do it", "answered", mint).id).toBe("id-1");
  });
  test("with nothing remembered, or no outcome yet, a new id", () => {
    n = 0;
    expect(nextRequestId(memo(), "kinas", "do it", null, mint).id).toBe("id-1");
    expect(nextRequestId(null, "kinas", "do it", "door-failed", mint).id).toBe("id-2");
  });
  test("two door failures in a row still keep it", () => {
    n = 0;
    const first = nextRequestId(null, "kinas", "do it", null, mint);
    const second = nextRequestId(first, "kinas", "do it", "door-failed", mint);
    const third = nextRequestId(second, "kinas", "do it", "door-failed", mint);
    expect(third.id).toBe(first.id);
  });
});

describe("what each answer says", () => {
  const sub = (over: Partial<Submitted>): Submitted => ({ outcome: "created", task: "t-1", reason: null, why: null, ...over });
  test("created closes the sheet and the toast says Sent to Hermes", () => {
    expect(submittedLine(sub({}))).toEqual({ close: true, toast: "Sent to Hermes", problem: null });
  });
  test("already closes it the same way and says Already sent", () => {
    expect(submittedLine(sub({ outcome: "already" }))).toEqual({ close: true, toast: "Already sent", problem: null });
  });
  test("a refusal shows the companion's sentence as it is, and keeps the sheet", () => {
    const why = "client-portal is not on the cloud allow-list: Hermes thinks at a cloud provider.";
    expect(submittedLine(sub({ outcome: "refused", task: null, reason: "not-on-allowlist", why }))).toEqual({ close: false, toast: null, problem: why });
  });
  test("a refusal with no sentence still says something, by its reason", () => {
    const line = submittedLine(sub({ outcome: "refused", task: null, reason: "no-app", why: null }));
    expect(line.close).toBe(false);
    expect(line.problem).toBe("Hermes refused this task (no-app).");
  });
  test("a refusal with neither says it plainly", () => {
    expect(submittedLine(sub({ outcome: "refused", task: null, reason: null, why: "  " })).problem).toBe("Hermes refused this task.");
  });
  test("a sentence longer than the contract's 240 characters is cut, not trusted", () => {
    const line = submittedLine(sub({ outcome: "refused", task: null, reason: "create-failed", why: "x".repeat(300) }));
    expect(line.problem!.length).toBe(240);
  });
  test("a refusal's sentence is plain text on one line", () => {
    expect(submittedLine(sub({ outcome: "refused", reason: "bad-request", why: "line one\nline two" })).problem).toBe("line one line two");
  });
});

describe("what a door failure says", () => {
  test("unreachable is the door's own message, and nothing else", () => {
    expect(doorFailureLine("unreachable", "Can't reach the home lab: timed out. Nothing was queued.")).toBe("Can't reach the home lab: timed out. Nothing was queued.");
  });
  test("not_hermes and engine_not_ready are one fixed line", () => {
    expect(NOT_HERMES_LINE).toBe("This machine isn't set to the Hermes engine.");
    expect(doorFailureLine("not_hermes", "anything")).toBe(NOT_HERMES_LINE);
    expect(doorFailureLine("engine_not_ready", "anything else")).toBe(NOT_HERMES_LINE);
  });
  test("bad_* codes say that it can't be sent, and why from the code", () => {
    expect(doorFailureLine("bad_project", "x")).toBe("That can't be sent: the project's name is not one Hermes can use.");
    expect(doorFailureLine("bad_words", "x")).toBe("That can't be sent: the words are empty, too long, or hold a character that can't be sent.");
    expect(doorFailureLine("bad_request", "x")).toBe("That can't be sent: its request number was not accepted. Try again.");
  });
  test("no_engine_address and any other code are the door's words", () => {
    expect(doorFailureLine("no_engine_address", "No address for the lab: say where it is in Settings.")).toBe("No address for the lab: say where it is in Settings.");
    expect(doorFailureLine("something_new", "The door's own words")).toBe("The door's own words");
  });
  test("an empty message still says something", () => {
    expect(doorFailureLine("unreachable", "")).toBe("Can't reach the home lab. Nothing was queued; your words are kept.");
  });
});

describe("the words are kept until they are sent", () => {
  const draft = { project: "kinas", words: "do it", memo: null, last: null } as const;
  const memo: RequestMemo = { id: "mac-1-1-0000", project: "kinas", words: "do it" };
  test("a fresh draft is empty", () => expect(EMPTY_DRAFT).toEqual({ project: null, words: "", memo: null, last: null }));
  test("an answer that closes the sheet empties the draft, the project too", () => {
    expect(draftAfterAnswer({ ...draft }, true)).toEqual(EMPTY_DRAFT);
  });
  test("an answer that keeps the sheet (a refusal) keeps the words and the project, and forgets the id", () => {
    expect(draftAfterAnswer({ ...draft, memo, last: "door-failed" }, false)).toEqual({ project: "kinas", words: "do it", memo: null, last: "answered" });
  });
  test("a door failure keeps the words, the project and the id it used", () => {
    expect(draftAfterDoorFailure({ ...draft }, memo)).toEqual({ project: "kinas", words: "do it", memo, last: "door-failed" });
  });
});

describe("the sheet's keys (keymap.md, The New task sheet)", () => {
  const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => sheetKey({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
  test("⌘Enter sends", () => expect(key("Enter", { metaKey: true })).toBe("send"));
  test("Enter and ⇧Enter make new lines: the sheet does nothing with them", () => {
    expect(key("Enter")).toBeNull();
    expect(key("Enter", { shiftKey: true })).toBeNull();
  });
  test("Esc closes, with or without a modifier", () => {
    expect(key("Escape")).toBe("close");
    expect(key("Escape", { shiftKey: true })).toBe("close");
  });
  test("Tab and ⇧Tab move inside the sheet", () => {
    expect(key("Tab")).toBe("tab");
    expect(key("Tab", { shiftKey: true })).toBe("shift-tab");
  });
  test("⌃Tab, ⌥Tab and ⌘Tab are not the sheet's", () => {
    expect(key("Tab", { ctrlKey: true })).toBeNull();
    expect(key("Tab", { altKey: true })).toBeNull();
    expect(key("Tab", { metaKey: true })).toBeNull();
  });
  test("a letter, an arrow and a ⌘ chord that is not Enter are not the sheet's", () => {
    expect(key("a")).toBeNull();
    expect(key("ArrowDown")).toBeNull();
    expect(key("k", { metaKey: true })).toBeNull();
    expect(key("Enter", { ctrlKey: true })).toBeNull();
  });
});

describe("Tab stays inside the sheet", () => {
  test("forward from the last stop wraps to the first", () => expect(tabTarget(4, 3, false)).toBe(0));
  test("backward from the first wraps to the last", () => expect(tabTarget(4, 0, true)).toBe(3));
  test("in the middle it moves one", () => {
    expect(tabTarget(4, 1, false)).toBe(2);
    expect(tabTarget(4, 2, true)).toBe(1);
  });
  test("focus outside every stop (-1) goes to the first, or the last backwards", () => {
    expect(tabTarget(4, -1, false)).toBe(0);
    expect(tabTarget(4, -1, true)).toBe(3);
  });
  test("with no stop there is nowhere to go", () => expect(tabTarget(0, -1, false)).toBe(-1));
});
