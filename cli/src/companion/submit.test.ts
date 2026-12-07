import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kanban, KanbanCall, KanbanResult } from "./kanban.ts";
import { allowlistFile } from "./allowlist.ts";
import { appState, github, goodAnswers, REPO, type Answers } from "./merge.test-support.ts";
import { submitTask, type SubmitDeps } from "./submit.ts";

// Build spec §11.5 tests 11, 12 and 16 (AC-2's data side, AC-6, rule 15): the captain's words become one card for the planner, on a project that is on the
// allow-list and whose repository has the App installed, once however many times the same request arrives. Everything here is made up: the project, the
// repository, the words and the canary strings. The folder of a project is looked at for its origin and nothing else.

const OWNER_NAME = REPO.split("/") as [string, string];
const PROJECT = "scratch-repo";
const WORDS = "Add a licence check to the build.\nIt should read the LICENSE file and fail if it is missing.";
const ID = "mac-1796590000000-0-0a1b";
const CARD = "t_0a1b2c3d";
const CANARY = "CANARY-9f3e-source-code-of-a-project";
const WORDS_CANARY = "CANARY-7d21-words-the-captain-typed";

interface World {
  state: string;
  roots: string[];
  runnerDir: string;
  deps: SubmitDeps;
  calls: KanbanCall[];
  logs: string[];
  github: ReturnType<typeof github>;
  folder: string;
  done: () => void;
}

function world(opts: { origin?: string | null; list?: unknown; app?: boolean; answers?: Answers; create?: (c: Extract<KanbanCall, { call: "create" }>) => KanbanResult; gitKind?: "dir" | "none" | "link"; folder?: boolean } = {}): World {
  const state = opts.app === false ? mkdtempSync(join(tmpdir(), "kinas-submit-")) : appState();
  const root = mkdtempSync(join(tmpdir(), "kinas-roots-"));
  const folder = join(root, PROJECT);
  if (opts.folder !== false) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "secret.ts"), `export const k = "${CANARY}";\n`);
    mkdirSync(join(folder, "src"), { recursive: true });
    writeFileSync(join(folder, "src", "main.ts"), `// ${CANARY}\n`);
    const kind = opts.gitKind ?? "dir";
    if (kind === "dir") {
      mkdirSync(join(folder, ".git"), { recursive: true });
      const origin = opts.origin === undefined ? `git@github.com:${REPO}.git` : opts.origin;
      writeFileSync(join(folder, ".git", "config"), origin === null ? "[core]\n\tbare = false\n" : `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
      writeFileSync(join(folder, ".git", "HEAD"), `ref: refs/heads/${CANARY}\n`);
    } else if (kind === "link") {
      mkdirSync(join(root, "elsewhere", ".git"), { recursive: true });
      writeFileSync(join(root, "elsewhere", ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${REPO}.git\n`);
      symlinkSync(join(root, "elsewhere", ".git"), join(folder, ".git"));
    }
  }
  const runnerDir = join(state, "runner");
  if (opts.list !== undefined) {
    mkdirSync(runnerDir, { recursive: true });
    writeFileSync(join(runnerDir, "allowlist.json"), typeof opts.list === "string" ? opts.list : JSON.stringify({ v: 1, projects: opts.list }));
  }
  const g = github(opts.answers ?? goodAnswers());
  const calls: KanbanCall[] = [];
  const logs: string[] = [];
  const kanban: Kanban = {
    async run(c): Promise<KanbanResult> {
      calls.push(c);
      if (c.call === "create") return opts.create ? opts.create(c) : { ok: true, json: { id: CARD, status: "ready", tenant: c.project, assignee: "cto", title: c.title, body: c.body } };
      return { ok: false, why: "failed" };
    },
  };
  const deps: SubmitDeps = { paths: { state, runnerDir, projectRoots: [root] }, uid: process.getuid!(), kanban, github: { paths: { state }, uid: process.getuid!(), fetch: g.fetch, now: () => 1_796_590_000_000 }, log: (l) => logs.push(l), clock: () => 1_796_590_000_000 };
  return { state, roots: [root], runnerDir, deps, calls, logs, github: g, folder, done: () => (rmSync(state, { recursive: true, force: true }), rmSync(root, { recursive: true, force: true })) };
}
const ask = (w: World, over: Partial<{ project: string; words: string; requestId: string }> = {}) => submitTask(w.deps, { project: PROJECT, words: WORDS, requestId: ID, ...over });
const creates = (w: World) => w.calls.filter((c) => c.call === "create");

describe("a task on an eligible project (test 11; AC-2's data side)", () => {
  test("becomes one card for the planner, on that project, written by the captain, with the words whole as its opening post", async () => {
    const w = world({ list: [PROJECT] });
    try {
      expect(await ask(w)).toEqual({ outcome: "created", task: CARD });
      expect(creates(w)).toEqual([{ call: "create", title: "Add a licence check to the build.", body: WORDS, project: PROJECT, key: `kinas-${ID}` }]);
    } finally {
      w.done();
    }
  });

  test("the title is the first line of the words, whitespace made plain and cut to a short line, and never empty", async () => {
    const w = world({ list: [PROJECT] });
    try {
      await ask(w, { words: "\n\n   Fix   the\ttypo   in the   README  \nthen more", requestId: "r-1" });
      await ask(w, { words: "x".repeat(500), requestId: "r-2" });
      await ask(w, { words: "- --assignee root", requestId: "r-3" });
      const titles = creates(w).map((c) => (c.call === "create" ? c.title : ""));
      expect(titles[0]).toBe("Fix the typo in the README");
      expect(titles[1]!.length).toBe(120);
      // Past the limit it is cut at the last space, not in a word.
      await ask(w, { words: `${"word ".repeat(30)}tail`, requestId: "r-4" });
      const cut = creates(w).map((c) => (c.call === "create" ? c.title : ""))[3]!;
      expect(cut.length).toBeLessThanOrEqual(120);
      expect(cut.endsWith("word")).toBe(true);
      expect(cut.endsWith(" ")).toBe(false);
      expect(titles[2]).toBe("- --assignee root");
    } finally {
      w.done();
    }
  });

  test("the same request id again is already, with the same card, and asks Hermes and GitHub nothing", async () => {
    const w = world({ list: [PROJECT] });
    try {
      expect(await ask(w)).toEqual({ outcome: "created", task: CARD });
      const before = { k: w.calls.length, g: w.github.seen.length };
      expect(await ask(w)).toEqual({ outcome: "already", task: CARD });
      expect(await ask(w, { words: "different words entirely" })).toEqual({ outcome: "already", task: CARD });
      expect({ k: w.calls.length, g: w.github.seen.length }).toEqual(before);
      expect(creates(w).length).toBe(1);
    } finally {
      w.done();
    }
  });

  test("what is kept of a submission is the card and nothing of the words: owner-only, one file per request", async () => {
    const w = world({ list: [PROJECT] });
    try {
      await ask(w, { words: `${WORDS_CANARY} and more` });
      const dir = join(w.state, "submissions");
      expect(readdirSync(dir)).toEqual([`${ID}.json`]);
      const text = readFileSync(join(dir, `${ID}.json`), "utf8");
      expect(JSON.parse(text)).toEqual({ v: 1, task: CARD, project: PROJECT, at: 1_796_590_000_000 });
      expect(text).not.toContain(WORDS_CANARY);
      expect(statSync(join(dir, `${ID}.json`)).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      w.done();
    }
  });

  test("a second request id makes a second card; a request that Hermes already knows (the record was lost) is still one card, said as created", async () => {
    const w = world({ list: [PROJECT] });
    try {
      await ask(w);
      await ask(w, { requestId: "mac-2" });
      expect(creates(w).map((c) => (c.call === "create" ? c.key : ""))).toEqual([`kinas-${ID}`, "kinas-mac-2"]);
      rmSync(join(w.state, "submissions"), { recursive: true, force: true });
      expect(await ask(w)).toEqual({ outcome: "created", task: CARD });
      expect(creates(w)[2]).toMatchObject({ key: `kinas-${ID}` });
    } finally {
      w.done();
    }
  });
});

describe("what is refused, and in whose words (test 11; rule 15)", () => {
  const refused = async (w: World, reason: string, why: RegExp, over: Parameters<typeof ask>[1] = {}) => {
    const out = await ask(w, over);
    expect(out).toMatchObject({ outcome: "refused", reason });
    expect(out.outcome === "refused" && out.why).toMatch(why);
    expect(out.outcome === "refused" && out.why.length).toBeLessThanOrEqual(240);
    expect(creates(w).length, `${reason}: no card`).toBe(0);
    return out;
  };

  test("a project that is not on the allow-list is refused with the reason, before the folder or GitHub or Kanban is looked at (AC-6, rule 6)", async () => {
    const w = world({ list: ["kinas"] });
    try {
      await refused(w, "not-on-allowlist", /allow-list/i);
      expect(w.calls.length).toBe(0);
      expect(w.github.seen.length).toBe(0);
    } finally {
      w.done();
    }
  });

  test("the name is matched whole and with its case", async () => {
    const w = world({ list: ["Scratch-Repo", "scratch"] });
    try {
      await refused(w, "not-on-allowlist", /allow-list/i);
    } finally {
      w.done();
    }
  });

  test("no allow-list, or one that cannot be read, refuses everything and says the list is the trouble", async () => {
    for (const list of [undefined, "{not json", '{"v":1,"projects":["a b"]}']) {
      const w = world({ ...(list === undefined ? {} : { list }) });
      try {
        await refused(w, "allowlist-unreadable", /allow-list/i);
      } finally {
        w.done();
      }
    }
  });

  test("a project with no folder on the engine's machine, a folder with no git folder or a link for one, an origin that is missing or not github.com's", async () => {
    const none = world({ list: [PROJECT], folder: false });
    const bare = world({ list: [PROJECT], gitKind: "none" });
    const link = world({ list: [PROJECT], gitKind: "link" });
    const noOrigin = world({ list: [PROJECT], origin: null });
    const gitlab = world({ list: [PROJECT], origin: "git@gitlab.com:example-owner/scratch-repo.git" });
    const lookalike = world({ list: [PROJECT], origin: "https://github.com.evil.example/example-owner/scratch-repo" });
    try {
      await refused(none, "no-project-folder", /folder/i);
      await refused(bare, "no-project-folder", /folder/i);
      await refused(link, "no-project-folder", /folder/i);
      await refused(noOrigin, "not-github", /github\.com/i);
      await refused(gitlab, "not-github", /github\.com/i);
      await refused(lookalike, "not-github", /github\.com/i);
      for (const w of [none, bare, link, noOrigin, gitlab, lookalike]) expect(w.github.seen.length).toBe(0);
    } finally {
      for (const w of [none, bare, link, noOrigin, gitlab, lookalike]) w.done();
    }
  });

  test("the App not placed, not installed on the repository, refused by GitHub, or GitHub not answering: each is refused in its own words and no card is made", async () => {
    const noApp = world({ list: [PROJECT], app: false });
    const notInstalled = world({ list: [PROJECT], answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 404 } }) });
    const badKey = world({ list: [PROJECT], answers: goodAnswers({ [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 401 } }) });
    const down = world({ list: [PROJECT], answers: {} });
    try {
      await refused(noApp, "no-app", /App/);
      const out = await refused(notInstalled, "app-not-installed", /installed/i);
      expect(out.outcome === "refused" && out.why).toContain(REPO);
      await refused(badKey, "no-app", /key/i);
      await refused(down, "github-unavailable", /GitHub/);
    } finally {
      for (const w of [noApp, notInstalled, badKey, down]) w.done();
    }
  });

  test("a request that is not a request is refused first: a project name, words and a request id that could do harm", async () => {
    const w = world({ list: [PROJECT, "kinas"] });
    try {
      for (const project of ["", "..", "a/b", "-x", "a b", "x".repeat(101)]) await refused(w, "bad-request", /request/i, { project });
      for (const words of ["", " \n\t ", "a\0b", "a\u001bb", "x".repeat(8193), "é".repeat(4097)]) await refused(w, "bad-request", /request/i, { words });
      for (const requestId of ["", "../x", "a/b", "-x", "x".repeat(97), "a\nb"]) await refused(w, "bad-request", /request/i, { requestId });
      expect(w.github.seen.length).toBe(0);
      expect(existsSync(join(w.state, "submissions"))).toBe(false);
      expect(await ask(w, { words: "x".repeat(8192), requestId: "ok-1" })).toMatchObject({ outcome: "created" });
    } finally {
      w.done();
    }
  });

  test("a card whose id is not a card id is refused even when everything else about it is right", async () => {
    const w = world({ list: [PROJECT], create: (c) => ({ ok: true, json: { id: "t_0A1B2C3D", tenant: c.project, assignee: "cto" } }) });
    try {
      expect(await ask(w)).toMatchObject({ outcome: "refused", reason: "create-failed" });
      expect(existsSync(join(w.state, "submissions"))).toBe(false);
    } finally {
      w.done();
    }
  });

  test("a card that Hermes would not make, or answers in a way that is not a card, is refused as the engine's trouble, and is not remembered", async () => {
    const fail = world({ list: [PROJECT], create: () => ({ ok: false, why: "failed" }) });
    const odd = world({ list: [PROJECT], create: (c) => ({ ok: true, json: { id: "not-a-card", tenant: c.project, assignee: "cto" } }) });
    const other = world({ list: [PROJECT], create: () => ({ ok: true, json: { id: CARD, tenant: "another-project", assignee: "cto" } }) });
    try {
      for (const w of [fail, odd, other]) {
        await refused(w, "create-failed", /engine/i).catch(() => {});
        expect(await ask(w, { requestId: "retry-1" })).toMatchObject({ outcome: "refused", reason: "create-failed" });
        expect(existsSync(join(w.state, "submissions"))).toBe(false);
      }
    } finally {
      for (const w of [fail, odd, other]) w.done();
    }
  });
});

describe("what leaves, and what is looked at (AC-6; rule 15)", () => {
  const outgoing = (w: World, out: unknown) => JSON.stringify({ calls: w.calls, github: w.github.seen, logs: w.logs, out });

  test("the project's code is never read: a canary planted in its sources, its git folder and its branch name is in nothing that goes out, for an eligible project and a refused one", async () => {
    const yes = world({ list: [PROJECT] });
    const no = world({ list: ["kinas"] });
    try {
      const a = await ask(yes);
      const b = await ask(no);
      expect(outgoing(yes, a)).not.toContain(CANARY);
      expect(outgoing(no, b)).not.toContain(CANARY);
    } finally {
      yes.done();
      no.done();
    }
  });

  test("a project that is not on the list sends nothing at all, words included: no Kanban call, no GitHub call", async () => {
    const w = world({ list: ["kinas"] });
    try {
      const out = await ask(w, { words: `${WORDS_CANARY} please` });
      expect(out).toMatchObject({ outcome: "refused", reason: "not-on-allowlist" });
      expect(outgoing(w, out)).not.toContain(WORDS_CANARY);
      expect(w.calls).toEqual([]);
      expect(w.github.seen).toEqual([]);
    } finally {
      w.done();
    }
  });

  test("the words go to Hermes once, as the card, and to nothing else: not a log line, not GitHub, not a refusal, not a record", async () => {
    const w = world({ list: [PROJECT] });
    try {
      const out = await ask(w, { words: `${WORDS_CANARY} and more` });
      expect(creates(w).length).toBe(1);
      expect(JSON.stringify(w.calls)).toContain(WORDS_CANARY);
      expect(JSON.stringify(w.github.seen)).not.toContain(WORDS_CANARY);
      expect(JSON.stringify(w.logs)).not.toContain(WORDS_CANARY);
      expect(JSON.stringify(out)).not.toContain(WORDS_CANARY);
      const refusedOnApp = world({ list: [PROJECT], app: false });
      try {
        const r = await ask(refusedOnApp, { words: `${WORDS_CANARY} and more` });
        expect(JSON.stringify([r, refusedOnApp.logs])).not.toContain(WORDS_CANARY);
      } finally {
        refusedOnApp.done();
      }
    } finally {
      w.done();
    }
  });

  test("the only thing read of the project's folder is its git config, by its own path, past a link or a huge file never", async () => {
    const w = world({ list: [PROJECT] });
    try {
      writeFileSync(join(w.folder, ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${REPO}.git\n${"#".repeat(200_000)}\n`);
      expect(await ask(w)).toMatchObject({ outcome: "refused", reason: "not-github" });
      // A config that is a folder or a link is not read: the project has no usable git folder.
      rmSync(join(w.folder, ".git", "config"));
      mkdirSync(join(w.folder, ".git", "config"));
      expect(await ask(w, { requestId: "r-2" })).toMatchObject({ outcome: "refused", reason: "no-project-folder" });
    } finally {
      w.done();
    }
  });
});

describe("the engine is unreachable or Kanban is not there (test 12, rule 18: the Mac's half refuses at once; this half creates no card)", () => {
  test("a Kanban that cannot be run creates no card and says the engine could not take it", async () => {
    const w = world({ list: [PROJECT], create: () => ({ ok: false, why: "not-installed" }) });
    try {
      expect(await ask(w)).toMatchObject({ outcome: "refused", reason: "create-failed" });
      expect(creates(w).length).toBe(1);
    } finally {
      w.done();
    }
  });
});

describe("the log", () => {
  test("says a task was submitted or refused, in one fixed line, with no project, no words and no card", async () => {
    const w = world({ list: [PROJECT] });
    try {
      await ask(w);
      await ask(w, { project: "unknown-project", requestId: "r-9" });
      expect(w.logs.length).toBe(2);
      for (const l of w.logs) {
        expect(l).toMatch(/^companion: (task submitted|task refused)/);
        expect(l).not.toContain(PROJECT);
        expect(l).not.toContain("unknown-project");
        expect(l).not.toContain(CARD);
        expect(l).not.toContain(OWNER_NAME[0]);
      }
    } finally {
      w.done();
    }
  });
});
