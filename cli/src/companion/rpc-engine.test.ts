import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReading } from "@kinas/engine-contract";
import { fakeMachine, NO_FIRSTMATE } from "./fake-machine.ts";
import { rpc } from "./rpc.ts";
import { ID, REPO, SHA, appState, completes, github, goodAnswers, merged, rig, show, meta } from "./merge.test-support.ts";
import type { SubmitDeps } from "./submit.ts";
import { allowlistFile } from "./allowlist.ts";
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
    expect(validate({ verb: "set-default-model" })).toHaveProperty("refused");
    expect(validate({ verb: "set-default-model" })).not.toEqual({ refused: "unknown verb" });
    // `models` is not a verb (the reading already carries them: build spec §24 D4); set-default-model is built in Slice 10, so only its bare form is refused.
    for (const verb of ["models", "set-engine", "token"]) expect(validate({ verb }), verb).toEqual({ refused: "unknown verb" });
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


describe("submit-task and set-allowlist (Slice 7)", () => {
  const submit = (over: Record<string, unknown> = {}) => ({ verb: "submit-task", project: "scratch-repo", words: "Add a licence check.", request_id: "mac-1-0-ab12", ...over });
  const allow = (over: Record<string, unknown> = {}) => ({ verb: "set-allowlist", project: "scratch-repo", on: true, confirm: true, ...over });
  const CARD = "t_0a1b2c3d";

  /** A Hermes companion whose submit deps are fakes: Kanban makes a card, GitHub is never reached (the project is not on the list or there is no App). */
  function withSubmit(w: ReturnType<typeof world>, create: () => unknown = () => ({ id: CARD, tenant: "scratch-repo", assignee: "cto" })) {
    const calls: unknown[] = [];
    const sub = { paths: { state: w.paths.state, runnerDir: w.paths.runnerDir, projectRoots: w.paths.projectRoots }, uid: process.getuid!(), log: () => {}, clock: () => 1_796_590_700_000,
      kanban: { async run(c: unknown) { calls.push(c); return { ok: true as const, json: create() }; } }, github: { paths: { state: w.paths.state }, uid: process.getuid!(), now: () => 0, fetch: async () => ({ status: 599, text: async () => "" }) } } as unknown as SubmitDeps;
    return { w: { ...w, submit: sub }, calls };
  }

  test("a submit request is exactly these fields; a project, words or id that could do harm, or any extra field, is refused", () => {
    expect(validate(submit())).toEqual({ verb: "submit-task", project: "scratch-repo", words: "Add a licence check.", request_id: "mac-1-0-ab12" });
    for (const bad of [
      submit({ extra: 1 }), submit({ project: "../x" }), submit({ project: "" }), submit({ project: 7 }), submit({ words: "" }), submit({ words: 7 }), submit({ words: "x".repeat(8193) }), submit({ words: "é".repeat(4097) }),
      submit({ words: "a\0b" }), submit({ request_id: "../x" }), submit({ request_id: "" }), submit({ from: "phone" }), submit({ project: undefined }), submit({ words: undefined }),
    ]) expect(validate(bad), JSON.stringify(bad).slice(0, 60)).toHaveProperty("refused");
  });

  test("an allow-list request is exactly these fields, and only with confirm: true", () => {
    expect(validate(allow())).toEqual({ verb: "set-allowlist", project: "scratch-repo", on: true, confirm: true });
    expect(validate(allow({ on: false }))).toEqual({ verb: "set-allowlist", project: "scratch-repo", on: false, confirm: true });
    for (const bad of [allow({ confirm: false }), allow({ confirm: undefined }), allow({ confirm: "yes" }), allow({ on: "true" }), allow({ on: undefined }), allow({ project: "a b" }), allow({ extra: 1 })]) {
      expect(validate(bad), JSON.stringify(bad)).toHaveProperty("refused");
    }
  });

  /** A Hermes companion that can really take a task: the project's folder with its origin, the App placed, GitHub's installation answer, and a Kanban that makes the card. */
  function ready(w: ReturnType<typeof world>) {
    const state = appState();
    const root = mkdtempSync(join(tmpdir(), "kinas-roots-"));
    mkdirSync(join(root, "scratch-repo", ".git"), { recursive: true });
    writeFileSync(join(root, "scratch-repo", ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${REPO}.git\n`);
    mkdirSync(join(state, "runner"), { recursive: true });
    writeFileSync(join(state, "runner", "allowlist.json"), '{"v":1,"projects":["scratch-repo"]}');
    const g = github(goodAnswers());
    const creates: unknown[] = [];
    const sub: SubmitDeps = {
      paths: { state, runnerDir: join(state, "runner"), projectRoots: [root] }, uid: process.getuid!(), log: () => {}, clock: () => 1_796_590_700_000,
      kanban: { async run(c) { creates.push(c); return { ok: true, json: { id: CARD, tenant: "scratch-repo", assignee: "cto" } }; } },
      github: { paths: { state }, uid: process.getuid!(), now: () => 1_796_590_700_000, fetch: g.fetch },
    };
    return { w: { ...w, paths: { ...w.paths, state, runnerDir: join(state, "runner") }, submit: sub }, creates, seen: g.seen };
  }

  test("a Hermes companion that can take the task makes one card and says created, with the engine's name and exit 0; the same request id again is already, and nothing more is asked", async () => {
    const { w, creates, seen } = ready(world({ hermes: true }));
    const first = await ask(w, submit());
    expect(first).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "created", task: CARD } });
    expect(creates.length).toBe(1);
    // the request id the Mac sent is the one Hermes dedupes on, and the one kept
    expect(creates[0]).toMatchObject({ call: "create", key: "kinas-mac-1-0-ab12" });
    const asked = { k: creates.length, g: seen.length };
    expect(await ask(w, submit())).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "already", task: CARD } });
    expect({ k: creates.length, g: seen.length }).toEqual(asked);
  });

  test("a refusal is an answer with its reason and sentence, exit 0, and never carries the words", async () => {
    const { w } = withSubmit(world({ hermes: true }));
    const out = await ask(w, submit({ words: "CANARY-WORDS-1234 do something" }));
    expect(out.exit).toBe(0);
    expect(out.reply).toMatchObject({ v: 1, engine: "hermes", outcome: "refused", reason: "allowlist-unreadable" });
    expect(JSON.stringify(out.reply)).not.toContain("CANARY-WORDS-1234");
  });

  test("a Firstmate companion, and a machine with neither engine, refuse both verbs and touch nothing", async () => {
    for (const opts of [{ firstmate: true }, {}]) {
      const { w, calls } = withSubmit(world(opts));
      for (const req of [submit(), allow()]) {
        const out = await ask(w, req);
        expect(out.exit).toBe(2);
        expect(out.reply).toMatchObject({ v: 1, error: "refused" });
      }
      expect(calls.length).toBe(0);
    }
  });

  test("a Hermes companion with no way to make a card says so and exits 1, never a silent success", async () => {
    const out = await ask(world({ hermes: true }), submit());
    expect(out.exit).toBe(1);
    expect(out.reply).toEqual({ v: 1, error: "submit-unavailable" });
  });

  test("a failure in the middle of a submit is an error reply with exit 1, not a thrown door", async () => {
    const { w } = ready(world({ hermes: true }));
    w.submit.kanban = { async run() { throw new Error("boom"); } };
    const out = await ask(w, submit());
    expect(out).toEqual({ exit: 1, reply: { v: 1, error: "submit-failed" } });
  });

  test("a runner folder that is not a folder cannot be read, so the change is refused as damaged and nothing is written", async () => {
    const w = world({ hermes: true });
    writeFileSync(w.paths.runnerDir, "a file where the runner's folder should be");
    const out = await ask(w, allow());
    expect(out).toMatchObject({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "refused", reason: "allowlist-damaged" } });
    expect(readFileSync(w.paths.runnerDir, "utf8")).toBe("a file where the runner's folder should be");
  });

  test("an allow-list change that throws is an error reply with exit 1, not a thrown door", async () => {
    const w = world({ hermes: true });
    const paths = new Proxy(w.paths, { get: (t, k) => (k === "runnerDir" ? (() => { throw new Error("boom"); })() : (t as never)[k]) });
    expect(await ask({ ...w, paths }, allow())).toEqual({ exit: 1, reply: { v: 1, error: "allowlist-failed" } });
  });

  test("set-allowlist on a Hermes companion changes the file the runner reads, and says changed, then unchanged", async () => {
    const w = world({ hermes: true });
    const first = await ask(w, allow());
    expect(first).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "changed", allowlist: ["scratch-repo"] } });
    expect(JSON.parse(readFileSync(allowlistFile(w.paths), "utf8"))).toEqual({ v: 1, projects: ["scratch-repo"] });
    expect((await ask(w, allow())).reply).toEqual({ v: 1, engine: "hermes", outcome: "unchanged", allowlist: ["scratch-repo"] });
    expect((await ask(w, allow({ project: "kinas" }))).reply).toEqual({ v: 1, engine: "hermes", outcome: "changed", allowlist: ["kinas", "scratch-repo"] });
    expect((await ask(w, allow({ on: false }))).reply).toEqual({ v: 1, engine: "hermes", outcome: "changed", allowlist: ["kinas"] });
  });

  test("a damaged allow-list is not overwritten: the change is refused with its reason, exit 0, and the file is as it was", async () => {
    const w = world({ hermes: true });
    mkdirSync(w.paths.runnerDir, { recursive: true });
    writeFileSync(allowlistFile(w.paths), "{the captain's own edit");
    const out = await ask(w, allow());
    expect(out.exit).toBe(0);
    expect(out.reply).toMatchObject({ v: 1, engine: "hermes", outcome: "refused", reason: "allowlist-damaged" });
    expect((out.reply as { allowlist?: unknown }).allowlist).toBeUndefined();
    expect((out.reply as { why: string }).why).toBe("The allow-list file can't be read, so it was not changed: it needs a person to look at it.");
    expect(readFileSync(allowlistFile(w.paths), "utf8")).toBe("{the captain's own edit");
  });
});


describe("the decide verb, answering a worker's question (Slice 8)", () => {
  const CARD = "t_b2000002";
  const answer = (over: Record<string, unknown> = {}) => ({ verb: "decide", task: CARD, key: "b1-1796588258", kind: "answer", words: "Yes, cover the docs.", request_id: "mac-ans-0001", from: "mac", ...over });

  test("an answer is exactly these fields, with words, and the key of a question: a ready key or a stray field is refused", () => {
    expect(validate(answer())).toEqual({ verb: "decide", task: CARD, key: "b1-1796588258", kind: "answer", words: "Yes, cover the docs.", request_id: "mac-ans-0001", from: "mac" });
    for (const bad of [
      answer({ extra: 1 }), answer({ words: undefined }), answer({ words: "" }), answer({ words: "  \n " }), answer({ words: 7 }), answer({ words: "a\0b" }), answer({ words: "x".repeat(8193) }),
      answer({ words: "é".repeat(4097) }), answer({ from: "phone" }), answer({ from: undefined }), answer({ request_id: "../x" }), answer({ task: "../x" }), answer({ key: "" }), answer({ key: "a/b" }),
    ]) expect(validate(bad), JSON.stringify(bad).slice(0, 70)).toHaveProperty("refused");
    expect(validate(answer({ words: "x".repeat(8192) }))).toHaveProperty("verb", "decide");
  });

  test("an approve still carries no words: a field that is not its own is refused", () => {
    const approve = { verb: "decide", task: CARD, key: `ready-${"a".repeat(40)}`, kind: "approve", request_id: "mac-1", from: "mac" };
    expect(validate(approve)).toMatchObject({ kind: "approve" });
    expect(validate({ ...approve, words: "yes" })).toHaveProperty("refused");
    expect(validate({ ...approve, kind: "deny" })).toHaveProperty("refused");
    expect(validate({ ...approve, kind: "escalate" })).toHaveProperty("refused");
  });

  /** A Hermes companion with a blocked card that asks a question, and a Kanban that remembers the comments. */
  function withQuestion(w: ReturnType<typeof world>) {
    const doc = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban", "show.blocked.synthetic.json"), "utf8"));
    const state = { status: "blocked", comments: [] as string[] };
    const calls: unknown[] = [];
    const merge = {
      kanban: {
        async run(c: { call: string; words?: string }) {
          calls.push(c);
          if (c.call === "show") return { ok: true as const, json: { ...doc, task: { ...doc.task, status: state.status } } };
          if (c.call === "comment") { state.comments.push(c.words!); return { ok: true as const, text: "ok" }; }
          if (c.call === "unblock") { state.status = "ready"; return { ok: true as const, text: "ok" }; }
          return { ok: false as const, why: "failed" as const };
        },
      },
      github: { paths: { state: w.paths.state }, uid: process.getuid!(), now: () => 0, fetch: async () => ({ status: 599, text: async () => "" }) },
      log: () => {}, sleep: async () => {},
    };
    return { w: { ...w, merge } as typeof w, state, calls };
  }

  test("a Hermes companion delivers the answer: the card is ready again, the reply names the engine and the outcome, exit 0", async () => {
    const { w, state } = withQuestion(world({ hermes: true }));
    const out = await ask(w, answer());
    expect(out).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "delivered" } });
    // the words the Mac sent are the words Hermes keeps, byte for byte
    expect(state).toEqual({ status: "ready", comments: ["Yes, cover the docs."] });
    expect(readdirSync(join(w.paths.state, "decisions")).filter((f: string) => f.endsWith(".json"))).toEqual(["mac-ans-0001.json"]);
  });

  test("the same request id again is already; a stale key is not_open; both answer with exit 0 and write nothing", async () => {
    const { w, state } = withQuestion(world({ hermes: true }));
    await ask(w, answer());
    expect((await ask(w, answer())).reply).toMatchObject({ v: 1, engine: "hermes", outcome: "already" });
    expect((await ask(w, answer({ request_id: "mac-ans-0002", key: "b9-1796599999" }))).reply).toMatchObject({ outcome: "not_open" });
    expect(state.comments.length).toBe(1);
  });

  test("a Firstmate companion and a machine with neither engine refuse an answer and touch nothing", async () => {
    for (const opts of [{ firstmate: true }, {}]) {
      const { w, calls } = withQuestion(world(opts));
      const out = await ask(w, answer());
      expect(out.exit).toBe(2);
      expect(calls.length).toBe(0);
    }
  });
});

describe("the decide verb: Deny and Retry (Slice 9)", () => {
  const CARD = "t_b2000002";
  const READY = `ready-${"a".repeat(40)}`;
  const deny = (over: Record<string, unknown> = {}) => ({ verb: "decide", task: CARD, key: READY, kind: "deny", words: "Also cover the docs folder.", request_id: "mac-deny-0001", from: "mac", ...over });
  const retry = (over: Record<string, unknown> = {}) => ({ verb: "decide", task: CARD, key: "b1-1796588258", kind: "retry", request_id: "mac-retry-0001", from: "mac", ...over });

  test("a deny is exactly these fields, with a note and the key of a ready decision", () => {
    expect(validate(deny())).toEqual({ verb: "decide", task: CARD, key: READY, kind: "deny", words: "Also cover the docs folder.", request_id: "mac-deny-0001", from: "mac" });
    for (const bad of [
      deny({ extra: 1 }), deny({ words: undefined }), deny({ words: "" }), deny({ words: "  \n " }), deny({ words: 7 }), deny({ words: "a\0b" }), deny({ words: "x".repeat(8193) }),
      deny({ from: "phone" }), deny({ from: undefined }), deny({ request_id: "../x" }), deny({ task: "../x" }), deny({ key: "b1-1796588258" }), deny({ key: `ready-${"A".repeat(40)}` }), deny({ key: "ready-abc" }), deny({ key: "" }),
    ]) expect(validate(bad), JSON.stringify(bad).slice(0, 70)).toHaveProperty("refused");
    expect(validate(deny({ words: "x".repeat(8192) }))).toHaveProperty("verb", "decide");
  });

  test("a retry is exactly these fields, with no words, and the key of a block: a ready key, a loop key or a stray field is refused", () => {
    expect(validate(retry())).toEqual({ verb: "decide", task: CARD, key: "b1-1796588258", kind: "retry", request_id: "mac-retry-0001", from: "mac" });
    for (const bad of [
      retry({ words: "go" }), retry({ extra: 1 }), retry({ from: "phone" }), retry({ key: READY }), retry({ key: "l1-1796588258" }), retry({ key: "" }), retry({ request_id: "" }), retry({ task: "nope" }),
    ]) expect(validate(bad), JSON.stringify(bad).slice(0, 70)).toHaveProperty("refused");
  });

  /** A Hermes companion with a card in review whose report is the made-up one, and a Kanban that keeps its comments and its status. */
  function withReview(w: ReturnType<typeof world>) {
    const state = { status: "review", comments: [] as string[], calls: [] as string[] };
    const merge = {
      kanban: {
        async run(c: { call: string; words?: string }) {
          state.calls.push(c.call);
          if (c.call === "show") return { ok: true as const, json: show({ status: state.status }) };
          if (c.call === "comment") { state.comments.push(c.words!); return { ok: true as const, text: "ok" }; }
          if (c.call === "reopen_review") { state.status = "ready"; return { ok: true as const, text: "ok" }; }
          return { ok: false as const, why: "failed" as const };
        },
      },
      github: { paths: { state: w.paths.state }, uid: process.getuid!(), now: () => 0, fetch: async () => ({ status: 599, text: async () => "" }) },
      log: () => {}, sleep: async () => {},
    };
    return { w: { ...w, merge } as typeof w, state };
  }

  test("a Hermes companion delivers the Deny: the note is the captain's comment, the card is ready again for the runner, exit 0, and no GitHub", async () => {
    const { w, state } = withReview(world({ hermes: true }));
    const out = await ask(w, deny({ task: ID, key: `ready-${SHA}`, words: "Also cover the docs folder." }));
    expect(out).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "delivered" } });
    expect(state.comments).toEqual(["Also cover the docs folder."]);
    expect(state.status).toBe("ready");
    expect(state.calls.filter((c) => c !== "show")).toEqual(["comment", "reopen_review"]);
    expect((await ask(w, deny({ task: ID, key: `ready-${SHA}`, words: "Also cover the docs folder." }))).reply).toMatchObject({ outcome: "already" });
  });

  test("a stale Deny is not_open, answered with exit 0, and writes nothing", async () => {
    const { w, state } = withReview(world({ hermes: true }));
    const out = await ask(w, deny({ task: ID, key: `ready-${"b".repeat(40)}` }));
    expect(out).toMatchObject({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "not_open" } });
    expect(state.calls.filter((c) => c !== "show")).toEqual([]);
  });

  test("a machine that is not the Hermes engine refuses a Deny and a Retry, exit 2", async () => {
    for (const request of [deny(), retry()]) {
      const out = await ask(world({ hermes: false }), request);
      expect(out.exit).toBe(2);
      expect(out.reply).toMatchObject({ error: "refused" });
    }
  });

  /** A Hermes companion with a card held for a failure, on a project, and a Kanban that keeps its status, its lane and its comments' authors. */
  function withHeld(w: ReturnType<typeof world>, tenant: string | null) {
    const doc = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "kanban", "show.blocked.synthetic.json"), "utf8"));
    doc.events.find((e: { kind: string }) => e.kind === "blocked").payload.kind = "capability";
    const state = { status: "blocked", assignee: "pi-local", notes: [] as string[], order: [] as string[] };
    const merge = {
      kanban: {
        async run(c: { call: string; reason?: string; profile?: string }) {
          if (c.call === "show") return { ok: true as const, json: { ...doc, task: { ...doc.task, status: state.status, assignee: state.assignee, tenant } } };
          state.order.push(c.call);
          if (c.call === "escalate_note") state.notes.push(`escalate:${c.reason}`);
          if (c.call === "assign") state.assignee = c.profile!;
          if (c.call === "unblock") state.status = "ready";
          return { ok: true as const, text: "ok" };
        },
      },
      github: { paths: { state: w.paths.state }, uid: process.getuid!(), now: () => 0, fetch: async () => ({ status: 599, text: async () => "" }) },
      log: () => {}, sleep: async () => {},
    };
    return { w: { ...w, merge } as typeof w, state };
  }

  test("a Hermes companion escalates a held card of an allow-listed project: reason, lane, then ready, exit 0; with no allow-list file it refuses, exit 0, and writes nothing", async () => {
    const listed = withHeld(world({ hermes: true }), "scratch-repo");
    mkdirSync(listed.w.paths.runnerDir, { recursive: true });
    writeFileSync(allowlistFile(listed.w.paths), JSON.stringify({ v: 1, projects: ["scratch-repo"] }));
    expect(await ask(listed.w, retry({ kind: "escalate", request_id: "mac-esc-0001", task: CARD }))).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "delivered" } });
    expect(listed.state).toEqual({ status: "ready", assignee: "pi-cloud", notes: ["escalate:captain"], order: ["escalate_note", "assign", "unblock"] });

    const none = withHeld(world({ hermes: true }), "scratch-repo");
    const out = await ask(none.w, retry({ kind: "escalate", request_id: "mac-esc-0002", task: CARD }));
    expect(out).toMatchObject({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "refused", reason: "off-list" } });
    expect(none.state.order).toEqual([]);
  });

  test("an escalate is exactly a retry's shape: a block's key, no words", () => {
    const escalate = (over: Record<string, unknown> = {}) => retry({ kind: "escalate", request_id: "mac-esc-0001", ...over });
    expect(validate(escalate())).toEqual({ verb: "decide", task: CARD, key: "b1-1796588258", kind: "escalate", request_id: "mac-esc-0001", from: "mac" });
    for (const bad of [escalate({ words: "go" }), escalate({ extra: 1 }), escalate({ from: "phone" }), escalate({ key: READY }), escalate({ key: "l1-1796588258" }), escalate({ key: "" }), escalate({ request_id: "" })])
      expect(validate(bad), JSON.stringify(bad).slice(0, 70)).toHaveProperty("refused");
  });

  test("an approve is still accepted beside them, and takes no words", () => {
    expect(validate({ verb: "decide", task: CARD, key: READY, kind: "approve", request_id: "mac-1", from: "mac" })).toMatchObject({ kind: "approve" });
    expect(validate({ verb: "decide", task: CARD, key: READY, kind: "approve", words: "x", request_id: "mac-1", from: "mac" })).toHaveProperty("refused");
  });
});
