-- The Hermes engine's own tables (ADR 0035; build spec §11.3). New tables only, the captain's standing rule: no existing
-- table is altered, rebuilt, renamed or written, so every Firstmate-era table keeps its schema and its rows exactly and the
-- old parsers and queries are not touched. A task and a run are separate, as Kanban has them: the task is the definition,
-- a run is one attempt, and model, tokens, tests and corrections belong to the run. A task has many runs.
--
-- A column that holds a number or a word the lab could not give is NULL: the page draws the word unknown, and nothing
-- here invents a value. Words are the closed lists of packages/engine-contract/src/words.ts; each list is a CHECK, so a
-- value outside it cannot be stored.

-- One row per org: which engine the pages read, and what the last reading said about it. The row is set by hand in
-- Slice 1 and by the cut-over command later; a reading only refreshes the engine's own facts, never `engine`.
CREATE TABLE engine_state (
  org_id TEXT NOT NULL PRIMARY KEY REFERENCES orgs(id),
  engine TEXT NOT NULL DEFAULT 'firstmate' CHECK (engine IN ('firstmate','hermes')),
  cut_over_at INTEGER,
  backup_ref TEXT,
  login_days_left INTEGER,
  observed_at INTEGER,
  status TEXT CHECK (status IN ('up','degraded','down')),
  version TEXT,
  pinned INTEGER,
  -- The events stream as far as the Mac has taken it (the reading's epoch and offset), handed back to the companion.
  events_epoch TEXT,
  events_offset INTEGER,
  -- The engine's header as the last reading gave it, as JSON (checks, models, health, the allow-list): what the Crew page's
  -- Hermes card draws. A reading replaces it whole; null inside it is unknown.
  info TEXT
);

-- The definition of a task: what was asked and where, nothing about how it went.
CREATE TABLE engine_tasks (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('cto','pi-local','pi-cloud')),
  requested_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  gone_at INTEGER,
  PRIMARY KEY (org_id, id)
);

-- One attempt at a task. In Slice 1 a reading's workers and its task fields fill the task's latest run; the shape is
-- ready for more. Columns the reading does not carry (trigger, outcome, harness_version, thinking, tested_sha, diff_*)
-- stay NULL until the runner's report reaches the Mac.
CREATE TABLE engine_runs (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  task_id TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  trigger TEXT CHECK (trigger IN ('initial','correction','escalation','restart')),
  model TEXT,
  model_kind TEXT CHECK (model_kind IN ('local','cloud')),
  harness TEXT,
  harness_version TEXT,
  sandbox TEXT,
  thinking TEXT CHECK (thinking IN ('off','on','unknown')),
  tests_state TEXT CHECK (tests_state IN ('passed','failed','not-run','unknown')),
  tests_passed INTEGER,
  tests_failed INTEGER,
  security_state TEXT CHECK (security_state IN ('passed','failed','flagged','not-run','unknown')),
  security_findings INTEGER,
  tested_sha TEXT,
  diff_files INTEGER,
  diff_added INTEGER,
  diff_removed INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  tokens_source TEXT CHECK (tokens_source IN ('reported','estimated','unknown')),
  worktree_name TEXT,
  run_status TEXT CHECK (run_status IN ('claimed','working','waiting-model','blocked','finished')),
  activity TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  outcome TEXT,
  escalation_reason TEXT CHECK (escalation_reason IN ('corrections-limit','local-failed','too-large','model-unavailable','captain')),
  PRIMARY KEY (org_id, task_id, run_id)
);
CREATE INDEX engine_runs_task ON engine_runs (org_id, task_id, run_id);

-- The live reading of each task as the lab derived it: the word is the lab's, and the Mac never derives one.
CREATE TABLE engine_task_state (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  task_id TEXT NOT NULL,
  word TEXT NOT NULL CHECK (word IN ('queued','planning','working','waiting-model','testing','reviewing','needs-you','worker-says-done','ready','merged','closed','failed','interrupted','stuck','unknown')),
  lane TEXT NOT NULL CHECK (lane IN ('cto','pi-local','pi-cloud')),
  model_kind TEXT NOT NULL CHECK (model_kind IN ('local','cloud')),
  queue_position INTEGER,
  wait_estimate_s INTEGER,
  pr_url TEXT,
  pr_number INTEGER,
  pr_checks_total INTEGER,
  pr_checks_failed INTEGER,
  tests_state TEXT NOT NULL CHECK (tests_state IN ('passed','failed','not-run','unknown')),
  tests_passed INTEGER,
  tests_failed INTEGER,
  security_state TEXT NOT NULL CHECK (security_state IN ('passed','failed','flagged','not-run','unknown')),
  security_findings INTEGER,
  advisory TEXT NOT NULL CHECK (advisory IN ('none','pending','consistent','concerns')),
  corrections INTEGER NOT NULL,
  -- An escalation exists when escalation_at is set; its reason is NULL when the lab did not say one.
  escalation_reason TEXT CHECK (escalation_reason IN ('corrections-limit','local-failed','too-large','model-unavailable','captain')),
  escalation_at INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  tokens_source TEXT NOT NULL CHECK (tokens_source IN ('reported','estimated','unknown')),
  last_activity_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, task_id)
);

-- The Factory's words, each kept once. An item has no id of its own and the lab's positions can shift (an older event
-- added later, the cap dropping the oldest), so an item is identified by what it says: its task, its word and its time.
-- The reading's offset is only the cursor handed back to the companion, never an identity.
CREATE TABLE engine_events (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL,
  project TEXT NOT NULL,
  word TEXT NOT NULL CHECK (word IN ('submitted','claimed','held','answered','tests-passed','tests-failed','tests-not-run','corrected','escalated','ready','merged','closed','failed','interrupted')),
  at INTEGER NOT NULL,
  value INTEGER
);
CREATE UNIQUE INDEX engine_events_once ON engine_events (org_id, task_id, word, at);
CREATE INDEX engine_events_task ON engine_events (org_id, task_id, at);
CREATE INDEX engine_events_at ON engine_events (org_id, at);

-- What waits for the captain. The contract's own kind is stored (the page's words are mapped when it is read): a
-- question, a pull request ready to merge, a failure that needs the captain.
CREATE TABLE engine_decisions (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  task_id TEXT NOT NULL,
  key TEXT NOT NULL,
  verb TEXT NOT NULL CHECK (verb IN ('question','ready-to-merge','failed-needs-you')),
  summary TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  copied_at INTEGER,
  PRIMARY KEY (org_id, task_id, key)
);

-- An answer delivered through the door: the columns and the outcome words of the Firstmate era's answers, as a new table.
CREATE TABLE engine_answers (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  request_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approve','deny','answer')),
  origin TEXT NOT NULL CHECK (origin IN ('mac','phone')),
  outcome TEXT NOT NULL CHECK (outcome IN ('delivered','already','not_open','unreachable','expired')),
  delivered_at INTEGER,
  read_at INTEGER,
  reply TEXT,
  PRIMARY KEY (org_id, request_id)
);
CREATE INDEX engine_answers_item ON engine_answers (org_id, item_key);
