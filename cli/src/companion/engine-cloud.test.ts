import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReading } from "@kinas/engine-contract";
import { CloudError, HEARTBEAT_MS, RESEND_MS, freshTend } from "./cloud.ts";
import { engineConvexCloud, engineFileCloud, engineCloudOf, tendEngineCloud, type EngineCloud } from "./engine-cloud.ts";
import { summaryOfEngine } from "./engine-summary.ts";
import { companionPaths } from "./paths.ts";

// Build spec §20 D4: the store the Hermes companion talks to is the store the Firstmate one does, plus the phone's task submissions. Nothing here reaches a real
// deployment: the HTTP call is a fake, the file store is a temporary file, and the URL and the secret are made up.

const URL_ = "https://example-deployment.convex.invalid";
const SECRET = "secret-0123456789-fake";

function fakeFetch(answer: (path: string, args: Record<string, unknown>) => { status?: string; value?: unknown; http?: number } | "throw") {
  const seen: { url: string; path: string; args: Record<string, unknown> }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { path: string; args: Record<string, unknown> };
    seen.push({ url, path: body.path, args: body.args });
    const a = answer(body.path, body.args);
    if (a === "throw") throw new TypeError("connection refused");
    return new Response(JSON.stringify({ status: a.status ?? "success", value: a.value ?? null }), { status: a.http ?? 200 });
  };
  return { fetch, seen };
}

describe("the store over HTTP (the Convex API), with the phone's submissions beside the answers", () => {
  test("takeSubmissions is one query of the companion's own function, with the secret in its arguments, and returns what is pending", async () => {
    const f = fakeFetch(() => ({ value: [{ requestId: "ph-1", project: "scratch-repo", words: "Add a licence check.", submittedAt: 1_796_590_000_000 }] }));
    const cloud = engineConvexCloud(URL_, SECRET, f.fetch);
    expect(await cloud.takeSubmissions()).toEqual([{ requestId: "ph-1", project: "scratch-repo", words: "Add a licence check.", submittedAt: 1_796_590_000_000 }]);
    expect(f.seen).toEqual([{ url: `${URL_}/api/query`, path: "companion:takeSubmissions", args: { secret: SECRET } }]);
  });

  test("settleSubmission is one mutation carrying the outcome, the time and what is known of it, and nothing of the words", async () => {
    const f = fakeFetch(() => ({ value: true }));
    const cloud = engineConvexCloud(URL_, SECRET, f.fetch);
    await cloud.settleSubmission("ph-1", "created", 1_796_590_100_000, { task: "t_0a1b2c3d" });
    await cloud.settleSubmission("ph-2", "refused", 1_796_590_100_001, { reason: "not-on-allowlist", why: "That project isn't on the cloud allow-list." });
    await cloud.settleSubmission("ph-3", "expired", 1_796_590_100_002);
    expect(f.seen.map((s) => [s.url, s.path])).toEqual([[`${URL_}/api/mutation`, "companion:settleSubmission"], [`${URL_}/api/mutation`, "companion:settleSubmission"], [`${URL_}/api/mutation`, "companion:settleSubmission"]]);
    expect(f.seen[0]!.args).toEqual({ secret: SECRET, requestId: "ph-1", outcome: "created", at: 1_796_590_100_000, task: "t_0a1b2c3d" });
    expect(f.seen[1]!.args).toEqual({ secret: SECRET, requestId: "ph-2", outcome: "refused", at: 1_796_590_100_001, reason: "not-on-allowlist", why: "That project isn't on the cloud allow-list." });
    expect(f.seen[2]!.args).toEqual({ secret: SECRET, requestId: "ph-3", outcome: "expired", at: 1_796_590_100_002 });
    expect(JSON.stringify(f.seen)).not.toContain("words");
  });

  test("the calls the Firstmate-era store already has still go to the same functions", async () => {
    const f = fakeFetch(() => ({ value: [] }));
    const cloud = engineConvexCloud(URL_, SECRET, f.fetch);
    await cloud.takeAnswers();
    await cloud.heartbeat(1, "0.1.0", "lab");
    expect(f.seen.map((s) => s.path)).toEqual(["companion:takeAnswers", "companion:heartbeat"]);
  });

  test("a store that does not answer, refuses, or is not there is a CloudError with a status that carries no URL or secret", async () => {
    for (const [answer, status] of [["throw", "unreachable"], [{ status: "error" }, "refused"], [{ http: 502 }, "http 502"]] as const) {
      const cloud = engineConvexCloud(URL_, SECRET, fakeFetch(() => answer).fetch);
      const e = await cloud.takeSubmissions().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CloudError);
      expect((e as CloudError).status).toBe(status);
      expect(String((e as CloudError).message)).not.toContain(SECRET);
      expect(String((e as CloudError).message)).not.toContain(URL_);
    }
  });

  test("a list that is not a list is none, never a throw", async () => {
    const cloud = engineConvexCloud(URL_, SECRET, fakeFetch(() => ({ value: "nonsense" })).fetch);
    expect(await cloud.takeSubmissions()).toEqual([]);
  });
});

describe("the file store the tests and the e2e use", () => {
  test("a submission planted in <file>.submissions is taken, and what is settled is written back as one line each, without the words", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-engine-cloud-"));
    const file = join(dir, "cloud.jsonl");
    writeFileSync(`${file}.submissions`, JSON.stringify([{ requestId: "ph-1", project: "scratch-repo", words: "CANARY-WORDS do a thing", submittedAt: 5 }]));
    const cloud = engineFileCloud(file);
    expect(await cloud.takeSubmissions()).toEqual([{ requestId: "ph-1", project: "scratch-repo", words: "CANARY-WORDS do a thing", submittedAt: 5 }]);
    await cloud.settleSubmission("ph-1", "created", 9, { task: "t_0a1b2c3d" });
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([{ op: "settleSubmission", requestId: "ph-1", outcome: "created", at: 9, task: "t_0a1b2c3d" }]);
    expect(readFileSync(file, "utf8")).not.toContain("CANARY-WORDS");
  });

  test("no planted file, or a damaged one, is none; the old calls still write their lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-engine-cloud-"));
    const file = join(dir, "cloud.jsonl");
    const cloud = engineFileCloud(file);
    expect(await cloud.takeSubmissions()).toEqual([]);
    writeFileSync(`${file}.submissions`, "{not json");
    expect(await cloud.takeSubmissions()).toEqual([]);
    await cloud.heartbeat(3, "0.1.0", "lab");
    expect(JSON.parse(readFileSync(file, "utf8").trim())).toEqual({ op: "heartbeat", at: 3, version: "0.1.0", label: "lab" });
  });
});

describe("which store this machine has (cloud option A: the engine's companion stays off the production cloud until the cut-over)", () => {
  const rootOf = () => mkdtempSync(join(tmpdir(), "kinas-engine-cloud-root-"));
  const logs: string[] = [];

  test("no file store and no companion.env means nothing leaves the machine", () => {
    const dir = rootOf();
    const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
    expect(engineCloudOf({}, paths, dir, process.getuid!(), (l) => logs.push(l))).toBeNull();
    const none = companionPaths({}, dir);
    expect(engineCloudOf({}, none, dir, process.getuid!(), (l) => logs.push(l))).toBeNull();
    expect(existsSync(join(dir, ".config"))).toBe(false);
  });

  test("a file store named for a test root is the one used, and it needs the test root: a machine never takes one from its environment", async () => {
    const dir = rootOf();
    const file = join(dir, "cloud.jsonl");
    const rooted = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
    const got = engineCloudOf({ KINAS_COMPANION_CLOUD: `file:${file}` }, rooted, dir, process.getuid!(), () => {});
    expect(got).not.toBeNull();
    await got!.cloud.heartbeat(1, "0.1.0", "lab");
    expect(existsSync(file)).toBe(true);
    const machine = companionPaths({}, dir);
    expect(engineCloudOf({ KINAS_COMPANION_CLOUD: `file:${file}` }, machine, dir, process.getuid!(), () => {})).toBeNull();
  });
});

describe("what the Hermes companion tells the store of the reading", () => {
  const FIXTURE = join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "reading.full.synthetic.json");
  const summary = () => {
    const r = parseReading(readFileSync(FIXTURE, "utf8"));
    if ("refused" in r) throw new Error(r.refused);
    return summaryOfEngine(r, "lab", 1_796_590_700_000, { cpu: 1, memPct: 2, diskPct: 3 });
  };
  const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string; summary?: { label: string; allowlist: string[] } });
  const fresh = () => {
    const file = join(mkdtempSync(join(tmpdir(), "kinas-engine-tend-")), "cloud.jsonl");
    return { file, cloud: engineFileCloud(file), st: freshTend(), logs: [] as string[] };
  };

  test("a beat and the reading the first time; nothing again while it is the same and within five minutes; the reading again when it changes; the beat every thirty seconds", async () => {
    const t = fresh();
    const log = (l: string) => t.logs.push(l);
    await tendEngineCloud(t.cloud, summary(), "lab", "0.1.0", t.st, 1_000_000, log);
    expect(lines(t.file).map((l) => l.op)).toEqual(["heartbeat", "replaceReading"]);
    expect(lines(t.file)[1]!.summary).toMatchObject({ label: "lab", allowlist: ["kinas", "scratch-repo"] });
    await tendEngineCloud(t.cloud, summary(), "lab", "0.1.0", t.st, 1_000_000 + 10_000, log);
    expect(lines(t.file).length).toBe(2);
    await tendEngineCloud(t.cloud, summary(), "lab", "0.1.0", t.st, 1_000_000 + HEARTBEAT_MS, log);
    expect(lines(t.file).map((l) => l.op)).toEqual(["heartbeat", "replaceReading", "heartbeat"]);
    const changed = summary();
    changed.board[0]!.word = "failed";
    await tendEngineCloud(t.cloud, changed, "lab", "0.1.0", t.st, 1_000_000 + HEARTBEAT_MS + 1_000, log);
    expect(lines(t.file).at(-1)!.op).toBe("replaceReading");
    await tendEngineCloud(t.cloud, changed, "lab", "0.1.0", t.st, 1_000_000 + HEARTBEAT_MS + 1_000 + RESEND_MS, log);
    expect(lines(t.file).filter((l) => l.op === "replaceReading").length).toBe(3);
  });

  test("the host's figures moving is not a change worth a write: they go with the next real change or the five-minute resend", async () => {
    const t = fresh();
    const log = (l: string) => t.logs.push(l);
    await tendEngineCloud(t.cloud, summary(), "lab", "0.1.0", t.st, 1_000_000, log);
    const busier = summary();
    busier.host = { cpu: 90, memPct: 90, diskPct: 90 };
    await tendEngineCloud(t.cloud, busier, "lab", "0.1.0", t.st, 1_000_000 + 5_000, log);
    expect(lines(t.file).filter((l) => l.op === "replaceReading").length).toBe(1);
    await tendEngineCloud(t.cloud, busier, "lab", "0.1.0", t.st, 1_000_000 + RESEND_MS, log);
    expect(lines(t.file).filter((l) => l.op === "replaceReading").length).toBe(2);
  });

  test("a store that fails is logged by its status alone, never stops the loop, and the state does not move, so the next reading tries again", async () => {
    const t = fresh();
    const down: EngineCloud = { ...t.cloud, heartbeat: async () => { throw new CloudError("unreachable"); } };
    await tendEngineCloud(down, summary(), "lab", "0.1.0", t.st, 1_000_000, (l) => t.logs.push(l));
    expect(t.logs).toEqual(["companion: cloud failed (unreachable)"]);
    expect(t.st).toEqual(freshTend());
    const odd: EngineCloud = { ...t.cloud, replaceReading: async () => { throw new Error(`secret ${SECRET} leaked`); } };
    await tendEngineCloud(odd, summary(), "lab", "0.1.0", freshTend(), 2_000_000, (l) => t.logs.push(l));
    expect(t.logs.at(-1)).toBe("companion: cloud failed (error)");
    expect(t.logs.join("\n")).not.toContain(SECRET);
  });
});
