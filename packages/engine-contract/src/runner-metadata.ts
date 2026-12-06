// What the runner writes into a card's `metadata` when it asks for review, and all the companion believes about the work
// (ADR 0040). PRD rule 4 lives here: a report never says tests passed without counts, and never with none passing.

import { Refused, int, list, lit, nonEmpty, nullable, run, shape, str, valid, word } from "./check.ts";
import { validPrUrl, validSha } from "./ids.ts";
import { MODEL_KINDS, SECURITY_CHECKS, TOKEN_SOURCES, TRIGGERS, type ModelKind, type SecurityCheck, type TokenSource, type Trigger } from "./words.ts";

export interface RunnerMetadata {
  v: 1;
  branch: string;
  head_sha: string;
  pr: { url: string; number: number } | null;
  tests: { state: "passed" | "failed" | "not-run"; passed: number | null; failed: number | null; command_id: string };
  security: { state: "passed" | "failed" | "flagged" | "not-run"; checks: SecurityCheck[]; findings: number };
  /** The commit the tests ran on. The merge gate requires the pull request's head to equal it. */
  tested_sha: string;
  trigger: Trigger;
  diff: { files: number; added: number; removed: number };
  model: string;
  kind: ModelKind;
  thinking: "off" | "on" | "unknown";
  harness: { name: "pi"; version: string };
  sandbox: { kind: "bwrap"; proven_at: number };
  tokens: { in: number | null; out: number | null; source: TokenSource };
  /** A name, never a path. */
  worktree: string;
  started_at: number;
  ended_at: number;
}

const tests = (x: unknown, at: string) => {
  const t = shape<RunnerMetadata["tests"]>({
    state: word(["passed", "failed", "not-run"] as const), passed: nullable(int), failed: nullable(int), command_id: nonEmpty(60),
  })(x, at);
  if (t.state === "not-run") {
    if (t.passed !== null || t.failed !== null) throw new Refused(`${at}: not-run carries no counts: a count belongs to a run`);
  } else if (t.passed === null || t.failed === null) {
    throw new Refused(`${at}: ${t.state} needs both counts`);
  } else if (t.state === "passed" && (t.passed < 1 || t.failed !== 0)) {
    throw new Refused(`${at}: passed means at least one test passed and none failed`);
  } else if (t.state === "failed" && t.failed < 1) {
    throw new Refused(`${at}: failed means at least one test failed`);
  }
  return t;
};

const metadata = shape<RunnerMetadata>({
  v: lit(1), branch: nonEmpty(200), head_sha: valid(validSha, "a 40-digit commit id"),
  pr: nullable(shape<{ url: string; number: number }>({ url: valid(validPrUrl, "a GitHub pull request address"), number: int })),
  tests,
  security: shape<RunnerMetadata["security"]>({ state: word(["passed", "failed", "flagged", "not-run"] as const), checks: list(word(SECURITY_CHECKS), 3), findings: int }),
  tested_sha: valid(validSha, "a 40-digit commit id"), trigger: word(TRIGGERS),
  diff: shape({ files: int, added: int, removed: int }), model: nonEmpty(80), kind: word(MODEL_KINDS), thinking: word(["off", "on", "unknown"] as const),
  harness: shape<RunnerMetadata["harness"]>({ name: lit("pi"), version: nonEmpty(40) }),
  sandbox: shape<RunnerMetadata["sandbox"]>({ kind: lit("bwrap"), proven_at: int }),
  tokens: shape<RunnerMetadata["tokens"]>({ in: nullable(int), out: nullable(int), source: word(TOKEN_SOURCES) }),
  worktree: str(80), started_at: int, ended_at: int,
});

export function parseRunnerMetadata(v: unknown): RunnerMetadata | { refused: string } {
  return run(metadata, v);
}
