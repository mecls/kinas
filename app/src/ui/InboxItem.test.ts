import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CORRECTION_HINT, InboxItem, WORKER_SEND_HINT } from "./InboxItem.tsx";

// The Inbox item on the Hermes engine (DESIGN.md 1.15, slice 9): which actions it draws, the note box a Deny opens, and the line under the
// item when Retry or Escalate was refused. Drawn to markup; the keys and the sending are the callers'.

const noop = () => {};
const NONE = { approve: false, answer: false, deny: false, retry: false, escalate: false };
const draw = (props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(InboxItem, { question: "Tests failed twice", keys: true, onApprove: noop, onAnswer: noop, onDeny: noop, ...props } as never));

describe("what the item draws", () => {
  test("a held item draws Retry (R) and Escalate (E), and no Approve, Answer or Deny", () => {
    const m = draw({ offer: { ...NONE, retry: true, escalate: true }, onRetry: noop, onEscalate: noop });
    expect(m).toContain('data-testid="inbox-retry"');
    expect(m).toContain('data-testid="inbox-escalate"');
    expect(m).toMatch(/Retry<kbd class="ui-kbd">R<\/kbd>/);
    expect(m).toMatch(/Escalate<kbd class="ui-kbd">E<\/kbd>/);
    for (const word of ["Approve", "Answer", "Deny"]) expect(m).not.toContain(word);
  });
  test("a held item whose project is off the allow-list draws Retry alone", () => {
    const m = draw({ offer: { ...NONE, retry: true }, onRetry: noop });
    expect(m).toContain("inbox-retry");
    expect(m).not.toContain("Escalate");
    expect(m).not.toContain("inbox-escalate");
  });
  test("an item that offers nothing draws no buttons at all", () => {
    expect(draw({ offer: NONE })).not.toContain("<button");
  });
  test("a ready item draws Deny (D) and Approve (A), with a handle for each", () => {
    const m = draw({ offer: { ...NONE, approve: true, deny: true } });
    expect(m).toContain('data-testid="inbox-deny"');
    expect(m).toContain('data-testid="inbox-approve"');
    expect(m).not.toContain("Retry");
    expect(m).not.toContain("Escalate");
  });
  test("a question draws Answer and Deny, with a handle for each", () => {
    const m = draw({ offer: { ...NONE, answer: true, deny: true } });
    expect(m).toContain('data-testid="inbox-answer"');
    expect(m).toContain('data-testid="inbox-deny"');
  });
  test("the first mate's item (no offer given) is as it was: Approve, Answer and Deny, and never Retry or Escalate", () => {
    const m = draw();
    for (const word of ["Approve", "Answer", "Deny"]) expect(m).toContain(word);
    expect(m).not.toContain("Retry");
    expect(m).not.toContain("Escalate");
  });
  test("Open the PR stays beside Retry and Escalate on a held item that names one", () => {
    const m = draw({ offer: { ...NONE, retry: true, escalate: true }, onRetry: noop, onEscalate: noop, extra: { label: "Open the PR", onClick: noop } });
    expect(m).toContain("Open the PR");
  });
  test("Escalate alone does not draw Retry, and Retry alone does not draw Escalate: each follows its own offer", () => {
    const e = draw({ offer: { ...NONE, escalate: true }, onEscalate: noop });
    expect(e).toContain("inbox-escalate");
    expect(e).not.toContain("inbox-retry");
    const r = draw({ offer: { ...NONE, retry: true }, onRetry: noop });
    expect(r).toContain("inbox-retry");
    expect(r).not.toContain("inbox-escalate");
  });
  test("Escalate reads Escalate until armed, then says what the second press does, with data-armed on the same button", () => {
    const off = draw({ offer: { ...NONE, escalate: true }, onEscalate: noop });
    expect(off).toMatch(/data-testid="inbox-escalate"[^>]*data-armed="false"|data-armed="false"[^>]*data-testid="inbox-escalate"/);
    expect(off).toContain(">Escalate<");
    expect(off).not.toContain("press again");
    const on = draw({ offer: { ...NONE, escalate: true }, onEscalate: noop, escalateArmed: true });
    expect(on).toMatch(/data-testid="inbox-escalate"[^>]*data-armed="true"|data-armed="true"[^>]*data-testid="inbox-escalate"/);
    expect(on).toContain("Send to a cloud model: press again");
    expect(on).not.toContain(">Escalate<");
    expect(on).toContain("<kbd");
  });
  test("armed does nothing to Retry or to an item that does not offer Escalate", () => {
    const m = draw({ offer: { ...NONE, retry: true }, onRetry: noop, escalateArmed: true });
    expect(m).not.toContain("press again");
    expect(m).toContain(">Retry<");
  });
  test("an answered item draws no actions, held or not", () => {
    expect(draw({ offer: { ...NONE, retry: true, escalate: true }, answered: "Answered from the Mac at 14:05" })).not.toContain("inbox-retry");
  });
});

describe("the note box a Deny opens", () => {
  const box = (over: Record<string, unknown> = {}) =>
    draw({ state: "answering", toWorker: true, boxLabel: "Your note", boxHint: CORRECTION_HINT, answer: "run the migration test", onAnswerChange: noop, onCopy: noop, onCancel: noop, offer: { ...NONE, deny: true }, ...over });
  test("says where the words go, in the captain's terms", () => {
    expect(CORRECTION_HINT).toBe("Goes back to the worker as a correction · Enter sends, ⇧Enter a new line, Esc closes");
    expect(box()).toContain("Goes back to the worker as a correction");
  });
  test("is labelled as a note and its button reads Send", () => {
    const m = box();
    expect(m).toContain('aria-label="Your note"');
    expect(m).toContain('data-testid="inbox-box-text"');
    expect(m).toMatch(/data-testid="inbox-box-send"[^>]*>Send</);
  });
  test("an answer's box is as it was: Your answer, and the worker hint", () => {
    const m = draw({ state: "answering", toWorker: true, answer: "x", onAnswerChange: noop, onCopy: noop, offer: { ...NONE, answer: true } });
    expect(m).toContain('aria-label="Your answer"');
    expect(m).toContain(WORKER_SEND_HINT);
    expect(m).not.toContain("a correction");
  });
  test("Send is off when the caller says so", () => {
    expect(box({ copyDisabled: true })).toMatch(/data-testid="inbox-box-send"[^>]*disabled/);
    expect(box()).not.toMatch(/data-testid="inbox-box-send"[^>]*disabled/);
  });
  test("a refusal's sentence shows under the box, and the box keeps the words", () => {
    const m = box({ problem: "Not sent: That card is not waiting for you." });
    expect(m).toContain('data-testid="inbox-answer-error"');
    expect(m).toContain("Not sent: That card is not waiting for you.");
    expect(m).toContain("run the migration test");
  });
  test("an open box draws no Retry, Escalate, Deny or Approve", () => {
    const m = box({ offer: { ...NONE, deny: true, retry: true, escalate: true, approve: true } });
    for (const handle of ["inbox-retry", "inbox-escalate", "inbox-deny", "inbox-approve"]) expect(m).not.toContain(handle);
  });
});

describe("the line under an item when Retry or Escalate was refused", () => {
  test("shows the companion's sentence, as an alert, and the buttons stay", () => {
    const m = draw({ offer: { ...NONE, retry: true, escalate: true }, actionProblem: "Not retried: That card is not held for a failure." });
    expect(m).toContain('data-testid="inbox-action-error"');
    expect(m).toContain('role="alert"');
    expect(m).toContain("Not retried: That card is not held for a failure.");
    expect(m).toContain("inbox-retry");
    expect(m).toContain("inbox-escalate");
  });
  test("is not drawn under an open box: the box has its own line for what went wrong", () => {
    const m = draw({ state: "answering", toWorker: true, answer: "x", onAnswerChange: noop, onCopy: noop, offer: { ...NONE, deny: true }, actionProblem: "Not retried: stale line" });
    expect(m).not.toContain("inbox-action-error");
    expect(m).not.toContain("stale line");
  });
  test("is drawn as text, never as markup", () => {
    const m = draw({ offer: { ...NONE, retry: true }, actionProblem: "Not retried: <img src=x>" });
    expect(m).not.toContain("<img");
    expect(m).toContain("&lt;img");
  });
  test("with nothing to say, there is no line", () => {
    expect(draw({ offer: { ...NONE, retry: true }, actionProblem: null })).not.toContain("inbox-action-error");
    expect(draw({ offer: { ...NONE, retry: true } })).not.toContain("inbox-action-error");
  });
});
