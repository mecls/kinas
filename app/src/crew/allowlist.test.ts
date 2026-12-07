import { describe, expect, test } from "bun:test";
import type { AllowlistChange } from "../api.ts";
import { ADD_LABEL, addable, addButton, ALLOWLIST_NOTE, changeLine, CONFIRM_LABEL, ALLOW_REPLY_MS, type AllowReply, effectiveAllowlist, IDLE, pressAdd, pressRemove, replyFrom, settleReply, shownStep } from "./allowlist.ts";

// The cloud allow-list card in Settings (PRD rule 6; DESIGN.md 1.15): what it offers, what each button does, and what the
// confirm step is. Removing is safe and takes one press; adding sends task text to a cloud model, so it takes two.

describe("the projects the card offers to add", () => {
  test("the Mac's known project folders that are not on the list, sorted", () => {
    expect(addable(["scratch-repo", "kinas", "example-owner"], ["kinas"])).toEqual(["example-owner", "scratch-repo"]);
  });
  test("nothing when every folder is on the list, or the Mac knows none", () => {
    expect(addable(["kinas"], ["kinas"])).toEqual([]);
    expect(addable([], ["kinas"])).toEqual([]);
  });
  test("a folder named twice is offered once", () => expect(addable(["kinas", "kinas"], [])).toEqual(["kinas"]));
});

describe("Add needs a second press (the confirm step)", () => {
  const offered = ["example-owner", "scratch-repo"];
  test("the first press asks for confirmation and calls nothing", () => {
    expect(pressAdd(IDLE, "scratch-repo", offered)).toEqual({ step: { step: "confirm", project: "scratch-repo" }, call: null });
  });
  test("the second press, on the same project, calls the door to switch it on", () => {
    const first = pressAdd(IDLE, "scratch-repo", offered);
    expect(pressAdd(first.step, "scratch-repo", offered)).toEqual({ step: IDLE, call: { project: "scratch-repo", on: true } });
  });
  test("a press with no project chosen does nothing", () => {
    expect(pressAdd(IDLE, null, offered)).toEqual({ step: IDLE, call: null });
  });
  test("a press on a project that is not offered does nothing", () => {
    expect(pressAdd(IDLE, "elsewhere", offered)).toEqual({ step: IDLE, call: null });
  });
  test("choosing another project ends the confirmation: the next press asks again", () => {
    const first = pressAdd(IDLE, "scratch-repo", offered);
    expect(shownStep(first.step, "example-owner")).toEqual(IDLE);
    expect(pressAdd(first.step, "example-owner", offered)).toEqual({ step: { step: "confirm", project: "example-owner" }, call: null });
  });
  test("a confirmation for a project that is no longer offered (it was added elsewhere) is not honoured", () => {
    const first = pressAdd(IDLE, "scratch-repo", offered);
    expect(pressAdd(first.step, "scratch-repo", ["example-owner"])).toEqual({ step: IDLE, call: null });
  });
  test("the button says what a press will do", () => {
    expect(ADD_LABEL).toBe("Add to the allow-list");
    expect(CONFIRM_LABEL).toBe("Confirm: its task text and code may then go to a cloud model");
    expect(addButton(IDLE, null, false)).toEqual({ label: ADD_LABEL, disabled: true, kind: "secondary" });
    expect(addButton(IDLE, "scratch-repo", false)).toEqual({ label: ADD_LABEL, disabled: false, kind: "secondary" });
    expect(addButton({ step: "confirm", project: "scratch-repo" }, "scratch-repo", false)).toEqual({ label: CONFIRM_LABEL, disabled: false, kind: "primary" });
  });
  test("while a change is on its way, the button is off", () => {
    expect(addButton({ step: "confirm", project: "scratch-repo" }, "scratch-repo", true).disabled).toBe(true);
  });
  test("a confirmation that no longer belongs to the chosen project shows as the first press", () => {
    expect(addButton({ step: "confirm", project: "scratch-repo" }, "example-owner", false).label).toBe(ADD_LABEL);
  });
});

describe("Remove is safe: one press, no confirm step", () => {
  test("it calls the door to switch the project off", () => {
    expect(pressRemove("kinas", ["kinas", "scratch-repo"])).toEqual({ project: "kinas", on: false });
  });
  test("a project that is not on the list is not removed", () => {
    expect(pressRemove("elsewhere", ["kinas"])).toBeNull();
  });
});

describe("what the card says about the quiet line and each answer", () => {
  test("the line above the list", () => {
    expect(ALLOWLIST_NOTE).toBe("Hermes thinks at a cloud provider: a project on this list may have its task text and code excerpts sent there. Nothing from any other project leaves the lab.");
  });
  const change = (over: Partial<AllowlistChange>): AllowlistChange => ({ outcome: "changed", allowlist: [], reason: null, why: null, ...over });
  test("changed says what happened, in the verb of the button", () => {
    expect(changeLine(change({}), "scratch-repo", true)).toEqual({ text: "scratch-repo added to the allow-list", error: false });
    expect(changeLine(change({}), "scratch-repo", false)).toEqual({ text: "scratch-repo removed from the allow-list", error: false });
  });
  test("unchanged says it was already so", () => {
    expect(changeLine(change({ outcome: "unchanged" }), "scratch-repo", true)).toEqual({ text: "scratch-repo is already on the allow-list", error: false });
    expect(changeLine(change({ outcome: "unchanged" }), "scratch-repo", false)).toEqual({ text: "scratch-repo is already off the allow-list", error: false });
  });
  test("a refusal is the companion's sentence as it is, in the problem style", () => {
    expect(changeLine(change({ outcome: "refused", reason: "allowlist-full", why: "The allow-list is full." }), "scratch-repo", true)).toEqual({ text: "The allow-list is full.", error: true });
  });
  test("a refusal with no sentence still says its reason", () => {
    expect(changeLine(change({ outcome: "refused", reason: "allowlist-damaged" }), "scratch-repo", true)).toEqual({ text: "Hermes refused that change (allowlist-damaged).", error: true });
    expect(changeLine(change({ outcome: "refused" }), "scratch-repo", true)).toEqual({ text: "Hermes refused that change.", error: true });
  });
  test("a sentence is one line of at most 240 characters", () => {
    expect(changeLine(change({ outcome: "refused", why: `a\n${"b".repeat(300)}` }), "p", true).text).toHaveLength(240);
  });
});

describe("the list in force while the reading catches up (the reading is rewritten every 15 s)", () => {
  const reply = (over: Partial<AllowReply> = {}): AllowReply => ({ list: ["kinas", "scratch-repo"], at: 1_000, readingAtThatTime: ["kinas"], ...over });
  test("the reading, when nothing was answered", () => expect(effectiveAllowlist(["kinas"], null, 2_000)).toEqual(["kinas"]));
  test("the reply's list, while the reading is what it was when the reply came", () => {
    expect(effectiveAllowlist(["kinas"], reply(), 2_000)).toEqual(["kinas", "scratch-repo"]);
  });
  test("the same names in another order are the same reading", () => {
    expect(effectiveAllowlist(["b", "a"], reply({ readingAtThatTime: ["a", "b"], list: ["a"] }), 2_000)).toEqual(["a"]);
  });
  test("the reading wins once it has changed, to anything", () => {
    expect(effectiveAllowlist(["kinas", "other"], reply(), 2_000)).toEqual(["kinas", "other"]);
    expect(effectiveAllowlist([], reply(), 2_000)).toEqual([]);
  });
  test("settling drops a reply once the reading changed, so a reading that changes back does not bring it back", () => {
    const r = reply();
    expect(settleReply(["kinas"], r, 2_000)).toBe(r);
    expect(settleReply(["kinas", "other"], r, 2_000)).toBeNull();
    // the reading went back to what it was: the reply was dropped when it changed, so the reading stands
    expect(effectiveAllowlist(["kinas"], settleReply(["kinas", "other"], r, 2_000), 3_000)).toEqual(["kinas"]);
  });
  test("after 60 s the reading wins again, whatever it says", () => {
    expect(effectiveAllowlist(["kinas"], reply(), 1_000 + ALLOW_REPLY_MS - 1)).toEqual(["kinas", "scratch-repo"]);
    expect(effectiveAllowlist(["kinas"], reply(), 1_000 + ALLOW_REPLY_MS)).toEqual(["kinas"]);
    expect(ALLOW_REPLY_MS).toBe(60_000);
    expect(settleReply(["kinas"], reply(), 1_000 + ALLOW_REPLY_MS)).toBeNull();
  });
  test("with no reading (the engine is Firstmate) there is no list, and a reply is ignored", () => {
    expect(effectiveAllowlist(undefined, reply(), 2_000)).toBeUndefined();
    expect(effectiveAllowlist(undefined, null, 2_000)).toBeUndefined();
    expect(settleReply(undefined, reply(), 2_000)).toBeNull();
  });
  test("a reply is made from an answer that held: a refusal makes none", () => {
    const change = (over: Partial<AllowlistChange>): AllowlistChange => ({ outcome: "changed", allowlist: ["kinas"], reason: null, why: null, ...over });
    expect(replyFrom(change({}), ["x"], 5)).toEqual({ list: ["kinas"], at: 5, readingAtThatTime: ["x"] });
    expect(replyFrom(change({ outcome: "unchanged" }), ["x"], 5)).not.toBeNull();
    expect(replyFrom(change({ outcome: "refused", allowlist: [] }), ["x"], 5)).toBeNull();
    expect(replyFrom(change({}), undefined, 5)).toBeNull();
  });
});
