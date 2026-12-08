// Hermes's advisory review (build spec §22 D7; PRD rule 5 as revised, ADR 0040): when a pull request is ready, the companion asks the planner (`cto`) for a short
// review of the REPORT, not of any code. The answer is a word, CONSISTENT or CONCERNS, and a note. It is shown to the captain, labelled advisory, and it is never an
// input to anything: `merge.ts` does not read it (its test reads the source). Off unless the companion's settings turn it on, since each review is a turn on Hermes's
// own model.
//
// Nothing here writes a diff, a path or a branch: the body is made of the reading's words and numbers, scrubbed again, and the card's project is its tenant.

import type { CrewReading, TaskOut } from "@kinas/engine-contract";
import type { Kanban, KanbanCard } from "./kanban.ts";

/** The level of the review's input. A diff would be a new level and a new decision, not a change to this one. */
export const ADVISORY_LEVEL = "report" as const;

const TITLE = /^ADVISORY (t_[0-9a-f]{8}) ([0-9a-f]{7})$/;
const READY_KEY = /^ready-([0-9a-f]{40})$/;
const NOTE_MAX = 600;

export const advisoryTitle = (task: string, sha: string): string => `ADVISORY ${task} ${sha.slice(0, 7)}`;
export const advisoryKey = (task: string, sha: string): string => `kinas-adv-${task}-${sha}`;

/** An advisory card is the planner's card with the advisory title: it is not a task, and the reading leaves it off the board. */
export const isAdvisoryCard = (c: Pick<KanbanCard, "assignee" | "title">): boolean => c.assignee === "cto" && TITLE.test(c.title);
/** The task an advisory card reviews, and the first seven characters of the commit it reviews. */
export const advisoryOf = (c: Pick<KanbanCard, "assignee" | "title">): { task: string; sha7: string } | null => {
  const m = c.assignee === "cto" ? TITLE.exec(c.title) : null;
  return m === null ? null : { task: m[1]!, sha7: m[2]! };
};

const known = (n: number | "unknown"): string => (n === "unknown" ? "unknown" : String(n));

/** The review's whole input: the report's words and numbers. Fixed English; the only free text is the title, and it is scrubbed. */
export function advisoryBody(t: TaskOut, scrub: (s: string) => string): string {
  const title = scrub(t.title).replace(/\s+/g, " ").trim().slice(0, 200);
  return [
    "ADVISORY REVIEW of a report only: there is no code to read and none to change.",
    "Do not create cards, change any card or write any file. Say whether the report is consistent with the title and complete.",
    "Finish this card with `kanban complete`, with a summary whose first line is exactly CONSISTENT or CONCERNS and, after it, at most three short sentences.",
    "",
    `IMPL=${t.id}`,
    `Title: ${title}`,
    `Tests: ${t.tests.state}, passed ${known(t.tests.passed)}, failed ${known(t.tests.failed)}`,
    `Security: ${t.security.state}, ${known(t.security.findings)} findings`,
    `Corrections: ${t.corrections}`,
    `Ran on: ${t.kind}`,
    ...(t.pr === null ? [] : [`Pull request: ${t.pr.number}`]),
  ].join("\n");
}

/** The answer: the first line exactly one of the two words, the rest a note of at most 600 scrubbed characters. Anything else is no answer, never a guess. */
export function parseAdvisory(summary: string | null | undefined, scrub: (s: string) => string): { state: "consistent" | "concerns"; note: string | null } | null {
  if (typeof summary !== "string") return null;
  const [first = "", ...rest] = summary.split("\n");
  const word = first.trim();
  if (word !== "CONSISTENT" && word !== "CONCERNS") return null;
  const note = scrub(rest.join(" ")).replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
  return { state: word === "CONSISTENT" ? "consistent" : "concerns", note: note === "" ? null : note };
}

export interface AdvisoryDeps {
  kanban: Kanban;
  scrub: (s: string) => string;
  log: (line: string) => void;
}
export interface AdvisoryState {
  /** The commits already asked about while this companion has run: Hermes dedupes the same key after a restart. */
  tried: Set<string>;
}
export const freshAdvisory = (): AdvisoryState => ({ tried: new Set() });

/** One advisory card per ready commit, asked for once. A ready item without a commit in its key, a question or a held card gets none. */
export async function tendAdvisories(d: AdvisoryDeps, st: AdvisoryState, reading: CrewReading): Promise<void> {
  for (const dec of reading.decisions) {
    if (dec.kind !== "ready-to-merge") continue;
    const sha = READY_KEY.exec(dec.key)?.[1];
    if (sha === undefined) continue;
    const t = reading.tasks.find((x) => x.id === dec.task);
    if (t === undefined || t.advisory !== "none" || t.project === "unknown") continue;
    const key = advisoryKey(t.id, sha);
    if (st.tried.has(key)) continue;
    st.tried.add(key);
    const made = await d.kanban.run({ call: "create", title: advisoryTitle(t.id, sha), body: advisoryBody(t, d.scrub), project: t.project, key });
    if (!made.ok) d.log("engine: an advisory review could not be asked for");
  }
}
