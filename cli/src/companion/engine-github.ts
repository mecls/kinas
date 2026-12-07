// The Hermes engine's one call to api.github.com (build spec §11.4) and the names it accepts. It is a file of its own, though it repeats a few lines of
// github-app.ts, because that file belongs to the Firstmate era and stays byte for byte as it was until the cleanup record (the old-path guard,
// scripts/old-crew-path.test.ts). The token and the App's own calls still come from github-app.ts, unchanged.

import { API, type AppDeps } from "./github-app.ts";

/** GitHub's owner: letters, digits and hyphens, not starting with a hyphen, at most 39. */
export const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** GitHub's repository name: letters, digits, `.`, `_` and `-`, at most 100. */
export const NAME = /^[A-Za-z0-9._-]{1,100}$/;

const TIMEOUT_MS = 15_000;

/**
 * One call: a fixed base, a method, a path the caller built from validated parts, a bearer token. Never throws: a GitHub that does not answer is a `problem`.
 * An answer that is not JSON has no document (`null`).
 */
export async function githubCall(d: AppDeps, method: string, path: string, auth: string, body?: unknown, timeoutMs: number = TIMEOUT_MS): Promise<{ status: number; doc: unknown } | { problem: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await d.fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${auth}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "kinas-companion",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: ctl.signal,
    });
    const text = await res.text();
    let doc: unknown = null;
    try {
      doc = text === "" ? null : JSON.parse(text);
    } catch {
      doc = null;
    }
    return { status: res.status, doc };
  } catch {
    return { problem: "GitHub didn't answer" };
  } finally {
    clearTimeout(timer);
  }
}
