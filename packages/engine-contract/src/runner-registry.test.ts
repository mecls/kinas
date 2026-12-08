import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDefaultModelFile, parseRunnerRegistry } from "./runner-registry.ts";

// Build spec §24 D3: the runner's registry file and the captain's default-model file are closed shapes; the runner repo pins the same fixture.
const FIX = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "fixtures", "engine", "registry", "registry.ok.synthetic.json"), "utf8"));
const edit = (f: (r: typeof FIX) => void) => {
  const r = structuredClone(FIX);
  f(r);
  return r;
};

describe("the runner's registry", () => {
  test("the fixture parses and round-trips", () => {
    const r = parseRunnerRegistry(FIX);
    if ("refused" in r) throw new Error(r.refused);
    expect(JSON.parse(JSON.stringify(r))).toEqual(FIX);
  });

  test("a limit, a version or a state the runner cannot give is null and parses", () => {
    const r = parseRunnerRegistry(edit((x) => { x.pi_version = null; x.model_server.version = null; x.model_server.up = null; x.limits.runtime_cap_s = null; }));
    expect(r).not.toHaveProperty("refused");
  });

  test("an extra key, a missing key, another version, a word outside the list, or a blank id is refused, at any depth", () => {
    const bad: [string, (x: typeof FIX) => void][] = [
      ["extra key", (x) => { x.path = "/somewhere"; }],
      ["extra key in a model", (x) => { x.models[0].name = "x"; }],
      ["missing limits", (x) => { delete x.limits; }],
      ["another version", (x) => { x.v = 2; }],
      ["a source outside the list", (x) => { x.default_source = "guess"; }],
      ["a kind outside the list", (x) => { x.models[0].kind = "remote"; }],
      ["a blank id", (x) => { x.models[0].id = ""; }],
      ["available not a boolean", (x) => { x.models[0].available = "yes"; }],
      ["a negative cap", (x) => { x.limits.runtime_cap_s = -1; }],
    ];
    for (const [name, f] of bad) expect(parseRunnerRegistry(edit(f)), name).toHaveProperty("refused");
  });

  test("the default must be one of the models and an id may not appear twice", () => {
    expect(parseRunnerRegistry(edit((x) => { x.default = "nobody"; }))).toHaveProperty("refused");
    expect(parseRunnerRegistry(edit((x) => { x.models[1].id = "local-default"; }))).toHaveProperty("refused");
  });
});

describe("the default-model file", () => {
  test("is exactly a version, a registry id and a time", () => {
    expect(parseDefaultModelFile({ v: 1, id: "local-second", at: 1796590700000 })).toEqual({ v: 1, id: "local-second", at: 1796590700000 });
    for (const bad of [{ v: 1, id: "a" }, { v: 2, id: "a", at: 1 }, { v: 1, id: "", at: 1 }, { v: 1, id: "a", at: 1, extra: 1 }, { v: 1, id: "a", at: "1" }, []]) {
      expect(parseDefaultModelFile(bad), JSON.stringify(bad)).toHaveProperty("refused");
    }
  });
});
