import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowlistRead } from "./allowlist.ts";
import { decide, type DecideDeps } from "./decide.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { appState, github, goodAnswers, ID, NOW, SHA, show } from "./merge.test-support.ts";
import type { MergeDeps } from "./merge.ts";

// Slice 9, build spec §22 D2 and D6: the captain's DENY (a correction with a note) and RETRY (a held card goes back to the runner). Like an answer, each is
// written once by this companion, only while the thing it names is still open, and never twice; a retry after a half-done write never comments twice.
// Everything here is made up: the card, the words, the keys.

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const BLOCKED = "t_b2000002";
const READY_KEY = `ready-${SHA}`;
const BLOCK_KEY = "b1-1796588258";
const NOTE = "The licence check must also cover the docs folder.";
const CANARY = "CANARY-NOTE-77c2";

type Failing = "comment" | "reopen" | "unblock" | "show" | "note" | "assign" | null;

/** A Hermes that keeps its own state: a card in review (or blocked), comments in order, `reopen-review` and `unblock` that make it ready. */
function world(o: { card?: "review" | "blocked"; status?: string; kind?: string; fail?: Failing; failTimes?: number; meta?: "none"; tenant?: string | null; assignee?: string; allow?: string[] | "damaged" } = {}) {
  const review = (o.card ?? "review") === "review";
  const raw = review ? (show({ ...(o.status ? { status: o.status } : {}), ...(o.meta ? { meta: o.meta } : {}) }) as Record<string, any>) : (JSON.parse(readFileSync(join(FIX, "show.blocked.synthetic.json"), "utf8")) as Record<string, any>);
  if (!review) {
    raw.task.status = o.status ?? "blocked";
    if (o.kind !== undefined) raw.events.find((e: { kind: string }) => e.kind === "blocked").payload.kind = o.kind;
    raw.task.tenant = o.tenant === undefined ? "scratch-repo" : o.tenant;
    raw.task.assignee = o.assignee ?? "pi-local";
  }
  const state = { status: raw.task.status as string, assignee: raw.task.assignee as string, comments: [] as string[], notes: [] as string[], failLeft: o.failTimes ?? 1 };
  const calls: KanbanCall[] = [];
  const kanban: Kanban = {
    async run(c): Promise<KanbanResult> {
      calls.push(c);
      if (c.call === "show") {
        if (o.fail === "show") return { ok: false, why: "failed" };
        const doc = JSON.parse(JSON.stringify(raw));
        doc.task.status = state.status;
        doc.task.assignee = state.assignee;
        doc.comments = [...(raw.comments ?? []), ...state.comments.map((body, i) => ({ author: "captain", body, created_at: 1_796_588_400 + i }))];
        return { ok: true, json: doc };
      }
      if (c.call === "comment") {
        if (o.fail === "comment" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        state.comments.push(c.words);
        return { ok: true, text: "Comment added" };
      }
      if (c.call === "reopen_review") {
        if (o.fail === "reopen" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        if (state.status !== "review") return { ok: false, why: "failed" };
        state.status = "ready";
        return { ok: true, text: "Reopened" };
      }
      if (c.call === "escalate_note") {
        if (o.fail === "note" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        state.notes.push(`escalate:${c.reason}`);
        return { ok: true, text: "Comment added" };
      }
      if (c.call === "assign") {
        if (o.fail === "assign" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        if (state.status === "running") return { ok: false, why: "failed" };
        state.assignee = c.profile;
        return { ok: true, text: "Assigned" };
      }
      if (c.call === "unblock") {
        if (o.fail === "unblock" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        if (state.status !== "blocked") return { ok: false, why: "failed" };
        state.status = "ready";
        return { ok: true, text: "Unblocked" };
      }
      return { ok: false, why: "failed" };
    },
  };
  const gh = github(goodAnswers());
  const merge: MergeDeps = { kanban, github: { paths: { state: appState() }, uid: process.getuid!(), fetch: gh.fetch, now: () => NOW }, log: () => {}, sleep: async () => {} };
  const dir = mkdtempSync(join(tmpdir(), "kinas-decide-correct-"));
  const logs: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  const allow = o.allow ?? ["scratch-repo"];
  const allowlist = (): AllowlistRead => (allow === "damaged" ? { state: "damaged", why: "the allow-list can't be read" } : { state: "ok", projects: allow });
  const deps: DecideDeps = { paths: { state: dir }, merge, clock: () => clock.now, log: (l) => logs.push(l), allowlist };
  return { deps, dir, calls, state, logs, gh, card: review ? ID : BLOCKED };
}
const writes = (calls: KanbanCall[]) => calls.filter((c) => c.call !== "show");

const deny = (w: { card: string }, over: Partial<{ task: string; key: string; words: string; requestId: string }> = {}) =>
  ({ task: w.card, key: READY_KEY, kind: "deny" as const, words: NOTE, requestId: "mac-deny-0001", from: "mac" as const, ...over });
const escalate = (w: { card: string }, over: Partial<{ task: string; key: string; requestId: string }> = {}) =>
  ({ task: w.card, key: BLOCK_KEY, kind: "escalate" as const, requestId: "mac-esc-0001", from: "mac" as const, ...over });
const retry = (w: { card: string }, over: Partial<{ task: string; key: string; requestId: string }> = {}) =>
  ({ task: w.card, key: BLOCK_KEY, kind: "retry" as const, requestId: "mac-retry-0001", from: "mac" as const, ...over });

describe("a Deny is a correction: the note as the captain's comment, then the card goes back to the runner (D2)", () => {
  test("the open ready key writes the comment, then reopens the review, and says delivered", async () => {
    const w = world();
    expect(await decide(w.deps, deny(w))).toEqual({ outcome: "delivered" });
    expect(writes(w.calls)).toEqual([{ call: "comment", id: ID, words: NOTE }, { call: "reopen_review", id: ID }]);
    expect(w.state.status).toBe("ready");
  });

  test("it never touches GitHub: a Deny merges nothing, closes nothing and mints no token", async () => {
    const w = world();
    await decide(w.deps, deny(w));
    expect(w.gh.seen).toEqual([]);
  });

  test("the same request id again is already and writes nothing more; so is another request to the same decision once it was sent back", async () => {
    const w = world();
    await decide(w.deps, deny(w));
    const before = writes(w.calls).length;
    expect(await decide(w.deps, deny(w))).toMatchObject({ outcome: "already" });
    expect(await decide(w.deps, deny(w, { requestId: "mac-deny-0002", words: "Another note." }))).toMatchObject({ outcome: "already", why: expect.stringMatching(/already/i) });
    expect(writes(w.calls).length).toBe(before);
    expect(w.state.comments).toEqual([NOTE]);
  });

  test("a ready key for another commit is not open, and nothing is written", async () => {
    const w = world();
    expect(await decide(w.deps, deny(w, { key: `ready-${"b".repeat(40)}` }))).toMatchObject({ outcome: "not_open" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a card that is not in review is not open, and a card with no report has no ready decision", async () => {
    for (const status of ["ready", "running", "blocked", "done"]) {
      const w = world({ status });
      expect(await decide(w.deps, deny(w)), status).toMatchObject({ outcome: "not_open" });
      expect(writes(w.calls), status).toEqual([]);
    }
    const none = world({ meta: "none" });
    expect(await decide(none.deps, deny(none))).toMatchObject({ outcome: "not_open" });
    expect(writes(none.calls)).toEqual([]);
  });

  test("a key that is not a ready key is not open", async () => {
    const w = world();
    expect(await decide(w.deps, deny(w, { key: BLOCK_KEY }))).toMatchObject({ outcome: "not_open" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a note that is empty, holds a NUL or a control character, or is over 8,192 bytes is refused before anything is read", async () => {
    for (const words of ["", "   ", "a\u0000b", "a\u0007b", "x".repeat(8193), "é".repeat(4097)]) {
      const w = world();
      expect(await decide(w.deps, deny(w, { words })), JSON.stringify(words.slice(0, 8))).toMatchObject({ outcome: "refused", reason: "bad-request" });
      expect(w.calls).toEqual([]);
    }
    const w = world();
    expect(await decide(w.deps, deny(w, { words: "x".repeat(8192) }))).toEqual({ outcome: "delivered" });
  });

  test("a bad task or request id is refused at once", async () => {
    const w = world();
    expect(await decide(w.deps, deny(w, { task: "not-a-card" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(await decide(w.deps, deny(w, { requestId: "has space" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(w.calls).toEqual([]);
  });

  test("when the reopen fails the comment is already written: the retry with the same request id reopens and never comments twice", async () => {
    const w = world({ fail: "reopen" });
    expect(await decide(w.deps, deny(w))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(w.state.status).toBe("review");
    expect(await decide(w.deps, deny(w))).toEqual({ outcome: "delivered" });
    expect(w.state.comments).toEqual([NOTE]);
    expect(w.state.status).toBe("ready");
  });

  test("a comment that fails writes nothing and leaves the card in review: the same tap can be made again", async () => {
    const w = world({ fail: "comment" });
    expect(await decide(w.deps, deny(w))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(w.state.comments).toEqual([]);
    expect(await decide(w.deps, deny(w))).toEqual({ outcome: "delivered" });
  });

  test("a card that cannot be read is refused, not guessed", async () => {
    const w = world({ fail: "show" });
    expect(await decide(w.deps, deny(w))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
  });

  test("what is kept is the outcome and nothing of the note; the note reaches Hermes once and nowhere else", async () => {
    const w = world();
    const out = await decide(w.deps, deny(w, { words: `${CANARY} please` }));
    const files = readdirSync(join(w.dir, "decisions")).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      expect(readFileSync(join(w.dir, "decisions", f), "utf8"), f).not.toContain(CANARY);
      expect(statSync(join(w.dir, "decisions", f)).mode & 0o777, f).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(join(w.dir, "decisions", "mac-deny-0001.json"), "utf8"))).toMatchObject({ v: 1, task: ID, key: READY_KEY, kind: "deny", outcome: "delivered" });
    expect(JSON.stringify(w.calls)).toContain(CANARY);
    expect(JSON.stringify(w.logs)).not.toContain(CANARY);
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });
});

describe("a Retry sends a held card back to the runner (D6)", () => {
  test.each(["capability", "transient"])("a %s block is unblocked, with no comment, and says delivered", async (kind) => {
    const w = world({ card: "blocked", kind });
    expect(await decide(w.deps, retry(w))).toEqual({ outcome: "delivered" });
    expect(writes(w.calls)).toEqual([{ call: "unblock", id: BLOCKED }]);
    expect(w.state.status).toBe("ready");
  });

  test("a question is answered, not retried: refused, and nothing is written", async () => {
    const w = world({ card: "blocked", kind: "needs_input" });
    expect(await decide(w.deps, retry(w))).toMatchObject({ outcome: "refused", reason: "not-held" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a key that is not the card's latest block, a loop key, and a ready key are not open", async () => {
    for (const key of ["b9-1796588999", "l1-1796588258", READY_KEY]) {
      const w = world({ card: "blocked", kind: "capability" });
      expect(await decide(w.deps, retry(w, { key })), key).toMatchObject({ outcome: "not_open" });
      expect(writes(w.calls), key).toEqual([]);
    }
  });

  test("a card that moved on is not open; one this companion already retried, by this request or another, is already", async () => {
    const moved = world({ card: "blocked", kind: "capability", status: "ready" });
    expect(await decide(moved.deps, retry(moved))).toMatchObject({ outcome: "not_open" });
    const w = world({ card: "blocked", kind: "capability" });
    await decide(w.deps, retry(w));
    const before = writes(w.calls).length;
    expect(await decide(w.deps, retry(w))).toMatchObject({ outcome: "already" });
    expect(await decide(w.deps, retry(w, { requestId: "mac-retry-0002" }))).toMatchObject({ outcome: "already" });
    expect(writes(w.calls).length).toBe(before);
  });

  test("an unblock that fails is refused and the same tap can be made again", async () => {
    const w = world({ card: "blocked", kind: "transient", fail: "unblock" });
    expect(await decide(w.deps, retry(w))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(await decide(w.deps, retry(w))).toEqual({ outcome: "delivered" });
  });

  test("a bad task or request id is refused at once", async () => {
    const w = world({ card: "blocked", kind: "capability" });
    expect(await decide(w.deps, retry(w, { task: "nope" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(await decide(w.deps, retry(w, { requestId: "" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(w.calls).toEqual([]);
  });
});

describe("an Escalate sends a held card to the cloud lane: the reason, then the lane, then the card is ready (D5, D6)", () => {
  test.each(["capability", "transient"])("a %s block on an allow-listed project: comment authored escalate:captain, assign pi-cloud, unblock, in that order", async (kind) => {
    const w = world({ card: "blocked", kind });
    expect(await decide(w.deps, escalate(w))).toEqual({ outcome: "delivered" });
    expect(writes(w.calls)).toEqual([{ call: "escalate_note", id: BLOCKED, reason: "captain" }, { call: "assign", id: BLOCKED, profile: "pi-cloud" }, { call: "unblock", id: BLOCKED }]);
    expect(w.state).toMatchObject({ status: "ready", assignee: "pi-cloud", notes: ["escalate:captain"] });
  });

  test("a project that is not on the allow-list, a project that is unknown, and a list that cannot be read: refused, and nothing is written (rule 6)", async () => {
    for (const w of [world({ card: "blocked", kind: "capability", allow: ["other-project"] }), world({ card: "blocked", kind: "capability", tenant: null }), world({ card: "blocked", kind: "capability", allow: "damaged" }), world({ card: "blocked", kind: "capability", allow: [] })]) {
      expect(await decide(w.deps, escalate(w))).toMatchObject({ outcome: "refused", reason: "off-list" });
      expect(writes(w.calls)).toEqual([]);
    }
  });

  test("a deps with no allow-list at all refuses: never a guess that the project may go", async () => {
    const w = world({ card: "blocked", kind: "capability" });
    const { allowlist: _gone, ...bare } = w.deps;
    expect(await decide(bare, escalate(w))).toMatchObject({ outcome: "refused", reason: "off-list" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a card already on the cloud lane is refused: there is no stronger lane", async () => {
    const w = world({ card: "blocked", kind: "capability", assignee: "pi-cloud" });
    expect(await decide(w.deps, escalate(w))).toMatchObject({ outcome: "refused", reason: "already-cloud" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a question is answered, not escalated", async () => {
    const w = world({ card: "blocked", kind: "needs_input" });
    expect(await decide(w.deps, escalate(w))).toMatchObject({ outcome: "refused", reason: "not-held" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a stale key, a loop key and a ready key are not open; a card that moved on is not open; one already escalated, by this request or another, is already", async () => {
    for (const key of ["b9-1796588999", "l1-1796588258", READY_KEY]) {
      const w = world({ card: "blocked", kind: "capability" });
      expect(await decide(w.deps, escalate(w, { key })), key).toMatchObject({ outcome: "not_open" });
      expect(writes(w.calls), key).toEqual([]);
    }
    const moved = world({ card: "blocked", kind: "capability", status: "ready" });
    expect(await decide(moved.deps, escalate(moved))).toMatchObject({ outcome: "not_open" });
    const w = world({ card: "blocked", kind: "capability" });
    await decide(w.deps, escalate(w));
    const before = writes(w.calls).length;
    expect(await decide(w.deps, escalate(w))).toMatchObject({ outcome: "already" });
    expect(await decide(w.deps, escalate(w, { requestId: "mac-esc-0002" }))).toMatchObject({ outcome: "already" });
    expect(writes(w.calls).length).toBe(before);
  });

  test("a write that fails half way is resumed by the same request: the reason is never written twice and the lane never assigned twice", async () => {
    for (const fail of ["assign", "unblock"] as const) {
      const w = world({ card: "blocked", kind: "capability", fail });
      expect(await decide(w.deps, escalate(w)), fail).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
      expect(await decide(w.deps, escalate(w)), fail).toEqual({ outcome: "delivered" });
      expect(w.state.notes, fail).toEqual(["escalate:captain"]);
      // the one that failed is an attempt, and the retry is the only other: a stage that was done is never done again
      expect(writes(w.calls).filter((c) => c.call === "assign"), fail).toHaveLength(fail === "assign" ? 2 : 1);
      expect(w.state, fail).toMatchObject({ status: "ready", assignee: "pi-cloud" });
    }
    const w = world({ card: "blocked", kind: "capability", fail: "note" });
    expect(await decide(w.deps, escalate(w))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(writes(w.calls).map((c) => c.call)).toEqual(["escalate_note"]);
  });

  test("a bad task or request id is refused at once, and a card that cannot be read is refused, not guessed", async () => {
    const w = world({ card: "blocked", kind: "capability" });
    expect(await decide(w.deps, escalate(w, { task: "nope" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(await decide(w.deps, escalate(w, { requestId: "" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(w.calls).toEqual([]);
    const bad = world({ card: "blocked", kind: "capability", fail: "show" });
    expect(await decide(bad.deps, escalate(bad))).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
  });

  test("it never touches GitHub", async () => {
    const w = world({ card: "blocked", kind: "capability" });
    await decide(w.deps, escalate(w));
    expect(w.gh.seen).toEqual([]);
  });
});
