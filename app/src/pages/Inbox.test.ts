import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CrewDecision, CrewSnapshot } from "../api.ts";
import type { Armed } from "../crew/armEscalate.ts";
import { InboxPage } from "./Inbox.tsx";

// The Inbox page on the Hermes engine (DESIGN.md 1.15, slice 9): what each kind of item draws, drawn to markup. The keys and the sending are
// held by answerEngine.test.ts and engineActions.test.ts; this holds that the page hands them the right facts (the item's project, the list).

const SHA = "a".repeat(40);
const decision = (key: string, verb: string, over: Partial<CrewDecision> = {}): CrewDecision => ({
  task_id: "t_0a1b2c3d", key, verb, summary: "Something needs you", task_title: "Fix the empty-file crash", repo: "example-project", opened_at: 1_796_590_000_000, copied_at: null, pr_number: null, answered: null, ...over,
});
const snapshot = (decisions: CrewDecision[], engine: boolean): CrewSnapshot =>
  ({
    now: 1_796_590_600_000, generated: null, page: "running", blocked: null, tasks: [], decisions, reconcile: [], waiting: decisions.length, overnight_since: 0, crew_repos: [], lanes: null, answers_by_note: false,
    reader: { reader: "crew", state: "ok", last_attempt_at: null, last_success_at: null, last_error: null, stale_after_ms: 1, dead_after_ms: 2 },
    engine: engine ? ({ allowlist: ["example-project"] } as unknown as CrewSnapshot["engine"]) : null,
  }) as unknown as CrewSnapshot;
const page = (decisions: CrewDecision[], props: { engine?: boolean; allowlist?: readonly string[] | null; armed?: Armed } = {}) =>
  renderToStaticMarkup(createElement(InboxPage, { crew: snapshot(decisions, props.engine ?? true), allowlist: props.allowlist ?? null, armed: props.armed ?? null }));

const held = decision("b4-1796590000", "captain-hold");
const parked = decision("l7-1796590000", "captain-hold");
const ready = decision(`ready-${SHA}`, "needs-decision");
const question = decision("b5-1796590100", "blocked");

describe("a held item on the Hermes engine", () => {
  test("offers Retry and, with its project on the allow-list, Escalate", () => {
    const m = page([held], { allowlist: ["example-project"] });
    expect(m).toContain('data-testid="inbox-retry"');
    expect(m).toContain('data-testid="inbox-escalate"');
    expect(m).toContain("Held for you");
  });
  test("offers Retry alone when its project is off the list, or the list is not known", () => {
    for (const allowlist of [["other-project"], [], null]) {
      const m = page([held], { allowlist });
      expect(m).toContain("inbox-retry");
      expect(m).not.toContain("inbox-escalate");
    }
  });
  test("a card Hermes parked offers neither", () => {
    const m = page([parked], { allowlist: ["example-project"] });
    expect(m).not.toContain("inbox-retry");
    expect(m).not.toContain("inbox-escalate");
    expect(m).not.toContain("<button");
  });
  test("with Open the PR named, it stays beside the two", () => {
    expect(page([{ ...held, pr_number: 91 }], { allowlist: ["example-project"] })).toContain("Open the PR");
  });
});

describe("Escalate pressed once (two presses, DESIGN.md 1.15)", () => {
  const list = ["example-project"];
  const other = decision("b9-1796590200", "captain-hold", { task_id: "t_0a1b2c3e" });
  const armedNow = (task: string, key: string): Armed => ({ task, key, at: Date.now() });
  test("the armed item's button says what the second press does, and the others still say Escalate", () => {
    const m = page([held, other], { allowlist: list, armed: armedNow("t_0a1b2c3d", "b4-1796590000") });
    expect((m.match(/data-armed="true"/g) ?? []).length).toBe(1);
    expect((m.match(/data-armed="false"/g) ?? []).length).toBe(1);
    expect(m).toContain("Send to a cloud model: press again");
    expect((m.match(/>Escalate</g) ?? []).length).toBe(1);
  });
  test("nothing armed, or an arming that ran out, reads Escalate", () => {
    for (const armed of [null, { task: "t_0a1b2c3d", key: "b4-1796590000", at: Date.now() - 7000 }]) {
      const m = page([held], { allowlist: list, armed });
      expect(m).not.toContain("press again");
      expect(m).toContain('data-armed="false"');
    }
  });
});

describe("a ready item on the Hermes engine", () => {
  test("offers Deny and Approve, and never Retry or Escalate", () => {
    const m = page([ready], { allowlist: ["example-project"] });
    expect(m).toContain("inbox-deny");
    expect(m).toContain("inbox-approve");
    expect(m).not.toContain("inbox-retry");
    expect(m).not.toContain("inbox-escalate");
  });
});

describe("a worker's question on the Hermes engine", () => {
  test("offers Answer and Deny, from the worker, and never Retry or Escalate", () => {
    const m = page([question], { allowlist: ["example-project"] });
    expect(m).toContain("inbox-answer");
    expect(m).toContain("inbox-deny");
    expect(m).toContain("From the worker");
    expect(m).not.toContain("inbox-retry");
    expect(m).not.toContain("inbox-escalate");
  });
});

describe("with the first mate as the engine", () => {
  test("a held item offers neither Retry nor Escalate: the page is as it was", () => {
    const m = page([held], { engine: false, allowlist: ["example-project"] });
    expect(m).not.toContain("inbox-retry");
    expect(m).not.toContain("inbox-escalate");
    expect(m).toContain("Approve");
    expect(m).toContain("Answer");
    expect(m).toContain("Deny");
  });
});
