import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReading } from "@kinas/engine-contract";
import { fakeMachine, NO_FIRSTMATE } from "./fake-machine.ts";
import { rpc } from "./rpc.ts";
import { ID, SHA, completes, goodAnswers, merged, rig, show, meta } from "./merge.test-support.ts";
import { validate } from "./validate.ts";

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "reading.full.synthetic.json");

/** A companion's deps over its own test root: the Hermes launcher present or not, a reading on disk or not. */
function world(opts: { hermes?: boolean; firstmate?: boolean; reading?: boolean } = {}) {
  const m = fakeMachine();
  const paths = m.deps.paths;
  mkdirSync(paths.state, { recursive: true });
  if (opts.hermes) {
    mkdirSync(join(paths.hermes, ".."), { recursive: true });
    writeFileSync(paths.hermes, "#!/bin/sh\n");
    chmodSync(paths.hermes, 0o755);
  }
  if (opts.firstmate) {
    mkdirSync(join(paths.home, "bin"), { recursive: true });
    writeFileSync(join(paths.home, "bin", "fm-fleet-snapshot.sh"), "#!/bin/sh\n");
  }
  if (opts.reading) writeFileSync(paths.engineReading, readFileSync(FIX, "utf8"));
  return {
    paths, version: "0.1.0", herdrVersion: async (): Promise<string | null> => "0.9.5", readNow: async () => {}, now: () => 1_796_590_700_000,
    herdr: async () => ({ ok: false, stdout: "" }), setup: m.deps, fm: NO_FIRSTMATE, log: (_: string) => {},
  };
}
const ask = (w: ReturnType<typeof world>, req: unknown) => rpc(JSON.stringify(req), w as never);

describe("the reading verb", () => {
  test("a Hermes companion answers with its engine's name and the reading, as the Mac's parser reads it", async () => {
    const r = await ask(world({ hermes: true, reading: true }), { verb: "reading", cursor: null });
    expect(r.exit).toBe(0);
    const reply = r.reply as { v: number; engine: string; reading: unknown };
    expect(reply.v).toBe(1);
    expect(reply.engine).toBe("hermes");
    expect(parseReading(JSON.stringify(reply.reading))).not.toHaveProperty("refused");
  });

  test("the Mac's cursor trims the events and moves the offset to the end", async () => {
    const full = (await ask(world({ hermes: true, reading: true }), { verb: "reading", cursor: null })).reply as { reading: { events: { epoch: string; offset: number; items: unknown[] } } };
    const { epoch, offset, items } = full.reading.events;
    expect(items.length).toBe(offset);
    const next = (await ask(world({ hermes: true, reading: true }), { verb: "reading", cursor: { epoch, offset: offset - 1, events: 0 } })).reply as typeof full;
    expect(next.reading.events.items).toHaveLength(1);
    expect(next.reading.events.offset).toBe(offset);
    const other = (await ask(world({ hermes: true, reading: true }), { verb: "reading", cursor: { epoch: "another", offset: 99, events: 0 } })).reply as typeof full;
    expect(other.reading.events.items).toHaveLength(offset);
  });

  test("no reading yet is an answer, not an error: the engine says so", async () => {
    const r = await ask(world({ hermes: true }), { verb: "reading", cursor: null });
    expect(r.reply).toEqual({ v: 1, engine: "hermes", reading: null });
    expect(r.exit).toBe(0);
  });

  test("a companion that is not the Hermes engine refuses, and says which it is", async () => {
    for (const [opts, which] of [[{ firstmate: true }, "firstmate"], [{}, "none"], [{ hermes: true, firstmate: true }, "ambiguous"]] as const) {
      const r = await ask(world(opts), { verb: "reading", cursor: null });
      expect(r.exit, which).toBe(2);
      expect(r.reply, which).toMatchObject({ v: 1, error: "refused" });
      expect(JSON.stringify(r.reply), which).toContain(which);
    }
  });

  test("a reading on disk that is not a reading is never served", async () => {
    const w = world({ hermes: true });
    writeFileSync(w.paths.engineReading, JSON.stringify({ v: 1, kind: "kinas-crew", tasks: "nope" }));
    const r = await ask(w, { verb: "reading", cursor: null });
    expect(r.exit).toBe(1);
    expect(r.reply).toMatchObject({ v: 1, error: "bad-reading" });
  });
});

describe("hello says which engine this is", () => {
  test.each([[{ hermes: true }, "hermes"], [{ firstmate: true }, "firstmate"], [{}, "none"], [{ hermes: true, firstmate: true }, "ambiguous"]] as const)("%j is %s", async (opts, want) => {
    const r = await ask(world(opts), { verb: "hello" });
    expect((r.reply as { engine: string }).engine).toBe(want);
  });
});

describe("the request", () => {
  test("reading takes a cursor or none, and nothing else", () => {
    expect(validate({ verb: "reading", cursor: null })).toEqual({ verb: "reading", cursor: null });
    expect(validate({ verb: "reading" })).toEqual({ verb: "reading", cursor: null });
    expect(validate({ verb: "reading", cursor: { epoch: "e1", offset: 3, events: 0 } })).toEqual({ verb: "reading", cursor: { epoch: "e1", offset: 3, events: 0 } });
    expect(validate({ verb: "reading", cursor: null, extra: 1 })).toHaveProperty("refused");
    expect(validate({ verb: "reading", cursor: { epoch: "e1", offset: -1, events: 0 } })).toHaveProperty("refused");
  });
  test("a verb of a later slice is refused, not guessed at", () => {
    for (const verb of ["submit-task", "models", "set-default-model", "set-allowlist", "set-engine", "token"]) expect(validate({ verb }), verb).toEqual({ refused: "unknown verb" });
  });
});

describe("the worker-log verb", () => {
  const TASK = "t_0a1b2c3d";
  const feed = (w: ReturnType<typeof world>, lines: string[]) => {
    mkdirSync(w.paths.runnerDir, { recursive: true });
    writeFileSync(join(w.paths.runnerDir, `${TASK}.events.jsonl`), lines.join("\n") + "\n");
  };
  const line = (n: number, text = `step ${n}`, kind = "tool") => JSON.stringify({ at: 1_796_590_000_000 + n, kind, text });
  type Reply = { v: number; engine: string; task: string; lines: { at: number; kind: string; text: string }[]; next: number; skipped: number };

  test("a Hermes companion answers with the feed's lines and where to continue", async () => {
    const w = world({ hermes: true });
    feed(w, [line(1), line(2), line(3)]);
    const r = await ask(w, { verb: "worker-log", task: TASK, after: null });
    expect(r.exit).toBe(0);
    const reply = r.reply as Reply;
    expect(reply).toMatchObject({ v: 1, engine: "hermes", task: TASK, next: 3, skipped: 0 });
    expect(reply.lines.map((l) => l.text)).toEqual(["step 1", "step 2", "step 3"]);
  });

  test("after is the count the Mac has already seen: only the newer lines come back", async () => {
    const w = world({ hermes: true });
    feed(w, [line(1), line(2), line(3), line(4)]);
    const reply = (await ask(w, { verb: "worker-log", task: TASK, after: 2 })).reply as Reply;
    expect(reply.lines.map((l) => l.text)).toEqual(["step 3", "step 4"]);
    expect(reply.next).toBe(4);
    const none = (await ask(w, { verb: "worker-log", task: TASK, after: 4 })).reply as Reply;
    expect(none.lines).toEqual([]);
    expect(none.next).toBe(4);
  });

  test("a first read of a long feed returns only the last 200 lines, and next is the true total", async () => {
    const w = world({ hermes: true });
    feed(w, Array.from({ length: 250 }, (_, i) => line(i)));
    const reply = (await ask(w, { verb: "worker-log", task: TASK, after: null })).reply as Reply;
    expect(reply.lines).toHaveLength(200);
    expect(reply.lines[0]!.text).toBe("step 50");
    expect(reply.next).toBe(250);
  });

  test("a Mac that is 250 lines behind gets the newest 200: an answer stays small, and the panel shows a tail", async () => {
    const w = world({ hermes: true });
    feed(w, Array.from({ length: 250 }, (_, i) => line(i)));
    const reply = (await ask(w, { verb: "worker-log", task: TASK, after: 0 })).reply as Reply;
    expect(reply.lines).toHaveLength(200);
    expect(reply.lines.at(-1)!.text).toBe("step 249");
    expect(reply.next).toBe(250);
  });

  test("a damaged line is skipped and counted, never an error; the text passes the scrub", async () => {
    const w = world({ hermes: true });
    feed(w, [line(1), "{not json", JSON.stringify({ at: 1, kind: "shout", text: "x" }), line(2, "uses key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789")]);
    const reply = (await ask(w, { verb: "worker-log", task: TASK, after: null })).reply as Reply;
    expect(reply.lines).toHaveLength(2);
    expect(reply.skipped).toBe(2);
    expect(reply.lines[1]!.text).not.toContain("sk-ant-api03");
  });

  test("no feed yet is an empty answer", async () => {
    const reply = (await ask(world({ hermes: true }), { verb: "worker-log", task: TASK, after: null })).reply as Reply;
    expect(reply).toMatchObject({ lines: [], next: 0 });
  });

  test("a task that is not a card id is refused before any file is touched (no path can be named)", async () => {
    for (const task of ["../state", "t_../../etc", "t_0A1B2C3D", "", "t_0a1b2c3"]) expect(validate({ verb: "worker-log", task, after: null }), task).toHaveProperty("refused");
    expect(validate({ verb: "worker-log", task: TASK, after: -1 })).toHaveProperty("refused");
    expect(validate({ verb: "worker-log", task: TASK, after: null, extra: 1 })).toHaveProperty("refused");
    expect(validate({ verb: "worker-log", task: TASK, after: null })).toEqual({ verb: "worker-log", task: TASK, after: null });
  });

  test("a machine that is not the Hermes engine refuses it", async () => {
    const r = await ask(world({ firstmate: true }), { verb: "worker-log", task: TASK, after: null });
    expect(r.exit).toBe(2);
    expect(r.reply).toMatchObject({ error: "refused" });
  });
});


describe("the decide verb (ADR 0036, Slice 6: Approve)", () => {
  const KEY = `ready-${SHA}`;
  const request = (over: Record<string, unknown> = {}) => ({ verb: "decide", task: ID, key: KEY, kind: "approve", request_id: "req-0001", from: "mac", ...over });
  const withMerge = (w: ReturnType<typeof world>, opts: Parameters<typeof rig>[0] = {}) => {
    const r = rig(opts);
    return { w: { ...w, merge: r.deps }, r };
  };

  test("a request is exactly these fields, and only an approve", () => {
    expect(validate(request())).toEqual({ verb: "decide", task: ID, key: KEY, kind: "approve", request_id: "req-0001", from: "mac" });
    for (const bad of [
      request({ extra: 1 }), request({ task: "not-a-card" }), request({ task: undefined }), request({ key: "" }), request({ key: "a/b" }), request({ key: 7 }),
      request({ kind: "deny" }), request({ kind: "answer" }), request({ kind: "escalate" }), request({ kind: undefined }), request({ request_id: "../x" }), request({ request_id: "" }),
      request({ from: "phone" }), request({ from: undefined }), request({ words: "yes" }),
    ]) {
      expect(validate(bad), JSON.stringify(bad)).toHaveProperty("refused");
    }
  });

  test("a Hermes companion approves: delivered, through the door, and the reply says which engine answered", async () => {
    const { w, r } = withMerge(world({ hermes: true }));
    const out = await ask(w, request());
    expect(out.exit).toBe(0);
    expect(out.reply).toEqual({ v: 1, engine: "hermes", outcome: "delivered" });
    expect(merged(r.g.seen).length).toBe(1);
    expect(completes(r.calls).length).toBe(1);
    // the request id the Mac sent is the one that is kept, so the same tap again is already
    expect(readdirSync(join(w.paths.state, "decisions"))).toEqual(["req-0001.json"]);
  });

  test("a refusal is an answer with its reason and sentence, exit 0, so the door does not lose it", async () => {
    const { w } = withMerge(world({ hermes: true }), { show: show({ meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) }) });
    const out = await ask(w, request());
    expect(out.exit).toBe(0);
    expect(out.reply).toEqual({ v: 1, engine: "hermes", outcome: "refused", reason: "tests-not-run", why: "The tests were not run." });
  });

  test("a stale key is not_open, and the same request id twice is already", async () => {
    const { w, r } = withMerge(world({ hermes: true }));
    expect((await ask(w, request({ key: `ready-${"0".repeat(40)}` }))).reply).toMatchObject({ outcome: "not_open" });
    expect((await ask(w, request())).reply).toMatchObject({ outcome: "delivered" });
    const before = r.g.seen.length;
    expect((await ask(w, request())).reply).toMatchObject({ outcome: "already" });
    expect(r.g.seen.length).toBe(before);
  });

  test("a Firstmate companion, and a machine with neither engine, refuse it and touch nothing", async () => {
    for (const opts of [{ firstmate: true }, {}]) {
      const { w, r } = withMerge(world(opts));
      const out = await ask(w, request());
      expect(out.exit).toBe(2);
      expect(out.reply).toMatchObject({ v: 1, error: "refused" });
      expect(r.g.seen.length).toBe(0);
      expect(r.calls.length).toBe(0);
    }
  });

  test("a Hermes companion with no way to reach GitHub and Kanban says so and exits 1, never a silent success", async () => {
    const out = await ask(world({ hermes: true }), request());
    expect(out.exit).toBe(1);
    expect(out.reply).toEqual({ v: 1, error: "decide-unavailable" });
  });

  test("a failure in the middle is an error reply, not a thrown door", async () => {
    const { w, r } = withMerge(world({ hermes: true }));
    r.deps.kanban = { async run() { throw new Error("boom"); } };
    const out = await ask(w, request());
    expect(out.exit).toBe(1);
    expect(out.reply).toEqual({ v: 1, error: "decide-failed" });
  });
});
