import type { Submitted } from "../api.ts";

// The New task sheet's rules (PRD §3.1, rules 6, 15, 18; build spec test 30; DESIGN.md 1.15). Pure, so newTask.test.ts holds them
// and the sheet only draws: what is offered, whether Send is on, the request id's life, and the words of every answer.

/** What Rust and the companion accept of a task: the text, in bytes (UTF-8), once trimmed. */
export const MAX_WORDS_BYTES = 8192;

/** The companion's pattern for a request id. */
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;

export const EMPTY_ALLOWLIST_LINE = "No project is on the cloud allow-list yet. Add one in Settings, The engine.";
export const NO_FOLDER_LINE = "None of the projects on the cloud allow-list is a project folder on this Mac.";
export const NOT_HERMES_LINE = "This machine isn't set to the Hermes engine.";
/** What the sheet says about itself, once, in the quiet line under the box (the Gate 1 mockup). */
export const SHEET_NOTE =
  "Goes to Hermes through the home lab. Words only: no code leaves this window. Local model work is slow: expect queued first, then minutes to hours.";

/**
 * The projects the sheet lists (test 30): only those on the allow-list, sorted, each once. When the Mac knows its project
 * folders, only those it knows; an empty `known` means the Mac has not read them yet, and the allow-list alone decides — the
 * companion refuses anything not on its own list either way.
 */
export function projectsToOffer(allowlist: readonly string[], known: readonly string[]): string[] {
  const here = new Set(known);
  return [...new Set(allowlist)].filter((p) => here.size === 0 || here.has(p)).sort((a, b) => a.localeCompare(b));
}

/** What the sheet says in the picker's place when it offers nothing: the list is empty, or none of its projects is a folder this Mac knows (the list is not empty, and Settings shows it). Null when something is offered. */
export function emptyLine(allowlist: readonly string[], known: readonly string[]): string | null {
  if (allowlist.length === 0) return EMPTY_ALLOWLIST_LINE;
  return projectsToOffer(allowlist, known).length === 0 ? NO_FOLDER_LINE : null;
}

const bytes = (s: string) => new TextEncoder().encode(s).length;
/** NUL and every other control character except a new line, a tab and a carriage return. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export type WordsCheck = { ok: true; words: string } | { ok: false; why: "empty" | "too-long" | "control" };

/** The words as they would be sent (trimmed at both ends), or why they cannot be. The control check comes first: a hidden character is refused, never trimmed away. */
export function checkWords(typed: string): WordsCheck {
  if (CONTROL.test(typed)) return { ok: false, why: "control" };
  const words = typed.trim();
  if (words === "") return { ok: false, why: "empty" };
  if (bytes(words) > MAX_WORDS_BYTES) return { ok: false, why: "too-long" };
  return { ok: true, words };
}

const WORDS_OFF = {
  "too-long": `A task is at most ${MAX_WORDS_BYTES} bytes: shorten it.`,
  control: "A task can't hold control characters.",
} as const;

/** Whether Send is on, the words it would send, and the one line that says why it is off when there is something to say. An empty box says nothing: it is simply empty. */
export function sendState(i: { projects: readonly string[]; project: string | null; words: string; sending: boolean }): { on: boolean; words: string | null; off: string | null } {
  if (i.projects.length === 0) return { on: false, words: null, off: EMPTY_ALLOWLIST_LINE };
  const checked = checkWords(i.words);
  if (!checked.ok) return { on: false, words: null, off: checked.why === "empty" ? null : WORDS_OFF[checked.why] };
  const chosen = i.project !== null && i.projects.includes(i.project);
  return { on: chosen && !i.sending, words: checked.words, off: null };
}

/** A request id: `mac-<ms>-<counter>-<4 hex>`. The clock and the dice are the caller's, so a test can fix them. */
export function makeRequestId(ms: number, counter: number, dice: number): string {
  return `mac-${ms}-${counter}-${(Math.abs(Math.trunc(dice)) & 0xffff).toString(16).padStart(4, "0")}`;
}

let counter = 0;
/** A fresh id for this window: the clock, a counter that never repeats within it, and four hex digits of chance. */
export const newRequestId = (): string => makeRequestId(Date.now(), ++counter, Math.floor(Math.random() * 0x10000));

/** The id a send used, with the project and words it was for. */
export interface RequestMemo {
  id: string;
  project: string;
  words: string;
}

/**
 * The id the next send uses (PRD rule 18): the one the last try used, when that try never reached the companion (a door failure) and the
 * project and words are the same — so the companion and Hermes see one task however many times the captain presses Send. After any answer
 * from the companion, or with other words or another project, a new id: the next send is a new task.
 */
export function nextRequestId(prev: RequestMemo | null, project: string, words: string, last: "answered" | "door-failed" | null, mint: () => string = newRequestId): RequestMemo {
  if (prev && last === "door-failed" && prev.project === project && prev.words === words) return prev;
  return { id: mint(), project, words };
}

/** What the sheet keeps between openings until the words are sent: the project, the words, and the id a failed try used. */
export interface Draft {
  project: string | null;
  words: string;
  memo: RequestMemo | null;
  /** How the try that made `memo` ended. */
  last: "answered" | "door-failed" | null;
}
export const EMPTY_DRAFT: Draft = { project: null, words: "", memo: null, last: null };

/** The companion answered: a sent task empties the draft; a refusal keeps the project and the words and forgets the id. */
export const draftAfterAnswer = (d: Draft, closed: boolean): Draft => (closed ? EMPTY_DRAFT : { project: d.project, words: d.words, memo: null, last: "answered" });
/** The door failed: nothing reached the engine; the words and the id are kept for the next try. */
export const draftAfterDoorFailure = (d: Draft, memo: RequestMemo): Draft => ({ project: d.project, words: d.words, memo, last: "door-failed" });

/** The sentence of a refusal, one line, no longer than the contract's 240 characters. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);

/** What the companion's answer does to the sheet: closes it with a toast, or stays open with the refusal's own sentence. */
export function submittedLine(s: Submitted): { close: boolean; toast: string | null; problem: string | null } {
  if (s.outcome === "created") return { close: true, toast: "Sent to Hermes", problem: null };
  if (s.outcome === "already") return { close: true, toast: "Already sent", problem: null };
  const why = s.why === null ? "" : oneLine(s.why);
  return { close: false, toast: null, problem: why !== "" ? why : s.reason ? `Hermes refused this task (${oneLine(s.reason)}).` : "Hermes refused this task." };
}

const BAD: Record<string, string> = {
  bad_project: "the project's name is not one Hermes can use.",
  bad_words: "the words are empty, too long, or hold a character that can't be sent.",
  bad_request: "its request number was not accepted. Try again.",
};

/** What a door failure says (a CrewError): nothing reached the engine, and the words are kept. */
export function doorFailureLine(code: string | null, message: string): string {
  if (code === "not_hermes" || code === "engine_not_ready") return NOT_HERMES_LINE;
  if (code !== null && BAD[code]) return `That can't be sent: ${BAD[code]}`;
  const said = message.trim();
  return said !== "" ? said : "Can't reach the home lab. Nothing was queued; your words are kept.";
}

/** What a key does in the sheet (keymap.md): ⌘Enter sends, Esc closes, Tab and ⇧Tab move between its stops; Enter and ⇧Enter are new lines in the box, so they are nothing here. */
export function sheetKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): "send" | "close" | "tab" | "shift-tab" | null {
  if (e.key === "Escape") return "close";
  if (e.key === "Enter") return e.metaKey && !e.ctrlKey && !e.altKey ? "send" : null;
  if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return e.shiftKey ? "shift-tab" : "tab";
  return null;
}

/** The stop Tab lands on, wrapping at both ends so focus never leaves the sheet; -1 when there is no stop. `current` is -1 when focus is on none of them. */
export function tabTarget(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (current < 0) return backwards ? count - 1 : 0;
  return (current + (backwards ? -1 : 1) + count) % count;
}
