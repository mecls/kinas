import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir, type Fetch } from "./github-app.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { MERGE_PROOF_MAX_AGE_MS, mergeReady, type MergeDeps } from "./merge.ts";

// Build spec §11.5 tests 15 and 15a (ADR 0040): a pull request is mergeable on the runner's own checks and only the captain's Approve merges it.
// The conditions below are Kinas's, read fresh at the moment of the decision: the card's newest report, then GitHub's own account of the pull
// request, with a token that is ended on every path. Hermes's review is not an input: the input type has no field for it (and a guard below
// reads the source). Everything is made up: the repository, the App, the key, the token, the commit ids.

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine");
const META = JSON.parse(readFileSync(join(FIX, "runner-metadata.ok.synthetic.json"), "utf8")) as Record<string, any>;
const SHOW = JSON.parse(readFileSync(join(FIX, "kanban", "show.review.synthetic.json"), "utf8")) as Record<string, any>;
const ID = SHOW.task.id as string;
const REPO = "example-owner/scratch-repo";
const SHA = META.head_sha as string;
const TOKEN = "ghs_FAKEfakeFAKEfakeFAKE0123456789";
const RUN_START_S = 1_796_590_000; // Kanban keeps seconds
const NOW = RUN_START_S * 1000 + 3_600_000;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const uid = process.getuid!();

function appState(): string {
  const state = mkdtempSync(join(tmpdir(), "kinas-merge-"));
  const dir = appDir({ state });
  mkdirSync(dir);
  writeFileSync(join(dir, "app.json"), '{"app_id": 424242}\n');
  writeFileSync(join(dir, "key.pem"), PEM);
  chmodSync(join(dir, "app.json"), 0o600);
  chmodSync(join(dir, "key.pem"), 0o600);
  chmodSync(dir, 0o700);
  return state;
}

/** The card as `kanban show` prints it: status, and the newest run carrying the runner's report (the run's start in SECONDS, the report's times in ms). */
function show(over: { status?: string; meta?: Record<string, any> | "none"; runStart?: number } = {}): unknown {
  const doc = JSON.parse(JSON.stringify(SHOW)) as Record<string, any>;
  doc.task.status = over.status ?? "review";
  const run = doc.runs[1];
  run.started_at = over.runStart ?? RUN_START_S;
  run.ended_at = (over.runStart ?? RUN_START_S) + 500;
  if (over.meta === "none") run.metadata = null;
  else run.metadata = { ...META, ...(over.meta ?? {}) };
  return doc;
}
const meta = (o: Record<string, any>): Record<string, any> => o;

interface Seen { method: string; url: string; auth: string; body?: any }
type Answer = { status: number; body?: unknown };
type Answers = Record<string, Answer | Answer[] | (() => Answer)>;

const prDoc = (over: Record<string, any> = {}) => ({
  number: 8, state: "open", draft: false, merged: false, mergeable_state: "clean",
  head: { sha: SHA, ref: "wt/task-0a1b", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true } },
  ...over,
});
const goodAnswers = (over: Answers = {}): Answers => ({
  [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 200, body: { id: 77 } },
  "POST https://api.github.com/app/installations/77/access_tokens": {
    status: 201,
    body: { token: TOKEN, expires_at: "2026-12-07T13:00:00Z", permissions: { contents: "write", pull_requests: "write", metadata: "read" }, repository_selection: "selected", repositories: [{ full_name: REPO }] },
  },
  [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc() },
  [`PUT https://api.github.com/repos/${REPO}/pulls/8/merge`]: { status: 200, body: { merged: true, sha: "b".repeat(40) } },
  "DELETE https://api.github.com/installation/token": { status: 204 },
  ...over,
});

function github(answers: Answers): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: Fetch = async (url, init) => {
    seen.push({ method: init.method, url, auth: init.headers.Authorization ?? "", ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    const key = `${init.method} ${url}`;
    let a = answers[key];
    if (Array.isArray(a)) a = a.length > 1 ? a.shift()! : a[0]!;
    if (typeof a === "function") a = a();
    const r = (a as Answer | undefined) ?? { status: 599 };
    if (r.status === 599) throw new Error("no answer");
    return { status: r.status, text: async () => (r.body === undefined ? "" : JSON.stringify(r.body)) };
  };
  return { fetch, seen };
}

function rig(opts: { show?: unknown; answers?: Answers; completeFails?: boolean; state?: string } = {}) {
  const g = github(opts.answers ?? goodAnswers());
  const calls: KanbanCall[] = [];
  const logs: string[] = [];
  const kanban: Kanban = {
    async run(c): Promise<KanbanResult> {
      calls.push(c);
      if (c.call === "show") return { ok: true, json: opts.show === undefined ? show() : opts.show };
      if (c.call === "complete") return opts.completeFails ? { ok: false, why: "failed" } : { ok: true, text: "done" };
      return { ok: false, why: "failed" };
    },
  };
  const deps: MergeDeps = { kanban, github: { paths: { state: opts.state ?? appState() }, uid, fetch: g.fetch, now: () => NOW }, log: (l) => logs.push(l), sleep: async () => {} };
  return { deps, g, calls, logs, run: () => mergeReady(deps, ID) };
}
const merged = (seen: Seen[]) => seen.filter((s) => s.method === "PUT" && s.url.endsWith("/merge"));
const revoked = (seen: Seen[]) => seen.filter((s) => s.method === "DELETE" && s.url.endsWith("/installation/token"));
const minted = (seen: Seen[]) => seen.filter((s) => s.method === "POST" && s.url.includes("/access_tokens"));
const completes = (calls: KanbanCall[]) => calls.filter((c) => c.call === "complete");

describe("a pull request that may be merged (test 15, AC-1, AC-4)", () => {
  test("merges once with a fresh token, pinned to the tested commit, ends the token, and completes the card", async () => {
    const r = rig();
    expect(await r.run()).toEqual({ done: true, already: false });
    expect(merged(r.g.seen).length).toBe(1);
    expect(merged(r.g.seen)[0]!.body).toEqual({ sha: SHA, merge_method: "squash" });
    expect(minted(r.g.seen).length).toBe(1);
    expect(revoked(r.g.seen).length).toBe(1);
    expect(revoked(r.g.seen)[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(completes(r.calls)).toEqual([{ call: "complete", id: ID, summary: expect.stringMatching(/merged/i) }]);
    // the token ends after the merge, never before it
    const order = r.g.seen.map((s) => `${s.method} ${s.url.split("/").slice(-2).join("/")}`);
    expect(order.indexOf("DELETE installation/token")).toBeGreaterThan(order.indexOf("PUT 8/merge"));
  });

  test("the answer and the card's summary never carry the token or the key", async () => {
    const r = rig();
    const out = JSON.stringify(await r.run());
    expect(out).not.toContain(TOKEN);
    expect(JSON.stringify(r.calls)).not.toContain(TOKEN);
    expect(r.logs.join("\n")).not.toContain(TOKEN);
  });

  test("a security check that only flagged does not stop it, and the merge method is the repository's own choice, squash first", async () => {
    const r = rig({ show: show({ meta: meta({ security: { state: "flagged", checks: ["plants", "secrets", "protected-paths"], findings: 1 } }) }) });
    expect(await r.run()).toMatchObject({ done: true });
    const noSquash = goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ base: { ref: "main", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: false, allow_merge_commit: true, allow_rebase_merge: true } } }) } });
    const m = rig({ answers: noSquash });
    await m.run();
    expect(merged(m.g.seen)[0]!.body.merge_method).toBe("merge");
    const rebase = goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ base: { ref: "main", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true } } }) } });
    const b = rig({ answers: rebase });
    await b.run();
    expect(merged(b.g.seen)[0]!.body.merge_method).toBe("rebase");
    const none = goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ base: { ref: "main", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false } } }) } });
    const n = rig({ answers: none });
    expect(await n.run()).toMatchObject({ cannot: "github-refused" });
    expect(merged(n.g.seen).length).toBe(0);
    expect(revoked(n.g.seen).length).toBe(1);
  });
});

/** Every refusal that comes from the card itself stops before any token exists: nothing is minted, nothing is sent, nothing completes. */
describe("what the card's own report must say, before GitHub is asked anything", () => {
  const stops = async (s: unknown, reason: string, words?: RegExp) => {
    const r = rig({ show: s });
    const out = await r.run();
    expect(out).toMatchObject({ cannot: reason });
    if (words) expect("why" in out && out.why).toMatch(words);
    expect(r.g.seen.length, `${reason}: no call to GitHub`).toBe(0);
    expect(completes(r.calls).length).toBe(0);
  };

  test("not in review", async () => {
    for (const status of ["ready", "running", "blocked", "archived"]) await stops(show({ status }), "not-in-review");
  });

  test("no report, or a report the contract refuses (tests passed with a count of zero), is refused whole", async () => {
    await stops(show({ meta: "none" }), "no-report");
    await stops(show({ meta: meta({ tests: { state: "passed", passed: 0, failed: 0, command_id: "bun-test" } }) }), "no-report");
    await stops(show({ meta: meta({ extra: 1 }) }), "no-report");
  });

  test("tests that were not run, that failed, and tests with no result", async () => {
    await stops(show({ meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) }), "tests-not-run", /not run/i);
    await stops(show({ meta: meta({ tests: { state: "failed", passed: 10, failed: 2, command_id: "bun-test" } }) }), "tests-failed", /failed/i);
  });

  test("a failed security check, and a check that did not run", async () => {
    await stops(show({ meta: meta({ security: { state: "failed", checks: ["plants"], findings: 1 } }) }), "security-failed", /security/i);
    await stops(show({ meta: meta({ security: { state: "not-run", checks: [], findings: 0 } }) }), "security-failed", /security/i);
  });

  test("a sandbox that was not proven: none, a proof dated after the run began, and a proof older than the limit before it", async () => {
    await stops(show({ meta: meta({ sandbox: { kind: "none", proven_at: null } }) }), "no-sandbox", /sandbox/i);
    await stops(show({ meta: meta({ sandbox: { kind: "bwrap", proven_at: RUN_START_S * 1000 + 1 } }) }), "no-sandbox", /after the run began/i);
    await stops(show({ meta: meta({ sandbox: { kind: "bwrap", proven_at: RUN_START_S * 1000 - MERGE_PROOF_MAX_AGE_MS - 1 } }) }), "no-sandbox", /older than/i);
  });

  test("a proof at the run's start, and one exactly at the age limit, are good; the seconds Kanban keeps and the ms the report keeps are not mixed", async () => {
    for (const proven_at of [RUN_START_S * 1000, RUN_START_S * 1000 - MERGE_PROOF_MAX_AGE_MS]) {
      const r = rig({ show: show({ meta: meta({ sandbox: { kind: "bwrap", proven_at } }) }) });
      expect(await r.run(), String(proven_at)).toMatchObject({ done: true });
    }
    // The same report against a run that Kanban says began a year earlier: the proof is far too late for it, so the units are in play.
    await stops(show({ runStart: RUN_START_S - 365 * 86_400 }), "no-sandbox", /after the run began/i);
  });

  test("no pull request, one whose address is not github.com's, and a number that is not the address's", async () => {
    await stops(show({ meta: meta({ pr: null }) }), "no-pr");
    await stops(show({ meta: meta({ pr: { url: "https://github.com/example-owner/scratch-repo/pull/9", number: 8 } }) }), "no-pr");
  });

  test("a head that is not the commit that was tested", async () => {
    await stops(show({ meta: meta({ tested_sha: "c".repeat(40) }) }), "head-moved", /not the commit/i);
  });

  test("a card Kanban cannot show", async () => {
    const r = rig();
    r.deps.kanban = { async run() { return { ok: false, why: "failed" }; } };
    expect(await r.run()).toMatchObject({ cannot: "no-report" });
    expect(r.g.seen.length).toBe(0);
    const bad = await mergeReady(r.deps, "not-a-card");
    expect(bad).toMatchObject({ cannot: "no-report" });
  });

  test("a task id that is not a card id is refused before Kanban or GitHub is asked anything", async () => {
    const r = rig();
    for (const id of ["", "-x", "t_0A1B2C3D", "t_0a1b2c3d; ls", "../x"]) {
      expect(await mergeReady(r.deps, id), id).toMatchObject({ cannot: "no-report" });
    }
    expect(r.calls.length).toBe(0);
    expect(r.g.seen.length).toBe(0);
  });
});

describe("what GitHub says about the pull request, read with a token that is ended after", () => {
  const stops = async (answers: Answers, reason: string, words?: RegExp) => {
    const r = rig({ answers: goodAnswers(answers) });
    const out = await r.run();
    expect(out).toMatchObject({ cannot: reason });
    if (words) expect("why" in out && out.why).toMatch(words);
    expect(merged(r.g.seen).length, `${reason}: no merge`).toBe(0);
    expect(completes(r.calls).length).toBe(0);
    expect(revoked(r.g.seen).length, `${reason}: the token is ended`).toBe(1);
    return r;
  };
  const pr = (over: Record<string, any>): Answers => ({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc(over) } });

  test("a head that moved since the tests, a closed pull request, a draft, a fork's head and a base that is not the default branch", async () => {
    await stops(pr({ head: { sha: "d".repeat(40), ref: "x", repo: { full_name: REPO } } }), "head-moved", /moved/i);
    await stops(pr({ state: "closed" }), "pr-closed", /closed/i);
    await stops(pr({ draft: true }), "pr-draft", /draft/i);
    await stops(pr({ head: { sha: SHA, ref: "x", repo: { full_name: "someone-else/scratch-repo" } } }), "pr-fork", /another repository/i);
    await stops(pr({ base: { ref: "release", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true } } }), "pr-base", /default branch/i);
  });

  test("GitHub's own account of the checks: only `clean` goes on; unstable is red, blocked is held, behind and conflicts are said", async () => {
    await stops(pr({ mergeable_state: "unstable" }), "checks-red", /check/i);
    await stops(pr({ mergeable_state: "blocked" }), "blocked", /required checks|reviews/i);
    await stops(pr({ mergeable_state: "behind" }), "behind", /behind/i);
    await stops(pr({ mergeable_state: "dirty" }), "conflicts", /conflict/i);
    await stops(pr({ mergeable_state: "draft" }), "pr-draft", /draft/i);
    await stops(pr({ mergeable_state: "has_hooks" }), "github-not-ready");
    await stops(pr({ mergeable_state: "something-new" }), "github-not-ready");
  });

  test("a state GitHub has not worked out yet is asked again a few times, then given up on, never guessed", async () => {
    const waiting = rig({ answers: goodAnswers(pr({ mergeable_state: "unknown" })) });
    expect(await waiting.run()).toMatchObject({ cannot: "github-not-ready" });
    const asks = waiting.g.seen.filter((s) => s.method === "GET" && s.url.endsWith("/pulls/8")).length;
    expect(asks).toBeGreaterThanOrEqual(3);
    expect(asks).toBeLessThanOrEqual(5);
    expect(merged(waiting.g.seen).length).toBe(0);
    expect(revoked(waiting.g.seen).length).toBe(1);
    const later = rig({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: [{ status: 200, body: prDoc({ mergeable_state: "unknown" }) }, { status: 200, body: prDoc({ mergeable_state: null }) }, { status: 200, body: prDoc() }] }) });
    expect(await later.run()).toMatchObject({ done: true });
    expect(merged(later.g.seen).length).toBe(1);
  });

  test("a card that is done with a pull request that was never merged does not merge it now, and the base repository must be the same one", async () => {
    const done = rig({ show: show({ status: "done" }) });
    expect(await done.run()).toMatchObject({ cannot: "pr-closed" });
    expect(merged(done.g.seen).length).toBe(0);
    expect(revoked(done.g.seen).length).toBe(1);
    await stops(pr({ base: { ref: "main", repo: { full_name: "someone-else/scratch-repo", default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true } } }), "pr-fork", /another repository/i);
  });

  test("a pull request GitHub cannot find, or will not show, is said, and the token ends", async () => {
    await stops({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 404 } }, "github-refused", /not found|404/i);
    await stops({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 403 } }, "github-refused");
    await stops({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 599 } }, "github-refused", /did not answer/i);
    await stops({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: { nonsense: true } } }, "github-refused");
  });

  test("the token that is not got: the App not placed, not installed, or a token that reaches too far, ends nothing because nothing was made", async () => {
    const none = rig({ state: mkdtempSync(join(tmpdir(), "kinas-merge-")) });
    expect(await none.run()).toMatchObject({ cannot: "no-token" });
    expect(none.g.seen.length).toBe(0);
    const notInstalled = rig({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 404 } }) });
    expect(await notInstalled.run()).toMatchObject({ cannot: "no-token" });
    expect(revoked(notInstalled.g.seen).length).toBe(0);
    const wide = rig({ answers: goodAnswers({ "POST https://api.github.com/app/installations/77/access_tokens": { status: 201, body: { token: TOKEN, expires_at: "2026-12-07T13:00:00Z", permissions: { contents: "write", administration: "write" }, repository_selection: "selected", repositories: [{ full_name: REPO }] } } }) });
    expect(await wide.run()).toMatchObject({ cannot: "no-token" });
    expect(merged(wide.g.seen).length).toBe(0);
    expect(JSON.stringify(await wide.run())).not.toContain(TOKEN);
  });
});

describe("GitHub's own refusals at the merge, and the end of the card", () => {
  const refused = async (a: Answer, reason: string, words?: RegExp) => {
    const r = rig({ answers: goodAnswers({ [`PUT https://api.github.com/repos/${REPO}/pulls/8/merge`]: a }) });
    const out = await r.run();
    expect(out).toMatchObject({ cannot: reason });
    if (words) expect("why" in out && out.why).toMatch(words);
    expect(completes(r.calls).length, "the card is not completed").toBe(0);
    expect(revoked(r.g.seen).length, "the token is ended").toBe(1);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    return out;
  };

  test("405 (a rule holds it), 409 (the head moved under the call), 403, 422 and an answer that never comes", async () => {
    const out = await refused({ status: 405, body: { message: 'Required status check "ci" is expected.' } }, "github-refused", /ci/);
    expect("why" in out && out.why.length).toBeLessThanOrEqual(240);
    await refused({ status: 409, body: { message: "Head branch was modified. Review and try the merge again." } }, "head-moved", /moved/i);
    await refused({ status: 403 }, "github-refused");
    await refused({ status: 422, body: { message: "Validation Failed" } }, "github-refused", /Validation/);
    await refused({ status: 599 }, "github-refused", /did not answer/i);
  });

  test("GitHub's words are capped and cannot carry a token or a line break", async () => {
    const out = await refused({ status: 405, body: { message: `${TOKEN} first line\nsecond line ${"x".repeat(900)}` } }, "github-refused");
    expect("why" in out && out.why).not.toContain("\n");
    expect("why" in out && out.why.length).toBeLessThanOrEqual(240);
  });

  test("a merge that GitHub did not confirm as merged is not taken as one, whatever the status or the body says", async () => {
    await refused({ status: 200, body: { merged: false, message: "not merged" } }, "github-refused");
    await refused({ status: 405, body: { merged: true, message: "a rule holds it" } }, "github-refused");
  });

  test("a pull request that is already merged is not waited on for a state GitHub no longer works out", async () => {
    const r = rig({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed", mergeable_state: "unknown" }) } }) });
    expect(await r.run()).toEqual({ done: true, already: true });
    expect(r.g.seen.filter((x) => x.method === "GET" && x.url.endsWith("/pulls/8")).length).toBe(1);
  });

  test("merged, then the card would not complete: said so, and a second Approve only completes it and merges nothing", async () => {
    const first = rig({ completeFails: true });
    expect(await first.run()).toMatchObject({ cannot: "merged-card-open" });
    expect(merged(first.g.seen).length).toBe(1);
    expect(revoked(first.g.seen).length).toBe(1);
    const second = rig({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed", merged_at: "2026-12-07T12:30:00Z" }) } }) });
    expect(await second.run()).toEqual({ done: true, already: true });
    expect(merged(second.g.seen).length, "no second merge").toBe(0);
    expect(completes(second.calls).length).toBe(1);
    expect(revoked(second.g.seen).length).toBe(1);
  });

  test("a pull request merged at some other commit than the tested one is not completed as ours", async () => {
    const r = rig({ answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed", head: { sha: "e".repeat(40), ref: "x", repo: { full_name: REPO } } }) } }) });
    expect(await r.run()).toMatchObject({ cannot: "head-moved" });
    expect(completes(r.calls).length).toBe(0);
  });

  test("a card already done whose pull request was merged at the tested commit answers done and does nothing more", async () => {
    const r = rig({ show: show({ status: "done" }), answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/pulls/8`]: { status: 200, body: prDoc({ merged: true, state: "closed" }) } }) });
    expect(await r.run()).toEqual({ done: true, already: true });
    expect(merged(r.g.seen).length).toBe(0);
    expect(completes(r.calls).length).toBe(0);
  });

  test("a token that GitHub would not end is logged without the token, and does not change what happened", async () => {
    const r = rig({ answers: goodAnswers({ "DELETE https://api.github.com/installation/token": { status: 500 } }) });
    expect(await r.run()).toMatchObject({ done: true });
    expect(r.logs.length).toBe(1);
    expect(r.logs[0]).not.toContain(TOKEN);
    expect(r.logs[0]).toMatch(/token/);
  });

  test("the token is ended even when a call throws in the middle", async () => {
    const r = rig();
    const real = r.deps.github.fetch;
    let n = 0;
    r.deps.github.fetch = async (url, init) => {
      if (init.method === "PUT") throw new TypeError("boom");
      n += 1;
      return real(url, init);
    };
    expect(await r.run()).toMatchObject({ cannot: "github-refused" });
    expect(n).toBeGreaterThan(0);
    expect(revoked(r.g.seen).length).toBe(1);
  });
});

describe("Hermes's review is not an input (test 15a, ADR 0040)", () => {
  test("a report, a comment or a card field that says `concerns`, or `consistent`, changes nothing: the same card merges and the same card refuses", async () => {
    for (const verdict of ["concerns", "consistent", "pending", "none"]) {
      const doc = show() as Record<string, any>;
      doc.task.advisory = verdict;
      doc.comments = [{ author: "default", body: `Hermes (advisory): ${verdict}`, created_at: 1_796_590_100 }];
      doc.latest_summary = `advisory ${verdict}`;
      const ok = rig({ show: doc });
      expect(await ok.run(), verdict).toMatchObject({ done: true });
      const bad = show({ meta: meta({ tests: { state: "not-run", passed: null, failed: null, command_id: "bun-test" } }) }) as Record<string, any>;
      bad.comments = doc.comments;
      expect(await rig({ show: bad }).run(), verdict).toMatchObject({ cannot: "tests-not-run" });
    }
  });

  test("the merge gate's source does not read the advisory at all", () => {
    const text = readFileSync(join(import.meta.dir, "merge.ts"), "utf8");
    expect(text.toLowerCase()).not.toContain("advisory");
    expect(text).not.toMatch(/\bconsistent\b|\bconcerns\b/);
  });
});
