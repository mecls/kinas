// The runner's per-task GitHub token (build spec §11.4, ADR 0029, ADR 0037): `kinas companion token mint <owner/name>` and `token revoke`.
// A local, same-user, fixed-argv call: never a door verb (test 22). The App's key stays where `github-app.ts` keeps it, unreadable from the
// sandbox; the runner, outside the box, asks for a token for one repository, pushes the tested commit with it, and ends it. The token goes
// out once, on stdout, and comes back in on stdin for the revoke; it is never in an argument list and never in a refusal.

import { NAME, OWNER } from "./engine-github.ts";
import { installationOf, mint, readApp, revoke, type AppDeps, type Repo } from "./github-app.ts";

export interface MintReply {
  v: 1;
  repo: string;
  token: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
}

/** `owner/name`, spelled plainly: GitHub's own owner and repository characters, and nothing that could be read as an option. */
export function parseRepo(text: string): Repo | null {
  const parts = text.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === ".." || name.startsWith("-")) return null;
  return { owner, name };
}

export async function tokenMint(d: AppDeps, repoText: string): Promise<{ ok: true; reply: MintReply } | { refused: string }> {
  const repo = parseRepo(repoText);
  if (repo === null) return { refused: "the repository must be written owner/name" };
  const app = readApp(d.paths, d.uid);
  if ("problem" in app) return { refused: `the GitHub App: ${app.problem}` };
  const inst = await installationOf(d, app, repo);
  if ("problem" in inst) return { refused: inst.problem };
  const minted = await mint(d, app, inst.id, repo);
  if ("problem" in minted) return { refused: minted.problem };
  return { ok: true, reply: { v: 1, repo: `${repo.owner}/${repo.name}`, token: minted.token, expires_at: minted.expiresAt } };
}

/** An installation token as GitHub makes them: `ghs_` and then URL-safe characters; nothing else is ever sent to GitHub as one. */
const TOKEN = /^ghs_[A-Za-z0-9_.-]{16,4096}$/;

export async function tokenRevoke(d: AppDeps, text: string): Promise<{ ok: true } | { refused: string }> {
  const token = text.trim();
  if (!TOKEN.test(token)) return { refused: "that is not a token" };
  return (await revoke(d, token)) ? { ok: true } : { refused: "GitHub did not end the token" };
}

export interface TokenCommandIo {
  deps: AppDeps;
  /** The whole of stdin; the caller reads no more than a few thousand characters of it. */
  stdin: () => Promise<string>;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The exit code for a refusal: the same as the worker's launch, so a caller treats both the same way. */
const REFUSED = 78;
const USAGE = 64;

/** `companion token mint <owner/name>` and `companion token revoke` (the token on stdin). Returns the exit code. */
export async function tokenCommand(args: readonly string[], io: TokenCommandIo): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "mint" && rest.length === 1) {
    const r = await tokenMint(io.deps, rest[0]!);
    if ("refused" in r) {
      io.err(`kinas: ${r.refused}\n`);
      return REFUSED;
    }
    io.out(`${JSON.stringify(r.reply)}\n`);
    return 0;
  }
  if (sub === "revoke" && rest.length === 0) {
    const r = await tokenRevoke(io.deps, await io.stdin());
    if ("refused" in r) {
      io.err(`kinas: ${r.refused}\n`);
      return REFUSED;
    }
    return 0;
  }
  return USAGE;
}
