import { join } from "node:path";
import { makeFakeEngine } from "../fake-engine/make.ts";
import { makeFakeVps } from "../fake-vps/make.ts";
import { makeStubTools } from "../stub-tools/make.ts";

// The cut-over (tasks/hermes-pi-redirect, build spec §26): the app starts as the Firstmate engine, with no engine address. The stub ssh answers the
// fake engine's target once the spec has typed it into Settings. `KINAS_E2E_ENGINE` is NOT set: the engine is not made Hermes by a test hook but by the
// card's own trial. `KINAS_BACKUP_ROOT` is a folder under this run's data dir, so a press on the backup button never writes into a real backups folder.

export function setup(dataDir: string): Record<string, string> {
  const vps = makeFakeVps(dataDir);
  const engine = makeFakeEngine(dataDir, vps, { reading: "full" });
  return { KINAS_E2E_SSH: engine.ssh, KINAS_BACKUP_ROOT: join(dataDir, "backups"), KINAS_E2E_TOOL_DIR: makeStubTools(join(dataDir, "tools")) };
}
