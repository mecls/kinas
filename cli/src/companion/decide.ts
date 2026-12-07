// The captain's decision, delivered to the Hermes engine (ADR 0036; build spec §10 `decide`, §11.4 "Approve and merge"). One typed request: today
// `approve`; an answer arrives with Slice 8 and a deny with the corrections. It is delivered once (a request id is its own idempotency key), only
// while the decision it names is still the one on the card (the ready key names the tested commit), and never twice at the same time (one lock per
// task). A refusal is an answer, not an error, and is not remembered: the same tap can be made again once what stopped it is put right.
//
// What is kept is the outcome of a request that was delivered: no token, no words, owner-only. The merge itself is `merge.ts`.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync, constants } from "node:fs";
import { join } from "node:path";
import { validCardId } from "@kinas/engine-contract";
import { requestId } from "./answer.ts";
import { mergeReady, type MergeDeps, type MergeReason } from "./merge.ts";
import type { Paths } from "./paths.ts";
import { writeWhole } from "./written.ts";

export interface DecideRequest {
  task: string;
  /** The decision's key as the reading gave it: `ready-<the tested commit>`. */
  key: string;
  kind: "approve";
  requestId: string;
  from: "mac";
}

export type DecideOutcome = "delivered" | "already" | "not_open" | "refused";
export type DecideReply = { outcome: "delivered" } | { outcome: "already"; why: string } | { outcome: "not_open"; why: string } | { outcome: "refused"; reason: MergeReason | "busy" | "bad-request"; why: string };

export interface DecideDeps {
  paths: Pick<Paths, "state">;
  merge: MergeDeps;
  clock: () => number;
  log: (line: string) => void;
}

/** A lock older than this belonged to an approve that died; one approve takes seconds. */
export const LOCK_STALE_MS = 120_000;

const READY_KEY = /^ready-([0-9a-f]{40})$/;
const folder = (paths: Pick<Paths, "state">) => join(paths.state, "decisions");

function remembered(dir: string, id: string): boolean {
  try {
    readFileSync(join(dir, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

/** One approve per task at a time: a file made with O_EXCL holding the time it was made. */
function takeLock(dir: string, task: string, now: number): { release: () => void } | null {
  const file = join(dir, `${task}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, String(now));
      } finally {
        closeSync(fd);
      }
      return { release: () => rmSync(file, { force: true }) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let since = Number.NaN;
    try {
      since = Number(readFileSync(file, "utf8"));
    } catch {
      // gone between the two calls: try again
    }
    if (Number.isFinite(since) && now - since <= LOCK_STALE_MS) return null;
    rmSync(file, { force: true });
  }
  return null;
}

export async function decide(d: DecideDeps, r: DecideRequest): Promise<DecideReply> {
  if (!validCardId(r.task) || !requestId(r.requestId)) return { outcome: "refused", reason: "bad-request", why: "That request cannot be read." };
  const dir = folder(d.paths);
  if (remembered(dir, r.requestId)) return { outcome: "already", why: "That was done already." };
  const head = READY_KEY.exec(r.key)?.[1];
  if (head === undefined) return { outcome: "not_open", why: "That decision is no longer open." };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = takeLock(dir, r.task, d.clock());
  if (lock === null) return { outcome: "refused", reason: "busy", why: "An approval for this task is already running." };
  try {
    const m = await mergeReady(d.merge, r.task, head);
    if ("cannot" in m) {
      if (m.cannot === "changed") return { outcome: "not_open", why: m.why };
      return { outcome: "refused", reason: m.cannot, why: m.why };
    }
    try {
      writeWhole(join(dir, `${r.requestId}.json`), `${JSON.stringify({ v: 1, task: r.task, key: r.key, kind: r.kind, outcome: m.already ? "already" : "delivered", at: d.clock() })}\n`, 0o600);
    } catch {
      d.log("decide: an outcome could not be kept; a repeat of the same request will ask GitHub again");
    }
    return m.already ? { outcome: "already", why: "That was done already." } : { outcome: "delivered" };
  } finally {
    lock.release();
  }
}
