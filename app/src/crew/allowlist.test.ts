import { describe, expect, test } from "bun:test";
import type { AllowlistChange } from "../api.ts";
import { ADD_LABEL, addable, addButton, ALLOWLIST_NOTE, changeLine, CONFIRM_LABEL, heldAfter, IDLE, pressAdd, pressRemove, shownAllowlist, shownStep } from "./allowlist.ts";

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

describe("the list the card shows while the reading catches up", () => {
  const change = (over: Partial<AllowlistChange>): AllowlistChange => ({ outcome: "changed", allowlist: ["kinas", "scratch-repo"], reason: null, why: null, ...over });
  test("the engine's reading, when nothing was answered", () => {
    expect(shownAllowlist({ allowlist: ["kinas"], observed_at: 10 }, null)).toEqual(["kinas"]);
  });
  test("an answer's list stands in for the reading it was given beside, until a newer reading arrives", () => {
    const held = heldAfter(change({}), 10);
    expect(held).toEqual({ list: ["kinas", "scratch-repo"], seenAt: 10 });
    expect(shownAllowlist({ allowlist: ["kinas"], observed_at: 10 }, held)).toEqual(["kinas", "scratch-repo"]);
    expect(shownAllowlist({ allowlist: ["kinas", "scratch-repo", "example-owner"], observed_at: 11 }, held)).toEqual(["kinas", "scratch-repo", "example-owner"]);
  });
  test("an unchanged answer holds its list too; a refusal holds nothing (its list is empty, not the engine's)", () => {
    expect(heldAfter(change({ outcome: "unchanged" }), 10)).not.toBeNull();
    expect(heldAfter(change({ outcome: "refused", allowlist: [] }), 10)).toBeNull();
  });
  test("with no reading at all, the held list still shows", () => {
    expect(shownAllowlist(null, { list: ["kinas"], seenAt: 0 })).toEqual(["kinas"]);
    expect(shownAllowlist(null, null)).toEqual([]);
  });
});
