// Tests only: a made-up card in review, a made-up GitHub (the App's key, the installation, the pull request) and the rig that runs the merge gate against them.
// Shared by merge.test.ts and decide.test.ts. Every repository, commit id, key and token here is invented.

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir, type Fetch } from "./github-app.ts";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { mergeReady, type MergeDeps } from "./merge.ts";

const FIX = join(import.meta.dir, "..", "..", "..", "fixtures", "engine");
export const META = JSON.parse(readFileSync(join(FIX, "runner-metadata.ok.synthetic.json"), "utf8")) as Record<string, any>;
export const SHOW = JSON.parse(readFileSync(join(FIX, "kanban", "show.review.synthetic.json"), "utf8")) as Record<string, any>;
export const ID = SHOW.task.id as string;
export const REPO = "example-owner/scratch-repo";
export const SHA = META.head_sha as string;
export const TOKEN = "ghs_FAKEfakeFAKEfakeFAKE0123456789";
export const RUN_START_S = 1_796_590_000; // Kanban keeps seconds
export const NOW = RUN_START_S * 1000 + 3_600_000;
export const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
export const uid = process.getuid!();

export function appState(): string {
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
export function show(over: { status?: string; meta?: Record<string, any> | "none"; runStart?: number } = {}): unknown {
  const doc = JSON.parse(JSON.stringify(SHOW)) as Record<string, any>;
  doc.task.status = over.status ?? "review";
  const run = doc.runs[1];
  run.started_at = over.runStart ?? RUN_START_S;
  run.ended_at = (over.runStart ?? RUN_START_S) + 500;
  if (over.meta === "none") run.metadata = null;
  else run.metadata = { ...META, ...(over.meta ?? {}) };
  return doc;
}
export const meta = (o: Record<string, any>): Record<string, any> => o;

export interface Seen { method: string; url: string; auth: string; body?: any }
export type Answer = { status: number; body?: unknown };
export type Answers = Record<string, Answer | Answer[] | (() => Answer)>;

export const prDoc = (over: Record<string, any> = {}) => ({
  number: 8, state: "open", draft: false, merged: false, mergeable_state: "clean",
  head: { sha: SHA, ref: "wt/task-0a1b", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true } },
  ...over,
});
export const goodAnswers = (over: Answers = {}): Answers => ({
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

export function github(answers: Answers): { fetch: Fetch; seen: Seen[] } {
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

export function rig(opts: { show?: unknown; answers?: Answers; completeFails?: boolean; state?: string } = {}) {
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
  return { deps, g, calls, logs, run: (head: string = SHA) => mergeReady(deps, ID, head) };
}
export const merged = (seen: Seen[]) => seen.filter((s) => s.method === "PUT" && s.url.endsWith("/merge"));
export const revoked = (seen: Seen[]) => seen.filter((s) => s.method === "DELETE" && s.url.endsWith("/installation/token"));
export const minted = (seen: Seen[]) => seen.filter((s) => s.method === "POST" && s.url.includes("/access_tokens"));
export const completes = (calls: KanbanCall[]) => calls.filter((c) => c.call === "complete");

