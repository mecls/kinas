-- The cut-over's record (build spec section 26 D1; PRD rules 2, 11 and 14). One new table and nothing else: no existing table is
-- altered, rebuilt, renamed or written, the captain's standing rule. A step is appended when the captain does it and never
-- edited or deleted: `backup` (ref: the verified copy of the store), `first-real-task` (ref: the task's id; detail: what was
-- found), `reboot-check` (detail: what was seen), `switched` and `switched-back` (detail: the count of every table before and
-- after the flip, as JSON). `at` is the Mac's clock.
CREATE TABLE engine_cutover_steps (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('backup','first-real-task','reboot-check','switched','switched-back')),
  ref TEXT,
  detail TEXT
);
