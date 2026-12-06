import { expect, test } from "bun:test";
import { scrub } from "./scrub.ts";

// Nothing private leaves the Linux machine (PRD §5 check 4): the words the cloud store holds — a task's title, a held question,
// the first mate's reply — are written by the first mate and may name a branch, a commit, a path, a link or a key. `scrub` takes
// those out and leaves the sentence readable. The first block is the real text the check found in the store on 2026-12-02.

test("the real findings: a commit and a remote branch become `a commit` and `a branch`", () => {
  expect(scrub("Merge the README Files PR; commit fee0818 is on remote branch fm/readme-files.")).toBe("Merge the README Files PR; a commit is on a branch.");
  expect(scrub("commit fda2e84 is on remote branch fm/reply-test.")).toBe("a commit is on a branch.");
});

test("a pull request link keeps its number and loses its owner and repository", () => {
  expect(scrub("Merge the MIT LICENSE PR https://github.com/mecls/kinas-ruleset-check/pull/6 ? (yes/no)")).toBe("Merge the MIT LICENSE PR #6 ? (yes/no)");
  expect(scrub("see https://github.com/acme-client/billing/pull/1234.")).toBe("see #1234.");
});

test("any other link becomes `a link`", () => {
  expect(scrub("docs at https://example.com/a/b?c=d here")).toBe("docs at a link here");
  expect(scrub("(http://10.0.0.5:3000/admin)")).toBe("(a link)");
  expect(scrub("https://github.com/acme-client/billing/issues/9 and https://github.com/acme-client/billing")).toBe("a link and a link");
});

test("branches: after the word branch, by their prefix, and as refs", () => {
  expect(scrub("Land fm/readme-files onto main?")).toBe("Land a branch onto main?");
  expect(scrub("push to origin/feature-login now")).toBe("push to a branch now");
  expect(scrub("the local branch feature/billing-rewrite is ahead")).toBe("the a branch is ahead");
  expect(scrub("on branch `fix-invoice-total`")).toBe("on a branch");
  expect(scrub("branch 'client_acme_v2' and branches release/2.1")).toBe("a branch and a branch");
  expect(scrub("see refs/heads/hotfix-9 and fm/")).toBe("see a branch and a branch");
});

test("commit ids: seven to sixty-four hex characters with a digit and a letter", () => {
  expect(scrub("fixed in 3f9a2c1")).toBe("fixed in a commit");
  expect(scrub("base 5d68261cbc5fe451a53cc80109b5c592b97a9934 moved")).toBe("base a commit moved");
  expect(scrub("hash 0164da2945ea59cf7eaee19c4b88f144888b12fc40211b6983392f2011846000 ok")).toBe("hash a commit ok");
  expect(scrub("commit abcdef1 and commit 1234567890ab")).toBe("a commit and a commit");
});

test("paths: absolute, home-relative, and a relative one that ends in a file name", () => {
  expect(scrub("edit /home/claude/.treehouse/shop/1/shop/README.md next")).toBe("edit a path next");
  expect(scrub("under ~/projects/shop/src/a.ts")).toBe("under a path");
  expect(scrub("open src/billing/invoice.ts and docs/plan.md")).toBe("open a path and a path");
  expect(scrub("the /home/ folder")).toBe("the a path folder");
  expect(scrub("in /etc/hosts and /var/log/")).toBe("in a path and a path");
  expect(scrub("see /home/claude/x/y. Then ~/projects/shop.")).toBe("see a path. Then a path.");
});

test("keys and tokens", () => {
  expect(scrub("key sk-ant-api03-AbCd_123 set")).toBe("key a key set");
  expect(scrub("token ghp_AbC123xyz and github_pat_11ABC_def and gho_zz")).toBe("token a key and a key and a key");
  expect(scrub("ghp_ and sk-ant- and github_pat_")).toBe("a key and a key and a key");
  expect(scrub("slack xoxb-123-abc ok")).toBe("slack a key ok");
});

test("code: a fenced block, a diff, an import or a function line, and a function in a sentence", () => {
  expect(scrub("Apply this?\n```ts\nconst x = 1;\n```\nyes/no")).toBe("Apply this?\ncode\nyes/no");
  expect(scrub("Apply this?\n```\nunfinished block")).toBe("Apply this?\ncode");
  expect(scrub("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b")).toBe("code");
  expect(scrub("Look:\nimport { a } from \"./a.ts\";\nfunction go(x) {\nconst y = go(1);")).toBe("Look:\ncode\ncode\ncode");
  expect(scrub("the function parse(input) is slow")).toBe("the code is slow");
});

test("ordinary sentences are left exactly as they are", () => {
  const same = [
    "Which word goes in reply-test.md: ahoy or hello? Worker waits before committing.",
    "Merge the reply-test PR #7 ? (yes/no)",
    "Add CHECK2-A.md",
    "Approve landing; and/or leave it, TCP/IP, 12/02/2026, 1/2, v1.2.3, 1234567, deadbeef, 2026-12-02.",
    "Should I import the data first? The branch is ready; branch protection is on.",
    "Deploy to production on Friday?",
    "",
  ];
  for (const s of same) expect(scrub(s), s).toBe(s);
});

test("scrubbing twice changes nothing more", () => {
  const nasty = "commit fee0818 on remote branch fm/x at /home/claude/a/b.ts via https://github.com/o/r/pull/3 key ghp_abc\n```\ncode\n```";
  const once = scrub(nasty);
  expect(scrub(once)).toBe(once);
});

test("nothing the plan's check 4 searches for survives", () => {
  const nasty = [
    "/home/claude/x diff --git a/f b/f fm/branch sk-ant-abc ghp_abc github_pat_abc",
    "function f() {}\nimport x from 'y'\nfm/a fm/b",
  ].join("\n");
  const out = scrub(nasty);
  for (const pattern of ["/home/", "diff --git", "function ", "import ", "fm/", "sk-ant-", "ghp_", "github_pat_"]) expect(out, pattern).not.toContain(pattern);
});

test("every occurrence is taken, not the first only", () => {
  expect(scrub("PR https://github.com/a/b/pull/1 and https://github.com/a/b/pull/2")).toBe("PR #1 and #2");
  expect(scrub("a\n```x```\nb\n```y```\nc")).toBe("a\ncode\nb\ncode\nc");
  expect(scrub("call function a(x) then function b(y)")).toBe("call code then code");
  expect(scrub("fm/a fm/b origin/c")).toBe("a branch a branch a branch");
});

test("each kind of code line, alone on its line", () => {
  expect(scrub("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new")).toBe("code\ncode\ncode\n-old\n+new");
  expect(scrub("import 'side-effect';\nimport a from \"b\";")).toBe("code\ncode");
  expect(scrub("async function go(a) {\nfunction* gen() {")).toBe("code\ncode");
  expect(scrub("export const a = 1;\nlet b = 2\nvar c = 3")).toBe("code\ncode\ncode");
  expect(scrub("def run(x):\nclass Foo {\nexport class Bar {")).toBe("code\ncode\ncode");
});

test("more key shapes, and the words that only look like one", () => {
  expect(scrub("key sk-abcdefghijklmnopqrstuvwxy ok")).toBe("key a key ok");
  expect(scrub("sk-learn is a library")).toBe("sk-learn is a library");
  expect(scrub("xoxp-1-2 and xoxa-2-3 and xoxs-9")).toBe("a key and a key and a key");
  expect(scrub("aws AKIAIOSFODNN7EXAMPLE here")).toBe("aws a key here");
});

test("a hex run inside a longer word is not a commit", () => {
  expect(scrub("build-3f9a2c1 and 3f9a2c1x and 3f9a2c1-fix")).toBe("build-3f9a2c1 and 3f9a2c1x and 3f9a2c1-fix");
  expect(scrub("x 3f9a2c1d y")).toBe("x a commit y");
});

test("a remote's prefix and a full stop after a name", () => {
  expect(scrub("on upstream/main")).toBe("on a branch");
  expect(scrub("see origin/feature-x. Then on branch release/2.1. And ~/a/b.")).toBe("see a branch. Then on a branch. And a path.");
  expect(scrub("in /srv/fm/x")).toBe("in a path");
  expect(scrub("x~/y")).toBe("x~/y");
});

test("a file name's extension may be one to eight characters", () => {
  expect(scrub("src/main.c and web/index.html and doc/plan.markdown")).toBe("a path and a path and a path");
});
