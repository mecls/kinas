// Escalate takes two presses (DESIGN.md 1.15, slice 9): it sends the task's text and code excerpts to a cloud model, so the first press (the
// button, or E) only arms it and a second on the same item inside the window sends. Pure, with the clock passed in, so armEscalate.test.ts
// holds the rule and the Inbox, the task panel and Home only draw it. One item is armed at a time.

/** How long a first press stays armed. */
export const ARM_MS = 6000;
/** What the button says while it is armed. */
export const ARMED_LABEL = "Send to a cloud model: press again";

/** The one item armed, and when; null is nothing armed. */
export type Armed = { task: string; key: string; at: number } | null;
export const disarmed: Armed = null;

/** Whether this item reads as armed at `now`: only the armed item, only inside the window. */
export const armedFor = (armed: Armed, task: string, key: string, now: number): boolean =>
  armed !== null && armed.task === task && armed.key === key && now >= armed.at && now - armed.at < ARM_MS;

/**
 * What a press on Escalate does: the second press on the armed item inside the window sends and disarms; any other press (the first, one after
 * the window, or on another item) arms that item and sends nothing.
 */
export function pressEscalate(armed: Armed, task: string, key: string, now: number): { armed: Armed; send: boolean } {
  if (armedFor(armed, task, key, now)) return { armed: disarmed, send: true };
  return { armed: { task, key, at: now }, send: false };
}
