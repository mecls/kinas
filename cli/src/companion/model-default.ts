// The captain's choice of the default local model (PRD rule 13, AC-11; build spec §24 D4). The companion's one write toward the runner besides the allow-list:
// `<runner folder>/default-model.json`, {"v":1,"id":<a registry id>,"at":<ms>}. It is only a request: the runner reads it at every claim and uses it when the
// model is in the registry, local and available, and a task already running is never changed. Idempotent by request id (a record without words), and a refusal
// is an answer with its own sentence and writes nothing.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "./paths.ts";
import { defaultModelFile, readRegistry } from "./engine-lab.ts";
import { writeWhole } from "./written.ts";

export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export type ModelRefusal = "unknown-model" | "not-local" | "unavailable" | "no-registry" | "unwritable";
export type SetDefaultReply = { outcome: "delivered" } | { outcome: "already"; why: string } | { outcome: "refused"; reason: ModelRefusal; why: string };

export const MODEL_WHY: Record<ModelRefusal | "already-request" | "already-default", string> = {
  "unknown-model": "That model isn't in the runner's list.",
  "not-local": "Only a local model can be the default: the cloud model is Hermes's own choice.",
  unavailable: "That model isn't available right now: the model server isn't serving it.",
  "no-registry": "The worker runner hasn't reported its models lately, so the default can't be changed now.",
  unwritable: "The default can't be written on the engine's machine.",
  "already-request": "That change was already made.",
  "already-default": "That model is already the default.",
};

const folder = (paths: Pick<Paths, "state">) => join(paths.state, "model-changes");

export function setDefaultModel(d: { paths: Pick<Paths, "state" | "runnerDir">; clock: () => number }, r: { id: string; requestId: string }): SetDefaultReply {
  const record = join(folder(d.paths), `${r.requestId}.json`);
  if (existsSync(record)) return { outcome: "already", why: MODEL_WHY["already-request"] };
  const now = d.clock();
  const reg = readRegistry(d.paths, now);
  if (reg.state !== "ok" || !reg.fresh) return { outcome: "refused", reason: "no-registry", why: MODEL_WHY["no-registry"] };
  const model = reg.registry.models.find((m) => m.id === r.id);
  if (model === undefined) return { outcome: "refused", reason: "unknown-model", why: MODEL_WHY["unknown-model"] };
  if (model.kind !== "local") return { outcome: "refused", reason: "not-local", why: MODEL_WHY["not-local"] };
  if (r.id === reg.registry.default) return { outcome: "already", why: MODEL_WHY["already-default"] };
  if (!model.available) return { outcome: "refused", reason: "unavailable", why: MODEL_WHY.unavailable };
  try {
    // The default first, then the record: a crash between them leaves the change made and the same request asked again, which then reads "already the default".
    mkdirSync(d.paths.runnerDir, { recursive: true, mode: 0o700 });
    writeWhole(defaultModelFile(d.paths), `${JSON.stringify({ v: 1, id: r.id, at: now })}\n`, 0o600);
    mkdirSync(folder(d.paths), { recursive: true, mode: 0o700 });
    writeWhole(record, `${JSON.stringify({ id: r.id, at: now })}\n`, 0o600);
  } catch {
    rmSync(`${defaultModelFile(d.paths)}.kinas-new`, { force: true });
    rmSync(`${record}.kinas-new`, { force: true });
    return { outcome: "refused", reason: "unwritable", why: MODEL_WHY.unwritable };
  }
  return { outcome: "delivered" };
}
