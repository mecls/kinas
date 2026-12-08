import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argvOf, kanbanRunner, latestBlock, latestLoop, normalizeCard, normalizeShow, normalizeRuns, spawnsHermes, type KanbanCall } from "./kanban.ts";

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban");
const json = (f: string) => JSON.parse(readFileSync(join(FIX, f), "utf8"));

describe("the argument list is closed (ADR 0035)", () => {
  const calls: KanbanCall[] = [
    { call: "list" }, { call: "show", id: "t_0a1b2c3d" }, { call: "runs", id: "t_0a1b2c3d" }, { call: "stats" }, { call: "diagnostics" }, { call: "version" },
  ];
  test("each call is exactly one fixed argv", () => {
    expect(calls.map(argvOf)).toEqual([
      ["kanban", "list", "--json"], ["kanban", "show", "t_0a1b2c3d", "--json"], ["kanban", "runs", "t_0a1b2c3d", "--json"],
      ["kanban", "stats", "--json"], ["kanban", "diagnostics", "--json"], ["--version"],
    ]);
  });
  test("an id that is not a card id never reaches an argument list", () => {
    for (const id of ["", "-x", "t_0A1B2C3D", "t_0a1b2c3d; ls", "$(id)", "../x", "t_0a1b2c3d\n", "--json"]) {
      expect(() => argvOf({ call: "show", id }), id).toThrow();
      expect(() => argvOf({ call: "runs", id }), id).toThrow();
    }
  });
  test("no argument of any call starts with a dash except the fixed flags, and none has a shell character", () => {
    for (const c of calls) for (const a of argvOf(c)) expect(/^(--json|--version|kanban|list|show|runs|stats|diagnostics|t_[0-9a-f]{8})$/.test(a), a).toBe(true);
  });
});

describe("the cards, as Hermes v0.23.6 prints them (recorded, made-up names)", () => {
  const cards = json("list.synthetic.json") as unknown[];
  test("every card normalizes, with times in milliseconds", () => {
    const out = cards.map((c) => normalizeCard(c));
    for (const c of out) expect(c, JSON.stringify(c)).not.toHaveProperty("refused");
    const first = out[0] as { id: string; status: string; assignee: string | null; tenant: string | null; created_at: number };
    expect(first.id).toBe("t_a1000001");
    expect(first.status).toBe("ready");
    expect(first.assignee).toBe("cto");
    expect(first.tenant).toBeNull();
    expect(first.created_at).toBe(1796588255 * 1000);
  });
  test("a card's workspace path never leaves the normalizer: it has no field for it", () => {
    for (const c of cards) {
      const n = normalizeCard(c);
      expect(JSON.stringify(n)).not.toContain("/work/example");
      expect(Object.keys(n)).not.toContain("workspace_path");
    }
  });
  test("a field Hermes added is ignored; a field we use that is missing or the wrong type is refused (the contract test a Hermes bump breaks)", () => {
    const c = { ...(cards[0] as object), brand_new_field: 1 };
    expect(normalizeCard(c)).not.toHaveProperty("refused");
    const noStatus = { ...(cards[0] as Record<string, unknown>) };
    delete noStatus.status;
    expect(normalizeCard(noStatus)).toHaveProperty("refused");
    expect(normalizeCard({ ...(cards[0] as object), status: "levitating" })).toHaveProperty("refused");
    expect(normalizeCard({ ...(cards[0] as object), id: "x" })).toHaveProperty("refused");
    expect(normalizeCard("nope")).toHaveProperty("refused");
  });
});

describe("a card in full", () => {
  test("show: comments, events and runs, no path", () => {
    const d = normalizeShow(json("show.review.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    expect(d.card.status).toBe("review");
    expect(d.runs.map((r) => r.id)).toEqual([1, 2]);
    expect(d.comments).toHaveLength(3);
    expect(d.events.map((e) => e.kind)).toContain("review_requested");
    expect(JSON.stringify(d)).not.toContain("/work/example");
    expect(JSON.stringify(d)).not.toContain("example-host");
  });
  test("the review run's metadata is carried as it came, for parseRunnerMetadata to judge", () => {
    const d = normalizeShow(json("show.review.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    expect(d.runs[1]!.metadata).toEqual({ v: 1, tests: { state: "passed", passed: 12, failed: 0 } });
  });
  test("runs: the list form normalizes to the same runs", () => {
    const r = normalizeRuns(json("runs.synthetic.json"));
    if ("refused" in r) throw new Error(r.refused);
    expect(r.map((x) => x.profile)).toEqual(["pi-local", "pi-local"]);
  });
});

describe("a worker's question is a block, and its key is the run and the time (Hermes gives events no id)", () => {
  test("the latest block of a blocked card", () => {
    const d = normalizeShow(json("show.blocked.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    const b = latestBlock(d);
    expect(b).toEqual({ key: "b1-1796588258", reason: "Should the check cover docs?", kind: "needs_input", run_id: 1, at: 1796588258 * 1000 });
  });
  test("a card that is not blocked has no open block, even if it once had one (a stale answer cannot land)", () => {
    const d = normalizeShow(json("show.review.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    expect(latestBlock(d)).toBeNull();
  });
  test("the block's kind is the one Hermes recorded; a kind this build does not know, or none, is unknown, never a question", () => {
    const kindOf = (payloadKind: unknown): string => {
      const raw = json("show.blocked.synthetic.json");
      const ev = raw.events.find((e: { kind: string }) => e.kind === "blocked");
      if (payloadKind === undefined) delete ev.payload.kind;
      else ev.payload.kind = payloadKind;
      const d = normalizeShow(raw);
      if ("refused" in d) throw new Error(d.refused);
      return latestBlock(d)!.kind;
    };
    for (const k of ["needs_input", "capability", "transient", "dependency"]) expect(kindOf(k), k).toBe(k);
    for (const k of [undefined, "other", "", 7, null, "NEEDS_INPUT", "needs_input "] as unknown[]) expect(kindOf(k), String(k)).toBe("unknown");
  });
  test("a card Hermes held in triage after a second block of one kind has its question in the loop event, keyed by that event, and is not a block", () => {
    const raw = json("show.blocked.synthetic.json");
    raw.task.status = "triage";
    raw.events.push({ kind: "block_loop_detected", payload: { reason: "Which Python version?", kind: "needs_input", recurrences: 2, limit: 2 }, created_at: 1796588400, run_id: 4 });
    const d = normalizeShow(raw);
    if ("refused" in d) throw new Error(d.refused);
    expect(latestBlock(d)).toBeNull();
    expect(latestLoop(d)).toEqual({ key: "l4-1796588400", reason: "Which Python version?", kind: "loop", run_id: 4, at: 1796588400 * 1000 });
    raw.task.status = "ready";
    const moved = normalizeShow(raw);
    if ("refused" in moved) throw new Error(moved.refused);
    expect(latestLoop(moved)).toBeNull();
  });
  test("with two loop events the newest one is the question, and its key is the newer run and second", () => {
    const raw = json("show.blocked.synthetic.json");
    raw.task.status = "triage";
    raw.events.push({ kind: "block_loop_detected", payload: { reason: "The older question?", kind: "needs_input" }, created_at: 1796588400, run_id: 4 });
    raw.events.push({ kind: "block_loop_detected", payload: { reason: "The newer question?", kind: "needs_input" }, created_at: 1796589400, run_id: 5 });
    const d = normalizeShow(raw);
    if ("refused" in d) throw new Error(d.refused);
    expect(latestLoop(d)).toMatchObject({ key: "l5-1796589400", reason: "The newer question?" });
  });
  test("the loop event's reason is read the way a block's is: text only, cut, and none when it is not text", () => {
    const loopOf = (reason: unknown) => {
      const raw = json("show.blocked.synthetic.json");
      raw.task.status = "triage";
      raw.events.push({ kind: "block_loop_detected", payload: { reason, kind: "transient" }, created_at: 1796588400, run_id: 4 });
      const d = normalizeShow(raw);
      if ("refused" in d) throw new Error(d.refused);
      return latestLoop(d)?.reason;
    };
    expect(loopOf("x".repeat(3000))).toBe("x".repeat(2000));
    expect(loopOf(7)).toBe("");
    expect(loopOf(undefined)).toBe("");
  });
  test("a newer block has a different key", () => {
    const d = normalizeShow(json("show.blocked.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    d.events.push({ kind: "blocked", at: 1796588300000, run_id: 3, reason: "Another question?", block_kind: "needs_input" });
    expect(latestBlock(d)!.key).toBe("b3-1796588300");
  });
});

describe("hermes is started in kanban.ts and nowhere else (ADR 0034)", () => {
  const here = import.meta.dir;
  const violations = (files: Record<string, string>) =>
    Object.entries(files).filter(([f, text]) => f !== "kanban.ts" && spawnsHermes(text)).map(([f]) => `${f}: starts hermes`);
  test("no other companion source starts it", () => {
    const files: Record<string, string> = {};
    for (const f of readdirSync(here)) if (f.endsWith(".ts") && !f.endsWith(".test.ts")) files[f] = readFileSync(join(here, f), "utf8");
    expect(violations(files)).toEqual([]);
  });
  test("the guard finds what is planted (negative control)", () => {
    expect(violations({ "answer.ts": 'run(["hermes", "kanban", "list"], opts);' })).toEqual(["answer.ts: starts hermes"]);
    expect(violations({ "x.ts": "Bun.spawn([paths.hermes, 'kanban'])" })).toEqual(["x.ts: starts hermes"]);
    expect(violations({ "x.ts": 'run([hermesBin, ...argv], o)' })).toEqual(["x.ts: starts hermes"]);
    expect(violations({ "x.ts": "// the hermes engine is described here" })).toEqual([]);
  });
});

describe("the companion's one write: complete (Slice 6, Approve)", () => {
  test("is one fixed argv, with the summary joined to its flag so text that starts with a dash is never an option", () => {
    expect(argvOf({ call: "complete", id: "t_0a1b2c3d", summary: "merged at abc" })).toEqual(["kanban", "complete", "t_0a1b2c3d", "--summary=merged at abc"]);
    expect(argvOf({ call: "complete", id: "t_0a1b2c3d", summary: "--approve --force" })).toEqual(["kanban", "complete", "t_0a1b2c3d", "--summary=--approve --force"]);
  });

  test("an id that is not a card id, and a summary that is empty, too long or holds a control character, never reach an argument list", () => {
    for (const id of ["", "-x", "t_0A1B2C3D", "t_0a1b2c3d; ls", "--json"]) expect(() => argvOf({ call: "complete", id, summary: "ok" }), id).toThrow();
    for (const summary of ["", "x".repeat(301), "a\nb", "a\0b", "a\u001bb"]) expect(() => argvOf({ call: "complete", id: "t_0a1b2c3d", summary }), JSON.stringify(summary.slice(0, 10))).toThrow();
    expect(() => argvOf({ call: "complete", id: "t_0a1b2c3d", summary: "x".repeat(300) })).not.toThrow();
  });
});

describe("the runner of Hermes's commands: a write is judged by its exit code", () => {
  function fakeHermes(exit: number, stdout: string) {
    const dir = mkdtempSync(join(tmpdir(), "kinas-kanban-"));
    const bin = join(dir, "hermes");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(dir, "argv")}\nprintf '%s' '${stdout}'\nexit ${exit}\n`, { mode: 0o755 });
    return { dir, kanban: kanbanRunner({ bin, hermesHome: dir, path: "/usr/bin:/bin" }, dir) };
  }

  test("complete that exits 0 is ok with the text it printed, and the argv is the one asked for", async () => {
    const f = fakeHermes(0, "Completed t_0a1b2c3d");
    expect(await f.kanban.run({ call: "complete", id: "t_0a1b2c3d", summary: "merged" })).toEqual({ ok: true, text: "Completed t_0a1b2c3d" });
    expect(readFileSync(join(f.dir, "argv"), "utf8").trim().split("\n")).toEqual(["kanban", "complete", "t_0a1b2c3d", "--summary=merged"]);
  });

  test("complete that exits non-zero is failed, whatever it printed", async () => {
    const f = fakeHermes(1, "Completed t_0a1b2c3d");
    expect(await f.kanban.run({ call: "complete", id: "t_0a1b2c3d", summary: "merged" })).toEqual({ ok: false, why: "failed" });
  });

  test("a read still has to be JSON, and a bad one is not-json", async () => {
    const f = fakeHermes(0, "not json");
    expect(await f.kanban.run({ call: "list" })).toEqual({ ok: false, why: "not-json" });
  });
});

describe("the companion's other two writes (Slice 7): create a task for the planner, and block a card that is off the allow-list", () => {
  const create = (over: Partial<Extract<KanbanCall, { call: "create" }>> = {}): KanbanCall => ({ call: "create", title: "Add a licence check", body: "Add a licence check to the build.", project: "scratch-repo", key: "kinas-mac-1796590000000-0-0a1b", ...over });

  test("create is one fixed argv: the planner's card for one project, the captain as its author, a key Hermes dedupes on, the words as one joined option, and the title last behind `--`", () => {
    expect(argvOf(create())).toEqual([
      "kanban", "create", "--assignee", "cto", "--tenant", "scratch-repo", "--idempotency-key", "kinas-mac-1796590000000-0-0a1b", "--created-by", "captain",
      "--body=Add a licence check to the build.", "--json", "--", "Add a licence check",
    ]);
  });

  test("a title or body that starts with a dash, holds a newline or a flag-like line, is a value and never an option", () => {
    const a = argvOf(create({ title: "--assignee root", body: "line one\n--tenant other\n\ttabbed" }));
    expect(a.slice(-2)).toEqual(["--", "--assignee root"]);
    expect(a).toContain("--body=line one\n--tenant other\n\ttabbed");
    expect(a.filter((x) => x === "--tenant").length).toBe(1);
  });

  test("a project, key, title or body that is not what it should be never reaches an argument list", () => {
    for (const project of ["", "-x", "a/b", "a b", "..", "x".repeat(101), "a\n"]) expect(() => argvOf(create({ project })), project).toThrow();
    for (const key of ["", "kinas-x y", "kinas-x;y", "-kinas", "k".repeat(129), "kinas-é"]) expect(() => argvOf(create({ key })), key).toThrow();
    for (const title of ["", "a\nb", "a\0b", "x".repeat(201)]) expect(() => argvOf(create({ title })), JSON.stringify(title.slice(0, 10))).toThrow();
    for (const body of ["", "a\0b", "a\u001bb", "x".repeat(8193), "é".repeat(4097)]) expect(() => argvOf(create({ body })), JSON.stringify(body.slice(0, 10))).toThrow();
    expect(() => argvOf(create({ body: "x".repeat(8192) }))).not.toThrow();
    expect(() => argvOf(create({ body: "é".repeat(4096) }))).not.toThrow();
  });

  test("block is one fixed argv with a kind from the closed list and the reason after `--`", () => {
    expect(argvOf({ call: "block", id: "t_0a1b2c3d", kind: "capability", reason: "The project isn't on the cloud allow-list." })).toEqual(["kanban", "block", "t_0a1b2c3d", "--kind", "capability", "--", "The project isn't on the cloud allow-list."]);
    expect(() => argvOf({ call: "block", id: "t_0a1b2c3d", kind: "other" as never, reason: "x" })).toThrow();
    expect(() => argvOf({ call: "block", id: "-x", kind: "capability", reason: "x" })).toThrow();
    for (const reason of ["", "a\nb", "x".repeat(301)]) expect(() => argvOf({ call: "block", id: "t_0a1b2c3d", kind: "capability", reason })).toThrow();
  });

  function fakeHermes(exit: number, stdout: string) {
    const dir = mkdtempSync(join(tmpdir(), "kinas-kanban-"));
    const bin = join(dir, "hermes");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(dir, "argv")}\nprintf '%s' '${stdout}'\nexit ${exit}\n`, { mode: 0o755 });
    return { dir, kanban: kanbanRunner({ bin, hermesHome: dir, path: "/usr/bin:/bin" }, dir) };
  }

  test("create's answer is the card as JSON; one that is not JSON, or a failing exit, is a failure", async () => {
    const ok = fakeHermes(0, '{"id":"t_0a1b2c3d","status":"ready"}');
    expect(await ok.kanban.run(create())).toEqual({ ok: true, json: { id: "t_0a1b2c3d", status: "ready" } });
    expect((readFileSync(join(ok.dir, "argv"), "utf8").trim().split("\n"))[0]).toBe("kanban");
    expect(await fakeHermes(0, "not json").kanban.run(create())).toEqual({ ok: false, why: "not-json" });
    expect(await fakeHermes(1, '{"id":"t_0a1b2c3d"}').kanban.run(create())).toEqual({ ok: false, why: "failed" });
  });

  test("block, like complete, is judged by its exit code and prints text", async () => {
    expect(await fakeHermes(0, "Blocked t_0a1b2c3d").kanban.run({ call: "block", id: "t_0a1b2c3d", kind: "capability", reason: "why" })).toEqual({ ok: true, text: "Blocked t_0a1b2c3d" });
    expect(await fakeHermes(1, "Blocked").kanban.run({ call: "block", id: "t_0a1b2c3d", kind: "capability", reason: "why" })).toEqual({ ok: false, why: "failed" });
  });
});

describe("the companion's last two writes (Slice 8): the captain's answer, then the unblock", () => {
  test("comment is one fixed argv: the captain as author, the words after `--` so a line that starts with a dash is a value", () => {
    expect(argvOf({ call: "comment", id: "t_0a1b2c3d", words: "Use Python 3.12." })).toEqual(["kanban", "comment", "t_0a1b2c3d", "--author", "captain", "--", "Use Python 3.12."]);
    expect(argvOf({ call: "comment", id: "t_0a1b2c3d", words: "--author root\n--help\n\tx" })).toEqual(["kanban", "comment", "t_0a1b2c3d", "--author", "captain", "--", "--author root\n--help\n\tx"]);
  });
  test("comment refuses a bad card id and words that are empty, too long, hold a NUL or another control character", () => {
    for (const id of ["", "-x", "t_0A1B2C3D", "t_0a1b2c3d; ls"]) expect(() => argvOf({ call: "comment", id, words: "ok" }), id).toThrow();
    for (const words of ["", "a\0b", "a\u001bb", "x".repeat(8193), "é".repeat(4097)]) expect(() => argvOf({ call: "comment", id: "t_0a1b2c3d", words }), JSON.stringify(words.slice(0, 8))).toThrow();
    expect(() => argvOf({ call: "comment", id: "t_0a1b2c3d", words: "x".repeat(8192) })).not.toThrow();
  });
  test("reopen-review (Slice 9: the captain's Deny sends a card back) is one fixed argv with a card id, and only that, and prints text, not JSON", async () => {
    expect(argvOf({ call: "reopen_review", id: "t_0a1b2c3d" })).toEqual(["kanban", "reopen-review", "t_0a1b2c3d"]);
    for (const id of ["", "-x", "t_0A1B2C3D", "--ids", "t_0a1b2c3d --x"]) expect(() => argvOf({ call: "reopen_review", id }), id).toThrow();
  });

  test("the escalation's two writes are fixed argvs: the reason is the comment's AUTHOR, from a list of one, and the lane is only pi-cloud", () => {
    expect(argvOf({ call: "escalate_note", id: "t_0a1b2c3d", reason: "captain" })).toEqual(["kanban", "comment", "t_0a1b2c3d", "--author", "escalate:captain", "--", "Sent to the cloud model by the captain."]);
    expect(argvOf({ call: "assign", id: "t_0a1b2c3d", profile: "pi-cloud" })).toEqual(["kanban", "assign", "t_0a1b2c3d", "pi-cloud"]);
    for (const id of ["", "-x", "t_0A1B2C3D", "--ids"]) {
      expect(() => argvOf({ call: "escalate_note", id, reason: "captain" }), id).toThrow();
      expect(() => argvOf({ call: "assign", id, profile: "pi-cloud" }), id).toThrow();
    }
    expect(() => argvOf({ call: "escalate_note", id: "t_0a1b2c3d", reason: "corrections-limit" } as never)).toThrow();
    expect(() => argvOf({ call: "assign", id: "t_0a1b2c3d", profile: "pi-local" } as never)).toThrow();
    expect(() => argvOf({ call: "assign", id: "t_0a1b2c3d", profile: "none" } as never)).toThrow();
  });

  test("unblock is one fixed argv with a card id, and only that", () => {
    expect(argvOf({ call: "unblock", id: "t_0a1b2c3d" })).toEqual(["kanban", "unblock", "t_0a1b2c3d"]);
    for (const id of ["", "-x", "t_0A1B2C3D", "--ids"]) expect(() => argvOf({ call: "unblock", id }), id).toThrow();
  });
  test("both are judged by their exit code and print text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-kanban-"));
    const make = (exit: number) => {
      const bin = join(dir, `hermes${exit}`);
      writeFileSync(bin, `#!/bin/sh\nprintf 'Done'\nexit ${exit}\n`, { mode: 0o755 });
      return kanbanRunner({ bin, hermesHome: dir, path: "/usr/bin:/bin" }, dir);
    };
    expect(await make(0).run({ call: "comment", id: "t_0a1b2c3d", words: "x" })).toEqual({ ok: true, text: "Done" });
    expect(await make(0).run({ call: "unblock", id: "t_0a1b2c3d" })).toEqual({ ok: true, text: "Done" });
    expect(await make(1).run({ call: "comment", id: "t_0a1b2c3d", words: "x" })).toEqual({ ok: false, why: "failed" });
    expect(await make(1).run({ call: "unblock", id: "t_0a1b2c3d" })).toEqual({ ok: false, why: "failed" });
  });
});
