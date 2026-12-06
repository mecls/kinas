// One line of the runner's per-task feed (`events.jsonl`), as the worker panel shows it. Short, typed, scrubbed on the lab.

import { int, list, run, shape, str, word } from "./check.ts";
import { ACTIVITY_KINDS, type ActivityKind } from "./words.ts";

export interface ActivityLine { at: number; kind: ActivityKind; text: string }

const line = shape<ActivityLine>({ at: int, kind: word(ACTIVITY_KINDS), text: str(300) });

export function parseActivity(v: unknown): ActivityLine[] | { refused: string } {
  return run(list(line, 5000), v);
}
