import { sql } from 'drizzle-orm';
import { db } from '../db/client';

/**
 * Single writer for Topic evidence. The real unique indexes are partial:
 *   uidx_topic_sources_page  (topic_id, page_id) WHERE chunk_id IS NULL
 *   uidx_topic_sources_chunk (topic_id, page_id, chunk_id) WHERE chunk_id IS NOT NULL
 * Passing an unrelated conflict target (e.g. omitting page_id) makes Postgres
 * raise "no unique constraint matching the ON CONFLICT specification".
 */
export async function addTopicSourceEvidence(input: {
  topicId: string;
  pageId: string;
  chunkId?: string | null;
  sourceContentVersion?: number | null;
  excerpt?: string;
  addedBy?: string;
  contributionType?: string;
}): Promise<void> {
  const version = input.sourceContentVersion ?? null;
  const excerpt = input.excerpt ?? '';
  if (input.chunkId) {
    await db.execute(sql`
      INSERT INTO topic_sources
        (topic_id, page_id, chunk_id, source_content_version, evidence_excerpt, added_by, contribution_type)
      VALUES (${input.topicId}::uuid, ${input.pageId}::uuid, ${input.chunkId}::uuid,
              ${version}, ${excerpt}, ${input.addedBy ?? 'ai'}, ${input.contributionType ?? null})
      ON CONFLICT (topic_id, page_id, chunk_id) WHERE chunk_id IS NOT NULL DO UPDATE SET
        source_content_version = COALESCE(EXCLUDED.source_content_version, topic_sources.source_content_version),
        evidence_excerpt = CASE WHEN EXCLUDED.evidence_excerpt = '' THEN topic_sources.evidence_excerpt ELSE EXCLUDED.evidence_excerpt END
    `);
    return;
  }
  await db.execute(sql`
    INSERT INTO topic_sources
      (topic_id, page_id, chunk_id, source_content_version, evidence_excerpt, added_by, contribution_type)
    VALUES (${input.topicId}::uuid, ${input.pageId}::uuid, NULL,
            ${version}, ${excerpt}, ${input.addedBy ?? 'ai'}, ${input.contributionType ?? null})
    ON CONFLICT (topic_id, page_id) WHERE chunk_id IS NULL DO UPDATE SET
      source_content_version = COALESCE(EXCLUDED.source_content_version, topic_sources.source_content_version),
      evidence_excerpt = CASE WHEN EXCLUDED.evidence_excerpt = '' THEN topic_sources.evidence_excerpt ELSE EXCLUDED.evidence_excerpt END
  `);
}
