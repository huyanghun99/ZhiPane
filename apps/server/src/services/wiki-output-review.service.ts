import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { createAiProviderForContext, isAiDisabledError } from './ai.service';
import { listLinksByTask } from './task-link.service';
import { logger } from './logger';
import { OUTPUT_KNOWLEDGE_REVIEW_PROMPT, type OutputKnowledgeReviewContext, type AiProvider } from '@zhipane/ai';

/**
 * T14 — lightweight async review of a task's output note.
 *
 * The job reads the output note plus the same task's source/reference notes and
 * the wiki topics they back, asks the existing LLM channel whether the output
 * corrects an original design, adds a new conclusion, or contradicts the
 * sources, and — only when there is a substantive change — writes an
 * `output_knowledge_review` suggestion. It NEVER overwrites the original note
 * or a topic. Payload fields are stable and shared with the frontend.
 */

export const OUTPUT_REVIEW_JOB_TYPE = 'task.output_knowledge_check';
export const OUTPUT_REVIEW_SUGGESTION_TYPE = 'output_knowledge_review';

export type OutputReviewKind = 'correct_design' | 'new_conclusion' | 'contradiction';

export interface OutputReviewSuggestionPayload {
  /** Original note being corrected / extended (one of the source notes). */
  targetPageId?: string | null;
  /** Existing same-space topic the output relates to. */
  targetTopicId?: string | null;
  beforeExcerpt: string;
  afterExcerpt: string;
  reason: string;
  sourceTaskId: string;
  outputPageId: string;
  kind: OutputReviewKind;
}

interface SourceNote {
  id: string;
  title: string;
  text: string;
}

interface RelatedTopic {
  id: string;
  title: string;
  excerpt: string;
}

interface ReviewDecision {
  hasChange?: unknown;
  kind?: unknown;
  targetPageId?: unknown;
  targetTopicId?: unknown;
  beforeExcerpt?: unknown;
  afterExcerpt?: unknown;
  reason?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value : null;
}

/** Extract the first JSON object from an LLM response (best-effort). */
export function extractReviewJson(text: string): ReviewDecision | null {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)) as ReviewDecision; } catch { return null; }
      }
    }
  }
  return null;
}

function defaultReason(kind: OutputReviewKind): string {
  if (kind === 'correct_design') return '任务产出对原设计提出了修正，建议人工复核后决定是否采纳。';
  if (kind === 'contradiction') return '任务产出与来源笔记/主题存在矛盾，建议人工复核。';
  return '任务产出补充了新的结论，建议人工复核后并入知识库。';
}

/**
 * Process one `task.output_knowledge_check` job. Safe to retry: the only write
 * is a deduplicated, pending suggestion — no source note is ever mutated.
 */
export async function processOutputKnowledgeReview(job: {
  id?: string;
  workspace_id?: string;
  space_id?: string;
  entity_id?: string;
  payload?: Record<string, unknown> | null;
}): Promise<void> {
  const jobPayload = (job.payload ?? {}) as Record<string, unknown>;
  const workspaceId = asUuid(job.workspace_id ?? jobPayload.workspaceId);
  const spaceId = asUuid(job.space_id ?? jobPayload.spaceId);
  const taskId = asUuid(job.entity_id ?? jobPayload.taskId);
  const outputPageId = asUuid(jobPayload.outputPageId);
  if (!workspaceId || !spaceId || !taskId || !outputPageId) {
    logger.warn('output review: missing scope fields', { jobId: job.id });
    return;
  }

  // Output note must be live and inside the job's (workspace, space).
  const pageRes = await db.execute<any>(sql`
    SELECT id::text AS id, title, text_content,
           workspace_id::text AS workspace_id, space_id::text AS space_id
    FROM pages
    WHERE id = ${outputPageId}::uuid
      AND deleted_at IS NULL
      AND status <> 'deleted'
    LIMIT 1
  `);
  const page = pageRes.rows[0] as { id: string; title: string; text_content: string; workspace_id: string; space_id: string } | undefined;
  if (!page || page.workspace_id !== workspaceId || page.space_id !== spaceId) {
    logger.warn('output review: output page missing or out of scope', { workspaceId, spaceId, outputPageId });
    return;
  }

  const taskRes = await db.execute<any>(sql`
    SELECT id::text AS id, title, page_id::text AS page_id, created_by_id::text AS created_by_id
    FROM tasks
    WHERE id = ${taskId}::uuid
      AND workspace_id = ${workspaceId}::uuid
      AND deleted_at IS NULL
    LIMIT 1
  `);
  const task = taskRes.rows[0] as { id: string; title: string; page_id: string | null; created_by_id: string } | undefined;
  if (!task) {
    logger.warn('output review: task missing or out of workspace', { workspaceId, taskId });
    return;
  }

  // Same-task source / reference notes. listLinksByTask is provided by the
  // task-link service (link rows are already scoped + soft-delete filtered).
  const sourcePageIds = new Set<string>();
  try {
    // Internal jobs have no browser user; the task creator is the trusted
    // actor whose page visibility bounds the prompt context.
    const links = await listLinksByTask(workspaceId, taskId, task.created_by_id);
    for (const link of links ?? []) {
      if (link.relationType !== 'source' && link.relationType !== 'reference') continue;
      const id = asUuid(link.pageId);
      if (id && id !== outputPageId) sourcePageIds.add(id);
    }
  } catch (err) {
    logger.warn('output review: listLinksByTask failed', {
      taskId,
      err: err instanceof Error ? err.message : String(err)
    });
  }
  // Legacy single-pointer fallback (older tasks only link via tasks.page_id).
  const legacySourceId = asUuid(task.page_id);
  if (legacySourceId && legacySourceId !== outputPageId) sourcePageIds.add(legacySourceId);

  const sourceIds = [...sourcePageIds];
  let sourceNotes: SourceNote[] = [];
  if (sourceIds.length > 0) {
    const srcRes = await db.execute<any>(sql`
      SELECT id::text AS id, title, text_content
      FROM pages
      WHERE id = ANY(ARRAY[${sql.join(sourceIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])
        AND workspace_id = ${workspaceId}::uuid
        AND deleted_at IS NULL
        AND status <> 'deleted'
      ORDER BY updated_at DESC
      LIMIT 20
    `);
    sourceNotes = (srcRes.rows ?? []).map((r: { id: string; title: string; text_content: string }) => ({
      id: r.id,
      title: r.title || '',
      text: r.text_content || ''
    }));
  }

  // Related topics: same space, not soft-deleted, backing any source note or
  // the output note itself; plus a same-space title match.
  const topicIds = [...sourcePageIds, outputPageId];
  const related = new Map<string, RelatedTopic>();
  const bySource = await db.execute<any>(sql`
    SELECT DISTINCT t.id::text AS id, t.title,
           COALESCE(t.ai_summary, t.text_content) AS excerpt
    FROM wiki_topics t
    JOIN topic_sources ts ON ts.topic_id = t.id
    WHERE t.workspace_id = ${workspaceId}::uuid
      AND t.space_id = ${spaceId}::uuid
      AND t.deleted_at IS NULL
      AND ts.page_id = ANY(ARRAY[${sql.join(topicIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])
    LIMIT 20
  `);
  for (const r of bySource.rows ?? []) {
    related.set(r.id, { id: r.id, title: r.title || '', excerpt: r.excerpt || '' });
  }
  const byTitle = await db.execute<any>(sql`
    SELECT id::text AS id, title, COALESCE(ai_summary, text_content) AS excerpt
    FROM wiki_topics
    WHERE workspace_id = ${workspaceId}::uuid
      AND space_id = ${spaceId}::uuid
      AND deleted_at IS NULL
      AND lifecycle_status = 'active'
      AND (lower(title) = lower(${page.title}) OR normalized_title = lower(${page.title}))
    LIMIT 10
  `);
  for (const r of byTitle.rows ?? []) {
    related.set(r.id, { id: r.id, title: r.title || '', excerpt: r.excerpt || '' });
  }
  const topics = [...related.values()];

  // Nothing to compare against -> no substantive conclusion can be grounded.
  if (sourceNotes.length === 0 && topics.length === 0) return;

  let ai: AiProvider;
  try {
    ai = await createAiProviderForContext({ workspaceId, spaceId });
  } catch (err) {
    if (isAiDisabledError(err)) return; // disabled space: nothing to do
    throw err;
  }

  const ctx: OutputKnowledgeReviewContext = {
    taskTitle: task.title || '',
    outputTitle: page.title || '',
    outputText: page.text_content || '',
    sourceNotes,
    topics
  };

  let decision: ReviewDecision | null = null;
  try {
    const out = await ai.generateText([
      {
        role: 'system',
        content: `[PROMPT_VERSION:${OUTPUT_KNOWLEDGE_REVIEW_PROMPT.version}] ${OUTPUT_KNOWLEDGE_REVIEW_PROMPT.system}`
      },
      { role: 'user', content: OUTPUT_KNOWLEDGE_REVIEW_PROMPT.buildUser(ctx) }
    ]);
    decision = extractReviewJson(out);
  } catch (err) {
    logger.warn('output review: LLM call failed', {
      outputPageId,
      err: err instanceof Error ? err.message : String(err)
    });
    return;
  }

  // No substantive change -> finish silently (no suggestion, no mutation).
  if (!decision || decision.hasChange !== true) return;
  const rawKind = decision.kind;
  const kind: OutputReviewKind =
    rawKind === 'correct_design' || rawKind === 'new_conclusion' || rawKind === 'contradiction'
      ? rawKind
      : 'new_conclusion';

  const afterExcerpt = typeof decision.afterExcerpt === 'string' ? decision.afterExcerpt.trim().slice(0, 500) : '';
  if (!afterExcerpt) return;
  const beforeExcerpt = typeof decision.beforeExcerpt === 'string' ? decision.beforeExcerpt.trim().slice(0, 500) : '';

  // A target must be a real source note / topic that belongs to this task and
  // space. LLM-invented ids are dropped, preventing cross-scope suggestions.
  const targetPageId = asUuid(decision.targetPageId);
  const targetTopicId = asUuid(decision.targetTopicId);
  const validPage = targetPageId ? sourceNotes.find((n) => n.id === targetPageId) : undefined;
  const validTopic = targetTopicId ? topics.find((t) => t.id === targetTopicId) : undefined;
  if (!validPage && !validTopic) return;

  // Idempotent retry guard: one pending review per (output note, task).
  const dup = await db.execute<any>(sql`
    SELECT 1 FROM llm_suggestions
    WHERE workspace_id = ${workspaceId}::uuid
      AND space_id = ${spaceId}::uuid
      AND type = ${OUTPUT_REVIEW_SUGGESTION_TYPE}
      AND status = 'pending'
      AND payload ->> 'outputPageId' = ${outputPageId}
      AND payload ->> 'sourceTaskId' = ${taskId}
    LIMIT 1
  `);
  if ((dup.rows ?? []).length > 0) return;

  const reason = typeof decision.reason === 'string' && decision.reason.trim()
    ? decision.reason.trim().slice(0, 500)
    : defaultReason(kind);

  const suggestionPayload: OutputReviewSuggestionPayload = {
    targetPageId: validPage?.id ?? null,
    targetTopicId: validTopic?.id ?? null,
    beforeExcerpt,
    afterExcerpt,
    reason,
    sourceTaskId: taskId,
    outputPageId,
    kind
  };

  await db.execute(sql`
    INSERT INTO llm_suggestions(workspace_id, space_id, page_id, topic_id, type, risk, status, payload, evidence)
    VALUES (
      ${workspaceId}::uuid,
      ${spaceId}::uuid,
      ${outputPageId}::uuid,
      ${validTopic ? sql`${validTopic.id}::uuid` : sql`NULL`},
      ${OUTPUT_REVIEW_SUGGESTION_TYPE},
      'medium',
      'pending',
      ${JSON.stringify(suggestionPayload)}::jsonb,
      ${JSON.stringify({
        sourcePageIds: sourceNotes.map((n) => n.id),
        topicIds: topics.map((t) => t.id),
        relationTypes: ['source', 'reference']
      })}::jsonb
    )
  `);

  logger.info('output knowledge review suggestion created', { workspaceId, spaceId, taskId, outputPageId, kind });
}
