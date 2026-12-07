// The cloud allow-list (PRD rule 6; build spec §11.5 test 16): what may leave the lab is a list, and it covers Hermes too. The file is
// `<runner folder>/allowlist.json`, `{"v":1,"projects":[…]}`, and the runner reads it before it claims a card (a missing, unreadable or invalid file means
// it refuses everything). This companion is its only writer. A file it cannot read is never overwritten: it is the captain's data, so a change to a
// damaged one is refused and says why. Names are the contract's project names, so the list and the cards' tenants are the same words.

import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validProject } from "@kinas/engine-contract";
import type { Paths } from "./paths.ts";

/** The most names the list holds (the reading's own limit). */
export const ALLOWLIST_MAX = 100;
/** A list of a hundred names is a few kilobytes; a file past this is not one. */
const FILE_MAX = 32 * 1024;

export const allowlistFile = (paths: Pick<Paths, "runnerDir">): string => join(paths.runnerDir, "allowlist.json");

export type AllowlistRead = { state: "ok"; projects: string[] } | { state: "missing" } | { state: "damaged"; why: string };

/** The runner's own rule, and no looser: exactly `v` and `projects`, version 1, a list of at most the limit of project names, none twice. */
export function readAllowlist(paths: Pick<Paths, "runnerDir">): AllowlistRead {
  const file = allowlistFile(paths);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return { state: "damaged", why: "the allow-list is not a plain file" };
    if (st.size > FILE_MAX) return { state: "damaged", why: "the allow-list is too large to be one" };
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "damaged", why: "the allow-list cannot be read" };
  }
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return { state: "damaged", why: "the allow-list is not JSON" };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return { state: "damaged", why: "the allow-list is not an object" };
  const doc = o as Record<string, unknown>;
  if (Object.keys(doc).sort().join() !== "projects,v" || doc.v !== 1) return { state: "damaged", why: "the allow-list is not {v:1, projects} and nothing else" };
  const list = doc.projects;
  if (!Array.isArray(list) || list.length > ALLOWLIST_MAX) return { state: "damaged", why: `the allow-list holds more than ${ALLOWLIST_MAX} names, or is not a list` };
  if (!list.every((p) => validProject(p))) return { state: "damaged", why: "the allow-list holds a name that is not a project name" };
  if (new Set(list).size !== list.length) return { state: "damaged", why: "the allow-list holds a name twice" };
  return { state: "ok", projects: list as string[] };
}

export type AllowlistChange =
  | { outcome: "changed" | "unchanged"; projects: string[] }
  | { refused: "bad-project" | "allowlist-damaged" | "allowlist-full" | "allowlist-unwritable" };

/** Whole, owner-only, a temporary file in the same folder and then a rename, so the runner never reads half of it. */
function write(paths: Pick<Paths, "runnerDir">, projects: string[]): void {
  mkdirSync(paths.runnerDir, { recursive: true, mode: 0o700 });
  const file = allowlistFile(paths);
  const next = `${file}.kinas-new`;
  rmSync(next, { force: true });
  const fd = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify({ v: 1, projects })}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(next, file);
}

/** Puts a project on the list or takes it off. One read and one write with no waiting between them; the file is never replaced if it cannot be read. */
export function setAllowlist(paths: Pick<Paths, "runnerDir">, project: string, on: boolean): AllowlistChange {
  if (!validProject(project)) return { refused: "bad-project" };
  const now = readAllowlist(paths);
  if (now.state === "damaged") return { refused: "allowlist-damaged" };
  const held = now.state === "ok" ? now.projects : [];
  const has = held.includes(project);
  if (on === has) return { outcome: "unchanged", projects: held };
  if (on && held.length >= ALLOWLIST_MAX) return { refused: "allowlist-full" };
  const next = on ? [...held, project].sort() : held.filter((p) => p !== project);
  try {
    write(paths, next);
  } catch {
    rmSync(`${allowlistFile(paths)}.kinas-new`, { force: true });
    return { refused: "allowlist-unwritable" };
  }
  return { outcome: "changed", projects: next };
}

/** Whether a project may be sent to the engine: by its whole name, with its case, and nothing else (the App is checked separately, at submit). */
export const eligible = (project: string, list: readonly string[]): boolean => list.includes(project);
