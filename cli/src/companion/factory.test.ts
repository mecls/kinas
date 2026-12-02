import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryEvent, View } from "@kinas/factory";
import { CloudError, type Cloud } from "./cloud.ts";
import { EVENTS_FILE, appendEvents, chunkSince, freshFactory, freshWeeks, loadEvents, tendFactory, tendWeeks, viewOf, weeksPayloadOf, type FactoryDeps } from "./factory.ts";
import { FOCUS_FILE } from "./focus.ts";
import { EVENTS as SCENARIO, MON, SPANS, at } from "@kinas/factory/scenario";

// Slice 11.2 (build spec §11.3 B): after each reading the companion derives the factory's events (packages/factory), appends
// the new ones to `events.jsonl` (append-only, each task-event-time once) and sends them to the cloud store, which keeps
// each once. A cloud that fails is told again next time; nothing is ever rewritten or removed.

const T0 = 1_795_700_000_000;
const view = (asOf: number, board: [string, string, string][] = [], waiting: [string, string, string, number][] = []): View => ({
  asOf,
  board: board.map(([task, project, word]) => ({ task, project, word })),
  waiting: waiting.map(([key, task, project, since]) => ({ key, task, project, since })),
});

function world(opts: { ledger?: string | null; answers?: { task: string; project: string; at: number }[]; cloud?: Partial<Cloud> | null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kinas-factory-")));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const logs: string[] = [];
  const sent: FactoryEvent[][] = [];
  const ledgerText = { text: opts.ledger ?? null };
  const cursors: ({ epoch: string; offset: number } | null)[] = [];
  const cloud: Cloud | null =
    opts.cloud === null
      ? null
      : ({
          appendFactory: async (events: FactoryEvent[]) => void sent.push(events),
          ...opts.cloud,
        } as Cloud);
  const deps: FactoryDeps = {
    paths: { state },
    cloud,
    log: (l) => logs.push(l),
    ledger: (cursor) => {
      cursors.push(cursor);
      if (ledgerText.text === null) return null;
      const bytes = Buffer.byteLength(ledgerText.text);
      const from = cursor?.epoch === "e1" ? cursor.offset : 0;
      return { epoch: "e1", to: bytes, text: Buffer.from(ledgerText.text).subarray(from).toString("utf8") };
    },
    answers: () => opts.answers ?? [],
  };
  const file = join(state, EVENTS_FILE);
  const lines = () => {
    try {
      return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as FactoryEvent);
    } catch {
      return [];
    }
  };
  return { deps, state, file, logs, sent, lines, ledgerText, cursors };
}

test("viewOf takes the summary's board and waiting items and nothing else", () => {
  const v = viewOf({ asOf: 5, board: [{ task: "t", project: "p", word: "working", title: "x", kind: "ship", harness: null, elapsedS: 1, pr: null, checks: null }], waiting: [{ key: "t@k@1", task: "t", project: "p", title: "x", question: "q", recommendation: null, since: 1 }] });
  expect(v).toEqual({ asOf: 5, board: [{ task: "t", project: "p", word: "working" }], waiting: [{ key: "t@k@1", task: "t", project: "p", since: 1 }] });
});

test("a hold in the first reading is recorded once: the same reading again appends nothing, to the file or to the cloud", async () => {
  const w = world();
  const st = freshFactory();
  const v = view(T0, [["t1", "alpha", "needs decision"]], [["t1@k@900", "t1", "alpha", T0 - 5_000]]);
  await tendFactory(w.deps, v, st);
  await tendFactory(w.deps, v, st);
  expect(w.lines()).toEqual([{ task: "t1", project: "alpha", event: "held", at: T0 - 5_000 }]);
  expect(w.sent).toEqual([[{ task: "t1", project: "alpha", event: "held", at: T0 - 5_000 }]]);
  expect(w.logs).toEqual(["companion: factory 1 new events"]);
});

test("the log only grows: a later reading appends after what is there, and what is there is never rewritten", async () => {
  const w = world();
  const st = freshFactory();
  await tendFactory(w.deps, view(T0, [["t1", "alpha", "working"]]), st);
  await tendFactory(w.deps, view(T0 + 15_000, [["t1", "alpha", "blocked"]]), st);
  const first = readFileSync(w.file, "utf8");
  await tendFactory(w.deps, view(T0 + 30_000, [["t1", "alpha", "working"]], [["t1@k@1", "t1", "alpha", T0 + 20_000]]), st);
  expect(readFileSync(w.file, "utf8").startsWith(first)).toBe(true);
  expect(w.lines().map((e) => e.event)).toEqual(["red", "held"]);
});

test("the fleet ledger's lines become events with their time in milliseconds; a ledger already read is not read again", async () => {
  const ledger = [
    '{"v":1,"ts":1795600000,"event":"task.dispatched","task":"t1","kind":"ship","project":"alpha"}',
    '{"v":1,"ts":1795600500,"event":"task.merged","task":"t1","via":"pr"}',
    "",
  ].join("\n");
  const w = world({ ledger });
  const st = freshFactory();
  await tendFactory(w.deps, view(T0), st);
  expect(w.lines()).toEqual([
    { task: "t1", project: "alpha", event: "dispatched", at: 1795600000000 },
    { task: "t1", project: "alpha", event: "merged", at: 1795600500000 },
  ]);
  w.ledgerText.text = ledger + '{"v":1,"ts":1795601000,"event":"task.cleaned_up","task":"t1"}\n';
  await tendFactory(w.deps, view(T0 + 15_000), st);
  expect(w.lines().map((e) => e.event)).toEqual(["dispatched", "merged", "cleaned_up"]);
  // The second read began where the first ended, not at the start.
  expect(w.cursors).toEqual([null, { epoch: "e1", offset: Buffer.byteLength(ledger) }]);
});

test("no ledger on this machine: no ledger events and no complaint (the factory needs the ledger, PRD rule 20)", async () => {
  const w = world({ ledger: null });
  await tendFactory(w.deps, view(T0, [["t1", "alpha", "working"]]), freshFactory());
  expect(w.lines()).toEqual([]);
  expect(w.logs).toEqual([]);
});

test("a delivered answer is an `answered` event at its time", async () => {
  const w = world({ answers: [{ task: "t1", project: "alpha", at: T0 - 1_000 }] });
  await tendFactory(w.deps, view(T0), freshFactory());
  expect(w.lines()).toEqual([{ task: "t1", project: "alpha", event: "answered", at: T0 - 1_000 }]);
});

test("a restart loads the log, adds nothing it already has, and tells the cloud the whole record again (the cloud keeps each once)", async () => {
  const w = world();
  const v = view(T0, [["t1", "alpha", "needs decision"]], [["t1@k@900", "t1", "alpha", T0 - 5_000]]);
  await tendFactory(w.deps, v, freshFactory());
  const before = readFileSync(w.file, "utf8");
  w.sent.length = 0;
  await tendFactory(w.deps, v, freshFactory()); // a new process: fresh state, the same file
  expect(readFileSync(w.file, "utf8")).toBe(before);
  expect(w.sent).toEqual([[{ task: "t1", project: "alpha", event: "held", at: T0 - 5_000 }]]);
});

test("a cloud that fails keeps the events to send: they are in the file, and go on the next reading", async () => {
  let down = true;
  const w = world({ cloud: { appendFactory: async (events: FactoryEvent[]) => { if (down) throw new CloudError("unreachable"); w2.push(events); } } });
  const w2: FactoryEvent[][] = [];
  const st = freshFactory();
  await tendFactory(w.deps, view(T0, [["t1", "alpha", "needs decision"]], [["t1@k@900", "t1", "alpha", T0 - 5_000]]), st);
  expect(w.lines()).toHaveLength(1);
  expect(w.logs).toContain("companion: cloud failed (unreachable)");
  down = false;
  await tendFactory(w.deps, view(T0 + 15_000, [["t1", "alpha", "needs decision"]], [["t1@k@900", "t1", "alpha", T0 - 5_000]]), st);
  expect(w2).toEqual([[{ task: "t1", project: "alpha", event: "held", at: T0 - 5_000 }]]);
  await tendFactory(w.deps, view(T0 + 30_000, [["t1", "alpha", "needs decision"]], [["t1@k@900", "t1", "alpha", T0 - 5_000]]), st);
  expect(w2).toHaveLength(1); // sent once it got through
});

test("the log line for a failing cloud carries its status or the word error, never the failure's own text", async () => {
  const w = world({ cloud: { appendFactory: async () => { throw new Error("https://secret.convex.cloud refused SECRET"); } } });
  await tendFactory(w.deps, view(T0, [], [["t1@k@1", "t1", "alpha", T0 - 1]]), freshFactory());
  expect(w.logs).toContain("companion: cloud failed (error)");
  expect(w.logs.join("\n")).not.toContain("SECRET");
});

test("a long backlog goes to the cloud in batches of at most 200", async () => {
  const w = world();
  const waiting: [string, string, string, number][] = Array.from({ length: 450 }, (_, i) => [`t${i}@k@${i}`, `t${i}`, "alpha", T0 - 100_000 + i]);
  await tendFactory(w.deps, view(T0, [], waiting), freshFactory());
  expect(w.sent.map((b) => b.length)).toEqual([200, 200, 50]);
  expect(w.lines()).toHaveLength(450);
});

test("with no cloud (a Mac-only setup) the events are still kept in the file", async () => {
  const w = world({ cloud: null });
  await tendFactory(w.deps, view(T0, [], [["t1@k@1", "t1", "alpha", T0 - 1]]), freshFactory());
  expect(w.lines()).toHaveLength(1);
  expect(w.logs).toEqual(["companion: factory 1 new events"]); // and no complaint about a cloud that is not there
});

test("a project over the store's cap is clamped, so one long name cannot make the whole batch refused", async () => {
  const w = world();
  await tendFactory(w.deps, view(T0, [], [["t1@k@1", "t1", "p".repeat(300), T0 - 1]]), freshFactory());
  expect(w.lines()[0]!.project).toHaveLength(100);
});

test("loadEvents skips a line that is not an event, and an unreadable file is no events", () => {
  const w = world();
  writeFileSync(w.file, '{"task":"t","project":"p","event":"merged","at":1795600000000}\nnot json\n{"task":1}\n{"task":"t","project":"p","event":"bogus","at":1795600000000}\n{"task":"t","project":"p","event":"merged","at":1.5}\n');
  expect(loadEvents(w.state)).toEqual([{ task: "t", project: "p", event: "merged", at: 1795600000000 }]);
  expect(loadEvents(join(w.state, "missing"))).toEqual([]);
});

test("appendEvents writes only what is new, each line complete, and says which it wrote", () => {
  const w = world();
  const seen = new Set<string>();
  const a: FactoryEvent = { task: "t", project: "p", event: "merged", at: 1795600000000 };
  expect(appendEvents(w.state, seen, [a, a])).toEqual([a]);
  expect(appendEvents(w.state, seen, [a])).toEqual([]);
  expect(readFileSync(w.file, "utf8")).toBe(`${JSON.stringify(a)}\n`);
});

const ev = (n: number): FactoryEvent => ({ task: `t${n}`, project: "p", event: "merged", at: 1_795_600_000_000 + n });

test("chunkSince: the events after the Mac's count, how many lines that took, and where it began", () => {
  const w = world();
  writeFileSync(w.file, [1, 2, 3].map((n) => `${JSON.stringify(ev(n))}\n`).join(""));
  expect(chunkSince(w.state, 0)).toEqual({ from: 0, taken: 3, events: [ev(1), ev(2), ev(3)] });
  expect(chunkSince(w.state, 2)).toEqual({ from: 2, taken: 1, events: [ev(3)] });
  expect(chunkSince(w.state, 3)).toEqual({ from: 3, taken: 0, events: [] });
});

test("chunkSince: a count past the end of the file means another file, so it starts again at 0", () => {
  const w = world();
  writeFileSync(w.file, `${JSON.stringify(ev(1))}\n`);
  expect(chunkSince(w.state, 5)).toEqual({ from: 0, taken: 1, events: [ev(1)] });
  expect(chunkSince(w.state, -1)).toEqual({ from: 0, taken: 1, events: [ev(1)] }); // never a count below nothing
});

test("chunkSince: no file is nothing to take, and a line that is not an event is counted but not carried", () => {
  const w = world();
  expect(chunkSince(w.state, 0)).toEqual({ from: 0, taken: 0, events: [] });
  writeFileSync(w.file, `${JSON.stringify(ev(1))}\nnot json\n${JSON.stringify(ev(2))}\n`);
  expect(chunkSince(w.state, 0)).toEqual({ from: 0, taken: 3, events: [ev(1), ev(2)] });
  expect(chunkSince(w.state, 1)).toEqual({ from: 1, taken: 2, events: [ev(2)] });
});

test("chunkSince carries at most the cap in one bundle, and the Mac asks again from where it got to", () => {
  const w = world();
  writeFileSync(w.file, Array.from({ length: 5 }, (_, i) => `${JSON.stringify(ev(i))}\n`).join(""));
  expect(chunkSince(w.state, 0, 2)).toEqual({ from: 0, taken: 2, events: [ev(0), ev(1)] });
  expect(chunkSince(w.state, 2, 2)).toEqual({ from: 2, taken: 2, events: [ev(2), ev(3)] });
});

// ---- the weeks for the phone (slice 12.2) ----

const FIELDS = ["start", "end", "merged", "mergedPrev", "cycle", "waiting", "neededYou", "wentRed", "away", "tokensPerTask"];

test("weeksPayloadOf: eight weeks, oldest first, of figures only: no project, no task, no plan; the tokens only as the one median", () => {
  const p = weeksPayloadOf(SCENARIO, SPANS, at(2, 15), at(2, 15));
  expect(p.v).toBe(1);
  expect(p.asOf).toBe(at(2, 15));
  expect(p.weeks).toHaveLength(8);
  expect(p.weeks[7]!.start).toBe(MON);
  expect(p.weeks[6]!.start).toBe(MON - 7 * 86_400_000);
  for (const w of p.weeks) expect(Object.keys(w).sort()).toEqual([...FIELDS].sort());
  expect(JSON.stringify(p)).not.toContain("alpha");
  expect(JSON.stringify(p)).not.toContain("byProject");
  expect(p.weeks[7]).toMatchObject({ merged: 6, mergedPrev: 1 });
  expect(p.weeks[7]!.cycle.median).toEqual({ value: 8 * 3_600_000, n: 6 });
  // a1 150, a2 400, a3 1,000 tokens (a4 none): the median of the tasks that have a count, and how many they are.
  expect(p.weeks[7]!.tokensPerTask).toEqual({ value: 400, n: 3 });
  expect(p.weeks[6]!.tokensPerTask).toEqual({ value: null, n: 0 });
});

function weeksWorld(cloud: Partial<Cloud> | null = {}) {
  const w = world({ cloud: cloud === null ? null : {} });
  const sent: unknown[] = [];
  const deps: FactoryDeps = {
    ...w.deps,
    cloud: cloud === null ? null : ({ ...w.deps.cloud, replaceWeeks: async (p: unknown) => void sent.push(p), ...cloud } as Cloud),
  };
  for (const e of SCENARIO) writeFileSync(w.file, `${JSON.stringify(e)}\n`, { flag: "a" });
  writeFileSync(join(w.state, FOCUS_FILE), JSON.stringify(SPANS));
  return { ...w, deps, sent };
}

test("tendWeeks sends the weeks once, and not again while nothing about them changed", async () => {
  const w = weeksWorld();
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  await tendWeeks(w.deps, st, at(2, 15) + 5 * 60_000);
  expect(w.sent).toHaveLength(1);
  // It carries what the Mac's spans made of "away": two of the four tasks it could judge (the scenario's hand count).
  const last = (w.sent[0] as { weeks: { away: unknown }[] }).weeks[7]!;
  expect(last.away).toEqual({ value: 2 / 4, n: 4 });
});

test("the minute is a floor: exactly a minute later it may send, a second short of it may not", async () => {
  const w = weeksWorld();
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  const more = `${JSON.stringify({ task: "y1", project: "alpha", event: "dispatched", at: at(2, 14) })}\n${JSON.stringify({ task: "y1", project: "alpha", event: "merged", at: at(2, 15, 1) })}\n`;
  writeFileSync(w.file, more, { flag: "a" });
  await tendWeeks(w.deps, st, at(2, 15) + 59_000);
  expect(w.sent).toHaveLength(1);
  await tendWeeks(w.deps, st, at(2, 15) + 60_000);
  expect(w.sent).toHaveLength(2);
});

test("a failed send is not tried again inside the minute either", async () => {
  let calls = 0;
  const w = weeksWorld({ replaceWeeks: async () => { calls++; throw new CloudError("unreachable"); } });
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  await tendWeeks(w.deps, st, at(2, 15) + 30_000);
  expect(calls).toBe(1);
  await tendWeeks(w.deps, st, at(2, 15) + 60_000);
  expect(calls).toBe(2);
});

test("tendWeeks sends again when the weeks change, but not twice inside a minute", async () => {
  const w = weeksWorld();
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  // A task merged in the week changes its figures (merged 6 to 7); a task only dispatched would not.
  writeFileSync(w.file, `${JSON.stringify({ task: "z9", project: "alpha", event: "dispatched", at: at(2, 14) })}\n${JSON.stringify({ task: "z9", project: "alpha", event: "merged", at: at(2, 15, 1) })}\n`, { flag: "a" });
  await tendWeeks(w.deps, st, at(2, 15) + 30_000);
  expect(w.sent).toHaveLength(1);
  await tendWeeks(w.deps, st, at(2, 15) + 61_000);
  expect(w.sent).toHaveLength(2);
});

test("a task only dispatched changes no week's figures, so nothing is sent for it", async () => {
  const w = weeksWorld();
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  writeFileSync(w.file, `${JSON.stringify({ task: "z8", project: "alpha", event: "dispatched", at: at(2, 15, 1) })}\n`, { flag: "a" });
  await tendWeeks(w.deps, st, at(2, 15) + 61_000);
  expect(w.sent).toHaveLength(1);
});

test("tendWeeks keeps trying while the cloud fails, then stops once it got through", async () => {
  let down = true;
  const w = weeksWorld({ replaceWeeks: async () => { if (down) throw new CloudError("unreachable"); w.sent.push("ok"); } });
  const st = freshWeeks();
  await tendWeeks(w.deps, st, at(2, 15));
  expect(w.logs).toContain("companion: cloud failed (unreachable)");
  down = false;
  await tendWeeks(w.deps, st, at(2, 15) + 61_000);
  await tendWeeks(w.deps, st, at(2, 15) + 122_000);
  expect(w.sent).toEqual(["ok"]);
});

test("tendWeeks does nothing with no cloud, and with no events sends nothing", async () => {
  const none = weeksWorld(null);
  await tendWeeks(none.deps, freshWeeks(), at(2, 15));
  expect(none.sent).toEqual([]);
  const empty = world({ cloud: {} });
  const sent: unknown[] = [];
  await tendWeeks({ ...empty.deps, cloud: { replaceWeeks: async (p: unknown) => void sent.push(p) } as unknown as Cloud }, freshWeeks(), at(2, 15));
  expect(sent).toEqual([]);
});

// ---- tokens per task (decided 2026-12-02): counted once a merged task's place is cleaned, from the worktree's transcripts ----

const doneLedger = [
  '{"v":1,"ts":1795600000,"event":"task.dispatched","task":"t1","kind":"ship","project":"alpha"}',
  '{"v":1,"ts":1795600500,"event":"task.merged","task":"t1","via":"pr"}',
  '{"v":1,"ts":1795601000,"event":"task.cleaned_up","task":"t1"}',
  "",
].join("\n");

test("a merged and cleaned task's tokens are counted once, over its own hours, and sent like any event", async () => {
  const w = world({ ledger: doneLedger });
  const asked: [string, number, number][] = [];
  w.deps.tokensFor = (task, from, to) => {
    asked.push([task, from, to]);
    return 4321;
  };
  const st = freshFactory();
  await tendFactory(w.deps, view(T0), st);
  expect(asked).toEqual([["t1", 1795600000000, 1795601000000]]);
  expect(w.lines().at(-1)).toEqual({ task: "t1", project: "alpha", event: "tokens", at: 1795601000000, value: 4321 });
  expect(w.sent.flat().filter((e) => e.event === "tokens")).toHaveLength(1);
  expect(w.logs.some((l) => l.includes("4 new events"))).toBe(true);
  await tendFactory(w.deps, view(T0 + 15_000), st);
  expect(asked).toHaveLength(1);
  expect(w.lines().filter((e) => e.event === "tokens")).toHaveLength(1);
});

test("a task with no transcripts gets no figure and is not asked again while the companion runs", async () => {
  const w = world({ ledger: doneLedger });
  let asked = 0;
  w.deps.tokensFor = () => {
    asked++;
    return null;
  };
  const st = freshFactory();
  await tendFactory(w.deps, view(T0), st);
  await tendFactory(w.deps, view(T0 + 15_000), st);
  expect(asked).toBe(1);
  expect(w.lines().some((e) => e.event === "tokens")).toBe(false);
});

test("a task counted before a restart is not counted again", async () => {
  const w = world({ ledger: doneLedger });
  w.deps.tokensFor = () => 10;
  await tendFactory(w.deps, view(T0), freshFactory());
  let asked = 0;
  w.deps.tokensFor = () => {
    asked++;
    return 99;
  };
  w.ledgerText.text = doneLedger;
  await tendFactory(w.deps, view(T0 + 15_000), freshFactory());
  expect(asked).toBe(0);
  expect(w.lines().filter((e) => e.event === "tokens").map((e) => e.value)).toEqual([10]);
});

test("a count that throws costs only that task's figure", async () => {
  const w = world({ ledger: doneLedger });
  w.deps.tokensFor = () => {
    throw new Error("boom");
  };
  await tendFactory(w.deps, view(T0), freshFactory());
  expect(w.lines().map((e) => e.event)).toEqual(["dispatched", "merged", "cleaned_up"]);
});

test("a companion with no way to count tokens counts none", async () => {
  const w = world({ ledger: doneLedger });
  await tendFactory(w.deps, view(T0), freshFactory());
  expect(w.lines().some((e) => e.event === "tokens")).toBe(false);
});

test("a task that finished before this run and has no figure is counted once the companion starts", async () => {
  const w = world({ ledger: null });
  const events = [
    { task: "old1", project: "alpha", event: "dispatched", at: 1795600000000 },
    { task: "old1", project: "alpha", event: "merged", at: 1795600500000 },
    { task: "old1", project: "alpha", event: "cleaned_up", at: 1795601000000 },
  ];
  writeFileSync(w.file, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  w.deps.tokensFor = (task, from, to) => (task === "old1" && from === 1795600000000 && to === 1795601000000 ? 777 : null);
  await tendFactory(w.deps, view(T0), freshFactory());
  expect(w.lines().filter((e) => e.event === "tokens")).toEqual([{ task: "old1", project: "alpha", event: "tokens", at: 1795601000000, value: 777 }]);
});
