// Tokens per task (PRD rule 19; build spec §17, decided 2026-12-02). A worker's tokens are the assistant lines of Claude Code's
// transcripts for the worktree its task was launched in (the launch record names it), between the task's dispatch and the end of
// its life. One message counts once, at the most each of its fields reached; cache reads are left out (they would drown the
// rest, and the Usage page keeps them apart). A task whose transcripts are not there has no figure: never a zero, never a guess.
// Only counts leave here, never a line of a transcript.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FactoryEvent } from "@kinas/factory";
import { launchRecordFile, readLaunchRecord } from "./plants.ts";

/** A merged task whose place was never cleaned is counted this long after its merge. */
export const SETTLE_MS = 15 * 60_000;
/** A transcript larger than this is not read (a runaway file must not stop the companion's loop). */
const MAX_FILE_BYTES = 256 * 1024 * 1024;

/** The folder name Claude Code gives a working folder under `projects`: every character that is not a letter or digit is a dash. */
export const encodeCwd = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, "-");

const whole = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);

function jsonlFiles(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...jsonlFiles(path));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(path);
  }
  return out;
}

/** The input, cache-write and output tokens of the worktree's messages between `from` and `to` (milliseconds, both included); null when there are none. */
export function tokensIn(projectsRoot: string, worktree: string, from: number, to: number): number | null {
  const dir = join(projectsRoot, encodeCwd(worktree));
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const seen = new Map<string, { input: number; cache: number; output: number }>();
  for (const file of jsonlFiles(dir)) {
    let text: string;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      if (raw === "") continue;
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (j.type !== "assistant" || typeof j.timestamp !== "string") continue;
      if (typeof j.cwd === "string" && j.cwd !== worktree) continue;
      const at = Date.parse(j.timestamp);
      if (!Number.isFinite(at) || at < from || at > to) continue;
      const m = j.message as { id?: unknown; model?: unknown; usage?: unknown } | undefined;
      if (!m || typeof m.id !== "string" || m.model === "<synthetic>" || typeof m.usage !== "object" || m.usage === null) continue;
      const u = m.usage as Record<string, unknown>;
      const prev = seen.get(m.id) ?? { input: 0, cache: 0, output: 0 };
      seen.set(m.id, {
        input: Math.max(prev.input, whole(u.input_tokens)),
        cache: Math.max(prev.cache, whole(u.cache_creation_input_tokens)),
        output: Math.max(prev.output, whole(u.output_tokens)),
      });
    }
  }
  if (seen.size === 0) return null;
  let total = 0;
  for (const m of seen.values()) total += m.input + m.cache + m.output;
  return total;
}

export interface Due {
  task: string;
  project: string;
  from: number;
  to: number;
}

/**
 * The tasks whose tokens can be counted now: dispatched and merged, not counted before, not already tried. Its hours run from its
 * first dispatch to its cleaning (the worktree's place is free after that), or to its merge once it has settled without one.
 */
export function dueTokens(events: FactoryEvent[], now: number, tried: ReadonlySet<string>): Due[] {
  const lives = new Map<string, { project: string; dispatched: number | null; merged: number | null; cleaned: number | null; counted: boolean }>();
  const earliest = (was: number | null, at: number): number => (was === null || at < was ? at : was);
  for (const e of events) {
    let l = lives.get(e.task);
    if (!l) {
      l = { project: e.project, dispatched: null, merged: null, cleaned: null, counted: false };
      lives.set(e.task, l);
    }
    if (e.event === "dispatched") l.dispatched = earliest(l.dispatched, e.at);
    else if (e.event === "merged") l.merged = earliest(l.merged, e.at);
    else if (e.event === "cleaned_up") l.cleaned = earliest(l.cleaned, e.at);
    else if (e.event === "tokens") l.counted = true;
  }
  const due: Due[] = [];
  for (const [task, l] of lives) {
    if (l.counted || tried.has(task) || l.dispatched === null || l.merged === null) continue;
    if (l.cleaned === null && now < l.merged + SETTLE_MS) continue;
    const to = l.cleaned === null ? l.merged : Math.max(l.cleaned, l.merged);
    if (to < l.dispatched) continue;
    due.push({ task, project: l.project, from: l.dispatched, to });
  }
  return due;
}

/** A finished task's tokens: its launch record names the worktree, and the transcripts under `claudeHome` are read for it. */
export function taskTokens(paths: { workers: string; claudeHome: string }, task: string, from: number, to: number): number | null {
  const record = readLaunchRecord(launchRecordFile(paths.workers, task));
  return record === null ? null : tokensIn(join(paths.claudeHome, "projects"), record.worktree, from, to);
}
