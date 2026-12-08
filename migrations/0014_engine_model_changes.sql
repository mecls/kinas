-- The captain's changes of the Hermes engine's default model (build spec section 24 D5; AC-11 asks for the record). One new
-- table and nothing else: no existing table is altered, rebuilt, renamed or written, the captain's standing rule. A row is
-- written by the Mac only when the door says `delivered`; `from_id` is the model that was the default in the last header this
-- Mac held (NULL when it held none), `to_id` the one the captain chose, `at` the Mac's clock. Never edited, never deleted.
CREATE TABLE engine_model_changes (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  from_id TEXT,
  to_id TEXT NOT NULL
);
