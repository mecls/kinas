// The only file in the companion that starts Hermes, and its only runner (ADRs 0034, 0035; build spec §11.2 `KanbanCall`).
// The list is a type: each call is one fixed argument list, every id is checked against the contract's card id, and the
// answer is read from the pinned release's `--json` output, never from its database file and never from its HTTP API.
// Hermes ships a release about every four days, so the normalizers here are the one place a renamed field shows up: a field
// they need that is missing or of the wrong type is a refusal (the engine reads as degraded and the last reading stays), and
// a field Hermes adds is ignored. What they return has no workspace path, no host and no lock: those never leave this file.
// `kanban.test.ts` holds the guard that no other source starts Hermes.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { run } from "@kinas/context";
import { validCardId, validProject } from "@kinas/engine-contract";

export type KanbanCall =
  | { call: "list" }
  | { call: "show"; id: string }
  | { call: "runs"; id: string }
  | { call: "stats" }
  | { call: "diagnostics" }
  | { call: "version" }
  /** Slice 10: when the cloud sign-in ends. Hermes's own refresh-free status helper, run in Hermes's interpreter, printing four fields and never a token (build spec §24). */
  | { call: "login" }
 /** The companion's one write: the captain's Approve ends the card after the merge. Prints text, not JSON; the exit code is the truth. */
 | { call: "complete"; id: string; summary: string }
 /** Slice 7: the captain's task for the planner, one card on one project. Hermes dedupes on `key`, and prints the card as JSON (the same card for a repeated key). */
 | { call: "create"; title: string; body: string; project: string; key: string }
 /** Slice 7: a card that is off the allow-list is held, with the reason. Prints text; the exit code is the truth. */
 | { call: "block"; id: string; kind: "capability"; reason: string }
 /** Slice 8: the captain's answer to a worker's question, written as a comment by the captain; then `unblock` returns the card to `ready` for the runner. */
 | { call: "comment"; id: string; words: string }
 | { call: "unblock"; id: string }
 /** Slice 9: the captain's Deny, after her note: `review` goes back to `ready` for the runner (Hermes restores the assignee and keeps its counters). Prints text. */
 | { call: "reopen_review"; id: string }
 /** Slice 9: the captain's Escalate records its reason as a comment whose AUTHOR is `escalate:<reason>` (a structured field the reading and the runner read, never the text), then `assign` moves the card to the cloud lane while it is still blocked. */
 | { call: "escalate_note"; id: string; reason: "captain" }
 | { call: "assign"; id: string; profile: "pi-cloud" };

/** Free text for an argument: 1 to `max` characters, no control character, no NUL. */
function plain(text: string, max: number): string {
  if (typeof text !== "string" || text.length < 1 || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) throw new Error("not plain text");
  return text;
}

/** A task's words: 1 to `maxBytes` bytes of UTF-8, no NUL and no control character except a newline, a carriage return and a tab. */
function words(text: string, maxBytes: number): string {
  if (typeof text !== "string" || text.length < 1 || Buffer.byteLength(text, "utf8") > maxBytes || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new Error("not task words");
  return text;
}

/**
 * The fixed script of the `login` call. `get_nous_auth_status_local` NEVER refreshes a token (Hermes's own docstring: "no refresh POST / single-use token
 * spent"); the usual `get_auth_status` does, and a refresh run beside the gateway could end the captain's 30-day sign-in. Only these four fields are printed.
 */
export const LOGIN_SCRIPT =
  'import json;from hermes_cli.auth_nous import get_nous_auth_status_local as g;s=g();print(json.dumps({k:s.get(k) for k in ("logged_in","grant_expires_at","relogin_required","has_refresh_token")}))';

/** The argument list of one call, after `hermes`. Pure; the only place one is built. A bad id throws before anything runs. */
export function argvOf(c: KanbanCall): string[] {
  switch (c.call) {
    case "list":
      return ["kanban", "list", "--json"];
    case "stats":
      return ["kanban", "stats", "--json"];
    case "diagnostics":
      return ["kanban", "diagnostics", "--json"];
    case "version":
      return ["--version"];
    case "login":
      return ["-I", "-c", LOGIN_SCRIPT];
    case "show":
    case "runs":
      if (!validCardId(c.id)) throw new Error("not a card id");
      return ["kanban", c.call, c.id, "--json"];
    case "complete":
      if (!validCardId(c.id)) throw new Error("not a card id");
      // Joined to its flag, so a summary that starts with a dash is a value and never an option.
      return ["kanban", "complete", c.id, `--summary=${plain(c.summary, 300)}`];
    case "create":
      // The project is the card's tenant (the allow-list is checked against it), the planner its assignee, the captain its author. Options first, then `--`
      // and the title, so a title that starts with a dash is a value; the words are one joined option for the same reason.
      if (!validProject(c.project) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.key)) throw new Error("not a project or a key");
      return [
        "kanban", "create", "--assignee", "cto", "--tenant", c.project, "--idempotency-key", c.key, "--created-by", "captain",
        `--body=${words(c.body, 8192)}`, "--json", "--", plain(c.title, 200),
      ];
    case "comment":
      if (!validCardId(c.id)) throw new Error("not a card id");
      return ["kanban", "comment", c.id, "--author", "captain", "--", words(c.words, 8192)];
    case "unblock":
      if (!validCardId(c.id)) throw new Error("not a card id");
      return ["kanban", "unblock", c.id];
    case "reopen_review":
      if (!validCardId(c.id)) throw new Error("not a card id");
      return ["kanban", "reopen-review", c.id];
    case "escalate_note":
      // The author carries the reason, from a closed list of one; the body is one fixed sentence.
      if (!validCardId(c.id) || c.reason !== "captain") throw new Error("not a card or a reason");
      return ["kanban", "comment", c.id, "--author", `escalate:${c.reason}`, "--", "Sent to the cloud model by the captain."];
    case "assign":
      if (!validCardId(c.id) || c.profile !== "pi-cloud") throw new Error("not a card or a lane");
      return ["kanban", "assign", c.id, c.profile];
    case "block":
      if (!validCardId(c.id) || c.kind !== "capability") throw new Error("not a card or a kind");
      return ["kanban", "block", c.id, "--kind", c.kind, "--", plain(c.reason, 300)];
  }
}

export type KanbanResult = { ok: true; json: unknown } | { ok: true; text: string } | { ok: false; why: "not-installed" | "timed-out" | "failed" | "not-json" };

export interface Kanban {
  run(call: KanbanCall): Promise<KanbanResult>;
}

const LIMIT_MS = 15_000;

export interface KanbanDeps {
  /** The pinned launcher (`paths.hermes`). */
  bin: string;
  /** Hermes's own home folder for this engine. */
  hermesHome: string;
  /** The PATH children run with. */
  path: string;
  /** Hermes's own interpreter, for the `login` call only; without one that call is "not-installed". `launcherPython` finds it from the launcher. */
  python?: string;
}

/** The interpreter named on the first line of the launcher (a virtualenv's entry point says `#!<venv>/bin/python`), when that is an absolute path to a file that exists. */
export function launcherPython(bin: string): string | undefined {
  try {
    const head = readFileSync(realpathSync(bin)).subarray(0, 300).toString("utf8").split("\n")[0] ?? "";
    const m = /^#!\s*(\/[^\s]+)\s*$/.exec(head);
    return m && existsSync(m[1]!) ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

/** The environment Hermes runs with here: four names, nothing inherited (no provider key, no Herdr identity). */
export function kanbanEnv(d: KanbanDeps, home: string): Record<string, string> {
  return { PATH: d.path, HOME: home, HERMES_HOME: d.hermesHome, LANG: "C.UTF-8" };
}

export function kanbanRunner(d: KanbanDeps, home: string): Kanban {
  return {
    async run(call) {
      const argv = argvOf(call);
      const exe = call.call === "login" ? d.python : d.bin;
      if (exe === undefined) return { ok: false, why: "not-installed" };
      const r = await run([exe, ...argv], { cwd: d.hermesHome, env: kanbanEnv(d, home), timeoutMs: LIMIT_MS });
      if (r.timedOut) return { ok: false, why: "timed-out" };
      if (r.code === null && r.error) return { ok: false, why: "not-installed" };
      if (r.code !== 0) return { ok: false, why: "failed" };
      if (call.call === "version" || call.call === "complete" || call.call === "block" || call.call === "comment" || call.call === "unblock" || call.call === "reopen_review" || call.call === "escalate_note" || call.call === "assign") return { ok: true, text: r.stdout };
      try {
        return { ok: true, json: JSON.parse(r.stdout) };
      } catch {
        return { ok: false, why: "not-json" };
      }
    },
  };
}

/** Whether a source's text starts a process named for Hermes: the guard's test (kanban.ts itself is exempt). */
export function spawnsHermes(text: string): boolean {
  return /\b(?:run|spawn|spawnSync|execFile|execFileSync|exec)\s*\(\s*\[\s*(?:["'`]hermes["'`]|[A-Za-z_.]*hermes[A-Za-z_]*)/i.test(text);
}

// ---- what Hermes printed, as Kinas needs it ----

export const KANBAN_STATUSES = ["triage", "todo", "ready", "running", "blocked", "scheduled", "review", "done", "archived"] as const;
export type KanbanStatus = (typeof KANBAN_STATUSES)[number];

export interface KanbanCard {
  id: string;
  title: string;
  body: string;
  assignee: string | null;
  /** The project, by Kinas's own convention: every card carries its project's name as its tenant (the allow-list is checked against it). */
  tenant: string | null;
  status: KanbanStatus;
  priority: number;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  workspace_kind: string | null;
  branch_name: string | null;
  max_runtime_seconds: number | null;
  model_override: string | null;
  provider_override: string | null;
  completion_contract: string | null;
  last_failure_error: string | null;
}

export interface KanbanRun {
  id: number;
  profile: string;
  status: string;
  outcome: string | null;
  started_at: number;
  ended_at: number | null;
  summary: string | null;
  error: string | null;
  /** As Hermes stored it; `parseRunnerMetadata` judges it. */
  metadata: unknown;
  worker_pid: number | null;
}

export const BLOCK_KINDS = ["needs_input", "capability", "transient", "dependency"] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number] | "unknown";

export interface KanbanEvent {
  kind: string;
  at: number;
  run_id: number | null;
  /** A block's reason and its kind, and nothing else of an event's payload: the rest holds a workspace path and the host's name, which stop here. */
  reason: string | null;
  /** Only a `blocked` event has one: what the block asks of a person (`needs_input` is a question to answer; the others are held), or `unknown`. */
  block_kind: BlockKind | null;
}

export interface KanbanComment { author: string; body: string; at: number }

export interface KanbanDetail {
  card: KanbanCard;
  comments: KanbanComment[];
  events: KanbanEvent[];
  runs: KanbanRun[];
  latest_summary: string | null;
  parents: string[];
  children: string[];
}

type Refusal = { refused: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const ms = (seconds: number) => Math.round(seconds * 1000);

/** Read `o[k]` as a string, or null when it is null or absent; a value of another type throws. */
function optStr(o: Record<string, unknown>, k: string, max = 4000): string | null {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Error(`${k}: not a string`);
  return v.length > max ? v.slice(0, max) : v;
}
function reqStr(o: Record<string, unknown>, k: string, max = 4000): string {
  const v = o[k];
  if (typeof v !== "string") throw new Error(`${k}: missing or not a string`);
  return v.length > max ? v.slice(0, max) : v;
}
function reqNum(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${k}: missing or not a number`);
  return v;
}
function optNum(o: Record<string, unknown>, k: string): number | null {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${k}: not a number`);
  return v;
}

function guarded<T>(what: string, f: () => T): T | Refusal {
  try {
    return f();
  } catch (e) {
    return { refused: `${what}: ${e instanceof Error ? e.message : "unreadable"}` };
  }
}

export function normalizeCard(raw: unknown): KanbanCard | Refusal {
  return guarded("a card", () => {
    if (!isObj(raw)) throw new Error("not an object");
    const id = reqStr(raw, "id");
    if (!validCardId(id)) throw new Error("id: not a card id");
    const status = reqStr(raw, "status");
    if (!(KANBAN_STATUSES as readonly string[]).includes(status)) throw new Error(`status: ${status.slice(0, 20)} is not one this build knows`);
    const secs = (k: string) => {
      const n = optNum(raw, k);
      return n === null ? null : ms(n);
    };
    return {
      id,
      title: reqStr(raw, "title", 500),
      body: optStr(raw, "body", 20_000) ?? "",
      assignee: optStr(raw, "assignee", 100),
      tenant: optStr(raw, "tenant", 100),
      status: status as KanbanStatus,
      priority: optNum(raw, "priority") ?? 0,
      created_at: ms(reqNum(raw, "created_at")),
      started_at: secs("started_at"),
      completed_at: secs("completed_at"),
      workspace_kind: optStr(raw, "workspace_kind", 40),
      branch_name: optStr(raw, "branch_name", 200),
      max_runtime_seconds: optNum(raw, "max_runtime_seconds"),
      model_override: optStr(raw, "model_override", 200),
      provider_override: optStr(raw, "provider_override", 100),
      completion_contract: optStr(raw, "completion_contract", 100),
      last_failure_error: optStr(raw, "last_failure_error", 500),
    };
  });
}

function runOf(raw: unknown): KanbanRun {
  if (!isObj(raw)) throw new Error("a run: not an object");
  const ended = optNum(raw, "ended_at");
  return {
    id: reqNum(raw, "id"),
    profile: reqStr(raw, "profile", 100),
    status: reqStr(raw, "status", 40),
    outcome: optStr(raw, "outcome", 60),
    started_at: ms(reqNum(raw, "started_at")),
    ended_at: ended === null ? null : ms(ended),
    summary: optStr(raw, "summary", 2000),
    error: optStr(raw, "error", 500),
    metadata: raw.metadata ?? null,
    worker_pid: optNum(raw, "worker_pid"),
  };
}

export function normalizeRuns(raw: unknown): KanbanRun[] | Refusal {
  return guarded("the runs", () => {
    if (!Array.isArray(raw)) throw new Error("not a list");
    return raw.map(runOf);
  });
}

const idsOf = (x: unknown): string[] => (Array.isArray(x) ? x.map((v) => (isObj(v) ? String(v.id ?? "") : String(v))).filter(validCardId) : []);

export function normalizeShow(raw: unknown): KanbanDetail | Refusal {
  return guarded("a card in full", () => {
    if (!isObj(raw)) throw new Error("not an object");
    const card = normalizeCard(raw.task);
    if ("refused" in card) throw new Error(card.refused);
    const comments = (Array.isArray(raw.comments) ? raw.comments : []).map((c): KanbanComment => {
      if (!isObj(c)) throw new Error("a comment: not an object");
      return { author: reqStr(c, "author", 100), body: reqStr(c, "body", 4000), at: ms(reqNum(c, "created_at")) };
    });
    const events = (Array.isArray(raw.events) ? raw.events : []).map((e): KanbanEvent => {
      if (!isObj(e)) throw new Error("an event: not an object");
      const kind = reqStr(e, "kind", 60);
      const reason = (kind === "blocked" || kind === "block_loop_detected") && isObj(e.payload) && typeof e.payload.reason === "string" ? e.payload.reason.slice(0, 2000) : null;
      const block_kind: BlockKind | null = kind !== "blocked" ? null : isObj(e.payload) && typeof e.payload.kind === "string" && (BLOCK_KINDS as readonly string[]).includes(e.payload.kind) ? (e.payload.kind as BlockKind) : "unknown";
      return { kind, at: ms(reqNum(e, "created_at")), run_id: optNum(e, "run_id"), reason, block_kind };
    });
    const runs = normalizeRuns(raw.runs ?? []);
    if ("refused" in runs) throw new Error(runs.refused);
    return { card, comments, events, runs, latest_summary: optStr(raw, "latest_summary", 2000), parents: idsOf(raw.parents), children: idsOf(raw.children) };
  });
}

/** True when the event is Hermes's own: a block that recurred, so it held the card in triage instead of blocking it (real 0.23.6: a block counts by kind and recurs at most twice). */
export const LOOP_EVENT = "block_loop_detected";

export interface Block {
  /** What the block asks of a person: only `needs_input` is a question the captain can answer; `loop` is a card Hermes held after a second block of one kind. */
  kind: BlockKind | "loop";
  /** `b<run id>-<seconds>`: Hermes gives an event no id, so the run and the time stand for it. A newer block has a new key. */
  key: string;
  reason: string;
  run_id: number | null;
  at: number;
}

/** The open block of a blocked card: the latest `blocked` event, only while the card is blocked (ADR 0036: open means still blocked and this is the latest). */
export function latestBlock(d: KanbanDetail): Block | null {
  if (d.card.status !== "blocked") return null;
  let best: KanbanEvent | null = null;
  for (const e of d.events) if (e.kind === "blocked" && (best === null || e.at >= best.at)) best = e;
  if (best === null) return null;
  return { key: `b${best.run_id ?? 0}-${Math.floor(best.at / 1000)}`, reason: best.reason ?? "", kind: best.block_kind ?? "unknown", run_id: best.run_id, at: best.at };
}

/**
 * The question of a card Hermes held in triage because it was blocked a second time for one kind: `block_loop_detected` carries the reason, and `unblock`
 * refuses such a card, so it cannot be answered. Only while the card is in triage; the key is the event's run and second under the letter `l` (a block's is `b`), so a held card Retry or Escalate can act on is told from one nothing can.
 */
export function latestLoop(d: KanbanDetail): Block | null {
  if (d.card.status !== "triage") return null;
  let best: KanbanEvent | null = null;
  for (const e of d.events) if (e.kind === LOOP_EVENT && (best === null || e.at >= best.at)) best = e;
  if (best === null) return null;
  return { key: `l${best.run_id ?? 0}-${Math.floor(best.at / 1000)}`, reason: best.reason ?? "", kind: "loop", run_id: best.run_id, at: best.at };
}
