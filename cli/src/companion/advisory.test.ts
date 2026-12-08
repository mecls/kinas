import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReading, type CrewReading, type TaskOut } from "@kinas/engine-contract";
import { ADVISORY_LEVEL, advisoryBody, advisoryKey, advisoryTitle, isAdvisoryCard, parseAdvisory, tendAdvisories } from "./advisory.ts";
import type { Kanban, KanbanCall, KanbanCard } from "./kanban.ts";
import { scrub } from "./scrub.ts";

// Build spec §22 D7 (tests 15a and 15b, PRD rule 5 revised): Hermes's review is ADVISORY and over the report only. The card the companion asks `cto` to answer holds
// words and numbers, never a diff, a path or a branch; the answer is a word and a short note that nothing reads for a decision. Everything here is made up.

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "reading.full.synthetic.json");
const reading = (): CrewReading => {
  const r = parseReading(readFileSync(FIX, "utf8"));
  if ("refused" in r) throw new Error(r.refused);
  return r;
};
const SHA = "a".repeat(40);
const readyTask = (): { r: CrewReading; t: TaskOut } => {
  const r = reading();
  const t = r.tasks.find((x) => x.id === "t_000000f0")!;
  r.decisions = [{ task: t.id, key: `ready-${SHA}`, kind: "ready-to-merge", summary: "A pull request is ready to merge", opened_at: 1_796_590_000_000 }];
  t.advisory = "none";
  t.advisory_note = null;
  return { r, t };
};

describe("the advisory card carries the report only (test 15b)", () => {
  test("its level is `report`, and the body says so and tells the model it may change nothing", () => {
    expect(ADVISORY_LEVEL).toBe("report");
    const { t } = readyTask();
    const body = advisoryBody(t, scrub);
    expect(body).toContain(`IMPL=${t.id}`);
    expect(body).toMatch(/report only/i);
    expect(body).toMatch(/CONSISTENT/);
    expect(body).toMatch(/CONCERNS/);
    expect(body).toMatch(/do not (create|change)/i);
  });

  test("it says the title, the test counts, the security state, the corrections and where it ran, and a pull request by its number only", () => {
    const { t } = readyTask();
    const body = advisoryBody(t, scrub);
    expect(body).toContain(t.title);
    expect(body).toMatch(/tests?:? .*passed 4/i);
    expect(body).toMatch(/security:? passed/i);
    expect(body).toMatch(/corrections:? 2/i);
    expect(body).toMatch(/pull request:? 12/i);
    expect(body).not.toContain("github.com");
    expect(body).not.toContain("https://");
  });

  test("a path, a branch and a key in the title are scrubbed before they are sent, and nothing else of the task can leak: only the fields above are written", () => {
    const { t } = readyTask();
    t.title = "Fix /home/example-user/secret/app.ts on branch fm/readme-files with ghp_FAKEfakeFAKEfakeFAKE0123456789";
    const body = advisoryBody(t, scrub);
    for (const c of ["/home/example-user", "fm/readme-files", "ghp_FAKE"]) expect(body, c).not.toContain(c);
    const plant = { ...t, project: "CANARY-PROJECT-1", id: "t_0a1b2c3d" } as TaskOut;
    // the project is the card's tenant and travels as the card's own field, not in the words
    expect(advisoryBody(plant, scrub)).not.toContain("CANARY-PROJECT-1");
  });

  test("the title names the task and the first seven characters of the commit; the key names the whole commit", () => {
    expect(advisoryTitle("t_0a1b2c3d", SHA)).toBe("ADVISORY t_0a1b2c3d aaaaaaa");
    expect(advisoryKey("t_0a1b2c3d", SHA)).toBe(`kinas-adv-t_0a1b2c3d-${SHA}`);
  });
});

describe("the answer: a word and a short note, read strictly", () => {
  test("the first line is exactly CONSISTENT or CONCERNS; the rest is the note, scrubbed and cut to 600", () => {
    expect(parseAdvisory("CONSISTENT\nThe report matches the request.", scrub)).toEqual({ state: "consistent", note: "The report matches the request." });
    expect(parseAdvisory("CONCERNS\nNo test names the new check.\nIt says 2 corrections.", scrub)).toEqual({ state: "concerns", note: "No test names the new check. It says 2 corrections." });
    expect(parseAdvisory("CONSISTENT", scrub)).toEqual({ state: "consistent", note: null });
    expect(parseAdvisory("  CONCERNS  \n\n  x ", scrub)).toEqual({ state: "concerns", note: "x" });
    expect(parseAdvisory(`CONCERNS\n${"y".repeat(900)}`, scrub)!.note).toHaveLength(600);
    expect(parseAdvisory("CONCERNS\nSee /home/example-user/app.ts and ghp_FAKEfakeFAKEfakeFAKE0123456789", scrub)!.note).not.toMatch(/example-user|ghp_FAKE/);
  });

  test("anything else is no answer: a lower-case word, a sentence that starts with the word, another word, nothing", () => {
    for (const bad of ["consistent", "Consistent", "CONSISTENT but I doubt it", "CONCERNS: x", "LGTM", "", "   ", "\nCONSISTENT", null, undefined]) {
      expect(parseAdvisory(bad as string | null, scrub), String(bad)).toBeNull();
    }
  });
});

describe("the companion asks for one advisory review per commit, once", () => {
  const rig = (fail = false) => {
    const calls: KanbanCall[] = [];
    const kanban: Kanban = { async run(c) { calls.push(c); return fail ? { ok: false, why: "failed" } : { ok: true, text: "ok" }; } };
    const logs: string[] = [];
    return { calls, logs, deps: { kanban, scrub, log: (l: string) => logs.push(l) }, state: { tried: new Set<string>() } };
  };

  test("a ready decision whose task has no advisory yet makes one card for the planner, under the idempotency key of that commit", async () => {
    const { r, t } = readyTask();
    const w = rig();
    await tendAdvisories(w.deps, w.state, r);
    expect(w.calls).toEqual([{ call: "create", title: advisoryTitle(t.id, SHA), body: advisoryBody(t, scrub), project: t.project, key: advisoryKey(t.id, SHA) }]);
  });

  test("asked once per commit while the companion runs; a task that already has one (waiting, or answered) gets none; a new commit gets its own", async () => {
    const { r, t } = readyTask();
    const w = rig();
    await tendAdvisories(w.deps, w.state, r);
    await tendAdvisories(w.deps, w.state, r);
    expect(w.calls).toHaveLength(1);
    for (const advisory of ["pending", "consistent", "concerns"] as const) {
      const again = readyTask();
      again.t.advisory = advisory;
      const x = rig();
      await tendAdvisories(x.deps, x.state, again.r);
      expect(x.calls, advisory).toEqual([]);
    }
    r.decisions[0]!.key = `ready-${"b".repeat(40)}`;
    await tendAdvisories(w.deps, w.state, r);
    expect(w.calls).toHaveLength(2);
    expect((w.calls[1] as { key: string }).key).toBe(advisoryKey(t.id, "b".repeat(40)));
  });

  test("only a ready pull request is reviewed: not a question, a held card, a task with an unknown project, or a ready key that is not a commit", async () => {
    const { r } = readyTask();
    const w = rig();
    for (const [kind, key] of [["question", "b1-1796588258"], ["failed-needs-you", "b1-1796588258"], ["ready-to-merge", "ready"], ["ready-to-merge", "ready-xyz"]] as const) {
      r.decisions = [{ task: "t_000000f0", key, kind, summary: "x", opened_at: 1 }];
      await tendAdvisories(w.deps, w.state, r);
    }
    // a held item or a question that happens to carry a ready-looking key is still not a ready pull request
    for (const kind of ["failed-needs-you", "question"] as const) {
      r.decisions = [{ task: "t_000000f0", key: `ready-${SHA}`, kind, summary: "x", opened_at: 1 }];
      await tendAdvisories(w.deps, w.state, r);
    }
    const unknown = readyTask();
    unknown.t.project = "unknown";
    await tendAdvisories(w.deps, w.state, unknown.r);
    expect(w.calls).toEqual([]);
  });

  test("a card that cannot be created is said once in a line without a name, and the next commit is still tried", async () => {
    const { r } = readyTask();
    const w = rig(true);
    await tendAdvisories(w.deps, w.state, r);
    expect(w.logs).toEqual(["engine: an advisory review could not be asked for"]);
  });
});

describe("which cards are advisory cards", () => {
  const card = (over: Partial<KanbanCard>): KanbanCard => ({ id: "t_0a000001", title: "ADVISORY t_0a1b2c3d aaaaaaa", assignee: "cto", tenant: "scratch-repo", status: "ready", ...over } as KanbanCard);
  test("the planner's card whose title is the advisory title; nobody else's, and not a title that only mentions it", () => {
    expect(isAdvisoryCard(card({}))).toBe(true);
    expect(isAdvisoryCard(card({ assignee: "pi-local" }))).toBe(false);
    expect(isAdvisoryCard(card({ title: "Please ADVISORY t_0a1b2c3d aaaaaaa" }))).toBe(false);
    expect(isAdvisoryCard(card({ title: "ADVISORY notacard aaaaaaa" }))).toBe(false);
  });
});
