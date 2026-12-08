// The only parser of an rpc request (build spec §10, "the companion's rpc input"; ADR 0024). The Mac sends one JSON
// document on stdin; anything that is not exactly one of these shapes — an unknown verb, an extra field, a field of the
// wrong type, a string too long — is refused, and nothing runs. Verbs join as their slices land (§11.2).

import { validCardId, validProject } from "@kinas/engine-contract";
import { answerWords, decisionKey, requestId } from "./answer.ts";
import { INSTALL_ITEMS, type InstallItem } from "./setup.ts";
import { MODEL_ID } from "./model-default.ts";
import { validWords } from "./submit.ts";
import { validTaskId } from "./worker.ts";

export interface Cursor {
  epoch: string;
  offset: number;
  events: number;
}

export type Request =
  | { verb: "hello" }
  | { verb: "bundle"; cursor: Cursor | null }
  // The Hermes engine (ADR 0041): the neutral reading. A Firstmate companion has no such verb and refuses it as unknown.
  | { verb: "reading"; cursor: Cursor | null }
  // A task's feed from the runner (ADR 0034): `after` is the count of lines the Mac already holds; null is a first read.
  | { verb: "worker-log"; task: string; after: number | null }
  // Slice 6 (ADR 0036): the captain's Approve for the Hermes engine. An answer and a deny join with Slices 8 and 9; until then no other `kind` is accepted.
  | { verb: "decide"; task: string; key: string; kind: "approve"; request_id: string; from: "mac" }
  // Slice 8: the captain's answer to a worker's question; the key is the question's block (`b<run>-<seconds>`). The phone's answers come through the cloud store, never here.
  | { verb: "decide"; task: string; key: string; kind: "answer"; words: string; request_id: string; from: "mac" }
  // Slice 9: the captain's Deny with the note the worker is sent back with (key `ready-<sha>`), and Retry of a held card (key `b<run>-<seconds>`).
  | { verb: "decide"; task: string; key: string; kind: "deny"; words: string; request_id: string; from: "mac" }
  | { verb: "decide"; task: string; key: string; kind: "retry" | "escalate"; request_id: string; from: "mac" }
  // Slice 7 (PRD rules 6, 15; build spec §10): the captain's task, and the cloud allow-list. The phone's submission comes through the cloud store, never this door.
  | { verb: "submit-task"; project: string; words: string; request_id: string }
  | { verb: "set-allowlist"; project: string; on: boolean; confirm: true }
  | { verb: "set-default-model"; id: string; confirm: true; request_id: string }
  | { verb: "refresh" }
  | { verb: "view" }
  | { verb: "launch-first-mate" }
  | { verb: "focus"; workspace: string }
  | { verb: "open-workspace"; folder: string; label: string }
  // Slice 6: the Mac's answer. A phone's comes through the cloud store (slice 10), never through this door.
  | { verb: "answer"; task: string; key: string; words: string; request_id: string; from: "mac" }
  // Slice 8.1: pairing a phone through the cloud store (the companion holds the secret, the Mac never does).
  | { verb: "pair-start" }
  | { verb: "phones" }
  | { verb: "test-notification" }
  // Slice 11.2: when the Mac's window had focus, for "While you were away" (the companion keeps them with the factory's events).
  | { verb: "focus-report"; spans: [number, number][] }
  | { verb: "unpair"; id: string }
  | { verb: "install"; item: InstallItem; folder?: string; repo?: string; adopt?: boolean; restart?: boolean };

export type Validated = Request | { refused: string };

const MAX_STRING = 256;
/** A focus report carries at most this many spans, none from before 2020. */
const MAX_SPANS = 500;
const MIN_SPAN_MS = 1_577_836_800_000;
/** A folder's path under the projects folder, as the Mac's reader allows one. */
const MAX_FOLDER = 1024;
/** Open in the terminal's label (reader/workspace.rs `MAX_LABEL_CHARS`). */
const MAX_LABEL_CHARS = 80;

/** A Herdr workspace id as Herdr prints one (`w3`): letters, digits, `:`, `_`, `-`. */
export function workspaceId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9:_-]{1,64}$/.test(v);
}

/** A folder under the projects folder: `""` (the folder itself) or relative parts, none empty, `.` or `..`. */
export function relativeFolder(v: unknown): v is string {
  if (typeof v !== "string" || v.length > MAX_FOLDER || /[\u0000-\u001f\u007f]/.test(v)) return false;
  if (v === "") return true;
  return !v.startsWith("/") && v.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** A client folder's name under ~/projects, for `install clone`: one segment of plain characters. */
export function validFolder(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(v) && v !== "." && v !== "..";
}
/** GitHub's `owner/repo`, as the Mac reads it from a folder's origin. */
export function validRepo(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(v) && !v.endsWith("/..") && !v.endsWith("/.");
}
/** A workspace label: 1–80 characters and no control character. */
export function label(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && [...v].length <= MAX_LABEL_CHARS && !/[\u0000-\u001f\u007f]/.test(v);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function onlyKeys(o: Record<string, unknown>, allowed: string[]): string | null {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  return extra === undefined ? null : `unknown field ${JSON.stringify(extra.slice(0, 40))}`;
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function cursorOf(v: unknown): Cursor | null | string {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) return "cursor is not an object";
  const extra = onlyKeys(v, ["epoch", "offset", "events"]);
  if (extra) return extra;
  if (typeof v.epoch !== "string" || v.epoch.length > MAX_STRING) return "cursor.epoch is not a short string";
  if (!count(v.offset) || !count(v.events)) return "cursor.offset and cursor.events are counts";
  return { epoch: v.epoch, offset: v.offset, events: v.events };
}

const READY_KEY_SHAPE = /^ready-[0-9a-f]{40}$/;
const BLOCK_KEY_SHAPE = /^b[0-9]{1,10}-[0-9]{1,12}$/;

export function validate(input: unknown): Validated {
  if (!isObject(input)) return { refused: "the request is not an object" };
  switch (input.verb) {
    case "hello":
    case "refresh":
    case "view":
    case "phones":
    case "test-notification":
    case "pair-start":
    case "launch-first-mate": {
      const extra = onlyKeys(input, ["verb"]);
      return extra ? { refused: extra } : { verb: input.verb };
    }
    case "bundle":
    case "reading": {
      const extra = onlyKeys(input, ["verb", "cursor"]);
      if (extra) return { refused: extra };
      const cursor = cursorOf(input.cursor);
      return typeof cursor === "string" ? { refused: cursor } : { verb: input.verb, cursor };
    }
    case "worker-log": {
      const extra = onlyKeys(input, ["verb", "task", "after"]);
      if (extra) return { refused: extra };
      if (!validCardId(input.task)) return { refused: "task is not a card id" };
      if (input.after !== null && !count(input.after)) return { refused: "after is a count of lines or null" };
      return { verb: "worker-log", task: input.task, after: input.after };
    }
    case "decide": {
      if (input.kind !== "approve" && input.kind !== "answer" && input.kind !== "deny" && input.kind !== "retry" && input.kind !== "escalate") return { refused: "kind is not one this companion delivers" };
      const withWords = input.kind === "answer" || input.kind === "deny";
      const extra = onlyKeys(input, withWords ? ["verb", "task", "key", "kind", "words", "request_id", "from"] : ["verb", "task", "key", "kind", "request_id", "from"]);
      if (extra) return { refused: extra };
      if (!validCardId(input.task)) return { refused: "task is not a card id" };
      if (!decisionKey(input.key)) return { refused: "key is not a decision key" };
      if (!requestId(input.request_id)) return { refused: "request_id is not a request id" };
      if (input.from !== "mac") return { refused: "from is not mac" };
      // Slice 9: a Deny names a ready decision (the commit that was tested) and carries the note the worker is sent back with; a Retry names a block and carries nothing.
      if (input.kind === "deny") {
        if (!READY_KEY_SHAPE.test(input.key)) return { refused: "key is not a ready decision's key" };
        if (!validWords(input.words)) return { refused: "words are empty, hold a control character, or are over 8,192 bytes" };
        return { verb: "decide", task: input.task, key: input.key, kind: "deny", words: input.words, request_id: input.request_id, from: "mac" };
      }
      if (input.kind === "retry" || input.kind === "escalate") {
        if (!BLOCK_KEY_SHAPE.test(input.key)) return { refused: "key is not a block's key" };
        return { verb: "decide", task: input.task, key: input.key, kind: input.kind, request_id: input.request_id, from: "mac" };
      }
      if (input.kind === "answer") {
        if (!validWords(input.words)) return { refused: "words are empty, hold a control character, or are over 8,192 bytes" };
        return { verb: "decide", task: input.task, key: input.key, kind: "answer", words: input.words, request_id: input.request_id, from: "mac" };
      }
      return { verb: "decide", task: input.task, key: input.key, kind: "approve", request_id: input.request_id, from: "mac" };
    }
    case "submit-task": {
      const extra = onlyKeys(input, ["verb", "project", "words", "request_id"]);
      if (extra) return { refused: extra };
      if (!validProject(input.project)) return { refused: "project is not a project name" };
      if (!validWords(input.words)) return { refused: "words are empty, hold a control character, or are over 8,192 bytes" };
      if (!requestId(input.request_id)) return { refused: "request_id is not a request id" };
      return { verb: "submit-task", project: input.project, words: input.words, request_id: input.request_id };
    }
    case "set-allowlist": {
      const extra = onlyKeys(input, ["verb", "project", "on", "confirm"]);
      if (extra) return { refused: extra };
      if (!validProject(input.project)) return { refused: "project is not a project name" };
      if (typeof input.on !== "boolean") return { refused: "on is true or false" };
      if (input.confirm !== true) return { refused: "confirm must be true" };
      return { verb: "set-allowlist", project: input.project, on: input.on, confirm: true };
    }
    case "set-default-model": {
      const extra = onlyKeys(input, ["verb", "id", "confirm", "request_id"]);
      if (extra) return { refused: extra };
      if (typeof input.id !== "string" || !MODEL_ID.test(input.id)) return { refused: "id is not a model id" };
      if (input.confirm !== true) return { refused: "confirm must be true" };
      if (!requestId(input.request_id)) return { refused: "request_id is not a request id" };
      return { verb: "set-default-model", id: input.id, confirm: true, request_id: input.request_id };
    }
    case "focus-report": {
      const extra = onlyKeys(input, ["verb", "spans"]);
      if (extra) return { refused: extra };
      const spans = input.spans;
      if (!Array.isArray(spans) || spans.length > MAX_SPANS) return { refused: `spans is not a list of at most ${MAX_SPANS}` };
      const out: [number, number][] = [];
      for (const s of spans) {
        if (!Array.isArray(s) || s.length !== 2 || !Number.isSafeInteger(s[0]) || !Number.isSafeInteger(s[1]) || s[0] < MIN_SPAN_MS || s[0] > s[1]) return { refused: "a span is a start and an end in milliseconds, start first" };
        out.push([s[0], s[1]]);
      }
      return { verb: "focus-report", spans: out };
    }
    case "unpair": {
      const extra = onlyKeys(input, ["verb", "id"]);
      if (extra) return { refused: extra };
      return typeof input.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(input.id) ? { verb: "unpair", id: input.id } : { refused: "id is not a phone's id" };
    }
    case "focus": {
      const extra = onlyKeys(input, ["verb", "workspace"]);
      if (extra) return { refused: extra };
      return workspaceId(input.workspace) ? { verb: "focus", workspace: input.workspace } : { refused: "workspace is not a Herdr workspace id" };
    }
    case "open-workspace": {
      const extra = onlyKeys(input, ["verb", "folder", "label"]);
      if (extra) return { refused: extra };
      if (!relativeFolder(input.folder)) return { refused: "folder is not a folder under the projects folder" };
      if (!label(input.label)) return { refused: "label is not a workspace label" };
      return { verb: "open-workspace", folder: input.folder, label: input.label };
    }
    case "answer": {
      const extra = onlyKeys(input, ["verb", "task", "key", "words", "request_id", "from"]);
      if (extra) return { refused: extra };
      if (typeof input.task !== "string" || !validTaskId(input.task)) return { refused: "task is not a task id" };
      if (!decisionKey(input.key)) return { refused: "key is not a decision key" };
      if (!answerWords(input.words)) return { refused: "words are empty, hold a NUL, or are over 8,192 bytes" };
      if (!requestId(input.request_id)) return { refused: "request_id is not a request id" };
      if (input.from !== "mac") return { refused: "from is not mac" };
      return { verb: "answer", task: input.task, key: input.key, words: input.words, request_id: input.request_id, from: "mac" };
    }
    case "install": {
      // Slice 4 (§17 2026-11-25 #4): one item; `clone` names its folder and repository, `adopt` only Herdr's service.
      const extra = onlyKeys(input, ["verb", "item", "folder", "repo", "adopt", "restart"]);
      if (extra) return { refused: extra };
      if (typeof input.item !== "string" || !(INSTALL_ITEMS as readonly string[]).includes(input.item)) return { refused: "item is not one Kinas installs" };
      const item = input.item as InstallItem;
      if (item === "clone") {
        if (!validFolder(input.folder)) return { refused: "folder is not a folder name" };
        if (!validRepo(input.repo)) return { refused: "repo is not a GitHub owner/repo" };
        if (input.adopt !== undefined) return { refused: "adopt is for Herdr's service only" };
        return { verb: "install", item, folder: input.folder, repo: input.repo };
      }
      if (input.folder !== undefined || input.repo !== undefined) return { refused: "folder and repo are for clone only" };
      if (input.restart !== undefined) {
        // ADR 0027: the second click that restarts Herdr's server, for the workers' sandbox only.
        if (item !== "worker-sandbox" || typeof input.restart !== "boolean" || input.adopt !== undefined) return { refused: "restart is for the workers' sandbox only" };
        return { verb: "install", item, restart: input.restart };
      }
      if (input.adopt !== undefined) {
        if (item !== "herdr-service" || typeof input.adopt !== "boolean") return { refused: "adopt is for Herdr's service only" };
        return { verb: "install", item, adopt: input.adopt };
      }
      return { verb: "install", item };
    }
    default:
      return { refused: "unknown verb" };
  }
}
