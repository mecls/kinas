import { describe, expect, test } from "bun:test";
import { ARM_MS, ARMED_LABEL, armedFor, disarmed, pressEscalate } from "./armEscalate.ts";

// Escalate takes two presses (DESIGN.md 1.15, slice 9): the first arms it for 6 seconds and sends nothing; a second on the same item inside
// the window sends. Pure, with the clock passed in, so these tests hold the rule and the Inbox, the panel and Home only draw it.

const T0 = 1_000_000;

describe("the first press arms and sends nothing", () => {
  test("from nothing armed: armed for this item at this time, no send", () => {
    expect(pressEscalate(disarmed, "t1", "b4-1", T0)).toEqual({ armed: { task: "t1", key: "b4-1", at: T0 }, send: false });
  });
  test("the window is six seconds", () => {
    expect(ARM_MS).toBe(6000);
  });
  test("the armed label says what the second press does", () => {
    expect(ARMED_LABEL).toBe("Send to a cloud model: press again");
  });
});

describe("the second press sends, inside the window, on the same item", () => {
  const armed = pressEscalate(disarmed, "t1", "b4-1", T0).armed;
  test("at once, and just inside the window", () => {
    expect(pressEscalate(armed, "t1", "b4-1", T0 + 1)).toEqual({ armed: disarmed, send: true });
    expect(pressEscalate(armed, "t1", "b4-1", T0 + ARM_MS - 1)).toEqual({ armed: disarmed, send: true });
  });
  test("at the end of the window, or after it, it is a first press again and sends nothing", () => {
    for (const late of [T0 + ARM_MS, T0 + ARM_MS + 1, T0 + 60_000]) {
      expect(pressEscalate(armed, "t1", "b4-1", late)).toEqual({ armed: { task: "t1", key: "b4-1", at: late }, send: false });
    }
  });
  test("a clock that went backwards never sends", () => {
    expect(pressEscalate(armed, "t1", "b4-1", T0 - 1).send).toBe(false);
  });
  test("another task or another key re-arms for that item and sends nothing", () => {
    expect(pressEscalate(armed, "t2", "b4-1", T0 + 10)).toEqual({ armed: { task: "t2", key: "b4-1", at: T0 + 10 }, send: false });
    expect(pressEscalate(armed, "t1", "b9-1", T0 + 10)).toEqual({ armed: { task: "t1", key: "b9-1", at: T0 + 10 }, send: false });
  });
  test("task and key cannot run together into another pair", () => {
    const a = pressEscalate(disarmed, "t1b", "4-1", T0).armed;
    expect(pressEscalate(a, "t1", "b4-1", T0 + 10).send).toBe(false);
  });
  test("a send disarms: a third press arms again, it never sends twice", () => {
    const sent = pressEscalate(armed, "t1", "b4-1", T0 + 10);
    expect(pressEscalate(sent.armed, "t1", "b4-1", T0 + 20)).toEqual({ armed: { task: "t1", key: "b4-1", at: T0 + 20 }, send: false });
  });
  test("a press does not change the state it was given", () => {
    const before = { ...armed! };
    pressEscalate(armed, "t1", "b4-1", T0 + 1);
    expect(armed).toEqual(before);
  });
});

describe("whether an item reads as armed", () => {
  const armed = pressEscalate(disarmed, "t1", "b4-1", T0).armed;
  test("only the armed item, only inside the window", () => {
    expect(armedFor(armed, "t1", "b4-1", T0)).toBe(true);
    expect(armedFor(armed, "t1", "b4-1", T0 + ARM_MS - 1)).toBe(true);
    expect(armedFor(armed, "t1", "b4-1", T0 + ARM_MS)).toBe(false);
    expect(armedFor(armed, "t2", "b4-1", T0)).toBe(false);
    expect(armedFor(armed, "t1", "b9-1", T0)).toBe(false);
  });
  test("nothing armed is not armed", () => {
    expect(armedFor(disarmed, "t1", "b4-1", T0)).toBe(false);
  });
  test("an item that has left the list is never sent: arming needs it to be on the list the press comes from", () => {
    // The press names the item; an item absent from the list has no button, and so no press. A stale arming of it only expires.
    expect(armedFor(armed, "t1", "b4-1", T0 + ARM_MS + 5)).toBe(false);
  });
});
