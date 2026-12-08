import type { EngineHeaderView } from "../api.ts";

// Settings → The engine, the checks table (DESIGN.md 1.15, slice 10; PRD rules 3 and 17; build spec §24 D6). Pure, so engineChecks.test.ts holds
// the words and the Settings card only draws them. There is no install and no repair here: installing on the lab needs root, which this feature
// never uses, so a failing part says what the captain does on the lab, and nothing in Kinas does it. A key or a sign-in is only ever "set" or
// "not set": a value never reaches this file.

/** The check ids the companion sends. */
export const KNOWN_CHECKS = ["hermes", "worker-harness", "model-server", "gpu", "cloud-login", "sandbox", "allowlist"] as const;

const PART: Record<string, string> = {
  hermes: "Hermes",
  "worker-harness": "Worker harness (Pi)",
  "model-server": "Local model server",
  gpu: "Graphics card",
  "cloud-login": "Cloud sign-in (Nous Portal)",
  sandbox: "Worker isolation",
  allowlist: "Cloud allow-list",
};

/** One fixed sentence per known check, said only while it fails: what to do on the lab. Kinas reads again by itself, within 15 seconds. */
const HELP: Record<string, string> = {
  hermes: "On the lab, check that Hermes is running and is the pinned release. Kinas reads again within 15 seconds.",
  "worker-harness": "On the lab, check that Pi is installed at the pinned release. Kinas reads again within 15 seconds.",
  "model-server": "On the lab, start the local model server: it answers on that machine only. Kinas reads again within 15 seconds.",
  gpu: "On the lab, check the graphics card and its driver. Kinas reads again within 15 seconds.",
  "cloud-login": "On the lab, sign in to the cloud provider again, as your own user: Kinas never signs in for you.",
  sandbox: "On the lab, check that the worker's isolation runs and passes its proof. Kinas reads again within 15 seconds.",
  allowlist: "Check the cloud allow-list below, and that the lab can read it. Kinas reads again within 15 seconds.",
};
const GENERIC_HELP = "On the lab, check this part. Kinas reads again within 15 seconds.";

export const checkPart = (id: string): string => PART[id] ?? id;
export const checkHelp = (id: string): string => HELP[id] ?? GENERIC_HELP;

export interface CheckRow {
  id: string;
  part: string;
  version: string;
  ok: boolean;
  state: "ok" | "not ok";
  why: string;
  /** The line of what to do on the lab: only for a failing check. */
  help: string | null;
}

/**
 * The table's rows, in the order the companion sends them. A version the lab could not give is the word unknown; a reading from before this slice
 * has none, and for Hermes's own the header's version stands in. A passing check says `—` for why, a failing one its own words, never blank.
 */
export function checkRows(engine: EngineHeaderView): CheckRow[] {
  return engine.checks.map((c) => {
    const version = c.version === undefined ? (c.id === "hermes" ? engine.version : null) : c.version;
    return {
      id: c.id,
      part: checkPart(c.id),
      version: version ?? "unknown",
      ok: c.ok,
      state: c.ok ? "ok" : "not ok",
      why: c.why !== null && c.why.trim() !== "" ? c.why : c.ok ? "—" : "no reason given",
      help: c.ok ? null : checkHelp(c.id),
    };
  });
}
