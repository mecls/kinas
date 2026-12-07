// A task from the captain (PRD rules 6, 15 and 18; ADR 0039; build spec §11.4 "Submit"): the Mac's words become ONE card for the planner (`cto`), on one
// project, once however many times the same request arrives. Tasks come from the captain only: this is the only place a card is made by Kinas, and
// its words are the captain's own, typed on the Mac (or, with Slice 8, the phone), never text found in an issue or a page.
//
// What is checked, in this order, and what each costs: the request's shape (nothing leaves); a request seen before (the same card back, nothing asked of
// anyone); the allow-list (rule 6: a project that is not on it sends nothing anywhere, not even a call to GitHub); the project's folder and its origin on
// the engine's machine (its git config is read and nothing else of the project); the GitHub App installed on that repository (ADR 0032); then the card.
// The project's code is never read, so none of it can go out (AC-6). The words go to Hermes once, as the card's opening post, and to nothing else: not a
// log line, not GitHub, not a refusal, not the record kept here.

import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validCardId, validProject } from "@kinas/engine-contract";
import { requestId } from "./answer.ts";
import { eligible, readAllowlist } from "./allowlist.ts";
import { OWNER, NAME } from "./engine-github.ts";
import { installationOf, readApp, repoOf, type AppDeps } from "./github-app.ts";
import type { Kanban } from "./kanban.ts";
import type { Paths } from "./paths.ts";
import { originUrl } from "./run.ts";
import { writeWhole } from "./written.ts";

export interface SubmitRequest {
  project: string;
  words: string;
  requestId: string;
}

export type SubmitReply =
  | { outcome: "created" | "already"; task: string }
  | { outcome: "refused"; reason: SubmitReason; why: string };

export type SubmitReason =
  | "bad-request" | "not-on-allowlist" | "allowlist-unreadable" | "no-project-folder" | "not-github" | "no-app" | "app-not-installed" | "github-unavailable" | "create-failed";

export interface SubmitDeps {
  paths: Pick<Paths, "state" | "runnerDir" | "projectRoots">;
  uid: number;
  kanban: Kanban;
  github: AppDeps;
  /** One fixed line per submission or refusal: never a project, a card, a repository or any words. */
  log: (line: string) => void;
  clock: () => number;
}

/** The words may be up to this many bytes (the Mac checks the same limit before it sends). */
export const WORDS_MAX_BYTES = 8192;

/** The captain's words, a task or an answer: something to read, at most the limit in UTF-8 bytes, with no NUL and no control character except a new line, a tab and a carriage return. */
export function validWords(words: unknown): words is string {
  return typeof words === "string" && words.trim() !== "" && Buffer.byteLength(words, "utf8") <= WORDS_MAX_BYTES && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(words);
}
/** The card's title: the words' first line, made plain, cut here. */
const TITLE_MAX = 120;
/** A git config is a few lines; one past this is not read. */
const GIT_CONFIG_MAX = 64 * 1024;

const refuse = (reason: SubmitReason, why: string): SubmitReply => ({ outcome: "refused", reason, why: why.replace(/\s+/g, " ").slice(0, 240) });

const submissions = (paths: Pick<Paths, "state">) => join(paths.state, "submissions");

/** The first line of the words that has anything in it, with its whitespace made single spaces, cut at a word if it can be and never empty. */
export function titleOf(words: string): string {
  const first = words.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l !== "") ?? "";
  if (first.length <= TITLE_MAX) return first;
  const cut = first.slice(0, TITLE_MAX);
  const space = cut.lastIndexOf(" ");
  return (space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd();
}

/** The card a request already made: the record's own file for that request id, or null. Nothing of the words is in it. */
function earlier(paths: Pick<Paths, "state">, id: string): string | null {
  try {
    const doc = JSON.parse(readFileSync(join(submissions(paths), `${id}.json`), "utf8")) as { v?: unknown; task?: unknown };
    return doc.v === 1 && typeof doc.task === "string" && validCardId(doc.task) ? doc.task : null;
  } catch {
    return null;
  }
}

/** `[remote "origin"]`'s repository on github.com, from the project's own git config by its own path, and nothing else of the folder. */
function repoOfProject(roots: readonly string[], project: string): { owner: string; name: string } | "no-folder" | "not-github" {
  for (const root of roots) {
    const config = join(root, project, ".git", "config");
    try {
      const git = lstatSync(join(root, project, ".git"));
      if (!git.isDirectory()) continue;
      const st = lstatSync(config);
      if (!st.isFile()) continue;
      if (st.size > GIT_CONFIG_MAX) return "not-github";
      const origin = originUrl(readFileSync(config, "utf8"));
      const repo = origin === null ? null : repoOf(origin);
      return repo !== null && OWNER.test(repo.owner) && NAME.test(repo.name) ? repo : "not-github";
    } catch {
      continue;
    }
  }
  return "no-folder";
}

export async function submitTask(d: SubmitDeps, r: SubmitRequest): Promise<SubmitReply> {
  const out = await decide(d, r);
  d.log(out.outcome === "refused" ? "companion: task refused" : "companion: task submitted");
  return out;
}

async function decide(d: SubmitDeps, r: SubmitRequest): Promise<SubmitReply> {
  if (!validProject(r.project)) return refuse("bad-request", "That request cannot be read: the project is not a project name.");
  if (!validWords(r.words)) return refuse("bad-request", "That request cannot be read: the words are empty, too long or hold a control character.");
  if (!requestId(r.requestId)) return refuse("bad-request", "That request cannot be read: its id is not a request id.");

  const seen = earlier(d.paths, r.requestId);
  if (seen !== null) return { outcome: "already", task: seen };

  const list = readAllowlist(d.paths);
  if (list.state !== "ok") return refuse("allowlist-unreadable", "The cloud allow-list can't be read, so nothing is sent: the engine works only on projects on it.");
  if (!eligible(r.project, list.projects)) return refuse("not-on-allowlist", "That project isn't on the cloud allow-list: its task text and code would go to a cloud model, so nothing is sent.");

  const repo = repoOfProject(d.paths.projectRoots, r.project);
  if (repo === "no-folder") return refuse("no-project-folder", "That project has no folder with a git repository on the engine's machine.");
  if (repo === "not-github") return refuse("not-github", "That project's origin isn't a repository on github.com, so it can't be published.");

  const app = readApp(d.github.paths, d.uid);
  if ("problem" in app) return refuse("no-app", "The GitHub App isn't set up on the engine's machine, so no pull request could be made.");
  const inst = await installationOf(d.github, app, repo);
  if ("problem" in inst) {
    if (/isn't installed/.test(inst.problem)) return refuse("app-not-installed", `The GitHub App isn't installed on ${repo.owner}/${repo.name}.`);
    if (/refused the App's key/.test(inst.problem)) return refuse("no-app", "GitHub refused the App's key on the engine's machine.");
    return refuse("github-unavailable", "GitHub didn't answer, so the project could not be checked.");
  }

  const made = await d.kanban.run({ call: "create", title: titleOf(r.words), body: r.words, project: r.project, key: `kinas-${r.requestId}` });
  if (!made.ok || !("json" in made)) return refuse("create-failed", "The engine could not take the task.");
  const card = made.json as { id?: unknown; tenant?: unknown; assignee?: unknown } | null;
  if (card === null || typeof card !== "object" || typeof card.id !== "string" || !validCardId(card.id) || card.tenant !== r.project || card.assignee !== "cto") {
    return refuse("create-failed", "The engine answered in a way that is not the card it was asked for.");
  }
  try {
    mkdirSync(submissions(d.paths), { recursive: true, mode: 0o700 });
    writeWhole(join(submissions(d.paths), `${r.requestId}.json`), `${JSON.stringify({ v: 1, task: card.id, project: r.project, at: d.clock() })}\n`, 0o600);
  } catch {
    d.log("companion: a submission could not be recorded; a repeat is made one card by Hermes's own key");
  }
  return { outcome: "created", task: card.id };
}
