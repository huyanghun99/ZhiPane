-- Distinguish "gave up on this task" from "completed it" so weekly reviews
-- and completion rates stay honest.
ALTER TYPE task_status ADD VALUE IF NOT EXISTS 'cancelled';
