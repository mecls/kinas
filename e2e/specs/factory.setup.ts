import { makeFakeVps } from "../fake-vps/make.ts";
import { makeStubTools } from "../stub-tools/make.ts";
import { join } from "node:path";

// The Factory page (tasks/cloud-factory, build spec §12 slice 12; AC-7): the fake VPS of the VPS spec, with the companion on it
// recording nothing yet. The spec plants `events.jsonl` there (fixtures/factory-events.synthetic.jsonl) once it has seen the
// empty line, and the Mac mirrors the events through the bundle. No Herdr and no Firstmate session: the pane is a plain shell.

export function setup(dataDir: string): Record<string, string> {
  const vps = makeFakeVps(dataDir);
  return { KINAS_E2E_SSH: vps.ssh, KINAS_E2E_TOOL_DIR: makeStubTools(join(dataDir, "tools")) };
}
