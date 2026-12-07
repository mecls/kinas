import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, LOCK_STALE_MS, type DecideDeps } from "./decide.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { appState, github, goodAnswers, NOW } from "./merge.test-support.ts";
import type { MergeDeps } from "./merge.ts";

// Slice 8, build spec §20 D2 (ADR 0033 and 0036 carried; build spec §11.5 tests 13 and 14): the captain's ANSWER to a worker's question. The companion is the
// one writer: it re-reads the card, checks the question is still the open one, then writes a comment by the captain and unblocks. Delivered once, however
// many times the same request arrives; a retry after a failed unblock never comments twice. Everything here is made up: the card, the words, the key.

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const CARD = "t_b2000002";
const KEY = "b1-1796588258";
const WORDS = "Yes, cover the docs folder too. Use Python 3.12.";
const CANARY = "CANARY-ANSWER-9d41";

type Failing = "comment" | "unblock" | "show" | null;

/** A Hermes that keeps its own state: a blocked card of a given kind, comments in the order they were made, and `unblock` that makes it ready. */
function world(opts: { kind?: string; fail?: Failing; failTimes?: number; status?: string; unblockedByOther?: boolean } = {}) {
  const raw = JSON.parse(readFileSync(join(FIX, "show.blocked.synthetic.json"), "utf8")) as Record<string, any>;
  raw.task.status = opts.status ?? "blocked";
  if (opts.kind !== undefined) raw.events.find((e: { kind: string }) => e.kind === "blocked").payload.kind = opts.kind;
  const state = { status: raw.task.status as string, comments: [] as string[], failLeft: opts.failTimes ?? 1 };
  const calls: KanbanCall[] = [];
  const kanban: Kanban = {
    async run(c): Promise<KanbanResult> {
      calls.push(c);
      if (c.call === "show") {
        if (opts.fail === "show") return { ok: false, why: "failed" };
        const doc = JSON.parse(JSON.stringify(raw));
        doc.task.status = state.status;
        doc.comments = [...raw.comments, ...state.comments.map((body, i) => ({ author: "captain", body, created_at: 1_796_588_400 + i }))];
        return { ok: true, json: doc };
      }
      if (c.call === "comment") {
        if (opts.fail === "comment" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        state.comments.push(c.words);
        return { ok: true, text: "Comment added" };
      }
      if (c.call === "unblock") {
        if (opts.fail === "unblock" && state.failLeft-- > 0) return { ok: false, why: "failed" };
        state.status = "ready";
        return { ok: true, text: "Unblocked" };
      }
      return { ok: false, why: "failed" };
    },
  };
  const gh = github(goodAnswers());
  const merge: MergeDeps = { kanban, github: { paths: { state: appState() }, uid: process.getuid!(), fetch: gh.fetch, now: () => NOW }, log: () => {}, sleep: async () => {} };
  const dir = mkdtempSync(join(tmpdir(), "kinas-decide-answer-"));
  const logs: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  const deps: DecideDeps = { paths: { state: dir }, merge, clock: () => clock.now, log: (l) => logs.push(l) };
  return { deps, dir, calls, state, logs, clock, gh };
}
const answerReq = (over: Partial<{ task: string; key: string; words: string; requestId: string }> = {}) => ({ task: CARD, key: KEY, kind: "answer" as const, words: WORDS, requestId: "mac-ans-0001", from: "mac" as const, ...over });
const writes = (calls: KanbanCall[]) => calls.filter((c) => c.call === "comment" || c.call === "unblock").map((c) => c.call);

describe("an answer that is delivered once (test 13)", () => {
  test("the open question's key writes the captain's comment, then unblocks, and says delivered", async () => {
    const w = world();
    expect(await decide(w.deps, answerReq())).toEqual({ outcome: "delivered" });
    expect(w.calls.filter((c) => c.call !== "show")).toEqual([{ call: "comment", id: CARD, words: WORDS }, { call: "unblock", id: CARD }]);
    expect(w.state.status).toBe("ready");
  });

  test("the same request id again is already, and writes nothing more", async () => {
    const w = world();
    await decide(w.deps, answerReq());
    const before = w.calls.length;
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "already" });
    expect(await decide(w.deps, answerReq({ words: "other words" }))).toMatchObject({ outcome: "already" });
    expect(w.calls.length).toBe(before);
    expect(w.state.comments).toEqual([WORDS]);
  });

  test("a second answer with another request id, to the question that was answered, is already: the first answer stands", async () => {
    const w = world();
    await decide(w.deps, answerReq());
    const second = await decide(w.deps, answerReq({ requestId: "phone-ans-0002", words: "No, skip the docs." }));
    expect(second).toMatchObject({ outcome: "already", why: expect.stringMatching(/already/i) });
    expect(w.state.comments).toEqual([WORDS]);
  });

  test("what is kept is the outcome and nothing of the words: owner-only", async () => {
    const w = world();
    await decide(w.deps, answerReq({ words: `${CANARY} and more` }));
    const files = readdirSync(join(w.dir, "decisions")).filter((f) => f.endsWith(".json"));
    expect(files).toContain("mac-ans-0001.json");
    for (const f of files) {
      const text = readFileSync(join(w.dir, "decisions", f), "utf8");
      expect(text, f).not.toContain(CANARY);
      expect(statSync(join(w.dir, "decisions", f)).mode & 0o777, f).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(join(w.dir, "decisions", "mac-ans-0001.json"), "utf8"))).toMatchObject({ v: 1, task: CARD, key: KEY, kind: "answer", outcome: "delivered" });
  });

  test("the words reach Hermes once and nowhere else: not a log line, not GitHub, not a reply", async () => {
    const w = world();
    const out = await decide(w.deps, answerReq({ words: `${CANARY} please` }));
    expect(JSON.stringify(w.calls)).toContain(CANARY);
    expect(JSON.stringify(w.logs)).not.toContain(CANARY);
    expect(JSON.stringify(w.gh.seen)).not.toContain(CANARY);
    expect(JSON.stringify(out)).not.toContain(CANARY);
  });
});

describe("an answer to a question that is no longer the open one (test 14: a stale answer cannot land)", () => {
  test("a key that is not a block's key is not_open, and nothing is asked of Hermes", async () => {
    for (const key of ["", "b1", "b1-", "ready-" + "a".repeat(40), "B1-1796588258", "b1-1796588258x", "b-1796588258", "failed", "57"]) {
      const w = world();
      expect(await decide(w.deps, answerReq({ key })), key).toMatchObject({ outcome: "not_open" });
      expect(w.calls.length, key).toBe(0);
    }
  });

  test("a card that is not blocked any more (answered by someone, or run again) is not_open", async () => {
    for (const status of ["ready", "running", "review", "done"]) {
      const w = world({ status });
      expect(await decide(w.deps, answerReq()), status).toMatchObject({ outcome: "not_open" });
      expect(writes(w.calls), status).toEqual([]);
    }
  });

  test("a newer question on the same card has a newer key: the old key is not_open", async () => {
    const w = world();
    const k = w.deps.merge.kanban;
    w.deps.merge.kanban = {
      async run(c) {
        const r = await k.run(c);
        if (c.call === "show" && r.ok && "json" in r) {
          const doc = r.json as { events: { kind: string; created_at: number; run_id: number; payload: Record<string, unknown> }[] };
          doc.events.push({ kind: "blocked", created_at: 1_796_588_300, run_id: 3, payload: { reason: "A newer question?", kind: "needs_input" } });
        }
        return r;
      },
    };
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "not_open" });
    expect(await decide(w.deps, answerReq({ key: "b3-1796588300", requestId: "mac-ans-0002" }))).toEqual({ outcome: "delivered" });
  });

  test("a card Hermes answers with is the card that was asked for: any other is the engine's trouble, with nothing written", async () => {
    const w = world();
    const k = w.deps.merge.kanban;
    w.deps.merge.kanban = {
      async run(c) {
        const r = await k.run(c);
        if (c.call === "show" && r.ok && "json" in r) (r.json as { task: { id: string } }).task.id = "t_ffffffff";
        return r;
      },
    };
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(writes(w.calls)).toEqual([]);
  });

  test("a card Hermes cannot show is refused as the engine's trouble, with nothing written", async () => {
    const w = world({ fail: "show" });
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(writes(w.calls)).toEqual([]);
  });
});

describe("a block that is not a question has no answer box, and an answer to it is refused (D1)", () => {
  test("capability, transient, dependency and an unknown kind are refused as not a question, and nothing is written", async () => {
    for (const kind of ["capability", "transient", "dependency", "surprise"]) {
      const w = world({ kind });
      expect(await decide(w.deps, answerReq()), kind).toEqual({ outcome: "refused", reason: "not-a-question", why: "That isn't a question: it needs a person to look at it, not an answer." });
      expect(writes(w.calls), kind).toEqual([]);
      expect(readdirSync(join(w.dir, "decisions")).filter((f) => f.endsWith(".json")), kind).toEqual([]);
    }
  });
});

describe("a write that fails, and a retry (the stages)", () => {
  test("a comment that would not be written is refused, nothing is unblocked, and the same request id tried again delivers", async () => {
    const w = world({ fail: "comment" });
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(writes(w.calls)).toEqual(["comment"]);
    expect(w.state.status).toBe("blocked");
    expect(await decide(w.deps, answerReq())).toEqual({ outcome: "delivered" });
    expect(w.state.comments).toEqual([WORDS]);
  });

  test("an unblock that would not go through leaves the comment, and the retry unblocks WITHOUT commenting again", async () => {
    const w = world({ fail: "unblock" });
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "refused", reason: "kanban-failed" });
    expect(w.state.comments).toEqual([WORDS]);
    expect(w.state.status).toBe("blocked");
    expect(await decide(w.deps, answerReq())).toEqual({ outcome: "delivered" });
    expect(w.state.comments).toEqual([WORDS]);
    expect(w.state.status).toBe("ready");
  });

  test("the retry after a failed unblock finds the card already moved on (someone else unblocked it) and says already, writing nothing", async () => {
    const w = world({ fail: "unblock", failTimes: 99 });
    await decide(w.deps, answerReq());
    w.state.status = "ready";
    const before = w.calls.filter((c) => c.call !== "show").length;
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "already" });
    expect(w.calls.filter((c) => c.call !== "show").length).toBe(before);
  });

  test("the half-written record, kept while the unblock is still to do, holds no words either", async () => {
    const w = world({ fail: "unblock" });
    await decide(w.deps, answerReq({ words: `${CANARY} half` }));
    const text = readFileSync(join(w.dir, "decisions", "mac-ans-0001.json"), "utf8");
    expect(JSON.parse(text)).toMatchObject({ v: 1, task: CARD, key: KEY, kind: "answer", stage: "commented" });
    expect(text).not.toContain(CANARY);
    expect(statSync(join(w.dir, "decisions", "mac-ans-0001.json")).mode & 0o777).toBe(0o600);
  });

  test("a request id that already began an answer to one question is not a licence to answer another: refused, nothing written", async () => {
    const w = world({ fail: "unblock" });
    await decide(w.deps, answerReq());
    const before = w.calls.filter((c) => c.call !== "show").length;
    expect(await decide(w.deps, answerReq({ key: "b9-1796599999" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(await decide(w.deps, answerReq({ task: "t_c3000003" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(w.calls.filter((c) => c.call !== "show").length).toBe(before);
  });

  test("a retry with other words after a comment was written does not write them: the first words stand", async () => {
    const w = world({ fail: "unblock" });
    await decide(w.deps, answerReq());
    await decide(w.deps, answerReq({ words: "other words" }));
    expect(w.state.comments).toEqual([WORDS]);
  });
});

describe("two answers at once, and what a request may name", () => {
  test("two answers with different request ids make one comment: one delivered, the other already or busy", async () => {
    const w = world();
    const [a, b] = await Promise.all([decide(w.deps, answerReq({ requestId: "mac-a" })), decide(w.deps, answerReq({ requestId: "phone-b" }))]);
    expect(w.state.comments.length).toBe(1);
    expect([a.outcome, b.outcome].filter((o) => o === "delivered").length).toBe(1);
    const other = a.outcome === "delivered" ? b : a;
    expect(other.outcome === "refused" ? other.reason : other.outcome).toMatch(/busy|already|not_open/);
  });

  test("a lock held by another approval of the same task makes this one refused as busy, and nothing is written", async () => {
    const w = world();
    mkdirSync(join(w.dir, "decisions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(w.dir, "decisions", `${CARD}.lock`), String(w.clock.now - 1_000));
    expect(await decide(w.deps, answerReq())).toMatchObject({ outcome: "refused", reason: "busy" });
    expect(w.calls.length).toBe(0);
    writeFileSync(join(w.dir, "decisions", `${CARD}.lock`), String(w.clock.now - LOCK_STALE_MS - 1));
    expect(await decide(w.deps, answerReq({ requestId: "mac-ans-0009" }))).toEqual({ outcome: "delivered" });
    expect(existsSync(join(w.dir, "decisions", `${CARD}.lock`))).toBe(false);
  });

  test("words that are empty, too long, or hold a NUL or a control character, and a request or task that could climb out of the folder, are refused before any file or call", async () => {
    for (const words of ["", "   \n\t ", "a\0b", "a\u001bb", "x".repeat(8193), "é".repeat(4097)]) {
      const w = world();
      expect(await decide(w.deps, answerReq({ words })), JSON.stringify(words.slice(0, 8))).toMatchObject({ outcome: "refused", reason: "bad-request" });
      expect(w.calls.length).toBe(0);
      expect(existsSync(join(w.dir, "decisions"))).toBe(false);
    }
    for (const over of [{ requestId: "../x" }, { requestId: "" }, { task: "../etc" }, { task: "t_0A1B2C3D" }]) {
      const w = world();
      expect(await decide(w.deps, answerReq(over)), JSON.stringify(over)).toMatchObject({ outcome: "refused", reason: "bad-request" });
      expect(existsSync(join(w.dir, "decisions"))).toBe(false);
    }
    const ok = world();
    expect(await decide(ok.deps, answerReq({ words: "x".repeat(8192) }))).toEqual({ outcome: "delivered" });
  });
});
