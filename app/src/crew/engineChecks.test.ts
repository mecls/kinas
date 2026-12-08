import { describe, expect, test } from "bun:test";
import type { EngineHeaderView } from "../api.ts";
import { checkHelp, checkPart, checkRows, KNOWN_CHECKS } from "./engineChecks.ts";

// Settings → The engine, the checks table (DESIGN.md 1.15, slice 10; PRD rules 3, 17; build spec §24 D6): the part, its release, its state and why,
// and for a failing one a fixed line of what to do on the lab. No install and no repair is offered, and nothing here can carry a secret's value.

const header = (over: Partial<EngineHeaderView> = {}): EngineHeaderView => ({
  name: "hermes", version: "0.23.6", pinned: true, status: "up", login_days_left: 22, observed_at: 1000, checks: [], models: [], health: { ram_used_pct: null, cpu_pct: null, gpu: null, model_busy: null }, allowlist: [], ...over,
});

describe("the parts, in the captain's words", () => {
  test("each known check has a part name and a help line, and an unknown id has the generic ones", () => {
    expect(KNOWN_CHECKS).toEqual(["hermes", "worker-harness", "model-server", "gpu", "cloud-login", "sandbox", "allowlist"]);
    for (const id of KNOWN_CHECKS) {
      expect(checkPart(id)).not.toBe(id);
      expect(checkHelp(id).length).toBeGreaterThan(20);
    }
    expect(checkPart("kanban")).toBe("kanban");
    expect(checkHelp("kanban")).toBe(checkHelp("something-new"));
    expect(new Set(KNOWN_CHECKS.map(checkHelp)).size).toBe(KNOWN_CHECKS.length);
    expect(KNOWN_CHECKS.map(checkHelp)).not.toContain(checkHelp("kanban"));
    expect(checkHelp("kanban")).toBe("On the lab, check this part. Kinas reads again within 15 seconds.");
  });
  test("a help line never offers a button: it says what to do on the lab, and that Kinas does not do it", () => {
    for (const id of [...KNOWN_CHECKS, "other"]) {
      expect(checkHelp(id)).not.toMatch(/\b(press|click|install for you|repair)\b/i);
    }
    expect(checkHelp("cloud-login")).toContain("never signs in for you");
  });
});

describe("the table's rows", () => {
  test("a passing check has no help line and a failing one has its fixed sentence", () => {
    const rows = checkRows(header({ checks: [{ id: "gpu", ok: true, why: null, version: "570.1" }, { id: "model-server", ok: false, why: "the server did not answer", version: null }] }));
    expect(rows[0]).toEqual({ id: "gpu", part: "Graphics card", version: "570.1", ok: true, state: "ok", why: "—", help: null });
    expect(rows[1]).toEqual({ id: "model-server", part: "Local model server", version: "unknown", ok: false, state: "not ok", why: "the server did not answer", help: checkHelp("model-server") });
  });
  test("a failing check with no why still says it is not ok, never blank", () => {
    expect(checkRows(header({ checks: [{ id: "sandbox", ok: false, why: null }] }))[0]!.why).toBe("no reason given");
  });
  test("a reading from before this slice has no version: unknown, except Hermes's own, which the header knows", () => {
    const rows = checkRows(header({ checks: [{ id: "hermes", ok: true, why: null }, { id: "gpu", ok: true, why: null }] }));
    expect(rows.map((r) => r.version)).toEqual(["0.23.6", "unknown"]);
    expect(checkRows(header({ version: null, checks: [{ id: "hermes", ok: true, why: null }] }))[0]!.version).toBe("unknown");
    expect(checkRows(header({ checks: [{ id: "hermes", ok: true, why: null, version: null }] }))[0]!.version).toBe("unknown");
  });
  test("a failing check Kinas has no words for still has a part, a line for the lab, and a why", () => {
    expect(checkRows(header({ checks: [{ id: "kanban", ok: false, why: "a card could not be read" }] }))[0]).toEqual({
      id: "kanban", part: "kanban", version: "unknown", ok: false, state: "not ok", why: "a card could not be read", help: "On the lab, check this part. Kinas reads again within 15 seconds.",
    });
  });
  test("a why of only spaces is no why", () => {
    expect(checkRows(header({ checks: [{ id: "gpu", ok: false, why: "   " }] }))[0]!.why).toBe("no reason given");
    expect(checkRows(header({ checks: [{ id: "gpu", ok: true, why: "  " }] }))[0]!.why).toBe("—");
  });
  test("no checks, no rows", () => expect(checkRows(header())).toEqual([]));
});
