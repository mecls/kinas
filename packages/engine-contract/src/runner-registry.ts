// The runner's model registry as it publishes it, and the one file the companion writes back (build spec §24 D3). `registry.json` says which models the
// runner may use, which one is the default and why, what it learned about Pi and the model server, and the cap on one task; the companion reads it for the
// reading's `models`, `limits` and checks. `default-model.json` is the captain's choice of default: the companion is its only writer and the runner reads it at
// every claim. Both files are closed (an extra or missing key is refused), carry no path and no key, and a model is named only by its registry id.

import { bool, int, lit, nonEmpty, nullable, run, shape, word, list, type V } from "./check.ts";
import { MODEL_KINDS, type ModelKind } from "./words.ts";

export const REGISTRY_SOURCES = ["registry", "override"] as const;
export type RegistrySource = (typeof REGISTRY_SOURCES)[number];

export interface RegistryModel { id: string; kind: ModelKind; available: boolean }
export interface RunnerRegistry {
  v: 1;
  at: number;
  /** A registry id. */
  default: string;
  /** Whether the default is the registry's own or the captain's override (`default-model.json`). */
  default_source: RegistrySource;
  models: RegistryModel[];
  pi_version: string | null;
  model_server: { name: string; version: string | null; up: boolean | null };
  limits: { runtime_cap_s: number | null };
}

const registry = shape<RunnerRegistry>({
  v: lit(1), at: int, default: nonEmpty(80), default_source: word(REGISTRY_SOURCES),
  models: list(shape<RegistryModel>({ id: nonEmpty(80), kind: word(MODEL_KINDS), available: bool }), 40),
  pi_version: nullable(nonEmpty(40)),
  model_server: shape<RunnerRegistry["model_server"]>({ name: nonEmpty(40), version: nullable(nonEmpty(40)), up: nullable(bool) }),
  limits: shape<RunnerRegistry["limits"]>({ runtime_cap_s: nullable(int) }),
});

/** One registry, or `{ refused }` with one line. The default must be one of the models, and no id may appear twice. */
export function parseRunnerRegistry(v: unknown): RunnerRegistry | { refused: string } {
  const out = run(registry, v);
  if ("refused" in out) return out;
  const ids = out.models.map((m) => m.id);
  if (new Set(ids).size !== ids.length) return { refused: "models: an id appears twice" };
  if (!ids.includes(out.default)) return { refused: "default: not one of the models" };
  return out;
}

/** The captain's choice of the default local model, as the companion writes it. */
export interface DefaultModelFile { v: 1; id: string; at: number }
const defaultModel: V<DefaultModelFile> = shape<DefaultModelFile>({ v: lit(1), id: nonEmpty(80), at: int });
export const parseDefaultModelFile = (v: unknown): DefaultModelFile | { refused: string } => run(defaultModel, v);
