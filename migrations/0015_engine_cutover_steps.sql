-- The cut-over's record (build spec section 26 D1; PRD rules 2, 11 and 14). One new table and nothing else: no existing table is
-- altered, rebuilt, renamed or written, the captain's standing rule. A step is appended when the captain does it and never
-- edited or deleted: `backup` (ref: the verified copy of the store), `trial-started` (the engine row flipped to Hermes; detail: the
-- count of every table before and after, as JSON), `first-real-task` (ref: the task's id; detail: what was found), `reboot-check`
-- (detail: what was seen), `cut-over` (rule 14 met; detail: the same counts), `switched-back` (detail: the same counts). `at` is the
-- Mac's clock.
CREATE TABLE engine_cutover_steps (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('backup','trial-started','first-real-task','reboot-check','cut-over','switched-back')),
  ref TEXT,
  detail TEXT
);
