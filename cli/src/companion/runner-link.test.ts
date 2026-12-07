import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProc, HOST_NS, SANDBOX_NS, type FakeProc } from "./fake-proc.ts";
import { companionPaths } from "./paths.ts";
import { BOX_ENV_NAMES, PROOF_NAMES, REQUIRED_FLAGS, parseSandboxRecord, runnerCheck } from "./runner-link.ts";
import { NOW, UID, MARKER, RUNNER, TICKS, WT, TEMP, GIT, BRIDGE, PI_SHAPE, TESTS_SHAPE, ROLES, PI_CMD, GOOD_ENV, record, fill, piArgv, tree, idleTree } from "./runner-link.test-support.ts";

// Build spec test 21: `runnerCheck` passes for a recorded /proc tree with bubblewrap flags, the dedicated user and a clean
// environment, and fails for each of: no bubblewrap, wrong user, a key in the environment, a different flag set. Everything here
// is made up: the paths, the marker, the numbers.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig(rec: unknown, procs: FakeProc[], opts: { runStartedAt?: number | null; now?: number; uid?: number; recordText?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kinas-runner-link-"));
  dirs.push(dir);
  const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
  mkdirSync(paths.runnerDir, { recursive: true });
  if (rec !== null) writeFileSync(join(paths.runnerDir, "pi-local.sandbox.json"), opts.recordText ?? JSON.stringify(rec));
  fakeProc(paths.proc, procs, UID);
  return runnerCheck({ paths, uid: opts.uid ?? UID, home: join(dir, "home"), now: opts.now ?? NOW, lane: "pi-local", runStartedAt: opts.runStartedAt === undefined ? NOW - 600_000 : opts.runStartedAt });
}
const fails = (r: ReturnType<typeof rig>, words: RegExp) => {
  expect(r.ok).toBe(false);
  expect(r.ok === false && r.why).toMatch(words);
};

describe("a proven sandbox with a live box (test 21)", () => {
  test("passes for the runner's own bubblewrap, Pi and bridge inside it, a clean environment and the dedicated user", () => {
    const r = rig(record(), tree());
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.note).toMatch(/running/);
  });

  test("passes with no box running at all: between cards the record is what there is", () => {
    const r = rig(record(), idleTree(), { runStartedAt: null });
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.note).toMatch(/no box/);
  });

  test("passes while a short-lived tests box runs beside it, and with the tests box alone", () => {
    const testsArgv = ["/usr/bin/bwrap", ...fill(TESTS_SHAPE, ["/usr/bin/python3", "-m", "unittest"])];
    const extra: FakeProc[] = [{ pid: 4200, ppid: RUNNER, exe: "/usr/bin/bwrap", cmdline: testsArgv }, { pid: 4201, ppid: 4200, exe: "/usr/bin/bwrap", cmdline: testsArgv, ns: SANDBOX_NS }, { pid: 4202, ppid: 4201, exe: "/usr/bin/python3", cmdline: ["python3", "-m", "unittest"], env: GOOD_ENV, ns: SANDBOX_NS }];
    expect(rig(record(), [...tree(), ...extra])).toMatchObject({ ok: true });
    expect(rig(record(), [tree()[0]!, ...extra])).toMatchObject({ ok: true });
  });

  test("an environment that the box cannot read is passed on its command line alone, and says so", () => {
    const r = rig(record(), tree({ piNoEnviron: true }));
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.note).toMatch(/command line/);
  });

  test("the names a shell adds by itself are not keys", () => {
    expect(rig(record(), tree({ piEnv: { ...GOOD_ENV, PWD: "/work", OLDPWD: "/", SHLVL: "0", _: "/usr/bin/x" } }))).toMatchObject({ ok: true });
  });
});

describe("what a record must say before it is believed", () => {
  test("no record, an unreadable one, another version and an unknown field each fail with one line", () => {
    fails(rig(null, idleTree()), /no sandbox record/);
    fails(rig(record(), idleTree(), { recordText: "{not json" }), /cannot be read/);
    fails(rig({ ...record(), v: 2 }, idleTree()), /sandbox record/);
    fails(rig({ ...record(), extra: 1 }, idleTree()), /sandbox record/);
    const { runner: _gone, ...noRunner } = record();
    fails(rig(noRunner, idleTree()), /sandbox record/);
  });

  test("an unproven record fails and says the runner's own reason", () => {
    const r = rig(record({ proven_at: null, why: "pi.net-model-reachable failed: no answer" }), idleTree());
    fails(r, /pi\.net-model-reachable failed: no answer/);
  });

  test("a proof that is missing a control, or holds a failed one, is refused though the record says proven", () => {
    const drop = PROOF_NAMES[7]!;
    fails(rig(record({ proof: PROOF_NAMES.filter((n) => n !== drop).map((name) => ({ name, ok: true })) }), idleTree()), /proof/);
    fails(rig(record({ proof: PROOF_NAMES.map((name) => ({ name, ok: name !== drop })) }), idleTree()), /proof/);
    fails(rig(record({ proof: [...PROOF_NAMES, PROOF_NAMES[0]!].map((name) => ({ name, ok: true })) }), idleTree()), /proof/);
    fails(rig(record({ why: "still fine" }), idleTree()), /why/);
  });

  test("the proof names are the thirty-two the runner proves, and the environment names the box may hold are Kinas's own", () => {
    expect(PROOF_NAMES.length).toBe(32);
    expect(new Set(PROOF_NAMES).size).toBe(32);
    expect([...BOX_ENV_NAMES].sort()).toEqual(["HOME", "LANG", "PATH", "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PWD", "PYTHONDONTWRITEBYTECODE"]);
    fails(rig(record({ env_allow: ["PATH", "OPENAI_API_KEY"] }), idleTree()), /env_allow/);
  });

  // The runner's own parser says the same, but a record that lies about what a box is must not be believed because the runner's parser is weak.
  test("a shape that lacks any required flag, or holds a forbidden one, is refused by Kinas whatever the runner accepted", () => {
    for (const flag of REQUIRED_FLAGS) {
      const weak = PI_SHAPE.filter((a) => a !== flag);
      fails(rig(record({ boxes: { pi: weak, tests: TESTS_SHAPE } }), idleTree()), /boxes\.pi.*required/);
      fails(rig(record({ boxes: { pi: PI_SHAPE, tests: TESTS_SHAPE.filter((a) => a !== flag) } }), idleTree()), /boxes\.tests.*required/);
    }
    for (const flag of ["--share-net", "--unshare-all", "--dev-bind", "--dev-bind-try", "--bind-try", "--cap-add", "--overlay", "--tmpfs", "--perms", "--bind-fd"]) {
      fails(rig(record({ boxes: { pi: [...PI_SHAPE.slice(0, 5), flag, ...PI_SHAPE.slice(5)], tests: TESTS_SHAPE } }), idleTree()), /not allowed/);
    }
    fails(rig(record({ boxes: { pi: PI_SHAPE.filter((a, i) => !(a === "--cap-drop" || PI_SHAPE[i - 1] === "--cap-drop")), tests: TESTS_SHAPE } }), idleTree()), /cap-drop/);
    fails(rig(record({ boxes: { pi: PI_SHAPE.filter((a, i) => !(a === "--remount-ro" && PI_SHAPE[i + 1] === "/") && !(a === "/" && PI_SHAPE[i - 1] === "--remount-ro")), tests: TESTS_SHAPE } }), idleTree()), /remount-ro/);
  });

  test("a shape may bind writable only the worktree and the temp folder, and the tests box has no bridge, git folder or socat", () => {
    const bind = [...PI_SHAPE];
    bind[PI_SHAPE.indexOf("<temp>")] = "/home/example";
    fails(rig(record({ boxes: { pi: bind, tests: TESTS_SHAPE } }), idleTree()), /writable/);
    const withBridge = [...TESTS_SHAPE.slice(0, -3), "--ro-bind", "<bridge>", "/run/kinas", ...TESTS_SHAPE.slice(-3)];
    fails(rig(record({ boxes: { pi: PI_SHAPE, tests: withBridge } }), idleTree()), /tests/);
    fails(rig(record({ boxes: { pi: PI_SHAPE.filter((a) => a !== "<bridge>"), tests: TESTS_SHAPE } }), idleTree()), /bridge/);
  });

  test("the hostname must be the marker, and the marker must be a plain word", () => {
    const named = [...PI_SHAPE];
    named[named.indexOf("<marker>")] = "box";
    fails(rig(record({ boxes: { pi: named, tests: TESTS_SHAPE } }), idleTree()), /hostname/);
    fails(rig(record({ marker: "has space" }), idleTree()), /marker/);
  });

  test("the parser hands back the record it was given, and nothing else", () => {
    const parsed = parseSandboxRecord(JSON.parse(JSON.stringify(record())));
    expect("refused" in parsed).toBe(false);
    expect(parsed).toEqual(record());
  });
});

describe("the runner that proved is the runner that runs", () => {
  test("a runner that is not running, one that restarted, one with another user, and a record with no start time all fail", () => {
    fails(rig(record(), []), /not running/);
    fails(rig(record({ runner: { pid: RUNNER, uid: UID, start_ticks: TICKS + 1, started_at: NOW } }), tree()), /not the one that proved/);
    fails(rig(record({ runner: { pid: RUNNER, uid: UID, start_ticks: 0, started_at: NOW } }), tree()), /does not say when its runner started/);
    fails(rig(record({ runner: { pid: RUNNER, uid: 0, start_ticks: TICKS, started_at: NOW } }), tree()), /user/);
    fails(rig(record(), tree(), { uid: 1002 }), /not running|user/);
  });

  test("a bubblewrap that carries the marker but was not started by the runner fails", () => {
    const procs = tree();
    procs[1]!.ppid = 1;
    fails(rig(record(), procs), /not started by the runner/);
  });
});

describe("the live box is the box that was proven (negative controls)", () => {
  test("no bubblewrap: a process carrying the marker that is not bubblewrap fails, and so does a Pi with none above it", () => {
    const sh = tree();
    sh[1]!.exe = "/usr/bin/sh";
    sh[2]!.exe = "/usr/bin/sh";
    fails(rig(record(), sh), /not bubblewrap/);
    const bare: FakeProc[] = [tree()[0]!, { pid: 4300, ppid: RUNNER, exe: "/opt/node/bin/node", cmdline: PI_CMD, env: GOOD_ENV }];
    fails(rig(record(), bare), /outside the box/);
    const sandboxedButUnmarked: FakeProc[] = [tree()[0]!, { pid: 4300, ppid: 1, exe: "/opt/node/bin/node", cmdline: PI_CMD, env: GOOD_ENV, ns: SANDBOX_NS }];
    fails(rig(record(), sandboxedButUnmarked), /outside the box/);
  });

  test("a different flag set fails, whichever flag it is", () => {
    for (const flag of REQUIRED_FLAGS.filter((f) => f !== "--remount-ro")) {
      const argv = piArgv().filter((a) => a !== flag);
      fails(rig(record(), tree({ argv })), /box/);
    }
    const share = piArgv();
    share.splice(share.indexOf("--unshare-net"), 1, "--share-net");
    fails(rig(record(), tree({ argv: share })), /box/);
    const extra = piArgv();
    extra.splice(extra.indexOf("--"), 0, "--cap-add", "CAP_SYS_ADMIN");
    fails(rig(record(), tree({ argv: extra })), /box/);
    const weak = piArgv();
    weak[weak.indexOf("--chdir") + 1] = "/";
    fails(rig(record(), tree({ argv: weak })), /box/);
    fails(rig(record(), tree({ argv: piArgv().filter((a) => a !== "kinas-box") })), /box/);
  });

  test("a command that is not an absolute program fails", () => {
    const argv = [...piArgv().slice(0, -PI_CMD.length), "node", "cli.js"];
    fails(rig(record(), tree({ argv })), /box/);
  });

  test("a role that holds another value in one place than in another fails", () => {
    const argv = piArgv();
    const at = argv.lastIndexOf(WT);
    argv[at] = "/work/example/wt-ffffffff";
    fails(rig(record(), tree({ argv })), /worktree/);
  });

  test("a role value outside what the runner proved for it fails", () => {
    fails(rig(record(), tree({ argv: piArgv({ worktree: "/work/example/other" }) })), /worktree/);
    fails(rig(record(), tree({ argv: piArgv({ bridge: "/tmp/anything" }) })), /bridge/);
    fails(rig(record(), tree({ argv: piArgv({ marker: "kinas-pi-local-4001-other" }) })), /not running|marker|box/);
  });

  test("a key in the box's environment fails: on the command line, and in a process that can be read", () => {
    const argv = piArgv();
    argv.splice(argv.indexOf("--"), 0, "--setenv", "OPENAI_API_KEY", "sk-not-a-real-key");
    const onCommandLine = rig(record(), tree({ argv }));
    fails(onCommandLine, /sets OPENAI_API_KEY/);
    expect(JSON.stringify(onCommandLine)).not.toContain("sk-not-a-real-key");
    const live = rig(record(), tree({ piEnv: { ...GOOD_ENV, GITHUB_TOKEN: "ghp_not_a_real_token" } }));
    fails(live, /GITHUB_TOKEN/);
    expect(JSON.stringify(live)).not.toContain("ghp_not_a_real_token");
  });

  test("a Pi that is not the runner's user is not seen, and a record for another user fails", () => {
    fails(rig(record({ runner: { pid: RUNNER, uid: 1002, start_ticks: TICKS, started_at: NOW } }), tree()), /user/);
  });
});

describe("what the box may write is Kinas's rule, not the record's", () => {
  test("a role pattern that would match the root, the home, the runner's folder or Hermes's home fails before any box is looked at", () => {
    for (const worktree of ["^.*$", "^/.*$", "^/work/.*$|^/$", "^(?:/work/example/wt-[0-9a-f]{8}|/)$"]) {
      fails(rig(record({ roles: { ...ROLES, worktree } }), idleTree(), { runStartedAt: null }), /worktree.*too wide|worktree/);
    }
    fails(rig(record({ roles: { ...ROLES, temp: "^/.*$" } }), idleTree(), { runStartedAt: null }), /temp/);
    fails(rig(record({ roles: { ...ROLES, gitdir: "^.*\\.ssh.*$" } }), idleTree(), { runStartedAt: null }), /gitdir/);
  });

  // Patterns that let the probes through, so it is the live rule that has to stop the bind.
  test("a live writable bind of a top-level folder or a path with .. fails even where the record's pattern lets it through", () => {
    const loose = { ...ROLES, worktree: "^/work/example/wt-[0-9a-f]{8}$|^/home$|^/work/example/\\.\\.$" };
    for (const where of ["/home", "/work/example/.."]) {
      const argv = piArgv({ worktree: where });
      fails(rig(record({ roles: loose }), tree({ argv })), /writable bind/);
    }
    expect(rig(record({ roles: loose }), tree())).toMatchObject({ ok: true });
  });

  test("a live writable bind inside the runner's folder, Hermes's home, the companion's state or the home fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-runner-link-"));
    dirs.push(dir);
    const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const inside of [join(paths.runnerDir, "sub"), join(paths.hermesHome, "sub"), join(paths.state, "sub"), join(dir, "home", "sub")]) {
      mkdirSync(paths.runnerDir, { recursive: true });
      writeFileSync(join(paths.runnerDir, "pi-local.sandbox.json"), JSON.stringify(record({ roles: { ...ROLES, worktree: `^${esc(inside)}$` } })));
      fakeProc(paths.proc, tree({ argv: piArgv({ worktree: inside }) }), UID);
      const r = runnerCheck({ paths, uid: UID, home: join(dir, "home"), now: NOW, lane: "pi-local", runStartedAt: NOW - 1000 });
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.why).toMatch(/writable bind/);
    }
  });
});

describe("the rest of what a record and a process list can get wrong", () => {
  test("a record for another lane than the one asked about fails", () => {
    fails(rig(record({ lane: "pi-cloud" }), idleTree(), { runStartedAt: null }), /another lane/);
  });

  test("a proof that never goes stale is refused: the limit is a second to a week", () => {
    fails(rig(record({ reprove_after_s: 8 * 86_400 }), idleTree(), { runStartedAt: null }), /reprove_after_s/);
    fails(rig(record({ reprove_after_s: 0 }), idleTree(), { runStartedAt: null }), /reprove_after_s/);
    expect(rig(record({ reprove_after_s: 7 * 86_400 }), idleTree(), { runStartedAt: null })).toMatchObject({ ok: true });
  });

  test("a marker pattern that does not match the marker fails", () => {
    fails(rig(record({ roles: { ...ROLES, marker: "^kinas-other$" } }), idleTree(), { runStartedAt: null }), /roles\.marker/);
  });

  test("a second bubblewrap under the runner that does not carry the marker fails, though no Pi is in it", () => {
    const stray: FakeProc[] = [...tree(), { pid: 4500, ppid: RUNNER, exe: "/usr/bin/bwrap", cmdline: ["/usr/bin/bwrap", "--unshare-user", "--", "/bin/true"] }];
    fails(rig(record(), stray), /does not carry the proven marker \(pid 4500\)/);
  });

  test("a Pi inside the marked box but in the host's pid namespace fails", () => {
    const procs = tree();
    procs[3]!.ns = HOST_NS;
    fails(rig(record(), procs), /pid 4102.*outside the box/);
  });

  test("the runner's own environment is not the box's: it may hold what it likes", () => {
    const procs = tree();
    procs[0]!.env = { HERMES_HOME: "/x", SOME_RUNNER_SETTING: "1" };
    expect(rig(record(), procs)).toMatchObject({ ok: true });
  });

  test("a live writable bind of a folder that holds the runner's, Hermes's and the companion's folders fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "kinas-runner-link-"));
    dirs.push(dir);
    const paths = companionPaths({ KINAS_COMPANION_ROOT: dir }, dir);
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&");
    mkdirSync(paths.runnerDir, { recursive: true });
    writeFileSync(join(paths.runnerDir, "pi-local.sandbox.json"), JSON.stringify(record({ roles: { ...ROLES, worktree: `^${esc(dir)}$` } })));
    fakeProc(paths.proc, tree({ argv: piArgv({ worktree: dir }) }), UID);
    const r = runnerCheck({ paths, uid: UID, home: join(dir, "home"), now: NOW, lane: "pi-local", runStartedAt: NOW - 1000 });
    expect(r.ok === false && r.why).toMatch(/writable bind/);
  });
});

describe("an unboxed Pi", () => {
  test("a Pi in the host's namespace under the runner fails, as does one in another namespace with no marked box above it", () => {
    const bare: FakeProc[] = [...tree(), { pid: 4400, ppid: RUNNER, exe: "/opt/node/bin/node", cmdline: [...PI_CMD, "--no-extensions"], env: GOOD_ENV, ns: HOST_NS }];
    fails(rig(record(), bare), /pid 4400.*outside the box/);
    const orphan: FakeProc[] = [...tree(), { pid: 4401, ppid: 1, exe: "/opt/node/bin/node", cmdline: PI_CMD, env: GOOD_ENV, ns: SANDBOX_NS }];
    fails(rig(record(), orphan), /pid 4401.*outside the box/);
  });

  test("a Pi whose parent chain reaches the marked box through other processes is inside it", () => {
    const deeper: FakeProc[] = [...tree(), { pid: 4410, ppid: 4103, exe: "/bin/sh", cmdline: ["sh"], env: GOOD_ENV, ns: SANDBOX_NS }, { pid: 4411, ppid: 4410, exe: "/opt/node/bin/node", cmdline: PI_CMD, env: GOOD_ENV, ns: SANDBOX_NS }];
    expect(rig(record(), deeper)).toMatchObject({ ok: true });
  });
});

describe("how old a proof may be", () => {
  const AFTER = 21_600_000;
  test("idle: fresh up to the limit, stale after it, and never dated in the future", () => {
    const at = (proven_at: number) => rig(record({ proven_at }), idleTree(), { runStartedAt: null });
    expect(at(NOW - AFTER)).toMatchObject({ ok: true });
    fails(at(NOW - AFTER - 1), /stale/);
    fails(at(NOW + 1), /future|clock/);
  });

  test("in flight: the proof must come before the run began and within the limit of it, and the answer says which rule applied", () => {
    const run = NOW - 600_000;
    const at = (proven_at: number) => rig(record({ proven_at }), tree(), { runStartedAt: run });
    const ok = at(run - 1);
    expect(ok).toMatchObject({ ok: true });
    expect(ok.ok && ok.rule).toBe("in-flight");
    expect(at(run)).toMatchObject({ ok: true });
    expect(at(run - AFTER)).toMatchObject({ ok: true });
    fails(at(run - AFTER - 1), /stale/);
    fails(at(run + 1), /after the run began/);
  });

  test("a card running longer than the limit is still proven by a proof from before it began", () => {
    const run = NOW - 2 * AFTER;
    const r = rig(record({ proven_at: run - 1000 }), tree(), { runStartedAt: run });
    expect(r).toMatchObject({ ok: true, rule: "in-flight" });
  });

  test("idle names its own rule", () => {
    const r = rig(record(), idleTree(), { runStartedAt: null });
    expect(r.ok && r.rule).toBe("idle");
  });
});
