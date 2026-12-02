-- LLM Wiki domain layer: a stable, human-readable grouping ABOVE Topics.
-- Today the 49 active topics are flat; WorkBuddy's own `ai_summary` already
-- carries an authoritative group hint ("属于「主体与战略」组"). A domain page
-- aggregates its member topics into one high-level summary so the Wiki reads
-- as 领域 -> 主题 instead of a flat list.
CREATE TABLE IF NOT EXISTS wiki_domains (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  space_id        uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name            text NOT NULL,
  slug            text NOT NULL,
  summary         text NOT NULL DEFAULT '',
  key_points      jsonb NOT NULL DEFAULT '[]'::jsonb,
  topic_ids       uuid[] NOT NULL DEFAULT '{}',
  source          text NOT NULL DEFAULT 'auto',
  status          text NOT NULL DEFAULT 'active',
  confidence      integer NOT NULL DEFAULT 80,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (space_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_wiki_domains_scope ON wiki_domains (workspace_id, space_id, status);

-- Topic page types: not every Wiki page is a "topic". Karpathy-style wikis
-- distinguish concepts, entities, decisions and contradictions so retrieval
-- and linting can treat them differently.
ALTER TABLE wiki_topics
  ADD COLUMN IF NOT EXISTS page_type text NOT NULL DEFAULT 'topic';
CREATE INDEX IF NOT EXISTS idx_topics_page_type ON wiki_topics (space_id, page_type);
