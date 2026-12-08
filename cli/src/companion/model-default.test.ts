import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDefaultModelFile, type RunnerRegistry } from "@kinas/engine-contract";
import { defaultModelFile, registryFile } from "./engine-lab.ts";
import { fakeMachine, NO_FIRSTMATE } from "./fake-machine.ts";
import { MODEL_WHY, setDefaultModel } from "./model-default.ts";
import { rpc } from "./rpc.ts";
import { validate } from "./validate.ts";

// Build spec §24 D4: set-default-model. One request id changes the default once; every refusal has its sentence and writes nothing; a running task is the runner's.

const NOW = 1_796_590_700_000;
const REG: RunnerRegistry = {
  v: 1, at: NOW - 5_000, default: "local-default", default_source: "registry",
  models: [{ id: "local-default", kind: "local", available: true }, { id: "local-second", kind: "local", available: true }, { id: "local-off", kind: "local", available: false }, { id: "cloud-strong", kind: "cloud", available: true }],
  pi_version: "0.85.1", model_server: { name: "Example model server", version: "2.3.0", up: true }, limits: { runtime_cap_s: 21_600 },
};
function rig(reg: RunnerRegistry | string | null = REG) {
  const dir = mkdtempSync(join(tmpdir(), "kinas-model-"));
  const paths = { state: join(dir, "state"), runnerDir: join(dir, "state", "runner") };
  mkdirSync(paths.runnerDir, { recursive: true });
  if (reg !== null) writeFileSync(registryFile(paths), typeof reg === "string" ? reg : JSON.stringify(reg));
  return { dir, paths, deps: { paths, clock: () => NOW }, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const ask = (id: string, requestId: string) => ({ id, requestId });
const written = (paths: { runnerDir: string }) => (existsSync(defaultModelFile(paths)) ? JSON.parse(readFileSync(defaultModelFile(paths), "utf8")) : null);

describe("the default local model is changed once per request, and only to a model the runner can use", () => {
  test("a local, available model is written as the runner's file says, owner-only, and recorded without words", () => {
    const r = rig();
    try {
      expect(setDefaultModel(r.deps, ask("local-second", "req-0001"))).toEqual({ outcome: "delivered" });
      const file = written(r.paths);
      expect(file).toEqual({ v: 1, id: "local-second", at: NOW });
      expect(parseDefaultModelFile(file)).not.toHaveProperty("refused");
      expect(statSync(defaultModelFile(r.paths)).mode & 0o777).toBe(0o600);
      expect(readdirSync(r.paths.runnerDir).sort()).toEqual(["default-model.json", "registry.json"]);
      const rec = join(r.paths.state, "model-changes", "req-0001.json");
      expect(statSync(rec).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(rec, "utf8"))).toEqual({ id: "local-second", at: NOW });
    } finally {
      r.done();
    }
  });

  test("the same request again is already, and writes nothing; a new request for the model that is the default says so", () => {
    const r = rig();
    try {
      setDefaultModel(r.deps, ask("local-second", "req-0001"));
      writeFileSync(defaultModelFile(r.paths), "{}\n");
      expect(setDefaultModel(r.deps, ask("local-second", "req-0001"))).toEqual({ outcome: "already", why: MODEL_WHY["already-request"] });
      expect(readFileSync(defaultModelFile(r.paths), "utf8")).toBe("{}\n");
      expect(setDefaultModel(r.deps, ask("local-default", "req-0002"))).toEqual({ outcome: "already", why: MODEL_WHY["already-default"] });
      expect(existsSync(join(r.paths.state, "model-changes", "req-0002.json"))).toBe(false);
    } finally {
      r.done();
    }
  });

  test("each refusal says its own sentence and leaves no file and no record", () => {
    const cases: [string, RunnerRegistry | string | null, string, string][] = [
      ["a model that is not in the list", REG, "nobody", "unknown-model"],
      ["a cloud model", REG, "cloud-strong", "not-local"],
      ["a local model the server is not serving", REG, "local-off", "unavailable"],
      ["no registry", null, "local-second", "no-registry"],
      ["a damaged registry", "{x", "local-second", "no-registry"],
      ["a registry the runner stopped writing", { ...REG, at: NOW - 3 * 60_000 }, "local-second", "no-registry"],
    ];
    for (const [name, reg, id, reason] of cases) {
      const r = rig(reg);
      try {
        const out = setDefaultModel(r.deps, ask(id, "req-0001"));
        expect(out, name).toEqual({ outcome: "refused", reason: reason as never, why: MODEL_WHY[reason as keyof typeof MODEL_WHY] });
        expect(written(r.paths), name).toBeNull();
        expect(existsSync(join(r.paths.state, "model-changes")), name).toBe(false);
      } finally {
        r.done();
      }
    }
  });

  test("a runner folder that cannot be written is refused as unwritable, and the same request can be tried again", () => {
    const r = rig();
    try {
      chmodSync(r.paths.runnerDir, 0o500);
      const out = setDefaultModel(r.deps, ask("local-second", "req-0001"));
      chmodSync(r.paths.runnerDir, 0o700);
      if (process.getuid?.() === 0) return;
      expect(out).toMatchObject({ outcome: "refused", reason: "unwritable" });
      expect(setDefaultModel(r.deps, ask("local-second", "req-0001"))).toEqual({ outcome: "delivered" });
    } finally {
      chmodSync(r.paths.runnerDir, 0o700);
      r.done();
    }
  });

  test("the sentences carry no model name, path or key", () => {
    for (const s of Object.values(MODEL_WHY)) expect(s).not.toMatch(/\/|qwen|sk-|key/i);
  });
});

describe("the verb's own shape and the door", () => {
  const ok = (over: Record<string, unknown> = {}) => ({ verb: "set-default-model", id: "local-second", confirm: true, request_id: "req-0001", ...over });

  test("is exactly these four fields; confirm must be true; an id that is not a model id, a stray field or a bad request id is refused", () => {
    expect(validate(ok())).toEqual({ verb: "set-default-model", id: "local-second", confirm: true, request_id: "req-0001" });
    for (const bad of [ok({ confirm: false }), ok({ confirm: undefined }), ok({ extra: 1 }), ok({ id: "" }), ok({ id: "../x" }), ok({ id: "a b" }), ok({ id: "x".repeat(81) }), ok({ id: 7 }), ok({ request_id: "../x" }), ok({ request_id: undefined })]) {
      expect(validate(bad), JSON.stringify(bad)).toHaveProperty("refused");
    }
  });

  function world(hermes: boolean) {
    const m = fakeMachine();
    const paths = m.deps.paths;
    mkdirSync(paths.state, { recursive: true });
    if (hermes) {
      mkdirSync(join(paths.hermes, ".."), { recursive: true });
      writeFileSync(paths.hermes, "#!/bin/sh\n");
      chmodSync(paths.hermes, 0o755);
    }
    mkdirSync(paths.runnerDir, { recursive: true });
    writeFileSync(registryFile(paths), JSON.stringify({ ...REG, at: 1_796_590_700_000 - 1_000 }));
    return { paths, version: "0.1.0", herdrVersion: async (): Promise<string | null> => "0.9.5", readNow: async () => {}, now: () => 1_796_590_700_000, herdr: async () => ({ ok: false, stdout: "" }), setup: m.deps, fm: NO_FIRSTMATE, log: (_: string) => {} };
  }

  test("through the door a Hermes companion answers like decide: engine, outcome, and for a refusal its reason and sentence, exit 0", async () => {
    const w = world(true);
    expect(await rpc(JSON.stringify(ok()), w as never)).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "delivered" } });
    expect(written(w.paths)).toMatchObject({ id: "local-second" });
    expect((await rpc(JSON.stringify(ok()), w as never)).reply).toMatchObject({ outcome: "already" });
    expect(await rpc(JSON.stringify(ok({ id: "cloud-strong", request_id: "req-0002" })), w as never)).toEqual({ exit: 0, reply: { v: 1, engine: "hermes", outcome: "refused", reason: "not-local", why: MODEL_WHY["not-local"] } });
  });

  test("a machine that is not the Hermes engine refuses it with exit 2 and writes nothing", async () => {
    const w = world(false);
    const out = await rpc(JSON.stringify(ok()), w as never);
    expect(out.exit).toBe(2);
    expect(written(w.paths)).toBeNull();
  });
});
