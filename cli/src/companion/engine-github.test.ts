import { describe, expect, test } from "bun:test";
import { githubCall, NAME, OWNER } from "./engine-github.ts";
import type { AppDeps, Fetch } from "./github-app.ts";

// The Hermes engine's one call to api.github.com (build spec §11.4): a fixed base, a method, a path built from validated parts, a bearer token. It never throws.
// It is its own file so the Firstmate era's github-app.ts stays byte for byte as it was (the old-path guard). Everything here is made up.

const deps = (fetch: Fetch): AppDeps => ({ paths: { state: "/nowhere" }, uid: 1, fetch, now: () => 0 });

describe("the owner and repository names GitHub accepts", () => {
  test("plain names pass; an option, a path, a space or a dot name does not", () => {
    for (const ok of ["a", "a-b", "A1", "x".repeat(39)]) expect(OWNER.test(ok), ok).toBe(true);
    for (const bad of ["", "-a", "a_b", "a b", "a/b", "x".repeat(40), "a\n"]) expect(OWNER.test(bad), JSON.stringify(bad)).toBe(false);
    for (const ok of ["r", "r.x", "r_x", ".github", "x".repeat(100)]) expect(NAME.test(ok), ok).toBe(true);
    for (const bad of ["", "r r", "r/x", "x".repeat(101), "r\n"]) expect(NAME.test(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("a call to GitHub", () => {
  test("goes to api.github.com with the bearer token, the API version and a JSON body only when there is one", async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const fetch: Fetch = async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) });
      return { status: 200, text: async () => '{"ok":true}' };
    };
    expect(await githubCall(deps(fetch), "GET", "/repos/o/n/pulls/8", "tok")).toEqual({ status: 200, doc: { ok: true } });
    expect(await githubCall(deps(fetch), "PUT", "/repos/o/n/pulls/8/merge", "tok", { sha: "x" })).toEqual({ status: 200, doc: { ok: true } });
    expect(seen[0]).toMatchObject({ url: "https://api.github.com/repos/o/n/pulls/8", method: "GET", headers: { Authorization: "Bearer tok", "X-GitHub-Api-Version": "2022-11-28" } });
    expect(seen[0]!.body).toBeUndefined();
    expect(seen[0]!.headers["Content-Type"]).toBeUndefined();
    expect(seen[1]!.body).toBe('{"sha":"x"}');
    expect(seen[1]!.headers["Content-Type"]).toBe("application/json");
  });

  test("an answer that is not JSON, or empty, has no document; a GitHub that fails or does not answer is a problem, never a throw", async () => {
    const answer = (text: string): Fetch => async () => ({ status: 204, text: async () => text });
    expect(await githubCall(deps(answer("")), "DELETE", "/x", "t")).toEqual({ status: 204, doc: null });
    expect(await githubCall(deps(answer("<html>")), "GET", "/x", "t")).toEqual({ status: 204, doc: null });
    const down: Fetch = async () => {
      throw new TypeError("connection refused");
    };
    expect(await githubCall(deps(down), "GET", "/x", "t")).toEqual({ problem: "GitHub didn't answer" });
  });

  test("a call that takes too long is stopped by its own timer", async () => {
    let signal: AbortSignal | undefined;
    const slow: Fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        signal = init.signal;
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const started = Date.now();
    const out = await githubCall(deps(slow), "GET", "/x", "t", undefined, 50);
    expect(out).toEqual({ problem: "GitHub didn't answer" });
    expect(signal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
