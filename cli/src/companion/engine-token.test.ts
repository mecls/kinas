import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDir, type Fetch } from "./github-app.ts";
import { parseRepo, tokenCommand, tokenMint, tokenRevoke } from "./engine-token.ts";
import { REFUSED_EXIT } from "./worker.ts";

// Build spec §11.4 and test 22's other half: the runner gets a per-task token from a local, same-user, fixed-argv call, never through the
// door. Everything here is made up: the repository, the App, the key, the token. The reply carries the token once and no log line carries it.

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const uid = process.getuid!();
const NOW = Date.parse("2026-12-07T12:00:00Z");
const TOKEN = "ghs_FAKEfakeFAKEfakeFAKE0123456789";
const REPO = "example-owner/scratch-repo";

function placed(): string {
  const state = mkdtempSync(join(tmpdir(), "kinas-engine-token-"));
  const dir = appDir({ state });
  mkdirSync(dir);
  writeFileSync(join(dir, "app.json"), '{"app_id": 424242}\n');
  writeFileSync(join(dir, "key.pem"), PEM);
  chmodSync(join(dir, "app.json"), 0o600);
  chmodSync(join(dir, "key.pem"), 0o600);
  chmodSync(dir, 0o700);
  return state;
}

interface Seen { url: string; method: string; auth: string; body?: string }
function github(answers: Record<string, { status: number; body?: unknown }>): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: Fetch = async (url, init) => {
    seen.push({ url, method: init.method, auth: init.headers.Authorization ?? "", ...(init.body === undefined ? {} : { body: init.body }) });
    const a = answers[`${init.method} ${url}`] ?? { status: 599 };
    return { status: a.status, text: async () => (a.body === undefined ? "" : JSON.stringify(a.body)) };
  };
  return { fetch, seen };
}
const goodAnswers = (over: Record<string, { status: number; body?: unknown }> = {}) => ({
  [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 200, body: { id: 77 } },
  "POST https://api.github.com/app/installations/77/access_tokens": {
    status: 201,
    body: { token: TOKEN, expires_at: "2026-12-07T13:00:00Z", permissions: { contents: "write", pull_requests: "write", metadata: "read" }, repository_selection: "selected", repositories: [{ full_name: REPO }] },
  },
  "DELETE https://api.github.com/installation/token": { status: 204 },
  ...over,
});
const deps = (state: string, fetch: Fetch) => ({ paths: { state }, uid, fetch, now: () => NOW });

describe("the repository the runner asks about", () => {
  test("owner/name and nothing else is accepted", () => {
    expect(parseRepo(REPO)).toEqual({ owner: "example-owner", name: "scratch-repo" });
    expect(parseRepo("a-b/d-e.f")).toEqual({ owner: "a-b", name: "d-e.f" });
    expect(parseRepo("o/.github")).toEqual({ owner: "o", name: ".github" });
  });

  test("a URL, an option, a path, a space, a dot name, three parts or nothing is refused", () => {
    for (const bad of ["", "owner", "owner/", "/name", "a/b/c", "-oProxyCommand=x/y", "o/-x", "https://github.com/o/n", "git@github.com:o/n.git", "o n/m", "o/m n", "o/..", "../n", "o/.", "o/n\n", "o/n;ls", "o/$(x)", `${"a".repeat(101)}/n`, `o/${"a".repeat(101)}`]) {
      expect(parseRepo(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("a token for one repository (token mint)", () => {
  test("asks GitHub for the installation, then a token for that one repository with exactly the three permissions, and hands back one reply", async () => {
    const g = github(goodAnswers());
    const r = await tokenMint(deps(placed(), g.fetch), REPO);
    expect(r).toEqual({ ok: true, reply: { v: 1, repo: REPO, token: TOKEN, expires_at: Date.parse("2026-12-07T13:00:00Z") } });
    expect(g.seen.map((s) => `${s.method} ${s.url}`)).toEqual([`GET https://api.github.com/repos/${REPO}/installation`, "POST https://api.github.com/app/installations/77/access_tokens"]);
    expect(JSON.parse(g.seen[1]!.body!)).toEqual({ repositories: ["scratch-repo"], permissions: { contents: "write", pull_requests: "write", metadata: "read" } });
    expect(g.seen[0]!.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  test("refuses a repository that is not owner/name before any call to GitHub", async () => {
    const g = github(goodAnswers());
    expect(await tokenMint(deps(placed(), g.fetch), "https://github.com/o/n")).toEqual({ refused: "the repository must be written owner/name" });
    expect(g.seen.length).toBe(0);
  });

  test("the App not placed, an App not installed there, and a GitHub that does not answer are each refused in one line", async () => {
    const none = mkdtempSync(join(tmpdir(), "kinas-engine-token-"));
    const noApp = await tokenMint(deps(none, github(goodAnswers()).fetch), REPO);
    expect(noApp).toMatchObject({ refused: expect.stringMatching(/^the GitHub App: /) });
    const notInstalled = await tokenMint(deps(placed(), github(goodAnswers({ [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 404 } })).fetch), REPO);
    expect(notInstalled).toEqual({ refused: `the App isn't installed on ${REPO}` });
    const down = await tokenMint(deps(placed(), github({}).fetch), REPO);
    expect("refused" in down).toBe(true);
  });

  test("a token that reaches more than the one repository, or carries more than the three permissions, is refused and never returned", async () => {
    const wide = goodAnswers({ "POST https://api.github.com/app/installations/77/access_tokens": { status: 201, body: { token: TOKEN, expires_at: "2026-12-07T13:00:00Z", permissions: { contents: "write", pull_requests: "write", metadata: "read", administration: "write" }, repository_selection: "selected", repositories: [{ full_name: REPO }] } } });
    const r = await tokenMint(deps(placed(), github(wide).fetch), REPO);
    expect(r).toMatchObject({ refused: expect.stringMatching(/not the three/) });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const all = goodAnswers({ "POST https://api.github.com/app/installations/77/access_tokens": { status: 201, body: { token: TOKEN, expires_at: "2026-12-07T13:00:00Z", permissions: { contents: "write", pull_requests: "write", metadata: "read" }, repository_selection: "all", repositories: [] } } });
    const r2 = await tokenMint(deps(placed(), github(all).fetch), REPO);
    expect(r2).toMatchObject({ refused: expect.stringMatching(/more than/) });
    expect(JSON.stringify(r2)).not.toContain(TOKEN);
  });

  test("no refusal, whatever went wrong, contains the token or the key", async () => {
    const odd = goodAnswers({ "POST https://api.github.com/app/installations/77/access_tokens": { status: 500, body: { message: TOKEN, token: TOKEN } } });
    const r = await tokenMint(deps(placed(), github(odd).fetch), REPO);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain("PRIVATE KEY");
  });
});

describe("ending a token (token revoke)", () => {
  test("a token is ended with itself, and an answer that it was already gone is ended too", async () => {
    const g = github(goodAnswers());
    expect(await tokenRevoke(deps(placed(), g.fetch), TOKEN)).toEqual({ ok: true });
    expect(g.seen).toEqual([{ url: "https://api.github.com/installation/token", method: "DELETE", auth: `Bearer ${TOKEN}` }]);
    const gone = github(goodAnswers({ "DELETE https://api.github.com/installation/token": { status: 401 } }));
    expect(await tokenRevoke(deps(placed(), gone.fetch), TOKEN)).toEqual({ ok: true });
  });

  test("a string that is not a token is refused without any call, and the refusal does not repeat it", async () => {
    const g = github(goodAnswers());
    for (const bad of ["", "x", "ghs_short", `ghs_${"a".repeat(5000)}`, "ghs_has space in it 0123456789", "ghp_FAKEfakeFAKEfakeFAKE0123456789", `${TOKEN}\n${TOKEN}`]) {
      const r = await tokenRevoke(deps(placed(), g.fetch), bad);
      expect(r, JSON.stringify(bad.slice(0, 30))).toEqual({ refused: "that is not a token" });
    }
    expect(g.seen.length).toBe(0);
  });

  test("surrounding whitespace from a pipe is trimmed, once", async () => {
    const g = github(goodAnswers());
    expect(await tokenRevoke(deps(placed(), g.fetch), `${TOKEN}\n`)).toEqual({ ok: true });
    expect(g.seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("a GitHub that does not answer, or refuses, is a refusal that is not silent", async () => {
    const r = await tokenRevoke(deps(placed(), github({}).fetch), TOKEN);
    expect(r).toEqual({ refused: "GitHub did not end the token" });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
});

describe("the command the runner runs (companion token …)", () => {
  async function run(args: string[], stdin: string, answers: Record<string, { status: number; body?: unknown }> = goodAnswers()) {
    const out: string[] = [];
    const err: string[] = [];
    const g = github(answers);
    const exit = await tokenCommand(args, { deps: deps(placed(), g.fetch), stdin: async () => stdin, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { exit, out: out.join(""), err: err.join(""), seen: g.seen };
  }

  test("mint prints exactly one line of JSON on stdout and nothing on stderr", async () => {
    const r = await run(["mint", REPO], "");
    expect(r.exit).toBe(0);
    expect(r.out.endsWith("\n")).toBe(true);
    expect(r.out.trimEnd().includes("\n")).toBe(false);
    expect(JSON.parse(r.out)).toEqual({ v: 1, repo: REPO, token: TOKEN, expires_at: Date.parse("2026-12-07T13:00:00Z") });
    expect(r.err).toBe("");
  });

  test("a refused mint prints one line on stderr beginning `kinas: `, nothing on stdout, and exits with the refused code", async () => {
    const r = await run(["mint", REPO], "", goodAnswers({ [`GET https://api.github.com/repos/${REPO}/installation`]: { status: 404 } }));
    expect(r.exit).toBe(REFUSED_EXIT);
    expect(r.out).toBe("");
    expect(r.err).toBe(`kinas: the App isn't installed on ${REPO}\n`);
  });

  test("revoke reads the token from stdin, ends it, and prints nothing", async () => {
    const r = await run(["revoke"], `${TOKEN}\n`);
    expect(r).toMatchObject({ exit: 0, out: "", err: "" });
    expect(r.seen.map((s) => `${s.method} ${s.url}`)).toEqual(["DELETE https://api.github.com/installation/token"]);
  });

  test("a revoke of what is not a token, or that GitHub did not end, exits refused and never repeats the input", async () => {
    const bad = await run(["revoke"], "not a token at all");
    expect(bad).toMatchObject({ exit: REFUSED_EXIT, out: "", err: "kinas: that is not a token\n" });
    const down = await run(["revoke"], TOKEN, {});
    expect(down.exit).toBe(REFUSED_EXIT);
    expect(down.err).not.toContain(TOKEN);
  });

  test("the token is never an argument: a revoke given one on the command line, and any other shape, is a usage error and calls nothing", async () => {
    for (const args of [["revoke", TOKEN], ["mint"], ["mint", REPO, "extra"], ["mint", REPO, TOKEN], [], ["other"]]) {
      const r = await run(args, TOKEN);
      expect(r.exit, JSON.stringify(args)).toBe(64);
      expect(r.out).toBe("");
      expect(r.err).not.toContain(TOKEN);
      expect(r.seen.length).toBe(0);
    }
  });

  test("an option where the repository goes is a refusal, not a flag, and calls nothing", async () => {
    const r = await run(["mint", "--help"], "");
    expect(r).toMatchObject({ exit: REFUSED_EXIT, out: "", err: "kinas: the repository must be written owner/name\n" });
    expect(r.seen.length).toBe(0);
  });

  test("a stdin that is too long to be a token is read no further", async () => {
    const r = await run(["revoke"], "x".repeat(100_000));
    expect(r).toMatchObject({ exit: REFUSED_EXIT, err: "kinas: that is not a token\n" });
    expect(r.seen.length).toBe(0);
  });
});
