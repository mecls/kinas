import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectEngine } from "./engine.ts";
import { companionPaths } from "./paths.ts";

// ADR 0041: a companion is one engine by detection, never by setting; ambiguity refuses.
function root(opts: { hermes?: boolean; firstmate?: boolean; hermesNotExecutable?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "kinas-engine-"));
  const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
  if (opts.hermes) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(paths.hermes, "#!/bin/sh\n");
    chmodSync(paths.hermes, opts.hermesNotExecutable ? 0o600 : 0o755);
  }
  if (opts.firstmate) {
    mkdirSync(join(paths.home, "bin"), { recursive: true });
    writeFileSync(join(paths.home, "bin", "fm-fleet-snapshot.sh"), "#!/bin/sh\n");
  }
  return { dir, paths };
}

describe("which engine this companion is", () => {
  test.each([
    [{ hermes: true }, "hermes"],
    [{ firstmate: true }, "firstmate"],
    [{}, "none"],
    [{ hermes: true, firstmate: true }, "ambiguous"],
  ] as const)("%j is %s", (opts, want) => {
    const r = root(opts);
    try {
      expect(detectEngine(r.paths)).toBe(want);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });

  test("a launcher that cannot be run is not an engine", () => {
    const r = root({ hermes: true, hermesNotExecutable: true });
    try {
      expect(detectEngine(r.paths)).toBe("none");
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });

  test("the launcher and the reading file are the user's own, under the user's home on a machine and under the test root in a test", () => {
    const paths = companionPaths({}, "/home/example-user");
    expect(paths.hermes).toBe("/home/example-user/.local/bin/hermes");
    expect(paths.engineReading).toBe("/home/example-user/.local/state/kinas/engine-reading.json");
    expect(paths.runnerDir).toBe("/home/example-user/.local/state/kinas/runner");
    const named = companionPaths({ KINAS_HERMES_BIN: "/opt/example/hermes", KINAS_HERMES_HOME: "/opt/example/hermes-home" }, "/home/example-user");
    expect(named.hermes).toBe("/opt/example/hermes");
    expect(named.hermesHome).toBe("/opt/example/hermes-home");
    const t = companionPaths({ KINAS_COMPANION_ROOT: "/tmp/example-root", KINAS_HERMES_BIN: "/opt/elsewhere/hermes" }, "/home/example-user");
    expect(t.hermes.startsWith("/tmp/example-root/")).toBe(true);
  });
});
