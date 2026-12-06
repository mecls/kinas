import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// PRD rule 1 (ADR 0034): Kinas is the control tower, not an agent. It never calls a model, never holds a provider key and never
// launches a coding agent. The one process it starts for the Hermes engine is `hermes`, from the companion's kanban.ts, and a
// separate guard there (cli/src/companion/kanban.test.ts) holds that. Here: no model endpoint, no provider key name and no agent
// launch anywhere in the app, the CLI, the packages or the cloud code. The one old name, ANTHROPIC_API_KEY, is named in the files
// that check the machine for it (the red line, which says whether it is set, never its value).
const ROOT = join(import.meta.dir, "..");
const SCANNED = ["app/src", "app/src-tauri/src", "cli/src", "packages", "cloud/convex", "cloud/phone/src"];

const ENDPOINTS = /api\.openai\.com|api\.anthropic\.com|inference-api\.nousresearch\.com|generativelanguage\.googleapis\.com|openrouter\.ai\/api|\/v1\/chat\/completions|\/v1\/messages\b|(?:127\.0\.0\.1|localhost):8000\/v1/;
const KEYS = /\b(?:OPENAI_API_KEY|NOUS_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|HF_TOKEN|HUGGING_FACE_HUB_TOKEN|COLI_API_KEY)\b/;
const LAUNCH_JS = /\b(?:run|spawn|spawnSync|execFile|execFileSync|exec)\s*\(\s*\[\s*["'`](?:claude|pi|hermes|codex|opencode|ollama|coli)["'`]/;
const LAUNCH_RS = /Command::new\(\s*"(?:claude|pi|hermes|codex|opencode|ollama|coli)"/;
/** Where the Anthropic key's NAME may appear: the checks that say whether it is set. */
const ALLOWED_ANTHROPIC = new Set(["app/src/settings/placeSetup.ts", "cli/src/companion/setup.ts", "cli/src/companion/worker.ts"]);

export function violations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    const hits: string[] = [];
    if (ENDPOINTS.test(text)) hits.push("names a model endpoint");
    if (KEYS.test(text)) hits.push("names a provider key");
    if (LAUNCH_JS.test(text) && !file.endsWith("cli/src/companion/kanban.ts")) hits.push("launches an agent");
    if (LAUNCH_RS.test(text)) hits.push("launches an agent");
    if (/\bANTHROPIC_API_KEY\b/.test(text) && !ALLOWED_ANTHROPIC.has(file)) hits.push("names the Anthropic key outside its check");
    for (const h of hits) out.push(`${file}: ${h}`);
  }
  return out;
}

function sources(dir: string, into: Record<string, string>) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "target" || name === "dist" || name === "_generated") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) sources(path, into);
    else if (/\.(ts|tsx|rs)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) into[relative(ROOT, path)] = readFileSync(path, "utf8");
  }
}

describe("Kinas calls no model, holds no provider key and launches no agent (PRD rule 1)", () => {
  test("nothing in the app, the CLI, the packages or the cloud code", () => {
    const files: Record<string, string> = {};
    for (const d of SCANNED) {
      try {
        sources(join(ROOT, d), files);
      } catch {
        // a folder that is not there has nothing in it
      }
    }
    expect(Object.keys(files).length).toBeGreaterThan(100);
    expect(violations(files)).toEqual([]);
  });

  test("the guard finds what is planted (negative control)", () => {
    expect(violations({ "app/src/x.ts": 'fetch("https://api.openai.com/v1/chat/completions")' })).toEqual(["app/src/x.ts: names a model endpoint"]);
    expect(violations({ "app/src/x.ts": 'const base = "http://127.0.0.1:8000/v1";' })).toEqual(["app/src/x.ts: names a model endpoint"]);
    expect(violations({ "cli/src/y.ts": "const k = process.env.OPENAI_API_KEY;" })).toEqual(["cli/src/y.ts: names a provider key"]);
    expect(violations({ "cli/src/z.ts": 'run(["pi", "--mode", "rpc"], o);' })).toEqual(["cli/src/z.ts: launches an agent"]);
    expect(violations({ "app/src-tauri/src/a.rs": 'Command::new("claude").arg("-p")' })).toEqual(["app/src-tauri/src/a.rs: launches an agent"]);
    expect(violations({ "app/src/q.ts": 'const n = "ANTHROPIC_API_KEY";' })).toEqual(["app/src/q.ts: names the Anthropic key outside its check"]);
  });

  test("the allowed exceptions stay narrow: the red line's files may name the Anthropic key, and only kanban.ts may start hermes", () => {
    expect(violations({ "cli/src/companion/setup.ts": 'const k = "ANTHROPIC_API_KEY";' })).toEqual([]);
    expect(violations({ "cli/src/companion/kanban.ts": 'run(["hermes", "kanban"], o);' })).toEqual([]);
    expect(violations({ "cli/src/companion/other.ts": 'run(["hermes", "kanban"], o);' })).toEqual(["cli/src/companion/other.ts: launches an agent"]);
  });
});
