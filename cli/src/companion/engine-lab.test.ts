import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerRegistry } from "@kinas/engine-contract";
import { LOGIN_ALERT_DAYS, PI_PIN, REGISTRY_FRESH_MS, gpuLine, limitsOf, loginCheck, loginDays, modelsOf, normalizeLogin, readGpu, readRegistry, registryFile, runnerChecks } from "./engine-lab.ts";
import { LOGIN_SCRIPT, argvOf, kanbanRunner, launcherPython } from "./kanban.ts";

// Build spec §24 D2: what the engine's pages say about the lab. A thing that cannot be read is unknown or a failed check, never a guess and never absent.

const NOW = 1_796_590_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const REG: RunnerRegistry = {
  v: 1, at: NOW - 10_000, default: "local-default", default_source: "registry",
  models: [{ id: "local-default", kind: "local", available: true }, { id: "local-second", kind: "local", available: false }, { id: "cloud-strong", kind: "cloud", available: true }],
  pi_version: PI_PIN, model_server: { name: "Example model server", version: "2.3.0", up: true }, limits: { runtime_cap_s: 21_600 },
};
const dirWith = (reg: unknown | string | null) => {
  const dir = mkdtempSync(join(tmpdir(), "kinas-lab-"));
  const paths = { runnerDir: join(dir, "runner") };
  mkdirSync(paths.runnerDir, { recursive: true });
  if (reg !== null) writeFileSync(registryFile(paths), typeof reg === "string" ? reg : JSON.stringify(reg));
  return { dir, paths, done: () => rmSync(dir, { recursive: true, force: true }) };
};

describe("the cloud sign-in, as Hermes's refresh-free helper tells it (test 19; PRD rule 17)", () => {
  test("days left are the whole days to the grant's end, rounded up, and never below zero", () => {
    const at = (ms: number) => normalizeLogin({ logged_in: true, grant_expires_at: iso(NOW + ms), relogin_required: false, has_refresh_token: true }, NOW);
    expect(at(22 * DAY)).toEqual({ state: "signed-in", daysLeft: 22, relogin: false });
    expect(at(22 * DAY - 1)).toMatchObject({ daysLeft: 22 });
    expect(at(22 * DAY + 1)).toMatchObject({ daysLeft: 23 });
    expect(at(0)).toMatchObject({ daysLeft: 0 });
    expect(at(-5 * DAY)).toMatchObject({ daysLeft: 0 });
  });

  test("the alert is on at exactly 7 days and 0 days, and off at 8: the check carries it", () => {
    const check = (days: number) => loginCheck({ state: "signed-in", daysLeft: days, relogin: false });
    expect(LOGIN_ALERT_DAYS).toBe(7);
    expect(check(8)).toEqual({ id: "cloud-login", ok: true, why: null, version: null });
    expect(check(7)).toMatchObject({ ok: false, why: "the cloud sign-in ends in 7 days" });
    expect(check(1)).toMatchObject({ ok: false, why: "the cloud sign-in ends in 1 day" });
    expect(check(0)).toMatchObject({ ok: false, why: "the cloud sign-in ends today" });
  });

  test("signed out, a sign-in to be done again, an end that cannot be read and an answer that is not one are each a failed check with their own words", () => {
    expect(loginCheck(normalizeLogin({ logged_in: false }, NOW))).toMatchObject({ ok: false, why: "not signed in to the cloud provider" });
    expect(loginCheck(normalizeLogin({ logged_in: false, relogin_required: true }, NOW))).toMatchObject({ ok: false, why: "the cloud sign-in has to be done again" });
    expect(loginCheck(normalizeLogin({ logged_in: true, grant_expires_at: iso(NOW + 20 * DAY), relogin_required: true }, NOW))).toMatchObject({ ok: false, why: "the cloud sign-in has to be done again" });
    expect(loginCheck(normalizeLogin({ logged_in: true, grant_expires_at: null }, NOW))).toMatchObject({ ok: false, why: "signed in, but when the sign-in ends could not be read" });
    expect(loginCheck(normalizeLogin({ logged_in: true, grant_expires_at: "not a time" }, NOW))).toMatchObject({ ok: false, why: "signed in, but when the sign-in ends could not be read" });
    for (const junk of [null, "x", 3, [], { logged_in: "yes" }, {}]) expect(loginCheck(normalizeLogin(junk, NOW)), JSON.stringify(junk)).toMatchObject({ ok: false, why: "the cloud sign-in could not be read" });
  });

  test("the reading's days are a number only when signed in with a readable end; otherwise the word unknown", () => {
    expect(loginDays(normalizeLogin({ logged_in: true, grant_expires_at: iso(NOW + 5 * DAY) }, NOW))).toBe(5);
    expect(loginDays(normalizeLogin({ logged_in: true }, NOW))).toBe("unknown");
    expect(loginDays(normalizeLogin({ logged_in: false, grant_expires_at: iso(NOW + 5 * DAY) }, NOW))).toBe("unknown");
    expect(loginDays({ state: "unreadable" })).toBe("unknown");
  });

  test("the call is one fixed argv that prints four fields and no token, and with no interpreter it is not-installed, never run", async () => {
    expect(argvOf({ call: "login" })).toEqual(["-I", "-c", LOGIN_SCRIPT]);
    expect(LOGIN_SCRIPT).toContain("get_nous_auth_status_local");
    expect(LOGIN_SCRIPT).not.toMatch(/get_auth_status\b|resolve_nous|"access_token"|"refresh_token"|"agent_key|"key_id"/);
    const k = kanbanRunner({ bin: "/nonexistent/hermes", hermesHome: tmpdir(), path: "/usr/bin:/bin" }, tmpdir());
    expect(await k.run({ call: "login" })).toEqual({ ok: false, why: "not-installed" });
  });

  test("the interpreter is the one the launcher's first line names, when that is an absolute path to a file; otherwise none", () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-launch-"));
    try {
      const py = join(dir, "python3");
      writeFileSync(py, "");
      chmodSync(py, 0o755);
      const mk = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
      expect(launcherPython(mk("good", `#!${py}\nimport x\n`))).toBe(py);
      const link = join(dir, "link");
      symlinkSync(join(dir, "good"), link);
      expect(launcherPython(link)).toBe(py);
      expect(launcherPython(mk("env", "#!/usr/bin/env python3\n"))).toBeUndefined();
      expect(launcherPython(mk("gone", `#!${join(dir, "nope")}\n`))).toBeUndefined();
      expect(launcherPython(mk("args", `#!${py} -E\n`))).toBeUndefined();
      expect(launcherPython(mk("plain", "echo hi\n"))).toBeUndefined();
      expect(launcherPython(join(dir, "missing"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the runner's registry file as the companion reads it", () => {
  test("a good file gives the models with the runner's default; a stale one lists them all as not available", () => {
    const w = dirWith(REG);
    try {
      const fresh = readRegistry(w.paths, NOW);
      expect(fresh).toMatchObject({ state: "ok", fresh: true });
      expect(modelsOf(fresh)).toEqual([
        { id: "local-default", kind: "local", default: true, available: true }, { id: "local-second", kind: "local", default: false, available: false }, { id: "cloud-strong", kind: "cloud", default: false, available: true },
      ]);
      const stale = readRegistry(w.paths, NOW + REGISTRY_FRESH_MS + 10_001);
      expect(stale).toMatchObject({ state: "ok", fresh: false });
      expect(modelsOf(stale).every((m) => !m.available)).toBe(true);
      expect(readRegistry(w.paths, REG.at - REGISTRY_FRESH_MS - 1)).toMatchObject({ fresh: false });
    } finally {
      w.done();
    }
  });

  test("no file is missing, and a file that is not exactly the shape is damaged; neither gives a model", () => {
    for (const [name, text, want] of [["none", null, "missing"], ["not json", "{x", "damaged"], ["an extra key", JSON.stringify({ ...REG, path: "/x" }), "damaged"], ["a default that is not a model", JSON.stringify({ ...REG, default: "nobody" }), "damaged"]] as const) {
      const w = dirWith(text);
      try {
        const r = readRegistry(w.paths, NOW);
        expect(r.state, name).toBe(want);
        expect(modelsOf(r), name).toEqual([]);
      } finally {
        w.done();
      }
    }
  });
});

describe("the limits and the checks the lab's own files give", () => {
  test("the limits are the engine's own numbers and the runner's cap in minutes, or unknown with no runner report", () => {
    expect(limitsOf({ state: "ok", registry: REG, fresh: true })).toEqual({ local_sessions: 1, corrections: 2, stuck_minutes: 10, longest_task_minutes: 360 });
    expect(limitsOf({ state: "ok", registry: { ...REG, limits: { runtime_cap_s: null } }, fresh: true }).longest_task_minutes).toBe("unknown");
    expect(limitsOf({ state: "missing" })).toEqual({ local_sessions: 1, corrections: 2, stuck_minutes: 10, longest_task_minutes: "unknown" });
  });

  test("a healthy runner gives three passing checks with the releases; each fault fails its own check with its own words", () => {
    const ok = runnerChecks({ state: "ok", registry: REG, fresh: true }, NOW);
    expect(ok).toEqual([
      { id: "runner", ok: true, why: null, version: null },
      { id: "worker-harness", ok: true, why: null, version: PI_PIN },
      { id: "model-server", ok: true, why: null, version: "2.3.0" },
    ]);
    const by = (over: Partial<RunnerRegistry>, fresh = true) => Object.fromEntries(runnerChecks({ state: "ok", registry: { ...REG, ...over }, fresh }, NOW).map((c) => [c.id, c]));
    expect(by({ pi_version: "0.99.0" })["worker-harness"]).toMatchObject({ ok: false, why: `release 0.99.0 is not the pinned ${PI_PIN}`, version: "0.99.0" });
    expect(by({ pi_version: null })["worker-harness"]).toMatchObject({ ok: false, why: "the worker harness's release could not be read", version: null });
    expect(by({ model_server: { name: "S", version: null, up: false } })["model-server"]).toMatchObject({ ok: false, why: "the model server is not answering" });
    expect(by({ model_server: { name: "S", version: null, up: null } })["model-server"]).toMatchObject({ ok: false, why: "whether the model server answers could not be read" });
    expect(by({ at: NOW - 5 * 60_000 }, false)["runner"]).toMatchObject({ ok: false, why: "the runner has not reported for 5 min" });
  });

  test("with no registry the three checks fail and say the runner has not reported, never absent", () => {
    for (const [r, why] of [[{ state: "missing" }, "the runner has not reported yet"], [{ state: "damaged" }, "the runner's report could not be read"]] as const) {
      const c = runnerChecks(r, NOW);
      expect(c.map((x) => x.id)).toEqual(["runner", "worker-harness", "model-server"]);
      expect(c.every((x) => !x.ok && x.version === null)).toBe(true);
      expect(c[0]!.why).toBe(why);
    }
  });
});

describe("the graphics card, as nvidia-smi prints it", () => {
  test("is one line: the name, the load and the memory in gigabytes; anything else is none", () => {
    expect(gpuLine("Example GPU, 72, 4096, 6144\n")).toBe("Example GPU · 72 % · 4 of 6 GB");
    expect(gpuLine("Example GPU, 0, 1536, 6144")).toBe("Example GPU · 0 % · 1.5 of 6 GB");
    expect(gpuLine("Example GPU, 130, 10, 6144")).toContain("· 100 %");
    for (const bad of ["", "Example GPU, 72, 4096", "Example GPU, x, 4096, 6144", ", 72, 4096, 6144", "Example GPU, 72, 4096, 0", "Example\u0007GPU, 72, 4096, 6144", "No devices were found"]) expect(gpuLine(bad), bad).toBeNull();
  });

  test("is asked with one fixed argument list, and a missing or failing tool, or one that throws, is none", async () => {
    let seen: string[] = [];
    const ok = (async (cmd: string[]) => ((seen = cmd), { ok: true, code: 0, stdout: "Example GPU, 5, 100, 6000\n", stderr: "", timedOut: false, error: null })) as never;
    expect(await readGpu(ok)).toBe("Example GPU · 5 % · 0.1 of 5.9 GB");
    expect(seen[0]).toBe("nvidia-smi");
    expect(await readGpu((async () => ({ ok: false, code: 9, stdout: "Example GPU, 5, 100, 6000", stderr: "", timedOut: false, error: null })) as never)).toBeNull();
    expect(await readGpu((async () => { throw new Error("no"); }) as never)).toBeNull();
  });
});
