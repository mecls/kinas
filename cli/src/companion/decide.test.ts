import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_STALE_MS, decide, type DecideDeps } from "./decide.ts";
import { ID, SHA, TOKEN, completes, goodAnswers, merged, meta, prDoc, REPO, rig, show } from "./merge.test-support.ts";

// ADR 0036 and build spec §11.5 tests 13 and 15: the captain's Approve reaches the engine as one typed `decide`, delivered once, only while the
// decision it names is still the one on the card, and never twice. The request id is the idempotency key; a refusal is not stored, so the same
// tap can be tried again once what stopped it is fixed. Everything here is made up.

const KEY = `ready-${SHA}`;
const req = (over: Partial<{ task: string; key: string; requestId: string }> = {}) => ({ task: ID, key: KEY, kind: "approve" as const, requestId: "req-0001", from: "mac" as const, ...over });

function world(opts: Parameters<typeof rig>[0] = {}, clock = { now: 1_800_000_000_000 }) {
  const r = rig(opts);
  const state = mkdtempSync(join(tmpdir(), "kinas-decide-"));
  const logs: string[] = [];
  const deps: DecideDeps = { paths: { state }, merge: r.deps, clock: () => clock.now, log: (l) => logs.push(l) };
  const dir = join(state, "decisions");
  return { r, state, dir, deps, logs, clock };
}

describe("an approve that is delivered once (test 13)", () => {
  test("the current key merges, completes the card, and answers delivered", async () => {
    const w = world();
    expect(await decide(w.deps, req())).toEqual({ outcome: "delivered" });
    expect(merged(w.r.g.seen).length).toBe(1);
    expect(completes(w.r.calls).length).toBe(1);
  });

  test("the same request id again is already, and asks nothing of GitHub or Kanban", async () => {
    const w = world();
    await decide(w.deps, req());
    const before = { g: w.r.g.seen.length, k: w.r.calls.length };
    expect(await decide(w.deps, req())).toMatchObject({ outcome: "already" });
    expect({ g: w.r.g.seen.length, k: w.r.calls.length }).toEqual(before);
  });

  test("another request id after the pull request is merged is already too, and merges nothing a second time", async () => {
    const w = world();
    await decide(w.deps, req());
    const mergedAnswers = goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed" }) } });
    const again = world({ answers: mergedAnswers });
    expect(await decide(again.deps, req({ requestId: "req-0002" }))).toMatchObject({ outcome: "already" });
    expect(merged(again.r.g.seen).length).toBe(0);
    expect(JSON.parse(readFileSync(join(again.dir, "req-0002.json"), "utf8")).outcome).toBe("already");
  });

  test("what is kept is the outcome and nothing else: no token, no words, owner-only", async () => {
    const w = world();
    await decide(w.deps, req());
    const files = readdirSync(w.dir);
    expect(files).toEqual(["req-0001.json"]);
    const text = readFileSync(join(w.dir, "req-0001.json"), "utf8");
    expect(JSON.parse(text)).toEqual({ v: 1, task: ID, key: KEY, kind: "approve", outcome: "delivered", at: w.clock.now });
    expect(text).not.toContain(TOKEN);
    expect(statSync(join(w.dir, "req-0001.json")).mode & 0o777).toBe(0o600);
    expect(statSync(w.dir).mode & 0o777).toBe(0o700);
  });
});

describe("an approve against a decision that is no longer the one on the card", () => {
  test("a key that is not a ready key, or that names an older commit, is not_open, and GitHub is never asked", async () => {
    for (const key of ["ready", "failed", "57", `ready-${"0".repeat(40)}`, `ready-${SHA.slice(0, 12)}`, `READY-${SHA}`, `ready-${SHA}x`]) {
      const w = world();
      expect(await decide(w.deps, req({ key })), key).toMatchObject({ outcome: "not_open" });
      expect(w.r.g.seen.length, key).toBe(0);
      expect(completes(w.r.calls).length).toBe(0);
    }
  });

  test("a card that has moved on (not in review, no report) is not_open when the key names a commit, and a card that cannot be read is refused", async () => {
    const w = world({ show: show({ status: "running" }) });
    expect(await decide(w.deps, req())).toMatchObject({ outcome: "refused", reason: "not-in-review" });
    const gone = world();
    gone.r.deps.kanban = { async run() { return { ok: false, why: "failed" }; } };
    expect(await decide(gone.deps, req())).toMatchObject({ outcome: "refused", reason: "no-report" });
  });

  test("an old key after the worker pushed a newer commit is not_open", async () => {
    const newer = "9".repeat(40);
    const w = world({ show: show({ meta: meta({ head_sha: newer, tested_sha: newer }) }) });
    expect(await decide(w.deps, req())).toMatchObject({ outcome: "not_open" });
    expect(w.r.g.seen.length).toBe(0);
  });
});

describe("a refusal says why, and is not remembered", () => {
  test("tests not run is refused with the reason and the sentence, and nothing merges", async () => {
    const w = world({ show: show({ meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) }) });
    expect(await decide(w.deps, req())).toEqual({ outcome: "refused", reason: "tests-not-run", why: "The tests were not run." });
    expect(merged(w.r.g.seen).length).toBe(0);
    expect(existsSync(join(w.dir, "req-0001.json"))).toBe(false);
  });

  test("the same request id tried again after what stopped it is fixed delivers", async () => {
    const w = world({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ mergeable_state: "blocked" }) } }) });
    expect(await decide(w.deps, req())).toMatchObject({ outcome: "refused", reason: "blocked" });
    const fixed = world();
    const sameStore = { ...fixed.deps, paths: w.deps.paths };
    expect(await decide(sameStore, req())).toEqual({ outcome: "delivered" });
  });

  test("merged but the card would not complete is refused with its own reason, and then a second approve finishes it", async () => {
    const w = world({ completeFails: true });
    expect(await decide(w.deps, req())).toMatchObject({ outcome: "refused", reason: "merged-card-open" });
    const second = world({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed" }) } }) });
    expect(await decide({ ...second.deps, paths: w.deps.paths }, req({ requestId: "req-0002" }))).toMatchObject({ outcome: "already" });
    expect(completes(second.r.calls).length).toBe(1);
  });
});

describe("two approves at once (the lock)", () => {
  test("two taps with different request ids merge once: one delivered, the other already or busy, never two merges", async () => {
    const w = world();
    const [a, b] = await Promise.all([decide(w.deps, req({ requestId: "req-a" })), decide(w.deps, req({ requestId: "req-b" }))]);
    expect(merged(w.r.g.seen).length).toBe(1);
    expect([a.outcome, b.outcome].filter((o) => o === "delivered").length).toBe(1);
    const other = a.outcome === "delivered" ? b : a;
    expect(other.outcome === "refused" ? other.reason : other.outcome).toMatch(/busy|already/);
  });

  test("a lock held by another approve of the same task makes this one wait its turn: refused as busy, and nothing is asked", async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.dir, `${ID}.lock`), String(w.clock.now - 1_000));
    expect(await decide(w.deps, req())).toEqual({ outcome: "refused", reason: "busy", why: "An approval for this task is already running." });
    expect(w.r.g.seen.length).toBe(0);
    expect(w.r.calls.length).toBe(0);
    expect(existsSync(join(w.dir, `${ID}.lock`))).toBe(true);
  });

  test("a lock from another task does not stop this one", async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.dir, "t_00000099.lock"), String(w.clock.now));
    expect(await decide(w.deps, req())).toEqual({ outcome: "delivered" });
  });

  test("a stale lock (its owner died) is taken over, at the limit and past it, and a fresh one is not", async () => {
    for (const [age, taken] of [[LOCK_STALE_MS + 1, true], [LOCK_STALE_MS, false], [LOCK_STALE_MS - 1, false]] as const) {
      const w = world();
      mkdirSync(w.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(w.dir, `${ID}.lock`), String(w.clock.now - age));
      const out = await decide(w.deps, req());
      expect(out.outcome === "delivered", `age ${age}`).toBe(taken);
    }
  });

  test("a lock file that is not a time is treated as stale, never as a reason to wait for ever", async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.dir, `${ID}.lock`), "garbage");
    expect(await decide(w.deps, req())).toEqual({ outcome: "delivered" });
  });

  test("the lock is released after a delivery, after a refusal and after a crash", async () => {
    const ok = world();
    await decide(ok.deps, req());
    expect(existsSync(join(ok.dir, `${ID}.lock`))).toBe(false);
    const bad = world({ show: show({ meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) }) });
    await decide(bad.deps, req());
    expect(existsSync(join(bad.dir, `${ID}.lock`))).toBe(false);
    const boom = world();
    boom.r.deps.kanban = { async run() { throw new Error("boom"); } };
    await expect(decide(boom.deps, req())).rejects.toThrow("boom");
    expect(existsSync(join(boom.dir, `${ID}.lock`))).toBe(false);
  });
});

describe("what a request may name", () => {
  test("a request id or a task that could climb out of the folder is refused before any file is made", async () => {
    for (const requestId of ["../x", "a/b", "", "-x", "x".repeat(97), "a\nb"]) {
      const w = world();
      expect(await decide(w.deps, req({ requestId })), requestId).toMatchObject({ outcome: "refused", reason: "bad-request" });
      expect(existsSync(w.dir), requestId).toBe(false);
      expect(w.r.g.seen.length).toBe(0);
    }
    const w = world();
    expect(await decide(w.deps, req({ task: "../../etc/x" }))).toMatchObject({ outcome: "refused", reason: "bad-request" });
    expect(existsSync(w.dir)).toBe(false);
  });
});
