// The store the Hermes engine's companion talks to (build spec §20 D4; ADR 0023): the store the Firstmate companion talks to, plus the phone's task
// submissions. `cloud.ts` belongs to the Firstmate era and stays byte for byte as it was, so this file adds the two calls beside it and builds the same
// clients. Which store a machine has is the captain's decision (cloud option A, 2026-12-06): the engine's companion stays off the production cloud until the
// cut-over is approved, so a machine without `~/.config/kinas/companion.env` has none and nothing leaves it; only a test root may name a file store.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CloudError, DEFAULT_LABEL, HEARTBEAT_MS, RESEND_MS, convexCloud, fileCloud, fingerprint, readCompanionEnv, type Cloud, type TendState } from "./cloud.ts";
import type { EngineSummary } from "./engine-summary.ts";
import type { Paths } from "./paths.ts";

/** A task the phone typed, waiting for the companion. The words are the captain's own and are erased from the store once settled. */
export interface PendingSubmission {
  requestId: string;
  project: string;
  words: string;
  submittedAt: number;
}

export type SubmissionOutcome = "created" | "already" | "refused" | "expired";

/** What the store keeps of a settled submission: the card, or the reason and one sentence. Never the words. */
export interface SubmissionDetail {
  task?: string;
  reason?: string;
  why?: string;
}

export interface EngineCloud extends Cloud {
  takeSubmissions(): Promise<PendingSubmission[]>;
  settleSubmission(requestId: string, outcome: SubmissionOutcome, at: number, detail?: SubmissionDetail): Promise<void>;
}

const CALL_LIMIT_MS = 10_000;

/** Convex's HTTP API, as `convexCloud` speaks it: `POST <url>/api/query|mutation`, `{path, args, format:"json"}`, the secret in `args`, over TLS. */
export function engineConvexCloud(url: string, secret: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (u, i) => fetch(u, i)): EngineCloud {
  const base = url.replace(/\/+$/, "");
  async function call(kind: "query" | "mutation", path: string, args: Record<string, unknown>): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/${kind}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, args: { secret, ...args }, format: "json" }),
        signal: AbortSignal.timeout(CALL_LIMIT_MS),
      });
    } catch (e) {
      throw new CloudError((e as Error).name === "TimeoutError" ? "timeout" : "unreachable");
    }
    if (!res.ok && res.status !== 400 && res.status !== 500) throw new CloudError(`http ${res.status}`);
    let body: { status?: string; value?: unknown };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new CloudError(`http ${res.status}`);
    }
    if (body.status !== "success") throw new CloudError("refused");
    return body.value;
  }
  return {
    ...convexCloud(url, secret, fetchImpl),
    takeSubmissions: async () => {
      const list = await call("query", "companion:takeSubmissions", {});
      return Array.isArray(list) ? (list as PendingSubmission[]) : [];
    },
    settleSubmission: async (requestId, outcome, at, detail) => void (await call("mutation", "companion:settleSubmission", { requestId, outcome, at, ...detail })),
  };
}

/** The file store: submissions to take are the ones planted in `<path>.submissions` (a JSON list, read each time); what is settled is one line in the file, as every write is. */
export function engineFileCloud(path: string): EngineCloud {
  return {
    ...fileCloud(path),
    takeSubmissions: async () => {
      const file = `${path}.submissions`;
      if (!existsSync(file)) return [];
      try {
        const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
        return Array.isArray(list) ? (list as PendingSubmission[]) : [];
      } catch {
        return [];
      }
    },
    settleSubmission: async (requestId, outcome, at, detail) => void appendFileSync(path, `${JSON.stringify({ op: "settleSubmission", requestId, outcome, at, ...detail })}\n`),
  };
}

/**
 * The store this machine has, if any. A test root may name a file store (`KINAS_COMPANION_CLOUD=file:<path>`); a machine never takes one from its environment, and
 * with no `companion.env` it has none, which is the lab until the cut-over (cloud option A). A file that is not private is said in one word and refused.
 */
export function engineCloudOf(env: Record<string, string | undefined>, paths: Pick<Paths, "root">, home: string, uid: number, log: (line: string) => void): { cloud: EngineCloud; label: string; phoneUrl: string | null } | null {
  const file = env.KINAS_COMPANION_CLOUD;
  if (file !== undefined && file.startsWith("file:") && paths.root !== null) return { cloud: engineFileCloud(file.slice("file:".length)), label: DEFAULT_LABEL, phoneUrl: env.KINAS_PHONE_URL ?? null };
  if (paths.root !== null) return null;
  const read = readCompanionEnv(join(home, ".config", "kinas", "companion.env"), uid);
  if ("error" in read) {
    if (read.error !== "no companion.env") log(`companion: no cloud (${read.error})`);
    return null;
  }
  return { cloud: engineConvexCloud(read.url, read.secret), label: read.label, phoneUrl: read.phoneUrl };
}

/**
 * One reading's worth of telling the store (the Hermes twin of `tendCloud`): a beat every thirty seconds, and the summary when it changed or five minutes have
 * passed. A store that fails is logged by its status alone and never stops the loop; the state moves only on a success, so the next reading tries again.
 */
export async function tendEngineCloud(cloud: EngineCloud, s: EngineSummary, label: string, version: string, st: TendState, now: number, log: (line: string) => void): Promise<void> {
  try {
    if (now - st.lastBeatAt >= HEARTBEAT_MS) {
      await cloud.heartbeat(now, version, label);
      st.lastBeatAt = now;
    }
    // The host's figures move at every reading and are not worth a write of their own: they go with the next real change or the resend.
    const h = fingerprint({ ...s, host: { cpu: 0, memPct: 0, diskPct: 0 } });
    if (h !== st.lastHash || now - st.lastSentAt >= RESEND_MS) {
      await cloud.replaceReading(s);
      st.lastHash = h;
      st.lastSentAt = now;
    }
  } catch (e) {
    log(`companion: cloud failed (${e instanceof CloudError ? e.status : "error"})`);
  }
}
