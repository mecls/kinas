// Which engine this companion is (ADR 0041): by detection, never by a setting. The Hermes companion has the pinned launcher and
// no Firstmate home; the Firstmate one has the home and no launcher. Neither is `none`; both is `ambiguous`, and then no engine
// verb answers, so a mixed-up machine can never serve the wrong bytes under the right name.

import { statSync } from "node:fs";
import { installed } from "./firstmate.ts";
import type { Paths } from "./paths.ts";

export type EngineKind = "hermes" | "firstmate" | "none" | "ambiguous";

function runnable(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function detectEngine(paths: Pick<Paths, "hermes" | "home">): EngineKind {
  const h = runnable(paths.hermes);
  const f = installed(paths.home);
  return h && f ? "ambiguous" : h ? "hermes" : f ? "firstmate" : "none";
}
