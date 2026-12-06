// What may leave the Linux machine in words (PRD §5 check 4; ADR 0023). A task's title, a held question and the first mate's reply
// are text the first mate wrote, and it may name a branch, a commit, a path, a link or a key. `scrub` takes those out before the
// text is clamped and sent, and leaves the sentence readable: `commit fee0818 is on remote branch fm/readme-files` reaches the
// cloud as `a commit is on a branch`. It is a net with named holes, not a proof: it removes what the plan lists and what the
// real store showed, and the store's own shape (no field but the ones named) does the rest. Idempotent: its own words
// (`a branch`, `a commit`, `a path`, `a link`, `a key`, `code`, `#7`) match none of the rules.

/** A branch name: it ends on a letter, a digit or a separator, never on the sentence's full stop. */
const NAME = "[\\w@+/-](?:[\\w@.+/-]*[\\w@+/-])?";
/** One path segment. */
const SEG = "[\\w.@+-]";

const RULES: [RegExp, string][] = [
  // A pull request keeps its number and loses its owner and repository; any other link is just a link.
  [/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/g, "#$1"],
  [/\bhttps?:\/\/[^\s)>\]"'`]+/g, "a link"],
  // Keys and tokens, by the prefixes the plan names and the common others (any length: the prefix alone is enough to refuse).
  [/\b(?:sk-ant-[\w-]*|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_\w*|github_pat_\w*|xox[abprs]-[\w-]*|AKIA[0-9A-Z]{12,})/g, "a key"],
  // Code: a fenced block (an unfinished one runs to the end), a diff, a line that is an import, a function, a binding or a class.
  [/```[\s\S]*?```/g, "code"],
  [/```[\s\S]*$/g, "code"],
  [/diff --git[\s\S]*$/g, "code"],
  [/^(?:@@ .*|\+\+\+ .*|--- [ab]\/.*)$/gm, "code"],
  [/^[ \t]*(?:import\s+[\w{}*,\s]+\s+from\s+['"][^'"]+['"];?|import\s+['"][^'"]+['"];?|(?:async\s+)?function\s*\*?\s*\w*\s*\(.*|(?:export\s+)?(?:const|let|var)\s+\w+\s*=.*|def\s+\w+\s*\(.*:|(?:export\s+)?class\s+\w+.*\{)[ \t]*$/gm, "code"],
  [/\b(?:async\s+)?function\s+\w*\s*\([^)]*\)/g, "code"],
  // Branches: the word branch and a name that is quoted or has a separator or a digit in it, a name behind a remote's prefix,
  // and Firstmate's own `fm/` prefix wherever it stands.
  [new RegExp(`\\b(?:(?:remote|local)\\s+)?branch(?:es)?\\s+(?:\`[^\`]+\`|'[^']+'|"[^"]+"|(?=[\\w@.+/-]*[/_.\\d-]\\w)${NAME})`, "gi"), "a branch"],
  [new RegExp(`(?<![\\w/])(?:refs/heads/|origin/|upstream/|fm/)(?:[\\w./@+-]*[\\w@+/-])?`, "g"), "a branch"],
  // Commits: seven to sixty-four hex digits with at least one digit and one letter, and the word commit before one.
  [/(?:\bcommit\s+)?(?<![\w-])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}(?![\w-])/g, "a commit"],
  // Paths: home-relative, absolute (two segments or one with its slash), and a relative one that ends in a file name; a path
  // never ends on the sentence's full stop.
  [new RegExp(`(?<![\\w~])~/(?:[\\w.@+/-]*[\\w@+/-])?`, "g"), "a path"],
  [new RegExp(`(?<![\\w/:.~])/(?:${SEG}+/)+(?:${SEG}*[\\w@+-])?`, "g"), "a path"],
  [new RegExp(`(?<![\\w./@-])(?:${SEG}+/)+${SEG}+\\.[A-Za-z0-9]{1,8}\\b`, "g"), "a path"],
];

/** `text` without a branch, a commit, a path, a link, a key or code; the rest of it as it was. */
export function scrub(text: string): string {
  let out = text;
  for (const [pattern, word] of RULES) out = out.replace(pattern, word);
  return out;
}
