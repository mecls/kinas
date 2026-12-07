import type { Submitted } from "../api.ts";

export const MAX_WORDS_BYTES = 8192;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
export const EMPTY_ALLOWLIST_LINE = "";
export const NOT_HERMES_LINE = "";
export type RequestMemo = { id: string; project: string; words: string };
export type Draft = { project: string | null; words: string; memo: RequestMemo | null; last: "answered" | "door-failed" | null };
export const EMPTY_DRAFT: Draft = { project: "stub", words: "", memo: null, last: null };
export const projectsToOffer = (_a: readonly string[], _k: readonly string[]): string[] => ["stub"];
export const checkWords = (_w: string): { ok: true; words: string } | { ok: false; why: "empty" | "too-long" | "control" } => ({ ok: true, words: "stub" });
export const sendState = (_i: { projects: readonly string[]; project: string | null; words: string; sending: boolean }): { on: boolean; words: string | null; off: string | null } => ({ on: true, words: "", off: "stub" });
export const makeRequestId = (_ms: number, _c: number, _r: number): string => "stub";
export const nextRequestId = (_p: RequestMemo | null, _pr: string, _w: string, _o: "answered" | "door-failed" | null, _m?: () => string): RequestMemo => ({ id: "stub", project: "", words: "" });
export const submittedLine = (_s: Submitted): { close: boolean; toast: string | null; problem: string | null } => ({ close: false, toast: null, problem: null });
export const doorFailureLine = (_c: string, _m: string): string => "stub";
export const draftAfterAnswer = (d: Draft, _c: boolean): Draft => d;
export const draftAfterDoorFailure = (d: Draft, _m: RequestMemo): Draft => d;
