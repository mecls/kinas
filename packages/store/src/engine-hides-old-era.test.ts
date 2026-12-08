import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteReadOnlyStore } from "./sqlite-readonly.ts";

// PRD rule 11 and AC-12: while the engine is Hermes the Firstmate era is hidden. The app's pages do it by reading other
// tables; the CLI (`kinas status`, `kinas crew`, the context packet) reads the old tables itself, so it must be told.

const dir = mkdtempSync(join(tmpdir(), "kinas-hides-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = 10 * 86_400_000;

function store(engine: "firstmate" | "hermes" | "no-row" | "no-table", file: string): SqliteReadOnlyStore {
  const db = new Database(join(dir, file), { create: true });
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  db.exec(`INSERT INTO schema_migrations VALUES (${engine === "no-table" ? 11 : 15}, 0)`);
  db.exec("CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)");
  db.exec("INSERT INTO orgs VALUES ('org-1', 'default', 0)");
  db.exec(`CREATE TABLE crew_tasks (org_id TEXT, id TEXT, title TEXT, project TEXT, project_name TEXT, kind TEXT, backlog_state TEXT, state TEXT,
    state_source TEXT, pending_decision TEXT, captain_actionable INTEGER, blocked_event TEXT, pr_url TEXT, pr_number INTEGER, pr_state TEXT,
    pr_draft INTEGER, pr_mergeable TEXT, pr_checks_total INTEGER, pr_checks_failed INTEGER, first_working_at INTEGER, done_at INTEGER,
    gone_at INTEGER, merged_at INTEGER, dispatched_at INTEGER, first_seen_at INTEGER, worktree_path TEXT, report_path TEXT,
    report_present INTEGER, snapshot_generated INTEGER)`);
  db.exec(`INSERT INTO crew_tasks (org_id, id, title, state, first_seen_at) VALUES ('org-1', 't1', 'an old task', 'working', ${NOW - 1000})`);
  db.exec(`CREATE TABLE crew_decisions (org_id TEXT, task_id TEXT, key TEXT, verb TEXT, summary TEXT, opened_at INTEGER, closed_at INTEGER)`);
  db.exec(`INSERT INTO crew_decisions VALUES ('org-1', 't1', 'k', 'answer', 'a question', 1, NULL)`);
  if (engine !== "no-table") {
    db.exec("CREATE TABLE engine_state (org_id TEXT PRIMARY KEY, engine TEXT NOT NULL DEFAULT 'firstmate')");
    if (engine !== "no-row") db.exec(`INSERT INTO engine_state VALUES ('org-1', '${engine}')`);
  }
  db.close();
  return new SqliteReadOnlyStore(new Database(join(dir, file), { readonly: true }));
}

test("with the engine on Firstmate, no row or no table, the old era is read as before", () => {
  for (const [kind, file] of [["firstmate", "a.sqlite"], ["no-row", "b.sqlite"], ["no-table", "c.sqlite"]] as const) {
    const s = store(kind, file);
    expect(s.getCrewTasks(NOW).length, `tasks, ${kind}`).toBe(1);
    expect(s.getCrewMirror(NOW).length, `mirror, ${kind}`).toBe(1);
    expect(s.getCrewDecisions().length, `decisions, ${kind}`).toBe(1);
    expect(s.getCrewWaiting(), `waiting, ${kind}`).toBe(1);
  }
});

test("with the engine on Hermes, the CLI reads none of the old era (nothing is deleted)", () => {
  const s = store("hermes", "d.sqlite");
  expect(s.getCrewTasks(NOW)).toEqual([]);
  expect(s.getCrewMirror(NOW)).toEqual([]);
  expect(s.getCrewDecisions()).toEqual([]);
  expect(s.getCrewWaiting()).toBe(0);
  const raw = new Database(join(dir, "d.sqlite"), { readonly: true });
  expect((raw.query("SELECT count(*) AS n FROM crew_tasks").get() as { n: number }).n).toBe(1);
});
