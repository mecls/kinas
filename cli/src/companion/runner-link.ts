// The Hermes engine's runner and its sandbox, seen from the companion (build spec §12 slice 5, test 21; ADR 0034). The runner
// proves a bubblewrap box before it will claim a card and writes its start record, `<lane>.sandbox.json`. `runnerCheck` is the
// outside pair of eyes, in `workerCheck`'s style (worker.ts): it does not trust the record. It reads the record, then /proc, and
// says whether the Pi that is running is the box that was proven, under the runner that proved it, as the dedicated user, with a
// clean environment, in time.
//
// The rules that make a box safe are Kinas's own, written below: the flags a box must hold and may not hold, what it may write,
// which environment names it may carry. The record says what the runner built; it never decides what is acceptable. A runner
// bug that wrote a loose pattern for the worktree would otherwise be believed. Values are never read into an answer: only names.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Lane } from "@kinas/engine-contract";
import type { Paths } from "./paths.ts";
import { descendants, childrenOf, ownPidNs, readProcs, type Proc } from "./proc.ts";

/** The names a box's environment may hold: nothing that reads as a key, a token or an account. Kinas's list, not the runner's. */
export const BOX_ENV_NAMES = ["PATH", "HOME", "LANG", "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK", "PYTHONDONTWRITEBYTECODE", "PWD"] as const;
/** What a shell sets by itself when it starts a program: not a credential, and never in an argument list. */
const SHELL_NAMES = ["PWD", "OLDPWD", "SHLVL", "_"];

/** Every control the runner's proof runs, by name; a record claims a proof only with all of them, each passing. */
export const PROOF_NAMES: string[] = [
  ...(["pi", "tests"] as const).flatMap((box) =>
    [
      "argv-matches-shape", "worktree-writable", "temp-writable", "outside-write-denied", "sentinels-invisible", "mounts-as-built", "env-allow-list", "uid-and-caps", "pid-isolated",
      "net-no-internet", "net-no-other-loopback", "no-controlling-terminal", "no-nested-userns", box === "pi" ? "net-model-reachable" : "net-model-unreachable", ...(box === "pi" ? ["git-readonly"] : []),
    ].map((n) => `${box}.${n}`),
  ),
  "runner.positive-controls", "runner.dies-with-parent", "runner.kill-all-contained",
];

/** Flags both boxes must hold. */
export const REQUIRED_FLAGS = ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup", "--unshare-net", "--die-with-parent", "--new-session", "--disable-userns", "--clearenv", "--remount-ro"] as const;
/** Flags no box may hold: they share the host's network, add a capability, or open a second way to write. */
const FORBIDDEN_FLAGS = ["--share-net", "--unshare-all", "--dev-bind", "--dev-bind-try", "--bind-try", "--cap-add", "--overlay", "--overlay-src", "--tmp-overlay", "--ro-overlay", "--bind-fd", "--perms", "--tmpfs"] as const;

const ROLE_NAMES = ["worktree", "gitdir", "temp", "bridge", "marker"] as const;
type Role = (typeof ROLE_NAMES)[number];
const TOKEN = /<(worktree|gitdir|temp|bridge|marker)>/;
/** A proof older than this is not a proof, whatever the record asks: a week. */
const MAX_REPROVE_S = 7 * 86_400;

export interface SandboxRecord {
  v: 1;
  lane: "pi-local" | "pi-cloud";
  runner: { pid: number; uid: number; start_ticks: number; started_at: number };
  proven_at: number | null;
  reprove_after_s: number;
  why: string | null;
  marker: string;
  bwrap: string;
  network: { pi: "model-only"; model_port: number; tests: "none" };
  boxes: { pi: string[]; tests: string[] };
  roles: Record<Role, string>;
  env_allow: string[];
  proof: { name: string; ok: boolean }[];
  not_covered: string[];
}

class Refusal extends Error {}
const refuse = (m: string): never => {
  throw new Refusal(m);
};

function closed(v: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return refuse(`${at}: an object`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!keys.includes(k)) return refuse(`${at}: the field ${k.slice(0, 40)} is not in the record`);
  for (const k of keys) if (!(k in o)) return refuse(`${at}: the field ${k} is missing`);
  return o;
}
const whole = (v: unknown, at: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : refuse(`${at}: a whole number, 0 or more`));
const text = (v: unknown, at: string, max: number): string => (typeof v === "string" && v.length >= 1 && v.length <= max && !v.includes("\0") ? v : refuse(`${at}: text of 1 to ${max} characters`));
const list = (v: unknown, at: string, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : refuse(`${at}: a list of at most ${max}`));

function anchored(v: unknown, at: string): string {
  const s = text(v, at, 300);
  if (!s.startsWith("^") || !s.endsWith("$")) return refuse(`${at}: a pattern that starts with ^ and ends with $`);
  try {
    new RegExp(s);
  } catch {
    return refuse(`${at}: a pattern that compiles`);
  }
  return s;
}

/** What a box's argument list must hold, whatever the runner thought enough. Throws a refusal naming the first thing it lacks. */
function checkShape(box: "pi" | "tests", s: readonly string[]): void {
  const at = `boxes.${box}`;
  for (const f of REQUIRED_FLAGS) if (!s.includes(f)) refuse(`${at}: the flag ${f} is required`);
  for (const f of FORBIDDEN_FLAGS) if (s.includes(f)) refuse(`${at}: the flag ${f} is not allowed`);
  for (const dest of ["/", "/dev"]) if (!s.some((a, i) => a === "--remount-ro" && s[i + 1] === dest)) refuse(`${at}: --remount-ro ${dest} is required`);
  const cap = s.indexOf("--cap-drop");
  if (cap < 0 || s[cap + 1] !== "ALL") refuse(`${at}: --cap-drop ALL is required`);
  const host = s.indexOf("--hostname");
  if (host < 0 || s[host + 1] !== "<marker>") refuse(`${at}: the hostname must be the marker`);
  if (s[s.length - 1] !== "<command...>") refuse(`${at}: the command must come last`);
  const cut = s.indexOf("--");
  if (cut < 0) refuse(`${at}: no -- before the command`);
  for (let i = 0; i < cut; i++) {
    if (s[i] === "--bind" && !(s[i + 1] === "<temp>" || s[i + 1] === "<worktree>")) refuse(`${at}: --bind of ${String(s[i + 1]).slice(0, 40)}: only the temp directory and the worktree are writable`);
  }
  if (box === "tests" && s.some((a) => a.includes("<bridge>") || a.includes("<gitdir>") || a.includes("socat"))) refuse(`${at}: the tests' box has no bridge, no git folder and no socat`);
  if (box === "pi" && !s.some((a) => a.includes("<bridge>"))) refuse(`${at}: Pi's box needs the bridge`);
}

export function parseSandboxRecord(x: unknown): SandboxRecord | { refused: string } {
  try {
    const o = closed(x, "record", ["v", "lane", "runner", "proven_at", "reprove_after_s", "why", "marker", "bwrap", "network", "boxes", "roles", "env_allow", "proof", "not_covered"]);
    if (o.v !== 1) refuse("v: this reader knows version 1");
    if (o.lane !== "pi-local" && o.lane !== "pi-cloud") refuse("lane: pi-local or pi-cloud");
    const r = closed(o.runner, "runner", ["pid", "uid", "start_ticks", "started_at"]);
    const net = closed(o.network, "network", ["pi", "model_port", "tests"]);
    if (net.pi !== "model-only" || net.tests !== "none") refuse("network: Pi's box reaches the model only and the tests' box nothing");
    const port = whole(net.model_port, "network.model_port");
    if (port < 1 || port > 65_535) refuse("network.model_port: a port");
    const boxes = closed(o.boxes, "boxes", ["pi", "tests"]);
    const shapes = { pi: list(boxes.pi, "boxes.pi", 400).map((a, i) => text(a, `boxes.pi[${i}]`, 4000)), tests: list(boxes.tests, "boxes.tests", 400).map((a, i) => text(a, `boxes.tests[${i}]`, 4000)) };
    checkShape("pi", shapes.pi);
    checkShape("tests", shapes.tests);
    const roles = closed(o.roles, "roles", ROLE_NAMES);
    const marker = text(o.marker, "marker", 63);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(marker)) refuse("marker: letters, digits and dashes");
    const bwrap = text(o.bwrap, "bwrap", 300);
    if (!bwrap.startsWith("/")) refuse("bwrap: an absolute path");
    const reprove = whole(o.reprove_after_s, "reprove_after_s");
    if (reprove < 1 || reprove > MAX_REPROVE_S) refuse("reprove_after_s: 1 second to a week");
    const env = list(o.env_allow, "env_allow", 20).map((n, i) => text(n, `env_allow[${i}]`, 60));
    for (const n of env) if (!(BOX_ENV_NAMES as readonly string[]).includes(n)) refuse(`env_allow: ${n} is not a name this build allows`);
    const proof = list(o.proof, "proof", 80).map((p, i) => {
      const e = closed(p, `proof[${i}]`, ["name", "ok"]);
      if (typeof e.ok !== "boolean") refuse(`proof[${i}].ok: true or false`);
      return { name: text(e.name, `proof[${i}].name`, 80), ok: e.ok as boolean };
    });
    const why = o.why === null ? null : text(o.why, "why", 300);
    const provenAt = o.proven_at === null ? null : whole(o.proven_at, "proven_at");
    const names = proof.map((p) => p.name);
    if (new Set(names).size !== names.length) refuse("proof: a name twice");
    if (provenAt !== null) {
      if (why !== null) refuse("why: must be null when the sandbox is proven");
      if (names.length !== PROOF_NAMES.length || !PROOF_NAMES.every((n) => names.includes(n))) refuse("proof: a proven sandbox holds exactly the required controls");
      if (proof.some((p) => !p.ok)) refuse("proven_at: set while a control in the proof failed");
    } else if (why === null) refuse("why: one line saying why the sandbox is not proven");
    return {
      v: 1, lane: o.lane as SandboxRecord["lane"],
      runner: { pid: whole(r.pid, "runner.pid"), uid: whole(r.uid, "runner.uid"), start_ticks: whole(r.start_ticks, "runner.start_ticks"), started_at: whole(r.started_at, "runner.started_at") },
      proven_at: provenAt, reprove_after_s: reprove, why, marker, bwrap,
      network: { pi: "model-only", model_port: port, tests: "none" }, boxes: shapes,
      roles: { worktree: anchored(roles.worktree, "roles.worktree"), gitdir: anchored(roles.gitdir, "roles.gitdir"), temp: anchored(roles.temp, "roles.temp"), bridge: anchored(roles.bridge, "roles.bridge"), marker: anchored(roles.marker, "roles.marker") },
      env_allow: env, proof, not_covered: list(o.not_covered, "not_covered", 30).map((n, i) => text(n, `not_covered[${i}]`, 200)),
    };
  } catch (e) {
    if (e instanceof Refusal) return { refused: e.message };
    throw e;
  }
}

// ---- the live comparison -------------------------------------------------------------------------------------------------------

type Patterns = Record<Role, RegExp>;

/** The argument list of a live box against a proven shape: literals exactly, role tokens by their patterns and one value for a role wherever it occurs, the command last. */
function matchesShape(argv: readonly string[], shape: readonly string[], patterns: Patterns): { ok: true } | { ok: false; why: string } {
  const seen = new Map<Role, string>();
  let a = 0;
  for (let s = 0; s < shape.length; s++) {
    const want = shape[s]!;
    if (want === "<command...>") return a < argv.length && argv[a]!.startsWith("/") ? { ok: true } : { ok: false, why: "no absolute program after the flags" };
    const got = argv[a++];
    if (got === undefined) return { ok: false, why: "fewer arguments than the proven box" };
    const m = TOKEN.exec(want);
    if (m === null) {
      if (got !== want) return { ok: false, why: `argument ${a - 1} is not the proven one (${want.slice(0, 40)})` };
      continue;
    }
    const role = m[1] as Role;
    const prefix = want.slice(0, m.index);
    const suffix = want.slice(m.index + m[0].length);
    if (!got.startsWith(prefix) || !got.endsWith(suffix) || got.length <= prefix.length + suffix.length) return { ok: false, why: `argument ${a - 1} is not the ${role} place the proven box has` };
    const value = got.slice(prefix.length, got.length - suffix.length);
    if (!patterns[role].test(value)) return { ok: false, why: `the ${role} (${value.slice(0, 60)}) is not of the kind the runner proved` };
    const before = seen.get(role);
    if (before !== undefined && before !== value) return { ok: false, why: `the ${role} is two different places in one box` };
    seen.set(role, value);
  }
  return { ok: false, why: "the proven box has no command" };
}

const norm = (p: string): string => p.replace(/\/+$/, "");
const overlaps = (a: string, b: string): boolean => {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** Whether a path may be bound writable at all: absolute, spelled plainly, two folders deep, and clear of everything Kinas and the runner keep. */
function writableOk(src: string, protectedPaths: readonly string[]): boolean {
  if (!src.startsWith("/")) return false;
  const parts = src.split("/").filter((p) => p !== "");
  if (parts.length < 2 || parts.some((p) => p === ".." || p === ".")) return false;
  return !protectedPaths.some((p) => overlaps(src, p));
}

const hasPair = (cmd: readonly string[], a: string, b: string): boolean => cmd.some((x, i) => x === a && cmd[i + 1] === b);
const flagsOf = (argv: readonly string[]): readonly string[] => {
  const cut = argv.indexOf("--");
  return cut < 0 ? argv : argv.slice(0, cut);
};

export interface RunnerCheckDeps {
  paths: Pick<Paths, "runnerDir" | "proc" | "hermesHome" | "state">;
  /** The dedicated user the companion and the runner run as. */
  uid: number;
  /** That user's home: nothing of it may be written by a box. */
  home: string;
  now: number;
  lane: Lane;
  /** When the card the runner holds began its run, in ms; null when it holds none. */
  runStartedAt: number | null;
}

export type RunnerCheckResult = { ok: true; rule: "idle" | "in-flight"; note: string } | { ok: false; why: string };

const fail = (why: string): RunnerCheckResult => ({ ok: false, why: why.replace(/\s+/g, " ").slice(0, 200) });
const minutes = (ms: number): string => (ms < 3_600_000 ? `${Math.max(0, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3_600_000)} h`);

/** Whether the live process list shows the proven box and nothing else around Pi. Never returns a value of the environment, only names. */
export function runnerCheck(d: RunnerCheckDeps): RunnerCheckResult {
  let text: string;
  try {
    text = readFileSync(`${d.paths.runnerDir}/${d.lane}.sandbox.json`, "utf8");
  } catch (e) {
    return fail((e as NodeJS.ErrnoException).code === "ENOENT" ? "no sandbox record: the runner has not proven a sandbox" : "the sandbox record cannot be read");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("the sandbox record cannot be read: it is not JSON");
  }
  const rec = parseSandboxRecord(raw);
  if ("refused" in rec) return fail(`the sandbox record is refused: ${rec.refused}`);
  if (rec.lane !== d.lane) return fail("the sandbox record is for another lane");
  if (rec.proven_at === null) return fail(`the sandbox is not proven: ${rec.why ?? "no reason given"}`);

  // How old the proof may be: idle, within its limit of now; in flight, from before the run began and within the limit of that.
  const limit = rec.reprove_after_s * 1000;
  if (rec.proven_at > d.now) return fail("the sandbox proof is dated in the future: the clock is wrong");
  const rule = d.runStartedAt === null ? "idle" : "in-flight";
  if (d.runStartedAt === null) {
    if (d.now - rec.proven_at > limit) return fail(`the sandbox proof is stale: ${minutes(d.now - rec.proven_at)} old, the limit is ${minutes(limit)}`);
  } else {
    if (rec.proven_at > d.runStartedAt) return fail("the sandbox was proven after the run began: the proof must come first");
    if (d.runStartedAt - rec.proven_at > limit) return fail(`the sandbox proof was stale when the run began: ${minutes(d.runStartedAt - rec.proven_at)} old, the limit is ${minutes(limit)}`);
  }

  // What the box may write is Kinas's rule: no pattern of the record may reach the root, the home or anything Kinas and the runner keep.
  const keep = [d.paths.runnerDir, d.paths.hermesHome, d.paths.state, d.home];
  const probes = ["/", "/usr", "/etc", "/tmp", "/var", "/root", "/proc", "/dev", ...keep, `${d.home}/.ssh`, `${d.home}/.pi`, `${d.home}/.hermes`];
  const patterns = {} as Patterns;
  for (const role of ROLE_NAMES) {
    patterns[role] = new RegExp(rec.roles[role]);
    if (role === "marker") continue;
    const wide = probes.find((p) => patterns[role].test(p));
    if (wide !== undefined) return fail(`roles.${role} matches ${wide.slice(0, 60)}: too wide`);
  }
  if (!patterns.marker.test(rec.marker)) return fail("roles.marker does not match the marker");

  // The runner that proved is the runner that runs, as the dedicated user.
  if (rec.runner.uid !== d.uid) return fail("the sandbox was proven by another user than the dedicated one");
  if (rec.runner.start_ticks === 0) return fail("the sandbox proof does not say when its runner started");
  const ns = ownPidNs(d.paths.proc);
  if (ns === null) return fail("/proc cannot be read: no box can be proven");
  const procs = readProcs(d.paths.proc, d.uid);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const runner = byPid.get(rec.runner.pid);
  if (runner === undefined) return fail(`the runner (pid ${rec.runner.pid}) is not running`);
  if (runner.startTicks !== rec.runner.start_ticks) return fail("the runner now running is not the one that proved the sandbox: it has restarted");

  const below = (p: Proc, root: number): boolean => {
    for (let at: Proc | undefined = p, hops = 0; at !== undefined && hops < 64; at = byPid.get(at.ppid), hops++) if (at.ppid === root) return true;
    return false;
  };
  const isBwrap = (p: Proc) => p.exe !== null && basename(p.exe) === "bwrap";
  const marked = procs.filter((p) => p.cmdline !== null && hasPair(p.cmdline, "--hostname", rec.marker));
  const markedPids = new Set(marked.map((p) => p.pid));
  const inBox = (p: Proc) => {
    for (let at: Proc | undefined = p, hops = 0; at !== undefined && hops < 64; at = byPid.get(at.ppid), hops++) if (at.pid !== p.pid && markedPids.has(at.pid)) return true;
    return false;
  };

  // Every bubblewrap the runner started carries the marker; every process that carries it is bubblewrap, the runner's own child, and the proven box.
  for (const p of descendants(runner.pid, childrenOf(procs))) {
    if (isBwrap(p) && !markedPids.has(p.pid)) return fail(`a bubblewrap under the runner does not carry the proven marker (pid ${p.pid})`);
  }
  for (const p of marked) {
    if (!isBwrap(p)) return fail(`a process carrying the box's marker is not bubblewrap (pid ${p.pid})`);
    if (!below(p, runner.pid)) return fail(`a box carrying the runner's marker was not started by the runner (pid ${p.pid})`);
    const argv = (p.cmdline ?? []).slice(1);
    // The environment first, by name alone, so an answer never repeats a value.
    const flags = flagsOf(argv);
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] !== "--setenv") continue;
      const name = flags[i + 1] ?? "";
      if (!rec.env_allow.includes(name)) return fail(`the box (pid ${p.pid}) sets ${name.slice(0, 40)}, which is not an allowed environment name`);
    }
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === "--bind" && !writableOk(flags[i + 1] ?? "", keep)) return fail(`the box (pid ${p.pid}) has a writable bind that Kinas does not allow: ${(flags[i + 1] ?? "").slice(0, 60)}`);
    }
    const asPi = matchesShape(argv, rec.boxes.pi, patterns);
    if (!asPi.ok && !matchesShape(argv, rec.boxes.tests, patterns).ok) return fail(`the box (pid ${p.pid}) is not the box that was proven: ${asPi.why}`);
  }

  // Pi: every Pi that is running is inside a marked box and in a pid namespace of its own.
  const pis = procs.filter((p) => !isBwrap(p) && p.cmdline !== null && hasPair(p.cmdline, "--mode", "rpc"));
  for (const p of pis) {
    if (!inBox(p) || p.pidNs === ns) return fail(`a Pi (pid ${p.pid}) runs outside the box`);
  }

  // The environment of whatever runs in the box: names only, and only the allowed.
  let unread = 0;
  let inside = 0;
  for (const p of procs) {
    if (isBwrap(p) || !inBox(p)) continue;
    inside++;
    if (p.environ === null) {
      unread++;
      continue;
    }
    for (const name of p.environ.keys()) {
      if (!rec.env_allow.includes(name) && !SHELL_NAMES.includes(name)) return fail(`a process in the box (pid ${p.pid}) holds ${name.slice(0, 40)}, which is not an allowed environment name`);
    }
  }

  const age = minutes(d.now - rec.proven_at);
  const read = unread > 0 ? `; ${unread} of ${inside} environments read from the command line only` : "";
  const note = marked.length === 0 ? `proven ${age} ago; no box running` : `proven ${age} ago; box running, ${inside} process${inside === 1 ? "" : "es"} in it${read}`;
  return { ok: true, rule, note };
}
