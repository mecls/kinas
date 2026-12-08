-- The advisory review's note (build spec section 22 D9; the reading's `advisory_note`): the words Hermes's review gave a task,
-- scrubbed and at most 600 characters, NULL when there are none. One nullable column on the engine's own task state and
-- nothing else: no table is created, rebuilt, renamed, dropped or written, and no existing row changes (each gains NULL until
-- the next reading says otherwise). It is shown, never read for a decision.
ALTER TABLE engine_task_state ADD COLUMN advisory_note TEXT;
