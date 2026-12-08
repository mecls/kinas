import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReading, type RunnerMetadata, type RunnerStatus } from "@kinas/engine-contract";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { buildReading, type EngineReadDeps } from "./reading.ts";
import { scrub } from "./scrub.ts";

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const fx = (f: string) => JSON.parse(readFileSync(join(FIX, f), "utf8"));
const NOW = 1_796_588_400_000;

/** A Kanban whose answers are the recorded ones, or the test's own. */
function fakeKanban(over: { list?: unknown; show?: Record<string, unknown>; fail?: KanbanCall["call"] } = {}): Kanban {
  const shows: Record<string, unknown> = { t_a1000001: fx("show.cto.synthetic.json"), t_b2000002: fx("show.review.synthetic.json"), t_c3000003: fx("show.ready.synthetic.json"), ...over.show };
  return {
    async run(call): Promise<KanbanResult> {
      if (over.fail === call.call) return { ok: false, why: "failed" };
      if (call.call === "list") return { ok: true, json: over.list ?? fx("list.synthetic.json") };
      if (call.call === "show") return call.id in shows ? { ok: true, json: shows[call.id] } : { ok: false, why: "failed" };
      return { ok: false, why: "failed" };
    },
  };
}

const goodMeta: RunnerMetadata = {
  v: 1, branch: "wt/x", head_sha: "a".repeat(40), pr: { url: "https://github.com/example-owner/scratch-repo/pull/8", number: 8 },
  tests: { state: "passed", passed: 12, failed: 0, command_id: "bun-test" }, security: { state: "passed", checks: ["plants"], findings: 0 }, tested_sha: "a".repeat(40), trigger: "initial",
  diff: { files: 1, added: 1, removed: 0 }, model: "local-default", kind: "local", thinking: "off", harness: { name: "pi", version: "0.85.1" }, sandbox: { kind: "bwrap", proven_at: NOW - 3_600_000 },
  tokens: { in: 100, out: 50, source: "reported" }, worktree: "wt-x", started_at: NOW - 600_000, ended_at: NOW - 60_000,
};
/** The review fixture's second run holds a short report; this puts a full one there. */
/** The recorded list, with the given cards changed as the test needs: the list is the fresh truth about a card's status and project. */
function listWith(changes: Record<string, Record<string, unknown>>) {
  return fx("list.synthetic.json").map((c: { id: string }) => ({ ...c, ...(changes[c.id] ?? {}) }));
}
function withMeta(meta: unknown) {
  const show = fx("show.review.synthetic.json");
  show.task.tenant = "scratch-repo";
  show.runs[1].metadata = meta;
  return show;
}

const deps = (over: Partial<EngineReadDeps> = {}): EngineReadDeps => ({
  kanban: fakeKanban(), now: () => NOW, companion: { version: "0.1.0", since: NOW - 3_600_000, heartbeat_at: NOW },
  runner: () => null, modelBusy: () => false, health: () => ({ ram_used_pct: 41, cpu_pct: 12, gpu: "Example GPU", model_busy: false }),
  engine: { version: "0.23.6", pinned: true, status: "up", login_days_left: 20, checks: [], limits: { local_sessions: 1, corrections: 2, stuck_minutes: 10, longest_task_minutes: 360 } }, models: [], allowlist: ["scratch-repo", "kinas"],
  recentTaskSeconds: [], scrub, cursor: null, ...over,
});

describe("the reading is built from Kanban's own JSON, and validated by the contract before it is served (ADR 0035)", () => {
  test("recorded cards become tasks, and the output parses as kinas-crew.v1", async () => {
    const r = await buildReading(deps());
    if (!r.ok) throw new Error(r.why);
    expect(parseReading(JSON.stringify(r.reading))).not.toHaveProperty("refused");
    expect(r.reading.tasks.map((t) => [t.id, t.word])).toEqual([["t_b2000002", "reviewing"], ["t_c3000003", "queued"], ["t_a1000001", "planning"]].sort() as never);
  });

  test("a card's project is its tenant; a card without one is shown as unknown, never guessed", async () => {
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(null) } }) }));
    if (!r.ok) throw new Error(r.why);
    const by = Object.fromEntries(r.reading.tasks.map((t) => [t.id, t.project]));
    expect(by.t_b2000002).toBe("scratch-repo");
    expect(by.t_c3000003).toBe("unknown");
  });

  test("a full report in a review run makes the task ready, with the report's tests, pull request and tokens", async () => {
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(goodMeta) } }) }));
    if (!r.ok) throw new Error(r.why);
    const t = r.reading.tasks.find((x) => x.id === "t_b2000002")!;
    expect(t.word).toBe("ready");
    expect(t.tests).toEqual({ state: "passed", passed: 12, failed: 0 });
    expect(t.pr).toEqual({ url: "https://github.com/example-owner/scratch-repo/pull/8", number: 8, checks_total: 0, checks_failed: 0 });
    expect(t.tokens).toEqual({ in: 100, out: 50, source: "reported" });
    expect(r.reading.decisions.find((d) => d.task === "t_b2000002")).toMatchObject({ kind: "ready-to-merge", key: `ready-${goodMeta.head_sha}` });
  });

  test("the ready decision's key names the commit that was tested, so an Approve given against an older view is a different key", async () => {
    const other = { ...goodMeta, head_sha: "f".repeat(40), tested_sha: "f".repeat(40) };
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(other) } }) }));
    if (!r.ok) throw new Error(r.why);
    expect(r.reading.decisions.find((d) => d.task === "t_b2000002")?.key).toBe(`ready-${"f".repeat(40)}`);
    expect(`ready-${goodMeta.head_sha}`).not.toBe(`ready-${"f".repeat(40)}`);
  });

  // The Mac reads a task's sandbox from its newest run. A card waiting for review has no open run, so the finished one is told too, from its report:
  // otherwise Approve would be off for every task for ever (Slice 6).
  test("a review card's finished run is a worker row of its own, with the report's sandbox, model and times, and the reading still validates", async () => {
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(goodMeta) } }) }));
    if (!r.ok) throw new Error(r.why);
    const w = r.reading.workers.find((x) => x.task === "t_b2000002");
    expect(w).toEqual({
      run_id: 2, task: "t_b2000002", model: "local-default", kind: "local", harness: "pi 0.85.1", sandbox: "bwrap", status: "finished", worktree: "wt-x", activity: "unknown",
      started_at: 1_796_588_260_000, ended_at: 1_796_588_261_000,
    });
    expect(parseReading(JSON.stringify(r.reading))).not.toHaveProperty("refused");
  });

  test("a report that says no sandbox, or no report at all, never claims bubblewrap: the finished run's sandbox is unknown, and a card without a report has no finished row", async () => {
    const none = { ...goodMeta, sandbox: { kind: "none", proven_at: null } };
    const a = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(none) } }) }));
    if (!a.ok) throw new Error(a.why);
    expect(a.reading.workers.find((x) => x.task === "t_b2000002")).toMatchObject({ sandbox: "unknown", status: "finished" });
    const bad = { ...goodMeta, tests: { state: "passed", passed: null, failed: null, command_id: "x" } };
    const b = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(bad) } }) }));
    if (!b.ok) throw new Error(b.why);
    expect(b.reading.workers.find((x) => x.task === "t_b2000002")).toBeUndefined();
  });

  test("a report that is refused by the contract is no report: the task is reviewing and its tests are unknown, never invented", async () => {
    const bad = { ...goodMeta, tests: { state: "passed", passed: null, failed: null, command_id: "x" } };
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(bad) } }) }));
    if (!r.ok) throw new Error(r.why);
    const t = r.reading.tasks.find((x) => x.id === "t_b2000002")!;
    expect(t.word).toBe("reviewing");
    expect(t.tests.state).toBe("unknown");
    expect(t.pr).toBeNull();
  });

  test("a worker's question is a decision, keyed by its block, with its words scrubbed", async () => {
    const show = fx("show.blocked.synthetic.json");
    show.task.tenant = "scratch-repo";
    show.events.find((e: { kind: string }) => e.kind === "blocked").payload.reason = "Is /home/example-user/secret/app.ts in scope on branch fm/readme-files?";
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { status: "blocked", tenant: "scratch-repo" } }), show: { t_b2000002: show } }) }));
    if (!r.ok) throw new Error(r.why);
    const d = r.reading.decisions.find((x) => x.task === "t_b2000002")!;
    expect(d.kind).toBe("question");
    expect(d.key).toBe("b1-1796588258");
    expect(d.summary).not.toContain("/home/example-user");
    expect(d.summary).not.toContain("fm/readme-files");
    expect(r.reading.tasks.find((x) => x.id === "t_b2000002")!.word).toBe("needs-you");
  });

  // Slice 8 (D1): only a block that asks for a human DECISION is a question the captain can answer. A publish failure, a refusal and a limit the
  // runner hit are held with their one-line reason: no answer box.
  test("a block's kind decides what the Inbox offers: needs_input is a question; capability, transient, dependency and an unknown kind are held", async () => {
    const decisionFor = async (kind: string | undefined) => {
      const show = fx("show.blocked.synthetic.json");
      show.task.tenant = "scratch-repo";
      const ev = show.events.find((e: { kind: string }) => e.kind === "blocked");
      if (kind === undefined) delete ev.payload.kind;
      else ev.payload.kind = kind;
      ev.payload.reason = "publish failed at push: git could not push";
      const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { status: "blocked", tenant: "scratch-repo" } }), show: { t_b2000002: show } }) }));
      if (!r.ok) throw new Error(r.why);
      return { d: r.reading.decisions.find((x) => x.task === "t_b2000002")!, word: r.reading.tasks.find((x) => x.id === "t_b2000002")!.word };
    };
    expect((await decisionFor("needs_input")).d).toMatchObject({ kind: "question", key: "b1-1796588258" });
    for (const k of ["capability", "transient", "dependency", "surprise", undefined]) {
      const { d, word } = await decisionFor(k);
      expect(d, String(k)).toMatchObject({ kind: "failed-needs-you", key: "b1-1796588258", summary: "publish failed at push: git could not push" });
      expect(word, String(k)).toBe("needs-you");
    }
  });

  test("a card Hermes held in triage after a second question is held for the captain, with the question, and no answer box", async () => {
    const show = fx("show.blocked.synthetic.json");
    show.task.tenant = "scratch-repo";
    show.task.status = "triage";
    show.events = show.events.filter((e: { kind: string }) => e.kind !== "blocked");
    show.events.push({ kind: "block_loop_detected", payload: { reason: "Is /home/example-user/x.ts the right file on branch fm/x?", kind: "needs_input", recurrences: 2, limit: 2 }, created_at: 1796588400, run_id: 4 });
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { status: "triage", tenant: "scratch-repo" } }), show: { t_b2000002: show } }) }));
    if (!r.ok) throw new Error(r.why);
    const d = r.reading.decisions.find((x) => x.task === "t_b2000002")!;
    expect(d).toMatchObject({ kind: "failed-needs-you", key: "l4-1796588400" });
    expect(d.summary).toMatch(/second question/i);
    expect(d.summary).toMatch(/Is .* the right file/);
    expect(d.summary).not.toContain("/home/example-user");
    expect(d.summary).not.toContain("fm/x");
    expect(r.reading.tasks.find((x) => x.id === "t_b2000002")!.word).toBe("needs-you");
  });

  // Build spec §22 D7 (PRD rule 5 revised): the planner's advisory card is not a task. The reading leaves it off the board and the Inbox, and puts its answer on the
  // task it reviews, but only for the commit that was reviewed. Nothing here is a gate: the word is shown, and `merge.ts` never reads it (merge.test.ts reads the source).
  describe("the advisory review is read, labelled, and never a task (D7)", () => {
    const withAdvisory = async (adv: { status: string; summary: string | null; title?: string; assignee?: string } | null, head = "a".repeat(40)) => {
      const review = withMeta({ ...goodMeta, head_sha: head, tested_sha: head });
      const list = listWith({ t_b2000002: { tenant: "scratch-repo" } });
      const shows: Record<string, unknown> = { t_b2000002: review };
      if (adv !== null) {
        const card = { ...list.find((c: { id: string }) => c.id === "t_a1000001"), id: "t_ad000001", title: adv.title ?? "ADVISORY t_b2000002 aaaaaaa", assignee: adv.assignee ?? "cto", tenant: "scratch-repo", status: adv.status };
        list.push(card);
        const doc = fx("show.cto.synthetic.json");
        doc.task = { ...doc.task, ...card };
        doc.latest_summary = adv.summary;
        doc.children = [];
        shows["t_ad000001"] = doc;
      }
      const out = await buildReading(deps({ kanban: fakeKanban({ list, show: shows }) }));
      if (!out.ok) throw new Error(out.why);
      return out.reading;
    };
    const review = (r: Awaited<ReturnType<typeof withAdvisory>>) => r.tasks.find((t) => t.id === "t_b2000002")!;

    test("the advisory card is on no board and in no Inbox, and the reading still validates", async () => {
      const r = await withAdvisory({ status: "done", summary: "CONSISTENT\nThe report matches." });
      expect(r.tasks.map((t) => t.id)).not.toContain("t_ad000001");
      expect(r.decisions.map((d) => d.task)).not.toContain("t_ad000001");
      expect(r.workers.map((w) => w.task)).not.toContain("t_ad000001");
      expect(parseReading(JSON.stringify(r))).not.toHaveProperty("refused");
    });

    test("no advisory card: none and no note; one still waiting: pending and no note", async () => {
      expect(review(await withAdvisory(null))).toMatchObject({ advisory: "none", advisory_note: null });
      for (const status of ["todo", "ready", "running", "blocked"]) expect(review(await withAdvisory({ status, summary: null })), status).toMatchObject({ advisory: "pending", advisory_note: null });
    });

    test("an answered card says its word and its note", async () => {
      expect(review(await withAdvisory({ status: "done", summary: "CONSISTENT\nThe report matches the request." }))).toMatchObject({ advisory: "consistent", advisory_note: "The report matches the request." });
      expect(review(await withAdvisory({ status: "done", summary: "CONCERNS\nNo test names the new check." }))).toMatchObject({ advisory: "concerns", advisory_note: "No test names the new check." });
    });

    test("an answer that is not a word and a note is no answer: none, never a guess", async () => {
      for (const summary of ["LGTM", "", null, "consistent"]) expect(review(await withAdvisory({ status: "done", summary })), String(summary)).toMatchObject({ advisory: "none", advisory_note: null });
    });

    test("an advisory for another commit than the one now ready is stale: none, so the new commit is asked about", async () => {
      expect(review(await withAdvisory({ status: "done", summary: "CONSISTENT" }, "b".repeat(40)))).toMatchObject({ advisory: "none" });
    });

    test("a card with the advisory title that is not the planner's is an ordinary card, and one for a task that is not here changes nothing", async () => {
      const r = await withAdvisory({ status: "done", summary: "CONSISTENT", assignee: "pi-local" });
      expect(review(r).advisory).toBe("none");
      const other = await withAdvisory({ status: "done", summary: "CONSISTENT", title: "ADVISORY t_0a1b2c3d aaaaaaa" });
      expect(review(other).advisory).toBe("none");
    });
  });

  // Build spec §22 D5, PRD rule 7 (test 17): a card sent to the cloud says why, from a structured field: the AUTHOR of a comment, `escalate:<reason>`. The text of
  // a comment is never read, and a reason outside the contract's list, or none at all, is shown as unknown.
  describe("an escalated card says its reason (rule 7)", () => {
    const escalated = (comments: { author: string; body: string }[], over: { assignee?: string } = {}) => {
      const show = withMeta(goodMeta);
      show.task.assignee = over.assignee ?? "pi-cloud";
      show.comments = comments.map((c, i) => ({ ...c, created_at: 1_796_588_000 + i }));
      return buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo", assignee: over.assignee ?? "pi-cloud" } }), show: { t_b2000002: show } }) }));
    };
    const taskOf = async (r: ReturnType<typeof escalated>) => {
      const out = await r;
      if (!out.ok) throw new Error(out.why);
      return out.reading.tasks.find((t) => t.id === "t_b2000002")!;
    };

    test.each(["corrections-limit", "too-large", "captain"])("a comment authored escalate:%s gives that reason", async (reason) => {
      const t = await taskOf(escalated([{ author: `escalate:${reason}`, body: "Sent to the cloud." }]));
      expect(t.escalation).toMatchObject({ reason });
      expect(t.lane).toBe("pi-cloud");
    });

    test("the newest escalation comment wins", async () => {
      const t = await taskOf(escalated([{ author: "escalate:corrections-limit", body: "a" }, { author: "escalate:captain", body: "b" }]));
      expect(t.escalation).toMatchObject({ reason: "captain" });
    });

    test("no such comment, an author outside the list, or the reason only in a comment's words: unknown, and still counted as an escalation", async () => {
      for (const comments of [
        [], [{ author: "escalate:because", body: "x" }], [{ author: "escalate:", body: "x" }], [{ author: "Escalate:captain", body: "x" }], [{ author: "escalate:captain ", body: "x" }],
        [{ author: "captain", body: "escalate:captain" }], [{ author: "pi-runner", body: "escalate:corrections-limit: tests failed twice" }],
      ]) {
        const t = await taskOf(escalated(comments));
        expect(t.escalation, JSON.stringify(comments)).toMatchObject({ reason: "unknown" });
      }
    });

    test("a card that never ran locally, or is not on the cloud lane, is not an escalation, whatever its comments say", async () => {
      const local = await taskOf(escalated([{ author: "escalate:captain", body: "x" }], { assignee: "pi-local" }));
      expect(local.escalation).toBeNull();
    });
  });

  test("a title with a path or a branch is scrubbed before it is a title", async () => {
    const list = fx("list.synthetic.json");
    list[2].title = "Fix /home/example-user/app/src/pay.ts on branch fm/pay-fix";
    const r = await buildReading(deps({ kanban: fakeKanban({ list }) }));
    if (!r.ok) throw new Error(r.why);
    const t = r.reading.tasks.find((x) => x.id === "t_c3000003")!;
    expect(t.title).not.toContain("/home/example-user");
    expect(t.title).not.toContain("fm/pay-fix");
  });

  test("a planner's card that has split into children is not a task; its children are", async () => {
    const root = fx("show.cto.synthetic.json");
    root.children = ["t_c3000003"];
    root.task.status = "done";
    const list = fx("list.synthetic.json");
    list[0].status = "done";
    const r = await buildReading(deps({ kanban: fakeKanban({ list, show: { t_a1000001: root } }) }));
    if (!r.ok) throw new Error(r.why);
    expect(r.reading.tasks.map((t) => t.id)).not.toContain("t_a1000001");
  });

  test("the line: the ready local cards have places, and the estimate waits for three samples", async () => {
    const none = await buildReading(deps());
    if (!none.ok) throw new Error(none.why);
    const q = none.reading.tasks.find((t) => t.id === "t_c3000003")!;
    expect([q.word, q.queue_position, q.wait_estimate_s]).toEqual(["queued", 1, null]);
    const some = await buildReading(deps({ recentTaskSeconds: [600, 900, 1200] }));
    if (!some.ok) throw new Error(some.why);
    expect(some.reading.tasks.find((t) => t.id === "t_c3000003")!.wait_estimate_s).toBe(900);
  });

  test("a running card takes its word from the runner's status and the model's state", async () => {
    const show = fx("show.review.synthetic.json");
    show.task.status = "running";
    show.task.tenant = "scratch-repo";
    show.runs[1].ended_at = null;
    show.runs[1].status = "running";
    const list = listWith({ t_b2000002: { status: "running", tenant: "scratch-repo" } });
    const runner = (lane: string): RunnerStatus | null =>
      lane === "pi-local" ? { v: 1, lane: "pi-local", task: "t_b2000002", phase: "working", last_event_at: NOW - 30 * 60_000, heartbeat_at: NOW - 10_000, activity: "editing a file" } : null;
    const busy = await buildReading(deps({ kanban: fakeKanban({ list, show: { t_b2000002: show } }), runner, modelBusy: () => true }));
    const idle = await buildReading(deps({ kanban: fakeKanban({ list, show: { t_b2000002: show } }), runner, modelBusy: () => false }));
    if (!busy.ok || !idle.ok) throw new Error("not built");
    expect(busy.reading.tasks.find((t) => t.id === "t_b2000002")!.word).toBe("working");
    expect(idle.reading.tasks.find((t) => t.id === "t_b2000002")!.word).toBe("stuck");
    expect(busy.reading.workers[0]).toMatchObject({ task: "t_b2000002", status: "working", activity: "editing a file" });
  });

  test("when Kanban's answer is not what this build reads, the engine is degraded and no reading is made (the last one stays)", async () => {
    const list = fx("list.synthetic.json");
    list[0].status = "levitating";
    const r = await buildReading(deps({ kanban: fakeKanban({ list }) }));
    expect(r).toMatchObject({ ok: false });
    const down = await buildReading(deps({ kanban: fakeKanban({ fail: "list" }) }));
    expect(down).toMatchObject({ ok: false });
  });

  test("events: what happened, in the Factory's words, after the Mac's cursor", async () => {
    const kan = () => fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo" } }), show: { t_b2000002: withMeta(goodMeta) } });
    const all = await buildReading(deps({ kanban: kan() }));
    if (!all.ok) throw new Error(all.why);
    const words = all.reading.events.items.map((e) => e.word);
    expect(words).toContain("claimed");
    expect(words).toContain("held");
    expect(words).toContain("answered");
    expect(words).toContain("tests-passed");
    const from = await buildReading(deps({ kanban: kan(), cursor: { epoch: all.reading.events.epoch, offset: all.reading.events.offset - 1 } }));
    if (!from.ok) throw new Error(from.why);
    expect(from.reading.events.items).toHaveLength(1);
    expect(from.reading.events.offset).toBe(all.reading.events.offset);
  });

  test("a run with no sandbox is served as an unknown sandbox, so the reading still parses: the contract's worker names only a proven one", async () => {
    const meta = { ...goodMeta, sandbox: { kind: "none" as const, proven_at: null } };
    const show = withMeta(meta);
    show.task.status = "running";
    show.runs[1].ended_at = null;
    const r = await buildReading(deps({ kanban: fakeKanban({ list: listWith({ t_b2000002: { tenant: "scratch-repo", status: "running" } }), show: { t_b2000002: show } }) }));
    if (!r.ok) throw new Error(r.why);
    expect(parseReading(JSON.stringify(r.reading))).not.toHaveProperty("refused");
    const w = r.reading.workers.find((x) => x.task === "t_b2000002");
    expect(w?.sandbox).toBe("unknown");
  });
});
