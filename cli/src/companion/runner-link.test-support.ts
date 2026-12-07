// Tests only: a made-up sandbox record and the /proc tree of a runner with its box, shared by runner-link's and engine-run's tests. Every path,
// marker and number here is invented.

import { SANDBOX_NS, type FakeProc } from "./fake-proc.ts";
import { PROOF_NAMES, type SandboxRecord } from "./runner-link.ts";

export const NOW = 1_796_648_600_000;
export const UID = 1001;
export const MARKER = "kinas-pi-local-4001-mxddq1vm";
export const RUNNER = 4001;
export const TICKS = 5_000_123;
export const WT = "/work/example/wt-0a1b2c3d";
export const TEMP = "/work/example/box-0a1b2c3d";
export const GIT = "/repos/example/.git";
export const BRIDGE = "/work/example/bridge-pi-local";

export const COMMON_TOP = [
  "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup", "--unshare-net", "--die-with-parent", "--new-session",
  "--cap-drop", "ALL", "--disable-userns", "--clearenv", "--hostname", "<marker>",
  "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev",
  "--bind", "<temp>", "/tmp", "--bind", "<worktree>", "<worktree>",
];
export const COMMON_END = ["--remount-ro", "/dev", "--remount-ro", "/", "--chdir", "<worktree>"];
export const SETENV = ["--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp/home", "--setenv", "LANG", "C.UTF-8"];
export const PI_SHAPE = [
  ...COMMON_TOP, "--ro-bind", "<gitdir>", "<gitdir>", "--ro-bind", "/work/example/empty", "<gitdir>/config", "--ro-bind", "<bridge>", "/run/kinas",
  ...COMMON_END, ...SETENV, "--", "/bin/sh", "-c", 'socat TCP-LISTEN:8000,fork UNIX-CONNECT:/run/kinas/model.sock & exec "$@"', "kinas-box", "<command...>",
];
export const TESTS_SHAPE = [...COMMON_TOP, ...COMMON_END, ...SETENV, "--", "<command...>"];

export const ROLES = {
  worktree: "^/work/example/wt-[0-9a-f]{8}$",
  gitdir: "^/repos/example/\\.git$",
  temp: "^/work/example/box-[0-9a-f]{8}$",
  bridge: "^/work/example/bridge-[a-z-]+$",
  marker: `^${MARKER}$`,
};

export const record = (over: Partial<SandboxRecord> = {}): SandboxRecord => ({
  v: 1, lane: "pi-local", runner: { pid: RUNNER, uid: UID, start_ticks: TICKS, started_at: NOW - 3_600_000 },
  proven_at: NOW - 1_000_000, reprove_after_s: 21_600, why: null, marker: MARKER, bwrap: "/usr/bin/bwrap",
  network: { pi: "model-only", model_port: 8000, tests: "none" }, boxes: { pi: PI_SHAPE, tests: TESTS_SHAPE }, roles: ROLES,
  env_allow: ["PATH", "HOME", "LANG"], proof: PROOF_NAMES.map((name) => ({ name, ok: true })), not_covered: ["kernel vulnerabilities: no seccomp filter"],
  ...over,
});

export const fill = (shape: string[], command: string[], v: Record<string, string> = {}): string[] => {
  const val = { marker: MARKER, worktree: WT, temp: TEMP, gitdir: GIT, bridge: BRIDGE, ...v };
  return shape.flatMap((a) => (a === "<command...>" ? command : [a.replace(/<(marker|worktree|temp|gitdir|bridge)>/g, (_, r: keyof typeof val) => val[r])]));
};
export const PI_CMD = ["/opt/node/bin/node", "/opt/pi/cli.js", "--mode", "rpc"];
export const piArgv = (v: Record<string, string> = {}) => ["/usr/bin/bwrap", ...fill(PI_SHAPE, PI_CMD, v)];
export const GOOD_ENV = { PATH: "/usr/bin:/bin", HOME: "/tmp/home", LANG: "C.UTF-8" };

/** The runner, the box's two bubblewraps, Pi and the model bridge inside it, as the host's /proc shows them. */
export function tree(over: { argv?: string[]; piEnv?: Record<string, string>; piNoEnviron?: boolean } = {}): FakeProc[] {
  const argv = over.argv ?? piArgv();
  return [
    { pid: RUNNER, ppid: 1, exe: "/opt/node/bin/node", cmdline: ["node", "/runner/main.ts"], startTicks: TICKS },
    { pid: 4100, ppid: RUNNER, exe: "/usr/bin/bwrap", cmdline: argv },
    { pid: 4101, ppid: 4100, exe: "/usr/bin/bwrap", cmdline: argv, ns: SANDBOX_NS },
    { pid: 4102, ppid: 4101, exe: "/opt/node/bin/node", cmdline: PI_CMD, env: over.piEnv ?? GOOD_ENV, ns: SANDBOX_NS, noEnviron: over.piNoEnviron },
    { pid: 4103, ppid: 4101, exe: "/usr/bin/socat", cmdline: ["socat", "TCP-LISTEN:8000,fork", "UNIX-CONNECT:/run/kinas/model.sock"], env: GOOD_ENV, ns: SANDBOX_NS },
  ];
}
export const idleTree = (): FakeProc[] => [tree()[0]!];

