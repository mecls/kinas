// The CLI's door to the store (PRD R7, R10): read-only, never a writer. The app keeps the WAL files on
// disk (R7), so this open works with the app quit.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./schema-version.ts";
import type { CrewDecisionRow, CrewMirrorRow, CrewStore, CrewTaskRow, HostRow, ModelRequests, QuotaRow, ReaderRow, StorageAdapter, UsageRow } from "./types.ts";

export const DB_FILE = "kinas.sqlite";

/**
 * `KINAS_DATA_DIR`, else `~/Library/Application Support/ai.sintralabs.kinas`. Empty or blank (Unicode White_Space, as
 * Rust's `trim` has it) is unset, as the app reads it (paths.rs `data_dir_override`); any other value is the folder,
 * exactly as given — else the CLI read a store in a folder named "   " wherever it ran, and the app the default one.
 */
/**
 * The app's data folder. On the Linux machine no app runs and no store is kept (the factory in the cloud, slice 5.3):
 * the folder is the companion's own state folder (`cli/src/companion/paths.ts`), where the CLI's context cache sits
 * beside the companion's reading.
 */
export function dataDir(env: Record<string, string | undefined> = process.env, platform: string = process.platform): string {
  const set = env.KINAS_DATA_DIR;
  if (set !== undefined && !/^\p{White_Space}*$/u.test(set)) return set;
  return platform === "linux" ? join(homedir(), ".local/state/kinas") : join(homedir(), "Library/Application Support/ai.sintralabs.kinas");
}

export type OpenResult =
  | { ok: true; store: SqliteReadOnlyStore }
  | { ok: false; reason: "missing"; path: string }
  | { ok: false; reason: "newer"; version: number }
  | { ok: false; reason: "unreadable"; message: string };

/**
 * How long a read waits for the app's lock before it fails. The app holds the store exclusively for moments — WAL
 * recovery after a crash, a checkpoint that restarts the log — and a reading refused for that is lost for nothing.
 * The same wait the app and the CLI cache give themselves.
 */
const BUSY_TIMEOUT_MS = 2000;

/** The store, read-only (`?mode=ro`, never a writer), waiting out a brief lock. */
function openRo(path: string): Database {
  const db = new Database(`file:${path}?mode=ro`, { readonly: true });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}

export function openReadOnly(dir: string): OpenResult {
  const path = join(dir, DB_FILE);
  if (!existsSync(path)) return { ok: false, reason: "missing", path };
  let db: Database;
  try {
    db = openRo(path);
  } catch (e) {
    return { ok: false, reason: "unreadable", message: (e as Error).message };
  }
  const store = new SqliteReadOnlyStore(db);
  try {
    const version = store.schemaVersion();
    if (version > SCHEMA_VERSION) {
      store.close();
      return { ok: false, reason: "newer", version };
    }
    store.orgId();
  } catch (e) {
    store.close();
    return { ok: false, reason: "unreadable", message: (e as Error).message };
  }
  return { ok: true, store };
}

/**
 * One row of `settings`, read without opening the whole store: the CLI needs the projects folder the app's Settings
 * page saved, and must work whether or not the app has ever run. Anything unreadable is `null`, never a failure.
 */
export function readSetting(dir: string, key: string): unknown {
  const path = join(dir, DB_FILE);
  if (!existsSync(path)) return null;
  let db: Database | undefined;
  try {
    db = openRo(path);
    const row = db.query("SELECT value FROM settings WHERE key = ?1 LIMIT 1").get(key) as { value: string } | null;
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** The stored `quotas.models` JSON; anything unreadable is no models, never a failed status. */
export function parseModels(stored: string | null): ModelRequests[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (m): m is ModelRequests => typeof m === "object" && m !== null && typeof m.name === "string" && typeof m.request_count === "number",
    );
  } catch {
    return [];
  }
}

export class SqliteReadOnlyStore implements StorageAdapter, CrewStore {
  private org: string | undefined;

  constructor(private readonly db: Database) {}

  close(): void {
    this.db.close();
  }

  orgId(): string {
    if (this.org === undefined) {
      const row = this.db.query("SELECT id FROM orgs LIMIT 1").get() as { id: string } | null;
      if (!row) throw new Error("the store has no org yet");
      this.org = row.id;
    }
    return this.org;
  }

  schemaVersion(): number {
    const row = this.db.query("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").get() as { v: number };
    return row.v;
  }

  /** Migration 2 added `quotas.models` and `hosts.disk_available_gb`; a store the app has not migrated yet lacks them. */
  private get hasUsageDetails(): boolean {
    return this.schemaVersion() >= 2;
  }

  getQuotas(): QuotaRow[] {
    const rows = this.db
      .query(
        `SELECT subscription, "window" AS window, used_pct, resets_at, plan, source, updated_at,
                ${this.hasUsageDetails ? "models" : "NULL AS models"}
         FROM quotas
         WHERE org_id = ?1 ORDER BY subscription, CASE "window" WHEN 'session' THEN 0 WHEN 'week' THEN 1 ELSE 2 END`,
      )
      .all(this.orgId()) as (Omit<QuotaRow, "models"> & { models: string | null })[];
    return rows.map((r) => ({ ...r, models: parseModels(r.models) }));
  }

  getReaderStatus(): ReaderRow[] {
    return this.db
      .query(
        `SELECT reader, state, last_attempt_at, last_success_at, last_error, stale_after_ms, dead_after_ms
         FROM reader_status WHERE org_id = ?1 ORDER BY reader`,
      )
      .all(this.orgId()) as ReaderRow[];
  }

  /** A setting's text as the app saved it (`place.rs`), or null. */
  private settingText(key: string): string | null {
    try {
      const row = this.db.query("SELECT value FROM settings WHERE org_id = ?1 AND key = ?2").get(this.orgId(), key) as { value: string } | null;
      const value: unknown = row ? JSON.parse(row.value) : null;
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  private hostColumns(): string {
    return `machine, cpu_pct, mem_used_gb, mem_total_gb, disk_used_gb, disk_total_gb,
            ${this.hasUsageDetails ? "disk_available_gb" : "NULL AS disk_available_gb"}, updated_at`;
  }

  /** This Mac: the newest row that isn't the Linux machine's, whose label is kept when the place goes back to the Mac. */
  getHost(): HostRow | null {
    return (this.db
      .query(`SELECT ${this.hostColumns()} FROM hosts WHERE org_id = ?1 AND machine IS NOT ?2 ORDER BY updated_at DESC LIMIT 1`)
      .get(this.orgId(), this.settingText("vps_label")) ?? null) as HostRow | null;
  }

  /** The Linux machine's row, under the place's label, while the agents run there (slice 5.2). */
  getLinuxHost(): HostRow | null {
    const label = this.settingText("place") === "vps" ? this.settingText("vps_label") : null;
    if (label === null) return null;
    return (this.db.query(`SELECT ${this.hostColumns()} FROM hosts WHERE org_id = ?1 AND machine = ?2`).get(this.orgId(), label) ?? null) as HostRow | null;
  }

  getUsageDaily(date: string): UsageRow[] {
    return this.db
      .query(
        `SELECT date, harness, provider, model, sum(tokens_in) AS tokens_in, sum(tokens_cache_read) AS tokens_cache_read,
                sum(tokens_out) AS tokens_out, sum(messages) AS messages
         FROM usage_daily WHERE org_id = ?1 AND date = ?2
         GROUP BY date, harness, provider, model ORDER BY harness, provider, model`,
      )
      .all(this.orgId(), date) as UsageRow[];
  }

  /** Migration 7 added the fleet ledger's stamps (Firstmate, current); a store the app has not migrated yet lacks them. */
  private get hasCrewCurrent(): boolean {
    return this.schemaVersion() >= 7;
  }

  /**
   * Migration 5 added the crew's mirror; a store the app has not migrated yet has no crew. While the engine is Hermes the
   * Firstmate era is hidden here as in the app (PRD rule 11): its rows stay in the store, the CLI just does not read them.
   * No table, no row or an unreadable row reads as Firstmate, as the app's `engine_of` does.
   */
  private get hasCrew(): boolean {
    return this.schemaVersion() >= 5 && !this.engineIsHermes();
  }

  private engineIsHermes(): boolean {
    if (this.schemaVersion() < 12) return false;
    try {
      const row = this.db.query("SELECT engine FROM engine_state WHERE org_id = ?1").get(this.orgId()) as { engine: string } | null;
      return row?.engine === "hermes";
    } catch {
      return false;
    }
  }

  getCrewTasks(now: number): CrewTaskRow[] {
    if (!this.hasCrew) return [];
    return this.db
      .query(
        `SELECT state, state_source, backlog_state, pending_decision, captain_actionable, blocked_event, pr_url, pr_number, pr_state,
                pr_draft, pr_mergeable, pr_checks_total, pr_checks_failed, first_working_at, done_at, gone_at,
                ${this.hasCrewCurrent ? "merged_at, dispatched_at" : "NULL AS merged_at, NULL AS dispatched_at"}
         FROM crew_tasks
         WHERE org_id = ?1 AND (gone_at IS NULL OR gone_at > ?2) AND (done_at IS NULL OR done_at > ?3)
         ORDER BY first_seen_at DESC, id`,
      )
      .all(this.orgId(), now - 86_400_000, now - 7 * 86_400_000) as CrewTaskRow[];
  }

  getCrewWaiting(): number {
    if (!this.hasCrew) return 0;
    const row = this.db.query("SELECT count(*) AS n FROM crew_decisions WHERE org_id = ?1 AND closed_at IS NULL").get(this.orgId()) as { n: number };
    return row.n;
  }

  getCrewMirror(now: number): CrewMirrorRow[] {
    if (!this.hasCrew) return [];
    return this.db
      .query(
        `SELECT id, title, project, project_name, kind, backlog_state, state, worktree_path, report_path, report_present,
                captain_actionable, snapshot_generated, done_at, gone_at
         FROM crew_tasks
         WHERE org_id = ?1 AND (gone_at IS NULL OR gone_at > ?2) AND (done_at IS NULL OR done_at > ?3)
         ORDER BY first_seen_at, id`,
      )
      .all(this.orgId(), now - 86_400_000, now - 7 * 86_400_000) as CrewMirrorRow[];
  }

  getCrewDecisions(): CrewDecisionRow[] {
    if (!this.hasCrew) return [];
    return this.db
      .query(
        `SELECT d.task_id, d.verb, d.summary, t.title AS task_title
         FROM crew_decisions d LEFT JOIN crew_tasks t ON t.org_id = d.org_id AND t.id = d.task_id
         WHERE d.org_id = ?1 AND d.closed_at IS NULL ORDER BY d.opened_at, d.task_id, d.key`,
      )
      .all(this.orgId()) as CrewDecisionRow[];
  }

  getCrewHealth(): unknown {
    return this.crewSetting("crew_health");
  }

  getCrewCapacity(): unknown {
    return this.crewSetting("crew_capacity");
  }

  /** One of the crew's settings rows, parsed; null when absent or unreadable. */
  private crewSetting(key: "crew_health" | "crew_capacity"): unknown {
    const row = this.db.query("SELECT value FROM settings WHERE org_id = ?1 AND key = ?2").get(this.orgId(), key) as { value: string } | null;
    if (!row) return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }
}

const lisbonDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" });

export function lisbonToday(now: number): string {
  return lisbonDay.format(new Date(now));
}
