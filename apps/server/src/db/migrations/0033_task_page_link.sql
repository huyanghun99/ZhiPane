-- Link an actionable task to a knowledge page so the two modules form one
-- workbench. Deleting the referenced page keeps the task but clears the link.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS page_id uuid REFERENCES pages(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_page_id ON tasks(page_id);
