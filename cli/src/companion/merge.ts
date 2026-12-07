// The merge gate (build spec §11.4 "Approve and merge", test 15; ADR 0040): a pull request is merged only when the captain approves it AND the
// runner's own record says it may be. Nothing a model said counts. The conditions are Kinas's, read fresh at the moment of the decision, never
// from the last reading: the card's newest report from Kanban, then GitHub's own account of the pull request with a token made for this one
// repository and ended on every path out. GitHub is asked to merge only the commit that was tested (`sha`), so if the head moves between this
// check and the merge, GitHub itself refuses.
//
// What the input is: a card id. There is no other input, no field for a model's opinion of the work, and no way to give one (a test reads this
// file's text for that). The reasons a merge cannot go ahead are words the Mac shows as they are.
//
// The checks GitHub shows are read the one way this App can: its pull-request access shows `mergeable_state` and GitHub's own rules (branch
// protection, rulesets) refuse a merge whose required checks are not green. The App cannot read check runs or commit statuses; widening it to do
// so is the captain's decision (ADR 0029 term 1). A repository with no required checks has none to wait for, and `clean` says so.

import { githubCall } from "./engine-github.ts";
import { revoke, type AppDeps } from "./github-app.ts";
import { parseRepo, tokenMint } from "./engine-token.ts";
import type { Kanban, KanbanRun } from "./kanban.ts";
import { normalizeShow } from "./kanban.ts";
import { reviewOf } from "./reading.ts";
import { scrub } from "./scrub.ts";
import { validCardId } from "@kinas/engine-contract";

/** A sandbox proof older than this before the run began is not a proof (Kinas's own limit, six hours: the runner's default). */
export const MERGE_PROOF_MAX_AGE_MS = 6 * 3_600_000;
const STATE_TRIES = 4;
const STATE_WAIT_MS = 1_500;
/** What of GitHub's own words is shown: one line, capped. */
const WHY_MAX = 200;

export type MergeReason =
  | "changed" | "not-in-review" | "no-report" | "tests-not-run" | "tests-failed" | "security-failed" | "no-sandbox" | "no-pr" | "head-moved"
  | "pr-closed" | "pr-draft" | "pr-fork" | "pr-base" | "checks-red" | "blocked" | "behind" | "conflicts" | "github-not-ready"
  | "no-token" | "github-refused" | "merged-card-open";

export type MergeResult = { done: true; already: boolean } | { cannot: MergeReason; why: string };

export interface MergeDeps {
  kanban: Kanban;
  github: AppDeps;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
}

const cannot = (reason: MergeReason, why: string): MergeResult => ({ cannot: reason, why });
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** GitHub's words for a refusal: one line, scrubbed of paths, links and keys, capped. */
function theirWords(doc: unknown): string {
  const m = str(obj(doc)?.message);
  return m === null ? "" : scrub(m.replace(/\s+/g, " ").trim()).slice(0, WHY_MAX);
}

/**
 * `head` is the commit the captain was looking at when they approved (the ready decision's key names it): the task as it is now must still be
 * that commit, or nothing is asked of GitHub at all.
 */
export async function mergeReady(d: MergeDeps, task: string, head: string): Promise<MergeResult> {
  if (!validCardId(task)) return cannot("no-report", "That is not a task.");
  const shown = await d.kanban.run({ call: "show", id: task });
  if (!shown.ok || !("json" in shown)) return cannot("no-report", "The task could not be read.");
  const detail = normalizeShow(shown.json);
  if ("refused" in detail) return cannot("no-report", "The task could not be read.");
  const status = detail.card.status;
  if (status !== "review" && status !== "done") return cannot("not-in-review", "The task is not waiting for review.");

  const review = reviewOf(detail);
  if (review === null || review.meta === null) return cannot("no-report", "The worker's report is missing or was refused.");
  const { run, meta } = review;
  if (!/^[0-9a-f]{40}$/.test(head) || meta.head_sha !== head) return cannot("changed", "The task changed after you looked at it.");
  if (meta.tests.state === "not-run") return cannot("tests-not-run", "The tests were not run.");
  if (meta.tests.state !== "passed") return cannot("tests-failed", "The tests failed.");
  if (meta.security.state === "failed" || meta.security.state === "not-run") return cannot("security-failed", "A security check failed or did not run.");
  const why = sandboxWhy(meta.sandbox, run);
  if (why !== null) return cannot("no-sandbox", why);
  if (meta.tested_sha !== meta.head_sha) return cannot("head-moved", "The pull request is not the commit that was tested.");
  const pr = meta.pr === null ? null : prOf(meta.pr.url, meta.pr.number);
  if (pr === null) return cannot("no-pr", "There is no pull request to merge.");

  const minted = await tokenMint(d.github, `${pr.owner}/${pr.name}`);
  if ("refused" in minted) return cannot("no-token", "No GitHub token could be made for this repository.");
  const token = minted.reply.token;
  try {
    return await decide(d, task, status, pr, meta.head_sha, token);
  } finally {
    try {
      if (!(await revoke(d.github, token))) d.log("merge: a GitHub token was not ended; it ends by itself within the hour");
    } catch {
      d.log("merge: a GitHub token was not ended; it ends by itself within the hour");
    }
  }
}

/** The sandbox the report claims, against the run Kanban records: bubblewrap, proven before the run began and not longer before it than the limit. */
function sandboxWhy(s: { kind: "bwrap" | "none"; proven_at: number | null }, run: KanbanRun): string | null {
  if (s.kind !== "bwrap" || s.proven_at === null) return "The worker's sandbox was not proven.";
  if (s.proven_at > run.started_at) return "The sandbox was proven after the run began.";
  if (run.started_at - s.proven_at > MERGE_PROOF_MAX_AGE_MS) return "The sandbox proof was older than the limit when the run began.";
  return null;
}

function prOf(url: string, number: number): { owner: string; name: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
  if (m === null || Number(m[2]) !== number) return null;
  const repo = parseRepo(m[1]!);
  return repo === null ? null : { owner: repo.owner, name: repo.name, number };
}

async function decide(d: MergeDeps, task: string, status: string, pr: { owner: string; name: string; number: number }, head: string, token: string): Promise<MergeResult> {
  const where = `/repos/${pr.owner}/${pr.name}/pulls/${pr.number}`;
  const full = `${pr.owner}/${pr.name}`.toLowerCase();
  let doc: Record<string, unknown> | null = null;
  for (let attempt = 1; attempt <= STATE_TRIES; attempt++) {
    const got = await githubCall(d.github, "GET", where, token);
    if ("problem" in got) return cannot("github-refused", "GitHub did not answer.");
    if (got.status === 404) return cannot("github-refused", "GitHub says the pull request was not found (404).");
    if (got.status !== 200) return cannot("github-refused", `GitHub answered ${got.status} for the pull request.`);
    doc = obj(got.doc);
    if (doc === null || typeof doc.state !== "string" || obj(doc.head) === null || obj(doc.base) === null) return cannot("github-refused", "GitHub's answer about the pull request cannot be read.");
    const state = doc.mergeable_state;
    // Once it is merged or closed GitHub no longer works out a mergeable state; it is not waited for.
    if (doc.merged === true || doc.state !== "open" || (state !== "unknown" && state !== null && state !== undefined)) break;
    if (attempt < STATE_TRIES) await d.sleep(STATE_WAIT_MS);
  }
  if (doc === null) return cannot("github-refused", "GitHub's answer about the pull request cannot be read.");
  const headDoc = obj(doc.head)!;
  const baseDoc = obj(doc.base)!;
  const baseRepo = obj(baseDoc.repo);
  const headRepo = obj(headDoc.repo);

  if (headDoc.sha !== head) return cannot("head-moved", "The pull request's head moved after the tests ran.");
  if (doc.merged === true) {
    // Merged at the tested commit already (a first Approve whose card did not complete): only the card is left.
    return finish(d, task, status, true);
  }
  if (status === "done") return cannot("pr-closed", "The task is done but its pull request was not merged.");
  if (doc.state !== "open") return cannot("pr-closed", "The pull request is closed.");
  if (doc.draft === true) return cannot("pr-draft", "The pull request is a draft.");
  if (str(headRepo?.full_name)?.toLowerCase() !== full || str(baseRepo?.full_name)?.toLowerCase() !== full) return cannot("pr-fork", "The pull request comes from another repository.");
  if (baseDoc.ref !== baseRepo?.default_branch || typeof baseDoc.ref !== "string") return cannot("pr-base", "The pull request does not target the repository's default branch.");
  switch (doc.mergeable_state) {
    case "clean":
      break;
    case "unstable":
      return cannot("checks-red", "A check on the pull request is not passing.");
    case "blocked":
      return cannot("blocked", "GitHub holds the pull request: required checks or reviews are not satisfied.");
    case "behind":
      return cannot("behind", "The pull request is behind its base branch.");
    case "dirty":
      return cannot("conflicts", "The pull request has conflicts.");
    case "draft":
      return cannot("pr-draft", "The pull request is a draft.");
    default:
      return cannot("github-not-ready", "GitHub has not said whether the pull request can be merged.");
  }
  const method = baseRepo?.allow_squash_merge === true ? "squash" : baseRepo?.allow_merge_commit === true ? "merge" : baseRepo?.allow_rebase_merge === true ? "rebase" : null;
  if (method === null) return cannot("github-refused", "The repository allows no way of merging.");

  const put = await githubCall(d.github, "PUT", `${where}/merge`, token, { sha: head, merge_method: method });
  if ("problem" in put) return cannot("github-refused", "GitHub did not answer the merge.");
  const words = theirWords(put.doc);
  if (put.status === 409) return cannot("head-moved", `GitHub refused: the head moved.${words === "" ? "" : ` ${words}`}`.slice(0, WHY_MAX + 30));
  if (put.status !== 200 || obj(put.doc)?.merged !== true) return cannot("github-refused", `GitHub refused the merge (${put.status}).${words === "" ? "" : ` ${words}`}`);
  return finish(d, task, status, false);
}

/** The card ends only after GitHub says the pull request is merged; if Kanban will not complete it the pull request stays merged and the card stays in review. */
async function finish(d: MergeDeps, task: string, status: string, already: boolean): Promise<MergeResult> {
  if (status === "done") return { done: true, already: true };
  const r = await d.kanban.run({ call: "complete", id: task, summary: "Merged by the captain's approval." });
  if (!r.ok) return cannot("merged-card-open", "The pull request is merged, but the task could not be completed. Approve again to finish it.");
  return { done: true, already };
}
