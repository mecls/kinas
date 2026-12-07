// The phone's answers and task submissions for the Hermes engine (build spec §20 D4; ADR 0033 and 0036 carried; AC-5, AC-2's phone half). The store holds what a
// phone sent as pending; every few seconds the companion takes it, delivers it through the same `decide` and `submit-task` the Mac's go through, and tells the
// store what became of each. The Firstmate-era `phone.ts` stays as it was; this is its twin for the other engine.
//
// An answer older than a minute is never delivered (the captain was looking at a question that has moved on). A task is good for ten minutes: it is the
// captain's own words, but a task made hours after it was typed would be a surprise. A refusal that may pass (the engine would not take it now, GitHub did not
// answer) leaves the item pending and is tried again on the next tick, within those limits; a refusal for good is told to the store with its sentence. The
// words are never in a log line and never told to the store; the request id the phone chose is made safe before it names anything here.

import { createHash } from "node:crypto";
import { CAPS, CloudError, clamp, type PendingAnswer, type SettleOutcome } from "./cloud.ts";
import { decide, type DecideDeps, type DecideReply } from "./decide.ts";
import type { EngineCloud, PendingSubmission, SubmissionDetail } from "./engine-cloud.ts";
import { ANSWER_TTL_MS } from "./phone.ts";
import { scrub } from "./scrub.ts";
import { submitTask, type SubmitDeps, type SubmitReply } from "./submit.ts";

export { ANSWER_TTL_MS };
/** A phone's task is good for this long after it was sent. */
export const SUBMISSION_TTL_MS = 10 * 60_000;
export const ENGINE_PHONE_EVERY_MS = 5_000;

export interface EnginePhoneDeps {
  cloud: EngineCloud;
  decide: DecideDeps;
  submit: SubmitDeps;
  clock: () => number;
  /** One fixed line per failure, never a request, a task, a project or any words. */
  log: (line: string) => void;
}

/** What the store was last told, so a thing said once is not said every tick while the process lives (reserved: the Firstmate twin keeps read marks here). */
export interface EnginePhoneState {
  told: Set<string>;
}
export const freshEnginePhone = (): EnginePhoneState => ({ told: new Set() });

/** The phone's own request id is made safe: a name this companion keeps, whatever the phone sent. The same id always gives the same name, so a retry is the same request. */
export const keptId = (phoneId: string): string => `ph-${createHash("sha256").update(phoneId).digest("hex").slice(0, 32)}`;

/** A refusal that may pass, so the item stays pending and is tried again (the engine or GitHub was not ready), against one that will not change. */
const RETRY: ReadonlySet<string> = new Set(["busy", "kanban-failed", "github-refused", "github-not-ready", "no-token", "merged-card-open", "github-unavailable", "create-failed"]);

const failed = (log: (l: string) => void, e: unknown) => log(`companion: cloud failed (${e instanceof CloudError ? e.status : "error"})`);

const sentence = (why: string) => clamp(scrub(why).replace(/\s+/g, " ").trim(), CAPS.reply);

/** One answer's outcome for the store, with the line it shows; or null when it stays pending. */
async function settleOf(a: PendingAnswer, d: EnginePhoneDeps): Promise<{ outcome: SettleOutcome; reply?: string } | null> {
  if (d.clock() - a.submittedAt > ANSWER_TTL_MS) return { outcome: "expired" };
  if (a.kind === "deny") return { outcome: "not_open", reply: "Deny isn't available yet: it arrives with corrections." };
  const id = keptId(a.requestId);
  const reply: DecideReply = await decide(d.decide, a.kind === "answer"
    ? { task: a.task, key: a.decision, kind: "answer", words: a.text, requestId: id, from: "phone" }
    : { task: a.task, key: a.decision, kind: "approve", requestId: id, from: "phone" });
  if (reply.outcome === "refused") return RETRY.has(reply.reason) ? null : { outcome: "not_open", reply: sentence(reply.why) };
  return { outcome: reply.outcome };
}

async function tendAnswers(d: EnginePhoneDeps): Promise<void> {
  let pending: PendingAnswer[];
  try {
    pending = await d.cloud.takeAnswers();
  } catch (e) {
    failed(d.log, e);
    return;
  }
  for (const a of pending) {
    let settled: Awaited<ReturnType<typeof settleOf>>;
    try {
      settled = await settleOf(a, d);
    } catch {
      d.log("companion: a phone answer failed");
      continue;
    }
    if (settled === null) continue;
    try {
      await d.cloud.settleAnswer(a.requestId, settled.outcome, d.clock(), settled.reply);
    } catch (e) {
      // The comment may be written: the next tick asks again under the same kept id, and the engine says already.
      failed(d.log, e);
    }
  }
}

/** One submission's outcome for the store, or null when it stays pending. */
async function submissionOf(s: PendingSubmission, d: EnginePhoneDeps): Promise<{ outcome: "created" | "already" | "refused" | "expired"; detail?: SubmissionDetail } | null> {
  if (d.clock() - s.submittedAt > SUBMISSION_TTL_MS) return { outcome: "expired" };
  const r: SubmitReply = await submitTask(d.submit, { project: s.project, words: s.words, requestId: keptId(s.requestId) });
  if (r.outcome === "refused") return RETRY.has(r.reason) ? null : { outcome: "refused", detail: { reason: r.reason, why: sentence(r.why) } };
  return { outcome: r.outcome, detail: { task: r.task } };
}

async function tendSubmissions(d: EnginePhoneDeps): Promise<void> {
  let pending: PendingSubmission[];
  try {
    pending = await d.cloud.takeSubmissions();
  } catch (e) {
    failed(d.log, e);
    return;
  }
  for (const s of pending) {
    let settled: Awaited<ReturnType<typeof submissionOf>>;
    try {
      settled = await submissionOf(s, d);
    } catch {
      d.log("companion: a phone task failed");
      continue;
    }
    if (settled === null) continue;
    try {
      await d.cloud.settleSubmission(s.requestId, settled.outcome, d.clock(), settled.detail);
    } catch (e) {
      failed(d.log, e);
    }
  }
}

export async function tendEnginePhone(d: EnginePhoneDeps, _st: EnginePhoneState): Promise<void> {
  await tendAnswers(d);
  await tendSubmissions(d);
}

/** The loop: a tick now, then every five seconds after the last has finished. Never returns; a tick that throws is logged. */
export async function enginePhoneLoop(d: EnginePhoneDeps, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<never> {
  const st = freshEnginePhone();
  for (;;) {
    const started = d.clock();
    try {
      await tendEnginePhone(d, st);
    } catch (e) {
      d.log(`companion: phone failed (${(e as Error).name})`);
    }
    await sleep(Math.max(0, ENGINE_PHONE_EVERY_MS - (d.clock() - started)));
  }
}
