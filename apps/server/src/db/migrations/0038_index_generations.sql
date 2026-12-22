-- Restricted index publication generations.
-- Old chunks are retained as historical evidence; only the page's current
-- generation is visible to search / page maps / candidate extraction.
ALTER TABLE pages
  ADD COLUMN IF NOT EXISTS current_chunk_generation text NOT NULL DEFAULT 'legacy';

-- Backfill: pre-migration chunks have no provenance proof, so they are
-- explicitly marked legacy/unknown rather than assigned a fabricated version.
UPDATE document_chunks
SET metadata = COALESCE(metadata, '{}'::jsonb)
  || jsonb_build_object('generation', 'legacy', 'sourceContentVersion', NULL, 'provenance', 'unknown')
WHERE page_id IS NOT NULL
  AND COALESCE(metadata->>'generation', '') = '';

CREATE INDEX IF NOT EXISTS idx_chunks_page_generation
  ON document_chunks (page_id, (metadata->>'generation'));

-- Rollback (manual, destructive to the new pointer only):
--   ALTER TABLE pages DROP COLUMN current_chunk_generation;
--   DROP INDEX IF EXISTS idx_chunks_page_generation;
-- Historical chunks remain; clearing the pointer makes all pages read the
-- legacy generation again. Do not roll back by deleting current chunks.
