import { join } from "node:path";
import { makeFakeEngine } from "../fake-engine/make.ts";
import { makeFakeVps } from "../fake-vps/make.ts";
import { makeStubTools } from "../stub-tools/make.ts";

// The Crew page with the Hermes engine (tasks/hermes-pi-redirect, build spec §12 slice 1; ADR 0041): the stub ssh answers two targets,
// the old VPS and the fake engine; `KINAS_E2E_ENGINE` selects the Hermes engine at start (debug builds only), so the door addresses
// the engine's target. The fake engine's companion holds the full synthetic reading (every word); a second step has the companion
// read the recorded Kanban output through its own loop.

export function setup(dataDir: string): Record<string, string> {
  const vps = makeFakeVps(dataDir);
  const engine = makeFakeEngine(dataDir, vps, { reading: "full" });
  return { KINAS_E2E_SSH: engine.ssh, KINAS_E2E_ENGINE: engine.env, KINAS_E2E_TOOL_DIR: makeStubTools(join(dataDir, "tools")) };
}
