-- Persistent recurrence idempotency. A completed occurrence derives at most
-- one next occurrence even after repeated complete/reopen cycles.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS series_id uuid;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS occurrence_index integer;

-- Existing recurring tasks become the root of their own series. Legacy rows
-- without a recurrence are left with NULL (no series).
UPDATE tasks
SET series_id = id, occurrence_index = 0
WHERE recurrence_unit IS NOT NULL AND series_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_tasks_series_occurrence
  ON tasks (series_id, occurrence_index) WHERE series_id IS NOT NULL;

-- Rollback: DROP INDEX IF EXISTS uidx_tasks_series_occurrence;
--   ALTER TABLE tasks DROP COLUMN occurrence_index;
--   ALTER TABLE tasks DROP COLUMN series_id;
-- Derived instances remain ordinary tasks after rollback.
