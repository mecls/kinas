import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FakeVps } from "../fake-vps/make.ts";

// A fake Hermes engine for the Crew specs of the new engine (tasks/hermes-pi-redirect, build spec §12 slice 1; ADR 0041): a
// second stub `ssh` that answers a second target, and the machine behind it — a home holding `.local/bin/kinas` (the CLI this
// run built) and a companion root with a fake `bin/hermes`, so `detectEngine` says `hermes` exactly as it does on the lab. The
// fake `hermes` prints the recorded v0.23.6 JSON (fixtures/engine/kanban/) and nothing else; the companion's own loop or its
// stored reading does the rest. Nothing leaves this Mac, no Hermes runs, and no model is called.
//
// The stub is one program for both fake machines (the spec's KINAS_E2E_SSH): it reads the target out of the door's argv and runs the
// engine stub for the engine's target and the VPS stub (fake-vps/make.ts, unchanged) for every other, so the two identities of
// ADR 0041 are two targets of one stub, and the `claude` one behaves exactly as before.

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixtures = join(repo, "fixtures", "engine");

/** The one target the engine's stub answers; made-up names, like the VPS's. */
export const ENGINE_TARGET = "engine@engine-e2e";
export const ENGINE_LABEL = "engine-e2e";

export interface FakeEngine {
  /** The combined stub ssh: KINAS_E2E_SSH. */
  ssh: string;
  /** The Hermes companion's root (KINAS_COMPANION_ROOT): state/engine-reading.json, bin/hermes. */
  root: string;
  /** Every argv the engine's stub was run with, one line each. */
  calls: string;
  /** `KINAS_E2E_ENGINE`: what selects the Hermes engine at start (debug builds only). */
  env: string;
}

function script(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** Which reading the fake machine holds: the full fixture (every word), the minimal one, or none (the companion has not read yet). */
export type Held = "full" | "minimal" | "none";

export function makeFakeEngine(dataDir: string, vps: FakeVps | null, opts: { reading?: Held } = {}): FakeEngine {
  const dir = join(dataDir, "fake-engine");
  const home = join(dir, "home");
  const root = join(dir, "companion");
  const calls = join(dir, "calls.log");
  const cli = join(repo, "app/src-tauri/binaries/kinas-cli-aarch64-apple-darwin");
  if (!existsSync(cli)) throw new Error(`the fake engine needs the built CLI at ${cli} (bun run build:cli)`);

  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  symlinkSync(cli, join(home, ".local", "bin", "kinas"));
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  // Hermes's own home: the companion runs every Kanban call from it, as it does on the lab.
  mkdirSync(join(root, "hermes-home"), { recursive: true });

  // The recorded Kanban answers the fake Hermes prints, by the exact argument list the companion uses.
  const world = join(dir, "world");
  mkdirSync(world, { recursive: true });
  for (const f of readdirSync(join(fixtures, "kanban"))) copyFileSync(join(fixtures, "kanban", f), join(world, f));
  script(
    join(root, "bin", "hermes"),
    [
      `W='${world}'`,
      `case "$*" in`,
      `  "--version") cat "$W/version.synthetic.txt";;`,
      `  "kanban list --json") cat "$W/list.synthetic.json";;`,
      `  "kanban stats --json") cat "$W/stats.synthetic.json";;`,
      `  "kanban diagnostics --json") cat "$W/diagnostics.synthetic.json";;`,
      `  "kanban show t_a1000001 --json") cat "$W/show.cto.synthetic.json";;`,
      `  "kanban show t_b2000002 --json") cat "$W/show.review.synthetic.json";;`,
      `  "kanban show t_c3000003 --json") cat "$W/show.ready.synthetic.json";;`,
      // The task the reading calls ready: the Approve path reads it fresh, as the merge gate does.
      `  "kanban show t_000000f0 --json") cat "$W/show.merge.synthetic.json";;`,
      // Slice 8: the worker's question. Blocked until an \`unblock\` is run; the captain's comment and the unblock are logged for the spec to read.
      `  "kanban show t_00000006 --json") if [ -e "$W/unblocked" ]; then sed 's/"status": "blocked"/"status": "ready"/' "$W/show.question.synthetic.json"; else cat "$W/show.question.synthetic.json"; fi;;`,
      `  "kanban comment t_00000006 --author captain -- "*) shift 6; printf 'comment:%s\\n' "$*" >> "$W/writes.log"; echo "Comment added";;`,
      `  "kanban unblock t_00000006") : > "$W/unblocked"; echo "unblock" >> "$W/writes.log"; echo "Unblocked t_00000006";;`,
      `  *) echo "the fake Hermes answers only the recorded calls" >&2; exit 2;;`,
      `esac`,
    ].join("\n"),
  );
  const held = opts.reading ?? "full";
  if (held === "full") {
    // The question the Mac answers is a real one's key: the block's run and second (b<run>-<seconds>), as the companion keys a `needs_input` block.
    const full = JSON.parse(readFileSync(join(fixtures, "reading.full.synthetic.json"), "utf8")) as { decisions: { task: string; key: string }[] };
    for (const d of full.decisions) if (d.task === "t_00000006") d.key = "b3-1796590300";
    writeFileSync(join(root, "state", "engine-reading.json"), JSON.stringify(full));
  }
  if (held === "minimal") copyFileSync(join(fixtures, "reading.minimal.synthetic.json"), join(root, "state", "engine-reading.json"));

  // Slice 7: the cloud allow-list the runner reads (the companion edits it through the door), and the one project's folder on the engine's machine with its
  // origin, which is all the companion reads of a project. No GitHub App is placed on this fake machine, so a submit stops at the App in the engine's own words;
  // the card itself is proven in the companion's tests and against the real Hermes on the lab.
  mkdirSync(join(root, "state", "runner"), { recursive: true });
  writeFileSync(join(root, "state", "runner", "allowlist.json"), JSON.stringify({ v: 1, projects: ["kinas", "scratch-repo"] }) + "\n");
  mkdirSync(join(root, "projects", "scratch-repo", ".git"), { recursive: true });
  writeFileSync(join(root, "projects", "scratch-repo", ".git", "config"), '[remote "origin"]\n\turl = git@github.com:example-owner/scratch-repo.git\n');

  // The runner's feed for the task the spec opens (the worker that says it is done): the activity fixture, one line each, where the
  // companion's `worker-log` reads it (<state>/runner/<card id>.events.jsonl).
  const feed = JSON.parse(readFileSync(join(fixtures, "activity.ok.synthetic.json"), "utf8")) as unknown[];
  mkdirSync(join(root, "state", "runner"), { recursive: true });
  writeFileSync(join(root, "state", "runner", "t_000000f1.events.jsonl"), feed.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const inner = join(dir, "ssh-engine");
  script(
    inner,
    [
      `echo "ssh $*" >> '${calls}'`,
      `while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done`,
      `[ "$1" = "--" ] || { echo "ssh: the door's argv has no --" >&2; exit 255; }`,
      `shift; target=$1; shift`,
      `[ "$target" = '${ENGINE_TARGET}' ] || { echo "ssh: Could not resolve hostname $target: nodename nor servname provided" >&2; exit 255; }`,
      `[ -e '${join(dir, "down")}' ] && { echo "ssh: connect to host engine-e2e port 22: Operation timed out" >&2; exit 255; }`,
      `cd '${home}' || exit 255`,
      `HOME='${home}' KINAS_COMPANION_ROOT='${root}' exec "$@"`,
    ].join("\n"),
  );

  const ssh = join(dir, "ssh");
  script(
    ssh,
    [
      `t=''; prev=''`,
      `for a in "$@"; do if [ "$prev" = "--" ]; then t=$a; break; fi; prev=$a; done`,
      `if [ "$t" = '${ENGINE_TARGET}' ]; then exec '${inner}' "$@"; fi`,
      vps === null ? `echo "ssh: Could not resolve hostname $t: nodename nor servname provided" >&2; exit 255` : `exec '${vps.ssh}' "$@"`,
    ].join("\n"),
  );
  return { ssh, root, calls, env: `hermes|${ENGINE_TARGET}|${ENGINE_LABEL}` };
}

/** The fake engine's machine stops answering (`true`) or answers again (`false`) on the stub's next call. */
export function setEngineDown(dataDir: string, down: boolean): void {
  const flag = join(dataDir, "fake-engine", "down");
  if (down) writeFileSync(flag, "");
  else rmSync(flag, { force: true });
}
