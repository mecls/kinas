import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingAnswer, SettleOutcome } from "./cloud.ts";
import type { DecideDeps } from "./decide.ts";
import type { EngineCloud, PendingSubmission, SubmissionDetail, SubmissionOutcome } from "./engine-cloud.ts";
import { ANSWER_TTL_MS, SUBMISSION_TTL_MS, freshEnginePhone, tendEnginePhone, type EnginePhoneDeps } from "./engine-phone.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { ID, REPO, SHA, appState, github, goodAnswers, meta, prDoc, show } from "./merge.test-support.ts";
import type { MergeDeps } from "./merge.ts";
import type { SubmitDeps } from "./submit.ts";

// Build spec §20 D4 and §11.5 test 13 (the phone side) and AC-5: the phone's answers and task submissions reach the engine through the same `decide` and
// `submit-task` the Mac's do, with the 60 s expiry on an answer, and the store is told what became of each. Everything is made up: the card, the words, the
// store (an in-memory fake), Hermes (a Kanban that keeps state) and GitHub (a fake). The words are never in a log line.

const NOW = 1_800_000_000_000;
const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const QUESTION_CARD = "t_c3000003";
const QUESTION_KEY = "b1-1796588258";
const WORDS = "Yes, cover the docs folder.";
const CANARY = "CANARY-PHONE-WORDS-5c2e";

interface Settled { requestId: string; outcome: string; reply?: string; task?: string; reason?: string; why?: string }

function storeOf(answers: PendingAnswer[], submissions: PendingSubmission[]) {
  const settledAnswers: Settled[] = [];
  const settledSubmissions: Settled[] = [];
  const state = { answers: [...answers], submissions: [...submissions], fail: false };
  const cloud = {
    takeAnswers: async () => {
      if (state.fail) throw new Error("down");
      return state.answers.filter((a) => !settledAnswers.some((s) => s.requestId === a.requestId));
    },
    settleAnswer: async (requestId: string, outcome: SettleOutcome, _at: number, reply?: string) => void settledAnswers.push({ requestId, outcome, ...(reply === undefined ? {} : { reply }) }),
    takeSubmissions: async () => state.submissions.filter((s) => !settledSubmissions.some((x) => x.requestId === s.requestId)),
    settleSubmission: async (requestId: string, outcome: SubmissionOutcome, _at: number, detail?: SubmissionDetail) => void settledSubmissions.push({ requestId, outcome, ...detail }),
  } as unknown as EngineCloud;
  return { cloud, settledAnswers, settledSubmissions, state };
}

const answer = (over: Partial<PendingAnswer> = {}): PendingAnswer => ({ requestId: "phone-req-1", key: `${QUESTION_CARD}@${QUESTION_KEY}@1796588258000`, task: QUESTION_CARD, decision: QUESTION_KEY, kind: "answer", text: WORDS, submittedAt: NOW - 5_000, ...over });
const submission = (over: Partial<PendingSubmission> = {}): PendingSubmission => ({ requestId: "phone-sub-1", project: "scratch-repo", words: "Add a licence check.", submittedAt: NOW - 5_000, ...over });

/** Hermes with a blocked question card (comment and unblock work), plus a ready card for Approve (show only), and a GitHub that is fine or down. */
function engine(opts: { githubDown?: boolean; testsNotRun?: boolean; createFails?: boolean } = {}) {
  const raw = JSON.parse(readFileSync(join(FIX, "show.blocked.synthetic.json"), "utf8")) as Record<string, any>;
  const st = { status: "blocked", comments: [] as string[] };
  const calls: KanbanCall[] = [];
  const kanban: Kanban = {
    async run(c): Promise<KanbanResult> {
      calls.push(c);
      if (c.call === "show") {
        if (c.id === ID) return { ok: true, json: show(opts.testsNotRun ? { meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) } : {}) };
        return { ok: true, json: { ...raw, task: { ...raw.task, id: c.id, status: st.status } } };
      }
      if (c.call === "comment") { st.comments.push(c.words); return { ok: true, text: "ok" }; }
      if (c.call === "unblock") { st.status = "ready"; return { ok: true, text: "ok" }; }
      if (c.call === "complete") return { ok: true, text: "ok" };
      if (c.call === "create") return opts.createFails ? { ok: false, why: "failed" } : { ok: true, json: { id: "t_0a1b2c3d", tenant: c.project, assignee: "cto" } };
      return { ok: false, why: "failed" };
    },
  };
  const gh = github(opts.githubDown ? {} : goodAnswers());
  const state = appState();
  const root = mkdtempSync(join(tmpdir(), "kinas-phone-roots-"));
  mkdirSync(join(root, "scratch-repo", ".git"), { recursive: true });
  writeFileSync(join(root, "scratch-repo", ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${REPO}.git\n`);
  mkdirSync(join(state, "runner"), { recursive: true });
  writeFileSync(join(state, "runner", "allowlist.json"), '{"v":1,"projects":["scratch-repo"]}');
  const logs: string[] = [];
  const merge: MergeDeps = { kanban, github: { paths: { state }, uid: process.getuid!(), fetch: gh.fetch, now: () => NOW }, log: (l) => logs.push(l), sleep: async () => {} };
  const decide: DecideDeps = { paths: { state }, merge, clock: () => NOW, log: (l) => logs.push(l) };
  const submit: SubmitDeps = { paths: { state, runnerDir: join(state, "runner"), projectRoots: [root] }, uid: process.getuid!(), kanban, github: merge.github, log: (l) => logs.push(l), clock: () => NOW };
  return { decide, submit, st, calls, logs, gh, state };
}

function tend(store: ReturnType<typeof storeOf>, e: ReturnType<typeof engine>, now = NOW) {
  const deps: EnginePhoneDeps = { cloud: store.cloud, decide: e.decide, submit: e.submit, clock: () => now, log: (l) => e.logs.push(l) };
  return tendEnginePhone(deps, freshEnginePhone());
}

describe("a phone's answer to a worker's question (AC-5)", () => {
  test("is delivered as the same comment and unblock the Mac's answer is, and the store is told delivered", async () => {
    const e = engine();
    const s = storeOf([answer()], []);
    await tend(s, e);
    expect(s.settledAnswers).toEqual([{ requestId: "phone-req-1", outcome: "delivered" }]);
    expect(e.st).toEqual({ status: "ready", comments: [WORDS] });
  });

  test("older than 60 s it is expired and Hermes is never asked: at the limit it is still good, past it it is not", async () => {
    const a = storeOf([answer({ submittedAt: NOW - ANSWER_TTL_MS })], []);
    const ea = engine();
    await tend(a, ea);
    expect(a.settledAnswers[0]!.outcome).toBe("delivered");
    const b = storeOf([answer({ submittedAt: NOW - ANSWER_TTL_MS - 1 })], []);
    const eb = engine();
    await tend(b, eb);
    expect(b.settledAnswers).toEqual([{ requestId: "phone-req-1", outcome: "expired" }]);
    expect(eb.calls.length).toBe(0);
    expect(ANSWER_TTL_MS).toBe(60_000);
  });

  test("a stale key is not_open, and the same answer taken twice is delivered once: the second pass is already", async () => {
    const e = engine();
    const stale = storeOf([answer({ decision: "b9-1796599999", requestId: "phone-req-9" })], []);
    await tend(stale, e);
    expect(stale.settledAnswers).toEqual([{ requestId: "phone-req-9", outcome: "not_open" }]);
    const once = storeOf([answer()], []);
    await tend(once, e);
    const again = storeOf([answer()], []);
    await tend(again, e);
    expect(once.settledAnswers[0]!.outcome).toBe("delivered");
    expect(again.settledAnswers[0]!.outcome).toBe("already");
    expect(e.st.comments).toEqual([WORDS]);
  });

  test("the phone's request id is one the companion can keep: a hostile id is made safe, never used as a file name as it is", async () => {
    const e = engine();
    const s = storeOf([answer({ requestId: "../../etc/passwd" })], []);
    await tend(s, e);
    expect(s.settledAnswers[0]!.outcome).toBe("delivered");
    const kept = readFileSync(join(e.state, "decisions", `${(await import("node:fs")).readdirSync(join(e.state, "decisions")).find((f) => f.startsWith("ph-") && f.endsWith(".json"))!}`), "utf8");
    expect(JSON.parse(kept)).toMatchObject({ outcome: "delivered" });
  });

  test("the words appear in no log line and in nothing told to the store", async () => {
    const e = engine();
    const s = storeOf([answer({ text: `${CANARY} please` })], []);
    await tend(s, e);
    expect(JSON.stringify(e.logs)).not.toContain(CANARY);
    expect(JSON.stringify(s.settledAnswers)).not.toContain(CANARY);
  });

  test("Deny is not built here: the store is told it is not open, with the reason in words, and Hermes is not asked", async () => {
    const e = engine();
    const s = storeOf([answer({ kind: "deny", text: "" })], []);
    await tend(s, e);
    expect(s.settledAnswers).toEqual([{ requestId: "phone-req-1", outcome: "not_open", reply: "Deny isn't available yet: it arrives with corrections." }]);
    expect(e.calls.length).toBe(0);
  });
});

describe("a phone's Approve", () => {
  const approve = (over: Partial<PendingAnswer> = {}) => answer({ kind: "approve", task: ID, decision: `ready-${SHA}`, key: `${ID}@ready-${SHA}@1796590400000`, text: "", ...over });

  test("merges the tested commit as the Mac's Approve does and the store is told delivered", async () => {
    const e = engine();
    const s = storeOf([approve()], []);
    await tend(s, e);
    expect(s.settledAnswers).toEqual([{ requestId: "phone-req-1", outcome: "delivered" }]);
    expect(e.gh.seen.filter((x) => x.method === "PUT" && x.url.endsWith("/merge")).length).toBe(1);
  });

  test("a refusal the engine gives for good (tests not run) is told to the store as not open, with its sentence", async () => {
    const e = engine({ testsNotRun: true });
    const s = storeOf([approve()], []);
    await tend(s, e);
    expect(s.settledAnswers).toEqual([{ requestId: "phone-req-1", outcome: "not_open", reply: "The tests were not run." }]);
  });

  test("a refusal that may pass (GitHub not answering) leaves the answer pending, to be tried again within its minute, and nothing is told to the store", async () => {
    const e = engine({ githubDown: true });
    const s = storeOf([approve()], []);
    await tend(s, e);
    expect(s.settledAnswers).toEqual([]);
    expect(e.gh.seen.filter((x) => x.method === "PUT").length).toBe(0);
  });
});

describe("a phone's task submission (AC-2's phone half)", () => {
  test("becomes one card through the same submit the Mac's does, and the store is told the card, never the words", async () => {
    const e = engine();
    const s = storeOf([], [submission({ words: `${CANARY} add a check` })]);
    await tend(s, e);
    expect(s.settledSubmissions).toEqual([{ requestId: "phone-sub-1", outcome: "created", task: "t_0a1b2c3d" }]);
    expect(JSON.stringify(s.settledSubmissions)).not.toContain(CANARY);
    expect(JSON.stringify(e.logs)).not.toContain(CANARY);
    expect(e.calls.filter((c) => c.call === "create").length).toBe(1);
  });

  test("the same submission taken again is the same card: already, and no second card", async () => {
    const e = engine();
    await tend(storeOf([], [submission()]), e);
    const again = storeOf([], [submission()]);
    await tend(again, e);
    expect(again.settledSubmissions).toEqual([{ requestId: "phone-sub-1", outcome: "already", task: "t_0a1b2c3d" }]);
    expect(e.calls.filter((c) => c.call === "create").length).toBe(1);
  });

  test("the phone's own request id is made safe for submissions too: a hostile one still makes its card, once", async () => {
    const e = engine();
    const s = storeOf([], [submission({ requestId: "../../etc/passwd" })]);
    await tend(s, e);
    expect(s.settledSubmissions).toEqual([{ requestId: "../../etc/passwd", outcome: "created", task: "t_0a1b2c3d" }]);
    const create = e.calls.find((c) => c.call === "create") as { key: string };
    expect(create.key).toMatch(/^kinas-ph-[0-9a-f]{32}$/);
  });

  test("a project that is not on the allow-list is refused for good, with the engine's sentence, and nothing is created", async () => {
    const e = engine();
    const s = storeOf([], [submission({ project: "client-portal" })]);
    await tend(s, e);
    expect(s.settledSubmissions).toHaveLength(1);
    expect(s.settledSubmissions[0]).toMatchObject({ requestId: "phone-sub-1", outcome: "refused", reason: "not-on-allowlist" });
    expect(s.settledSubmissions[0]!.why).toMatch(/allow-list/i);
    expect(e.calls.filter((c) => c.call === "create").length).toBe(0);
  });

  test("a refusal that may pass (Hermes would not take it, GitHub not answering) leaves it pending, and it is tried again", async () => {
    for (const opts of [{ createFails: true }, { githubDown: true }]) {
      const e = engine(opts);
      const s = storeOf([], [submission()]);
      await tend(s, e);
      expect(s.settledSubmissions, JSON.stringify(opts)).toEqual([]);
    }
  });

  test("one older than ten minutes is expired and nothing is created: a task from long ago is not made now", async () => {
    const e = engine();
    const s = storeOf([], [submission({ submittedAt: NOW - SUBMISSION_TTL_MS - 1 })]);
    await tend(s, e);
    expect(s.settledSubmissions).toEqual([{ requestId: "phone-sub-1", outcome: "expired" }]);
    expect(e.calls.length).toBe(0);
    const fresh = storeOf([], [submission({ submittedAt: NOW - SUBMISSION_TTL_MS })]);
    await tend(fresh, e);
    expect(fresh.settledSubmissions[0]!.outcome).toBe("created");
    expect(SUBMISSION_TTL_MS).toBe(600_000);
  });
});

describe("a store that is down, and what one bad item does to the rest", () => {
  test("a store that does not answer is logged by its word alone and never stops the tick; the next tick takes the same items again", async () => {
    const e = engine();
    const s = storeOf([answer()], []);
    s.state.fail = true;
    await tend(s, e);
    expect(e.logs.some((l) => /cloud failed/.test(l))).toBe(true);
    expect(s.settledAnswers).toEqual([]);
    s.state.fail = false;
    await tend(s, e);
    expect(s.settledAnswers[0]!.outcome).toBe("delivered");
  });

  test("an answer whose delivery throws does not stop the one after it", async () => {
    const e = engine();
    const real = e.decide.merge.kanban;
    e.decide.merge.kanban = {
      async run(c) {
        if (c.call === "show" && c.id === "t_ffffffff") throw new Error("boom");
        return real.run(c);
      },
    };
    const s = storeOf([answer({ requestId: "bad-1", task: "t_ffffffff" }), answer({ requestId: "good-2" })], []);
    await tend(s, e);
    expect(s.settledAnswers.map((x) => [x.requestId, x.outcome])).toEqual([["good-2", "delivered"]]);
    expect(e.logs.filter((l) => /a phone answer failed/.test(l)).length).toBe(1);
  });

  test("a submission whose creation throws does not stop the one after it", async () => {
    const e = engine();
    const real = e.submit.kanban;
    e.submit.kanban = {
      async run(c) {
        if (c.call === "create" && c.body.includes("explode")) throw new Error("boom");
        return real.run(c);
      },
    };
    const s = storeOf([], [submission({ requestId: "bad-1", words: "explode please" }), submission({ requestId: "good-2" })]);
    await tend(s, e);
    expect(s.settledSubmissions.map((x) => [x.requestId, x.outcome])).toEqual([["good-2", "created"]]);
  });

  test("an item that throws in the middle does not stop the ones after it, and a failed settle is tried again next tick under the same request id", async () => {
    const e = engine();
    const s = storeOf([answer({ requestId: "a-1", text: "x" }), answer({ requestId: "a-2", decision: "b9-1796599999" })], []);
    let failOnce = true;
    const real = s.cloud.settleAnswer;
    s.cloud.settleAnswer = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("down");
      }
      return real(...args);
    };
    await tend(s, e);
    expect(s.settledAnswers.map((x) => x.requestId)).toEqual(["a-2"]);
    await tend(s, e);
    expect(s.settledAnswers.map((x) => x.requestId)).toEqual(["a-2", "a-1"]);
    expect(s.settledAnswers.find((x) => x.requestId === "a-1")!.outcome).toBe("already");
    expect(e.st.comments.length).toBe(1);
  });
});
