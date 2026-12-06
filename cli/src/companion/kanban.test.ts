import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { argvOf, latestBlock, normalizeCard, normalizeShow, normalizeRuns, spawnsHermes, type KanbanCall } from "./kanban.ts";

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
    expect(b).toEqual({ key: "b1-1796588258", reason: "Should the check cover docs?", run_id: 1, at: 1796588258 * 1000 });
  });
  test("a card that is not blocked has no open block, even if it once had one (a stale answer cannot land)", () => {
    const d = normalizeShow(json("show.review.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    expect(latestBlock(d)).toBeNull();
  });
  test("a newer block has a different key", () => {
    const d = normalizeShow(json("show.blocked.synthetic.json"));
    if ("refused" in d) throw new Error(d.refused);
    d.events.push({ kind: "blocked", at: 1796588300000, run_id: 3, reason: "Another question?" });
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
