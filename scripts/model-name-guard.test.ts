import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// AC-11 and PRD rule 13: models are a registry, not code. The name a surface shows is the one the worker actually used, read from the lab; no source
// file of the app names a model. A fixture, a test and the catalogue's stories may (they stand in for the lab); everything else may not. The guard
// lists the families by name, and the registry's own default id, so a model hard-coded into a page, a rule or a label fails here.
const ROOT = join(import.meta.dir, "..");
const SCANNED = ["app/src"];

/** What a model's name looks like: the families the lab's registry and the cloud providers use, and the registry's default id. Word-edged, so `ollama` is not `llama`. */
const MODEL_NAMES = /qwen|gemma|mistral|deepseek|nemotron|\bllama|\bkimi\b|\bglm-?\d|\bgpt-?\d|\bgemini\b|\bphi-\d|claude-(?:opus|sonnet|haiku)|hermes-(?:ultra|\d)|\blocal-default\b|\bo[134]-mini\b/i;

/** A file the guard does not read: a test, a fixture, or the catalogue's stories (scaffolding that stands in for the lab). */
export const exempt = (file: string): boolean => /\.test\.(?:ts|tsx)$/.test(file) || /(?:^|\/)(?:fixtures?|__fixtures__)\//.test(file) || /\.fixtures?\.(?:ts|tsx)$/.test(file) || file.startsWith("app/src/ui/stories/");

export function violations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (exempt(file)) continue;
    const hit = MODEL_NAMES.exec(text);
    if (hit) out.push(`${file}: names a model (${hit[0]})`);
  }
  return out;
}

function sources(dir: string, into: Record<string, string>) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "target") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, into);
    else if (/\.(ts|tsx|css)$/.test(name)) into[relative(ROOT, path)] = readFileSync(path, "utf8");
  }
}

describe("no source file names a model (AC-11, PRD rule 13)", () => {
  test("nothing in the app outside a test, a fixture or the stories", () => {
    const files: Record<string, string> = {};
    for (const d of SCANNED) sources(join(ROOT, d), files);
    expect(Object.keys(files).filter((f) => !exempt(f)).length).toBeGreaterThan(150);
    expect(violations(files)).toEqual([]);
  });

  test("the guard finds what is planted (negative control)", () => {
    const planted = ["qwen3.8-27b", "Gemma 3", "mistral-small", "deepseek-r1", "llama-3.3", "gpt-5", "gpt4", "kimi", "glm-4", "gemini-2", "claude-opus-5-5", "hermes-ultra", "local-default", "o3-mini"];
    for (const name of planted) {
      expect(violations({ "app/src/pages/Planted.tsx": `const label = "${name}";` }), name).toEqual([`app/src/pages/Planted.tsx: names a model (${name.match(MODEL_NAMES)![0]})`]);
    }
    expect(violations({ "app/src/crew/rules.ts": "// the default is qwen3.8" }).length).toBe(1);
    expect(violations({ "app/src/styles/x.css": "/* gemma */" }).length).toBe(1);
  });

  test("what is not a model is not found: Ollama, and the words Hermes, Pi and Colibri on their own", () => {
    expect(violations({ "app/src/a.ts": 'const p = "Ollama Cloud"; const h = "Hermes"; const w = "Pi workers"; const c = "claude-plan"; const m = "local";' })).toEqual([]);
    expect(violations({ "app/src/a.ts": "const x = `${model} ${kind}`;" })).toEqual([]);
  });

  test("a test, a fixture and a story may name one, and nothing else is exempt", () => {
    for (const file of ["app/src/crew/engine.test.ts", "app/src/x/Thing.test.tsx", "app/src/fixtures/lab.ts", "app/src/crew/__fixtures__/reading.ts", "app/src/lab.fixture.ts", "app/src/ui/stories/catalogue.tsx"]) {
      expect(exempt(file), file).toBe(true);
      expect(violations({ [file]: 'const m = "qwen3.8";' }), file).toEqual([]);
    }
    for (const file of ["app/src/crew/engine.ts", "app/src/pages/Home.tsx", "app/src/ui/Sheet.tsx", "app/src/fixturesque.ts", "app/src/styles/home.css"]) expect(exempt(file), file).toBe(false);
  });
});
