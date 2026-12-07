import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReading, type CrewReading, type TaskWord } from "@kinas/engine-contract";
import { BOARD_CAP, CAPS, WAITING_CAP, fingerprint } from "./cloud.ts";
import { PHONE_WORDS, phoneWord, summaryOfEngine } from "./engine-summary.ts";

// Build spec §20 D4: the phone sees the Hermes engine through the same summary it has always had, in its own thirteen words, so the store's word list does not
// change. Everything here is made up (the synthetic reading); the point is what the phone is told, and what it is never told (a path, a branch, a key).

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine");
const reading = (): CrewReading => {
  const r = parseReading(readFileSync(join(FIX, "reading.full.synthetic.json"), "utf8"));
  if ("refused" in r) throw new Error(r.refused);
  return r;
};
const HOST = { cpu: 12, memPct: 41, diskPct: 63 };
const NOW = 1_796_590_700_000;
const of = (r: CrewReading = reading(), over: Partial<{ label: string }> = {}) => summaryOfEngine(r, over.label ?? "lab", NOW, HOST);

describe("each Hermes word has one phone word", () => {
  const ALL: TaskWord[] = ["queued", "planning", "working", "waiting-model", "testing", "reviewing", "needs-you", "worker-says-done", "ready", "merged", "closed", "failed", "interrupted", "stuck", "unknown"];

  test("the table, word by word, and every one of them is a word the store accepts", () => {
    const want: Record<TaskWord, string> = {
      queued: "queued", planning: "working", working: "working", "waiting-model": "working", testing: "working", reviewing: "in review", "worker-says-done": "in review",
      ready: "ready", merged: "done", closed: "gone", failed: "failed", interrupted: "paused", stuck: "paused", unknown: "unknown", "needs-you": "needs decision",
    };
    for (const w of ALL) expect(String(phoneWord(w, "question")), w).toBe(want[w]);
    for (const w of ALL) expect(PHONE_WORDS as readonly string[], w).toContain(phoneWord(w, "question") as string);
    expect(PHONE_WORDS.length).toBe(13);
  });

  test("a card that needs the captain is a decision when it asks a question and blocked when it is held with a reason", () => {
    expect(phoneWord("needs-you", "question")).toBe("needs decision");
    expect(phoneWord("needs-you", "failed-needs-you")).toBe("blocked");
    expect(phoneWord("needs-you", null)).toBe("blocked");
    expect(phoneWord("ready", "ready-to-merge")).toBe("ready");
  });
});

describe("the summary of the neutral reading", () => {
  test("is the phone's own shape, version 1, with the machine's label and the reading's time", () => {
    const s = of();
    expect(s).toMatchObject({ v: 1, asOf: reading().at, label: "lab", heartbeatAt: NOW, host: { cpu: 10, memPct: 40, diskPct: 60 }, usage: { planWeekPct: null, planSessionPct: null }, lanes: null });
    expect(Object.keys(s).sort()).toEqual(["allowlist", "asOf", "board", "counts", "heartbeatAt", "host", "label", "lanes", "usage", "v", "waiting"]);
  });

  test("the board holds what is in flight or queued, each task with its phone word, its project and kind, and not what already landed or closed", () => {
    const s = of();
    const r = reading();
    const landed = r.tasks.filter((t) => t.word === "merged" || t.word === "closed").map((t) => t.id);
    expect(landed.length).toBeGreaterThan(0);
    for (const id of landed) expect(s.board.find((t) => t.task === id), id).toBeUndefined();
    expect(s.board.length).toBe(r.tasks.length - landed.length);
    const t = s.board.find((x) => x.task === "t_00000002")!;
    expect(t).toMatchObject({ project: "scratch-repo", word: "working", kind: "local" });
    expect(s.board.find((x) => x.task === "t_000000f0")).toMatchObject({ word: "ready", kind: "cloud", pr: 12 });
  });

  test("a worker's harness and elapsed time come from its run; a task with no run has none", () => {
    const s = of();
    const withRun = s.board.find((t) => t.task === "t_00000002")!;
    expect(withRun.harness).toBe("pi 0.85.1");
    // 700 s have gone, told as whole minutes: 11
    expect(withRun.elapsedS).toBe(660);
    expect(s.board.find((t) => t.task === "t_00000000")!.harness).toBeNull();
    expect(s.board.find((t) => t.task === "t_00000000")!.elapsedS).toBeNull();
  });

  test("a task's checks line says its tests in a few words, and is none when the tests were not run", () => {
    const s = of();
    expect(s.board.find((t) => t.task === "t_000000f0")!.checks).toBe("tests 4 passed");
    expect(s.board.find((t) => t.task === "t_00000000")!.checks).toBeNull();
    expect(s.board.find((t) => t.task === "t_0000000a")!.checks).toBe("tests 2 failed");
  });

  test("the waiting items are the decisions: a question and a ready pull request each become one, keyed as the reading keys them", () => {
    const s = of();
    const r = reading();
    expect(s.waiting.length).toBe(r.decisions.length);
    const q = s.waiting.find((w) => w.task === "t_00000006")!;
    expect(q).toMatchObject({ key: "57", project: "scratch-repo", question: "Should the licence check also cover the docs folder?", since: 1796590300000, recommendation: null });
    const ready = s.waiting.find((w) => w.task === "t_000000f0")!;
    expect(ready.key).toBe(`ready-${"a".repeat(40)}`);
    expect(ready.question).toBe("A pull request is ready to merge");
  });

  test("the counts say how many are working, waiting, blocked and in review, from the same words the board shows", () => {
    const s = of();
    expect(s.counts.tasks).toBe(s.board.length);
    expect(s.counts.working).toBe(s.board.filter((t) => t.word === "working").length);
    expect(s.counts.inReview).toBe(s.board.filter((t) => t.word === "in review").length);
    expect(s.counts.blocked).toBe(s.board.filter((t) => t.word === "blocked").length);
    expect(s.counts.waiting).toBe(s.waiting.length);
  });

  test("the host's figures are told to the nearest ten, within 0 and 100: the phone does not need more, and a figure that moves every reading would be a store write every reading", () => {
    const r = reading();
    expect(summaryOfEngine(r, "lab", NOW, { cpu: 4, memPct: 5, diskPct: 95 }).host).toEqual({ cpu: 0, memPct: 10, diskPct: 100 });
    expect(summaryOfEngine(r, "lab", NOW, { cpu: 100, memPct: 149, diskPct: -3 }).host).toEqual({ cpu: 100, memPct: 100, diskPct: 0 });
    expect(summaryOfEngine(r, "lab", NOW, { cpu: 41, memPct: 44, diskPct: 46 }).host).toEqual({ cpu: 40, memPct: 40, diskPct: 50 });
  });

  test("the allow-list's names go to the phone, so it can offer New task: names only, in order", () => {
    expect(of().allowlist).toEqual(["kinas", "scratch-repo"]);
    const none = reading();
    none.allowlist = [];
    expect(of(none).allowlist).toEqual([]);
  });
});

describe("what the phone is never told", () => {
  const CANARY_PATH = "/home/example-user/secret/app.ts";
  const CANARY_BRANCH = "fm/readme-files";
  const CANARY_KEY = "ghp_FAKEfakeFAKEfakeFAKE0123456789";

  test("a path, a branch and a key in a title or a question are scrubbed before they leave", () => {
    const r = reading();
    r.tasks[0]!.title = `Fix ${CANARY_PATH} on branch ${CANARY_BRANCH} with ${CANARY_KEY}`;
    r.decisions[0]!.summary = `Is ${CANARY_PATH} in scope on branch ${CANARY_BRANCH}? ${CANARY_KEY}`;
    const text = JSON.stringify(of(r));
    for (const c of [CANARY_PATH, CANARY_BRANCH, CANARY_KEY]) expect(text, c).not.toContain(c);
  });

  test("the summary carries no field the store does not know, no PR link (a number only) and nothing of a worktree or a model's endpoint", () => {
    const text = JSON.stringify(of());
    for (const bad of ["https://", "github.com", "worktree", "wt-0a1b", "sandbox", "tokens"]) expect(text, bad).not.toContain(bad);
  });

  test("text is cut to the store's own limits, and the lists to theirs", () => {
    const r = reading();
    r.tasks = Array.from({ length: BOARD_CAP + 20 }, (_, i) => ({ ...r.tasks[2]!, id: `t_${i.toString(16).padStart(8, "0")}`, title: "x".repeat(500) }));
    r.decisions = Array.from({ length: WAITING_CAP + 10 }, (_, i) => ({ ...r.decisions[0]!, task: `t_${i.toString(16).padStart(8, "0")}`, key: `b${i}-1796590300`, summary: "q".repeat(3000) }));
    const s = of(r);
    expect(s.board.length).toBe(BOARD_CAP);
    expect(s.waiting.length).toBe(WAITING_CAP);
    for (const t of s.board) expect([...t.title].length).toBeLessThanOrEqual(CAPS.title);
    for (const w of s.waiting) expect([...w.question].length).toBeLessThanOrEqual(CAPS.question);
  });

  test("the same reading gives the same fingerprint within a minute, and a change in a word gives another, while the time of the reading and the beat do not count", () => {
    const a = fingerprint(summaryOfEngine(reading(), "lab", NOW, HOST));
    expect(fingerprint(summaryOfEngine(reading(), "lab", NOW + 10_000, HOST))).toBe(a);
    expect(fingerprint(summaryOfEngine(reading(), "lab", NOW + 60_000, HOST))).not.toBe(a);
    const moved = reading();
    moved.tasks[2]!.word = "reviewing";
    expect(fingerprint(summaryOfEngine(moved, "lab", NOW, HOST))).not.toBe(a);
  });
});
