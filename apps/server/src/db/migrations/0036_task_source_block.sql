-- Stable per-block source anchor for tasks created from a note todo.
-- Old links keep a NULL anchor; we never guess anchors for existing rows.
ALTER TABLE task_page_links ADD COLUMN IF NOT EXISTS source_block_id UUID;

-- One anchor identifies at most one source link inside a page (and workspace).
CREATE UNIQUE INDEX IF NOT EXISTS uidx_tpl_source_block
  ON task_page_links (workspace_id, page_id, source_block_id)
  WHERE relation_type = 'source' AND source_block_id IS NOT NULL;

-- Anchors are meaningful only for source relations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_tpl_source_block_relation') THEN
    ALTER TABLE task_page_links
      ADD CONSTRAINT ck_tpl_source_block_relation
      CHECK (source_block_id IS NULL OR relation_type = 'source');
  END IF;
END $$;
