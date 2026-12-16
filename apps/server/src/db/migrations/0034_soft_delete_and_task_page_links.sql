-- Unified soft-delete baseline + task ↔ page many-to-many links.
-- All statements are idempotent so the migration can run on empty and legacy DBs.

ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_not_deleted ON workspaces(id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_spaces_not_deleted ON spaces(workspace_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pages_not_deleted ON pages(space_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_not_deleted ON tasks(workspace_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_projects_not_deleted ON projects(workspace_id) WHERE deleted_at IS NULL;

-- Legacy page deletes used status='deleted'; mirror them into the new column.
UPDATE pages
SET deleted_at = COALESCE(updated_at, NOW())
WHERE status = 'deleted' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS task_page_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL CHECK (relation_type IN ('source', 'reference', 'output')),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (task_id, page_id, relation_type)
);

CREATE INDEX IF NOT EXISTS idx_tpl_task ON task_page_links(task_id);
CREATE INDEX IF NOT EXISTS idx_tpl_page ON task_page_links(page_id);
CREATE INDEX IF NOT EXISTS idx_tpl_ws ON task_page_links(workspace_id);

-- Keep the old tasks.page_id readable through the new link table.
INSERT INTO task_page_links (workspace_id, task_id, page_id, relation_type)
SELECT p.workspace_id, t.id, t.page_id, 'reference'
FROM tasks t
JOIN pages p ON p.id = t.page_id
WHERE t.page_id IS NOT NULL
ON CONFLICT (task_id, page_id, relation_type) DO NOTHING;
