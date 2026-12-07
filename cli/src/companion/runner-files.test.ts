import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_FRESH_MS, readModelBusy, readRecentTaskSeconds } from "./runner-files.ts";

const NOW = 1_796_648_600_000;

function dir() {
  const d = mkdtempSync(join(tmpdir(), "kinas-runner-files-"));
  return { paths: { runnerDir: d }, put: (f: string, body: unknown) => writeFileSync(join(d, f), typeof body === "string" ? body : JSON.stringify(body)), done: () => rmSync(d, { recursive: true, force: true }) };
}

// The two shapes below are the ones the runner's lab proof wrote on the real lab (runner/proof/slice4): the numbers are real, the card ids are not.
const model = (over: Record<string, unknown> = {}) => ({ v: 1, lane: "pi-local", at: NOW - 3_000, busy: true, active: 1, queued: 0, ...over });
const run = (seconds: number, outcome = "review", over: Record<string, unknown> = {}) => ({ task: "t_de184299", ended_at: NOW - 60_000, seconds, first_token_s: 86, tokens_in: 9859, tokens_out: 266, outcome, ...over });
const speed = (runs: unknown[], over: Record<string, unknown> = {}) => ({ v: 1, lane: "pi-local", runs, ...over });

describe("whether the local model is busy (PRD rule 8)", () => {
  test("a fresh file that says busy reads busy, and one that says idle reads idle", () => {
    const d = dir();
    try {
      d.put("pi-local.model.json", model());
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe(true);
      d.put("pi-local.model.json", model({ busy: false, active: 0 }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe(false);
    } finally {
      d.done();
    }
  });

  test("the runner's own `unknown` stays unknown, never idle", () => {
    const d = dir();
    try {
      d.put("pi-local.model.json", model({ busy: "unknown", active: null, queued: null }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
    } finally {
      d.done();
    }
  });

  test("no file, a damaged file or another version reads unknown", () => {
    const d = dir();
    try {
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", "{not json");
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ v: 2 }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ busy: "yes" }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ lane: "pi-cloud" }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ at: "now" }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
    } finally {
      d.done();
    }
  });

  // A runner that died leaves its last word on disk. "Busy" from a dead runner would hold a card in waiting-for-the-model for ever.
  test("a file the runner stopped refreshing reads unknown, in either direction, at the limit and past it", () => {
    const d = dir();
    try {
      d.put("pi-local.model.json", model({ at: NOW - MODEL_FRESH_MS }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe(true);
      d.put("pi-local.model.json", model({ at: NOW - MODEL_FRESH_MS - 1 }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ busy: false, at: NOW - MODEL_FRESH_MS - 1 }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
      d.put("pi-local.model.json", model({ at: NOW + MODEL_FRESH_MS + 1 }));
      expect(readModelBusy(d.paths, "pi-local", NOW)).toBe("unknown");
    } finally {
      d.done();
    }
  });

  test("the cloud lane and the planner have no local model to ask about", () => {
    const d = dir();
    try {
      d.put("pi-cloud.model.json", model({ lane: "pi-cloud" }));
      d.put("cto.model.json", model({ lane: "cto" }));
      expect(readModelBusy(d.paths, "pi-cloud", NOW)).toBe("unknown");
      expect(readModelBusy(d.paths, "cto", NOW)).toBe("unknown");
    } finally {
      d.done();
    }
  });
});

describe("the recent local tasks' durations, for the wait estimate", () => {
  test("is the seconds of the runs that ended in review, oldest first", () => {
    const d = dir();
    try {
      d.put("pi-local.speed.json", speed([run(181), run(174), run(394)]));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([181, 174, 394]);
    } finally {
      d.done();
    }
  });

  // A question, a failure, a cap and a lost claim end early or late for reasons that say nothing about how long a task takes.
  test("leaves out a run that was asked, failed, capped or lost", () => {
    const d = dir();
    try {
      d.put("pi-local.speed.json", speed([run(2, "question"), run(3, "failed"), run(14_400, "capped"), run(9, "lost"), run(175)]));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([175]);
    } finally {
      d.done();
    }
  });

  test("a damaged entry is skipped and the rest are kept; a damaged file is none", () => {
    const d = dir();
    try {
      d.put("pi-local.speed.json", speed([run(181), { task: "nope" }, run(-5), run(1.5), run(174), "x", null, run(10, "review", { task: "not-a-card" })]));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([181, 174]);
      d.put("pi-local.speed.json", "[[");
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([]);
      d.put("pi-local.speed.json", speed([run(181)], { v: 2 }));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([]);
      d.put("pi-local.speed.json", speed([run(181)], { lane: "pi-cloud" }));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([]);
      d.put("pi-local.speed.json", { v: 1, lane: "pi-local", runs: "many" });
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([]);
    } finally {
      d.done();
    }
  });

  test("no file is none, and only the last ten count however many the file holds", () => {
    const d = dir();
    try {
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual([]);
      d.put("pi-local.speed.json", speed(Array.from({ length: 14 }, (_, i) => run(100 + i))));
      expect(readRecentTaskSeconds(d.paths, "pi-local")).toEqual(Array.from({ length: 10 }, (_, i) => 104 + i));
    } finally {
      d.done();
    }
  });

  test("the planner has no speed log", () => {
    const d = dir();
    try {
      d.put("cto.speed.json", speed([run(5)], { lane: "cto" }));
      expect(readRecentTaskSeconds(d.paths, "cto")).toEqual([]);
    } finally {
      d.done();
    }
  });
});
