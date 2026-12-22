import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { writeBackAnswer, lintWiki } from '../../services/wiki-curation.service';
import { enqueueJob } from '../../services/job-runner';
import { pageProcessDedupeKey } from '../../services/wiki-idempotency';
import { canViewSpace, canEditSpace, canEditPage, getReadableSpaceIds } from '../../services/permission.service';
import {
  obj, str, num, idem, S, type ToolDef, rows, user,
  assertWorkspace, workspaceOfSpace, scopeOf, searchWorkspace,
  delegate,
} from './_shared';

export const wikiSchemas = {
  wiki_writeback: z.object({
    workspaceId: S.id, spaceId: S.id, title: z.string().min(1).max(200),
    content: z.string().min(1).max(12000), topicId: S.optionalId,
    sourceRefs: z.array(S.id).max(20).optional(), idempotencyKey: S.idempotency
  }),
  wiki_lint: z.object({ spaceId: S.id }),
  wiki_search_topics: z.object({
    workspaceId: S.id.optional(), spaceId: S.optionalId,
    query: z.string().min(1).max(300),
    limit: z.number().int().min(1).max(20).default(5),
    cursor: z.string().max(64).optional()
  }),
  wiki_read_topic: z.object({
    topicId: S.id,
    depth: z.enum(['summary', 'sections']).default('summary'),
    sectionId: z.string().max(120).optional(),
    expectedRevision: z.string().max(120).optional(),
    maxChars: z.number().int().min(200).max(20000).optional()
  }),
  wiki_get_evidence: z.object({
    evidenceId: S.id,
    maxChars: z.number().int().min(200).max(20000).optional(),
    cursor: z.string().max(64).optional()
  }),
  wiki_ingest: z.object({
    pageId: S.id, idempotencyKey: S.idempotency
  }),
  wiki_get_job: z.object({ jobId: S.id })
};

const schemas = wikiSchemas as Record<string, z.ZodTypeAny>;
export const wikiTools: ToolDef[] = [
  {
    name: 'wiki_writeback', description: '把有价值的回答写回 Wiki（type=answer 或追加到已有主题的要点），让知识累积而不是消失在对话里', scope: 'ai:submit',
    inputSchema: obj({
      workspaceId: str('workspace uuid'), spaceId: str('space uuid'), title: str('答案标题'),
      content: str('可长期保留的结论/比较/判断'), topicId: { type: 'string', description: '可选：追加到已有主题而不是新建' },
      sourceRefs: { type: 'array', items: { type: 'string' }, description: '可选：引用的 chunk/page 标识' }, ...idem
    }, ['workspaceId', 'spaceId', 'title', 'content']),
    run: async (c, a) => {
      scopeOf(c, 'ai:submit');
      const v = schemas.wiki_writeback.parse(a);
      const spaceWorkspace = await workspaceOfSpace(c, v.spaceId);
      if (spaceWorkspace !== v.workspaceId) throw new Error('Forbidden');
      if (!(await canEditSpace(user(c).id, v.spaceId))) throw new Error('Forbidden');
      const r = await writeBackAnswer({
        workspaceId: v.workspaceId, spaceId: v.spaceId, title: v.title, content: v.content,
        topicId: v.topicId ?? null, sourceRefs: v.sourceRefs,
        actorId: user(c).id ?? null
      });
      return { ok: true, ...r };
    }
  },
  {
    name: 'wiki_lint', description: '审查 Wiki 质量并返回问题表格（缺证据/重复主题/过期），不直接改写页面', scope: 'kb:read',
    inputSchema: obj({ spaceId: str('space uuid') }, ['spaceId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.wiki_lint.parse(a);
      await workspaceOfSpace(c, v.spaceId);
      if (!(await canViewSpace(user(c).id, v.spaceId))) throw new Error('Forbidden');
      return await lintWiki(v.spaceId);
    }
  },

  // ------------------------------------------------------------ wiki progressive read
  {
    name: 'wiki_search_topics',
    description: '查找知识主题，返回主题 ID、简短答案、适用范围与版本。需要章节细节时调用 wiki_read_topic，需要核验结论时调用 wiki_get_evidence。',
    scope: 'kb:read',
    inputSchema: obj({
      workspaceId: str('可选，限定知识库；Token 绑定时以 Token 为准'),
      spaceId: str('可选，限定空间 uuid'),
      query: str('查询词，匹配标题、摘要、正文与别名'),
      limit: num('默认 5，最多 20'), cursor: str('可选分页游标')
    }, ['query']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.wiki_search_topics.parse(a);
      const workspaceId = await searchWorkspace(c, { workspaceId: v.workspaceId, spaceId: v.spaceId, query: v.query } as any);
      const limit = v.limit ?? 5;
      const offset = Math.max(0, Number(v.cursor ?? '0') || 0);
      const q = `%${v.query}%`;
      const readable = v.spaceId ? [] : await getReadableSpaceIds(user(c).id, workspaceId);
      const spaceFilter = v.spaceId
        ? sql`AND wt.space_id = ${v.spaceId}::uuid`
        : readable.length
          ? sql`AND wt.space_id = ANY(ARRAY[${sql.join(readable.map((id) => sql`${id}::uuid`), sql`, `)}])`
          : sql`AND 1 = 0`;
      const found = await rows<any>(sql`
        SELECT wt.id, wt.title, wt.ai_summary, wt.aliases, wt.synthesis_version, wt.updated_at,
          EXISTS (SELECT 1 FROM llm_suggestions ls
                  WHERE ls.topic_id = wt.id AND ls.status = 'pending'
                    AND ls.type LIKE '%conflict%') AS has_unresolved_conflict
        FROM wiki_topics wt
        WHERE wt.workspace_id = ${workspaceId}::uuid
          ${spaceFilter}
          AND wt.lifecycle_status = 'active' AND wt.deleted_at IS NULL
          AND (wt.title ILIKE ${q} OR wt.ai_summary ILIKE ${q}
               OR wt.text_content ILIKE ${q}
               OR array_to_string(wt.aliases, ' ') ILIKE ${q})
        ORDER BY wt.updated_at DESC
        LIMIT ${limit + 1} OFFSET ${offset}
      `);
      const page = found.slice(0, limit);
      return {
        results: page.map((t) => ({
          topic_id: t.id, title: t.title, summary: t.ai_summary ?? '',
          scope: (t.aliases ?? []).join(' / '),
          revision: `${t.synthesis_version}:${new Date(t.updated_at).getTime()}`,
          has_unresolved_conflict: !!t.has_unresolved_conflict
        })),
        next_cursor: found.length > limit ? String(offset + limit) : null,
        truncated: found.length > limit
      };
    }
  },
  {
    name: 'wiki_read_topic',
    description: '按阅读深度读取主题：summary 返回答案、范围、重要例外与章节目录；sections 返回指定章节及证据 ID。证据正文请用 wiki_get_evidence。',
    scope: 'kb:read',
    inputSchema: obj({
      topicId: str('topic uuid'), depth: { type: 'string', enum: ['summary', 'sections'] },
      sectionId: str('可选，章节 ID'), expectedRevision: str('可选，上次读取带回的版本'),
      maxChars: num('可选，输出字符预算 200-20000')
    }, ['topicId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.wiki_read_topic.parse(a);
      const found = await rows<any>(sql`
        SELECT id, workspace_id, space_id, title, ai_summary, text_content, content_json,
               aliases, synthesis_version, quality_issues, updated_at
        FROM wiki_topics WHERE id = ${v.topicId}::uuid AND deleted_at IS NULL LIMIT 1
      `);
      const topic = found[0];
      if (!topic) throw new Error('Topic not found');
      await assertWorkspace(c, topic.workspace_id);
      if (!(await canViewSpace(user(c).id, topic.space_id))) throw new Error('Forbidden');
      const revision = `${topic.synthesis_version}:${new Date(topic.updated_at).getTime()}`;
      if (v.expectedRevision && v.expectedRevision !== revision) {
        return { status: 'version_conflict', expected_revision: v.expectedRevision, current_revision: revision };
      }
      const evidence = await rows<any>(sql`
        SELECT id, page_id, chunk_id, evidence_excerpt, source_content_version
        FROM topic_sources WHERE topic_id = ${v.topicId}::uuid ORDER BY created_at DESC LIMIT 50
      `);
      const evidenceIds = evidence.map((e) => e.id);
      const doc = topic.content_json as { content?: Array<any> } | null;
      const sections = (doc?.content ?? [])
        .filter((n) => n?.type === 'heading' || n?.type === 'paragraph')
        .map((n, i) => {
          const inline = (n.content ?? []).map((x: any) => x?.text ?? '').join('');
          return {
            id: `sec-${i}`,
            title: n.type === 'heading' ? (inline || n.attrs?.text || `章节 ${i + 1}`) : `段落 ${i + 1}`,
            text: inline,
            evidence_ids: evidenceIds.slice(0, 5)
          };
        });
      const budget = v.maxChars ?? 6000;
      if (v.depth === 'summary') {
        return {
          status: 'ok', topic_id: topic.id, title: topic.title, revision,
          summary: topic.ai_summary ?? '',
          scope: (topic.aliases ?? []).join(' / '),
          important_exceptions: (topic.quality_issues ?? []).slice(0, 10),
          unresolved_conflicts: null,
          sections: sections.map((s) => ({ id: s.id, title: s.title })),
          evidence_ids: evidenceIds.slice(0, 10),
          truncated: (topic.ai_summary ?? '').length > budget
        };
      }
      const picked = v.sectionId ? sections.filter((s) => s.id === v.sectionId) : sections;
      const text = picked.map((s) => `${s.title}\n${s.text}`).join('\n\n');
      return {
        status: 'ok', topic_id: topic.id, revision, depth: 'sections',
        sections: picked, text: text.slice(0, budget),
        truncated: text.length > budget,
        continue_with: { tool: 'wiki_get_evidence', evidence_id: evidenceIds[0] ?? null }
      };
    }
  },
  {
    name: 'wiki_get_evidence',
    description: '按证据 ID 读取原文片段、来源版本与位置；支持分页与 maxChars 输出预算。',
    scope: 'kb:read',
    inputSchema: obj({ evidenceId: str('topic_sources 中的证据 uuid'), maxChars: num('默认 4000，最多 20000'), cursor: str('可选分页游标') }, ['evidenceId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.wiki_get_evidence.parse(a);
      const found = await rows<any>(sql`
        SELECT ts.id, ts.topic_id, ts.page_id, ts.chunk_id, ts.evidence_excerpt,
               ts.source_content_version, dc.chunk_index, dc.title AS chunk_title,
               dc.content AS chunk_content, p.title AS page_title,
               dc.metadata->>'generation' AS chunk_generation,
               p.current_chunk_generation AS current_generation,
               wt.workspace_id, wt.space_id
        FROM topic_sources ts
        JOIN wiki_topics wt ON wt.id = ts.topic_id
        LEFT JOIN document_chunks dc ON dc.id = ts.chunk_id
        LEFT JOIN pages p ON p.id = ts.page_id
        WHERE ts.id = ${v.evidenceId}::uuid LIMIT 1
      `);
      const e = found[0];
      if (!e) throw new Error('Evidence not found');
      await assertWorkspace(c, e.workspace_id);
      if (!(await canViewSpace(user(c).id, e.space_id))) throw new Error('Forbidden');
      const source = e.chunk_content || e.evidence_excerpt || '';
      const offset = Math.max(0, Number(v.cursor ?? '0') || 0);
      const budget = v.maxChars ?? 4000;
      const historical = !!e.chunk_generation
        && e.chunk_generation !== (e.current_generation ?? 'legacy');
      return {
        status: e.chunk_content || e.page_title ? 'ok' : 'partial',
        evidence_id: e.id, topic_id: e.topic_id, page_id: e.page_id,
        page_title: e.page_title ?? null, source_revision: e.source_content_version ?? null,
        historical,
        reviewRequired: historical,
        note: historical ? '历史索引证据，内容可能已变化，使用前请复核。' : null,
        locator: e.chunk_id ? `chunk:${e.chunk_index ?? 0}` : 'page',
        quote: (e.evidence_excerpt || '').slice(0, budget),
        text: source.slice(offset, offset + budget),
        next_cursor: source.length > offset + budget ? String(offset + budget) : null,
        truncated: source.length > offset + budget
      };
    }
  },
  {
    name: 'wiki_ingest',
    description: '把已有笔记提交给网页同一套整理流水线，冻结当前来源版本并返回任务 ID；相同内容重复调用复用同一任务。',
    scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), idempotencyKey: str('可选重试键') }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.wiki_ingest.parse(a);
      const found = await rows<any>(sql`
        SELECT id, workspace_id, space_id, title, text_content, content_version
        FROM pages WHERE id = ${v.pageId}::uuid AND status = 'normal' LIMIT 1
      `);
      const page = found[0];
      if (!page) throw new Error('Page not found');
      await assertWorkspace(c, page.workspace_id);
      if (!(await canEditPage(user(c).id, page.id))) throw new Error('Forbidden');
      const queued = await enqueueJob({
        workspaceId: page.workspace_id, spaceId: page.space_id,
        entityType: 'page', entityId: page.id, type: 'page.process_llm',
        sourceVersion: Number(page.content_version),
        dedupeKey: pageProcessDedupeKey({
          workspaceId: page.workspace_id, spaceId: page.space_id,
          title: page.title, textContent: page.text_content
        }),
        payload: { idempotencyKey: v.idempotencyKey ?? null },
        priority: 10
      });
      if (!queued.reused) {
        await db.execute(sql`UPDATE pages SET llm_process_status='pending', llm_dirty_reason='mcp_ingest', updated_at=now() WHERE id=${page.id}::uuid`);
      }
      return {
        job_id: queued.jobId,
        status: queued.reused ? 'already_processed' : 'queued',
        reused: queued.reused
      };
    }
  },
  {
    name: 'wiki_get_job',
    description: '查询整理任务状态、进度与可打开的主题 ID；失败或处理中均返回稳定状态结构。',
    scope: 'kb:read',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.wiki_get_job.parse(a);
      const found = await rows<any>(sql`
        SELECT id, workspace_id, space_id, entity_type, entity_id, type, status,
               progress, attempts, error_message, created_at, updated_at
        FROM jobs WHERE id = ${v.jobId}::uuid LIMIT 1
      `);
      const job = found[0];
      if (!job) throw new Error('Job not found');
      if (job.workspace_id) await assertWorkspace(c, job.workspace_id);
      if (job.space_id && !(await canViewSpace(user(c).id, job.space_id))) throw new Error('Forbidden');
      const topicRows = job.entity_type === 'page'
        ? await rows<any>(sql`
            SELECT DISTINCT topic_id FROM topic_sources
            WHERE page_id = ${job.entity_id}::uuid AND topic_id IS NOT NULL LIMIT 50
          `)
        : [];
      return {
        job_id: job.id, status: job.status, type: job.type,
        progress: job.progress ?? {}, attempts: job.attempts,
        error: job.error_message ?? null,
        topic_ids: topicRows.map((t) => t.topic_id),
        created_at: job.created_at, updated_at: job.updated_at
      };
    }
  },
];

// ---------------------------------------------------------- canonical surface (5 tools)
export const wikiPublicSchemas = {
  wiki_search_topics: wikiSchemas.wiki_search_topics,
  wiki_read: z.object({
    target: z.enum(['topic', 'evidence']),
    topicId: S.optionalId, depth: z.enum(['summary', 'sections']).optional(),
    sectionId: z.string().max(120).optional(), expectedRevision: z.string().max(120).optional(),
    maxChars: z.number().int().min(200).max(20000).optional(),
    evidenceId: S.optionalId, cursor: z.string().max(64).optional()
  }).refine((v) => v.target !== 'topic' || !!v.topicId, {
    message: 'target=topic requires topicId'
  }).refine((v) => v.target !== 'evidence' || !!v.evidenceId, {
    message: 'target=evidence requires evidenceId'
  }),
  wiki_status: z.object({
    view: z.enum(['job', 'lint']), jobId: S.optionalId, spaceId: S.optionalId
  }).refine((v) => v.view !== 'job' || !!v.jobId, { message: 'view=job requires jobId' })
    .refine((v) => v.view !== 'lint' || !!v.spaceId, { message: 'view=lint requires spaceId' }),
  wiki_ingest: wikiSchemas.wiki_ingest,
  wiki_writeback: wikiSchemas.wiki_writeback
};

export const wikiPublicTools: ToolDef[] = [
  delegate(wikiTools, 'wiki_search_topics'),
  {
    name: 'wiki_read', scope: 'kb:read',
    description: '渐进式阅读：target=topic(主题摘要/章节)/evidence(原文片段与证据)',
    inputSchema: obj({
      target: { type: 'string', enum: ['topic', 'evidence'] },
      topicId: str('target=topic 必填'), depth: { type: 'string', enum: ['summary', 'sections'] },
      sectionId: str('可选章节 id'), expectedRevision: str('可选版本'),
      evidenceId: str('target=evidence 必填'), maxChars: num('字符预算 200-20000'),
      cursor: str('evidence 分页游标')
    }, ['target']),
    run: async (c, a) => {
      const v = wikiPublicSchemas.wiki_read.parse(a);
      return v.target === 'topic'
        ? delegate(wikiTools, 'wiki_read_topic').run(c, {
            topicId: v.topicId, depth: v.depth, sectionId: v.sectionId,
            expectedRevision: v.expectedRevision, maxChars: v.maxChars
          })
        : delegate(wikiTools, 'wiki_get_evidence').run(c, {
            evidenceId: v.evidenceId, maxChars: v.maxChars, cursor: v.cursor
          });
    }
  },
  {
    name: 'wiki_status', scope: 'kb:read',
    description: '只读状态：view=job(整理任务进度)/lint(Wiki 质量问题)',
    inputSchema: obj({
      view: { type: 'string', enum: ['job', 'lint'] },
      jobId: str('view=job 必填'), spaceId: str('view=lint 必填')
    }, ['view']),
    run: async (c, a) => {
      const v = wikiPublicSchemas.wiki_status.parse(a);
      return v.view === 'job'
        ? delegate(wikiTools, 'wiki_get_job').run(c, { jobId: v.jobId })
        : delegate(wikiTools, 'wiki_lint').run(c, { spaceId: v.spaceId });
    }
  },
  delegate(wikiTools, 'wiki_ingest'),
  delegate(wikiTools, 'wiki_writeback')
];
