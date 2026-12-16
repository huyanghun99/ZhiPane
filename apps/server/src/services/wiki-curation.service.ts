import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sanitizeJsonStrings } from '../utils/text';

// T14: stable import path for MCP `tasks_submit_output` and task output linking.
// The implementation lives in job-runner.ts (it owns enqueueJob).
export { enqueueOutputKnowledgeReview } from './job-runner';

/**
 * Writeback: a useful answer becomes a durable Wiki page (type=answer) or a
 * new key point on an existing Topic. Mirrors the Karpathy-style loop where
 * agent answers compound into the wiki instead of vanishing into a chat log.
 */
export async function writeBackAnswer(params: {
  workspaceId: string; spaceId: string; title: string; content: string;
  topicId?: string | null; sourceRefs?: string[]; actorId?: string | null;
}) {
  const title = sanitizeJsonStrings(params.title.trim().slice(0, 200));
  const content = sanitizeJsonStrings(params.content.trim().slice(0, 12000));
  if (!title || !content) throw new Error('title and content are required');

  if (params.topicId) {
    // T13.1: writeback is hard-scoped to the caller's space/workspace and never
    // touches a soft-deleted topic. A foreign topicId simply does not match.
    const [topic] = await db.execute(sql`
      SELECT id, content_json FROM wiki_topics
      WHERE id=${params.topicId}::uuid
        AND workspace_id=${params.workspaceId}::uuid
        AND space_id=${params.spaceId}::uuid
        AND deleted_at IS NULL
      LIMIT 1
    `).then((r) => [r.rows[0]]) as Array<{ id: string; content_json: Record<string, unknown> }>;
    if (topic) {
      const synth = (topic.content_json ?? {}) as { keyPoints?: unknown[]; [k: string]: unknown };
      const keyPoints = [
        ...(Array.isArray(synth.keyPoints) ? synth.keyPoints : []),
        {
          id: `answer-${Date.now()}`,
          title,
          content: content.slice(0, 400),
          citations: (params.sourceRefs ?? []).slice(0, 8).map((ref) => ({ chunkId: ref, excerpt: ref }))
        }
      ];
      await db.execute(sql`
        UPDATE wiki_topics SET
          content_json = ${JSON.stringify(sanitizeJsonStrings({ ...synth, keyPoints }))}::jsonb,
          ai_summary = ${content.slice(0, 300)},
          page_type = 'answer',
          updated_at = now()
        WHERE id=${params.topicId}::uuid
          AND workspace_id=${params.workspaceId}::uuid
          AND space_id=${params.spaceId}::uuid
          AND deleted_at IS NULL`);
      return { mode: 'appended', topicId: params.topicId };
    }
  }

  const [page] = await db.execute(sql`
    INSERT INTO wiki_topics(
      workspace_id, space_id, title, content_json, text_content, status, source,
      page_type, ai_summary, created_by_id, publication_status, freshness_status,
      lifecycle_status, synthesis_status
    ) VALUES (
      ${params.workspaceId}::uuid, ${params.spaceId}::uuid, ${title},
      ${JSON.stringify({
        schemaVersion: 'wiki-answer-v1', title, content,
        sourceRefs: (params.sourceRefs ?? []).slice(0, 20)
      })}::jsonb,
      ${content}, 'suggested', 'agent_answer', 'answer',
      ${content.slice(0, 300)}, ${params.actorId ? sql`${params.actorId}::uuid` : sql`NULL`},
      'draft', 'fresh', 'active', 'ready'
    ) RETURNING id::text AS id`).then((r) => [r.rows[0]]) as Array<{ id: string }>;
  return { mode: 'created', topicId: page.id };
}

export interface LintIssue { path: string; problem: string; severity: 'high' | 'medium' | 'low'; recommendedFix: string }

/**
 * Lint returns a table of problems — it never rewrites pages. Checks mirror the
 * published LLM-Wiki lint loop: no source ids, stale, unreachable, duplicate
 * topics, low-confidence single-source claims.
 */
export async function lintWiki(spaceId: string): Promise<{ issues: LintIssue[]; checked: number }> {
  const r = await db.execute(sql`
    SELECT id::text, title, page_type, status, lifecycle_status, freshness_status,
           ai_summary, content_json, updated_at::text
    FROM wiki_topics
    WHERE space_id=${spaceId}::uuid
      AND lifecycle_status='active'
      AND deleted_at IS NULL
    LIMIT 200
  `);
  const rows = r.rows as unknown as Array<{
    id: string; title: string; page_type: string; status: string; lifecycle_status: string;
    freshness_status: string; ai_summary: string | null; content_json: Record<string, unknown>; updated_at: string;
  }>;
  const issues: LintIssue[] = [];
  const byTitle = new Map<string, string[]>();
  for (const t of rows) {
    const key = (t.title || '').toLowerCase().replace(/[\s\W_]+/g, '').slice(0, 40);
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key)!.push(t.id);
    const synth = (t.content_json ?? {}) as { keyPoints?: Array<{ citations?: unknown[] }> };
    const citations = (synth.keyPoints ?? []).reduce((n, kp) => n + (kp.citations?.length ?? 0), 0);
    if (citations === 0) issues.push({
      path: `wiki/${t.page_type}/${t.id}`, problem: '没有可追溯的证据引用', severity: 'high',
      recommendedFix: '补充 sourceRefs 或重新运行 page.process_llm'
    });
    if (freshness(t.updated_at) > 30) issues.push({
      path: `wiki/${t.page_type}/${t.id}`, problem: '超过 30 天未复核', severity: 'low',
      recommendedFix: '核对来源是否变化，必要时标记 stale'
    });
  }
  for (const [key, ids] of byTitle) {
    if (key && ids.length > 1) issues.push({
      path: 'wiki/index.md', problem: `存在 ${ids.length} 个标题高度重复的主题`, severity: 'medium',
      recommendedFix: '合并到同一概念页，保留其余为别名'
    });
  }
  return { issues: issues.slice(0, 100), checked: rows.length };
}

function freshness(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : (Date.now() - t) / 86400000;
}
