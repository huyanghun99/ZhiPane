import type { Context } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { env } from '../env';
import { docToPlainText, markdownToProseMirror } from '../utils/markdown';
import { ragSessions } from '@zhipane/db';
import { writeBackAnswer, lintWiki } from '../services/wiki-curation.service';
import { hybridSearch } from '../services/search.service';
import { askRag } from '../services/rag.service';
import { recordActivity } from '../services/activity.service';
import type { AppEnv, SessionUser } from '../middleware/auth';
import type { AgentScope } from '../middleware/agent-auth';
import {
  createPage, updatePage, deletePage, getPageDetail, getPageTree,
  listRevisions, restoreRevision
} from '../services/page.service';
import {
  canViewWorkspace, canViewSpace, canEditSpace, canEditPage, canViewPage
} from '../services/permission.service';
import {
  CONTENT_TOO_LARGE_MESSAGE, contentJsonTooLarge
} from '../services/page-limits';
import {
  wikiResult, type AgentActor,
  listExternalJobs, claimExternalJob, getExternalJobPayload, getExternalJobResult,
  reindexExternalJobs, submitExternalResult, failExternalJob, getExternalMode
} from '../services/external-ai-jobs.service';
import {
  blockSchema, toProseMirrorNodes, blocksText, docFrom, BLOCKS_JSON_SCHEMA
} from './blocks';
import {
  AttachmentError, attachmentSrc, storeAttachment
} from '../services/attachments.service';
import {
  TASK_STATUSES, TASK_PRIORITIES, TASK_RECURRENCE_UNITS,
  taskCreateSchema, taskPatchSchema, createTask, patchTask, deleteTask, completeTask,
  listTasks, getTask, listProjects, listCalendar, getPrimaryWorkspaceId
} from '../services/task-write.service';

export type McpContext = Context<AppEnv>;

async function rows<T = Record<string, unknown>>(q: SQL): Promise<T[]> {
  const r = await db.execute(q) as unknown as { rows: T[] };
  return r.rows ?? [];
}

function user(c: McpContext): SessionUser { return c.get('user'); }

/** Enforce the token's workspace binding plus the normal membership check. */
async function assertWorkspace(c: McpContext, workspaceId: string) {
  const bound = c.get('agentWorkspaceId');
  if (bound && bound !== workspaceId) throw new Error('Token is not allowed to access this workspace');
  if (!bound && !(await canViewWorkspace(user(c).id, workspaceId))) {
    throw new Error('Forbidden: no access to this workspace');
  }
}

async function workspaceOfSpace(c: McpContext, spaceId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM spaces WHERE id = ${spaceId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Space not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}

async function workspaceOfPage(c: McpContext, pageId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM pages WHERE id = ${pageId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Page not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}

function assertContentSize(v: unknown) {
  if (contentJsonTooLarge(v)) throw new Error(CONTENT_TOO_LARGE_MESSAGE);
}

function aiActor(c: McpContext): AgentActor {
  return {
    userId: user(c).id,
    tokenId: c.get('agentTokenId') ?? null,
    workspaceId: c.get('agentWorkspaceId') ?? null
  };
}

function scopeOf(c: McpContext, scope: AgentScope) {
  const scopes = c.get('agentScopes');
  if (scopes && !scopes.includes(scope)) throw new Error(`Token lacks scope ${scope}`);
}

// ---------------------------------------------------------------- schemas
const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const idem = { idempotencyKey: str('Optional retry key; repeated calls return the first result') };

const S = {
  id: z.string().uuid().describe('uuid'),
  text: z.string().min(1).max(500),
  optionalId: z.string().uuid().optional(),
  idempotency: z.string().max(120).optional(),
};
const searchArgs = z.object({
  workspaceId: S.id.optional(),
  spaceId: S.optionalId,
  pageId: S.optionalId,
  query: z.string().min(1).max(1000),
  limit: z.number().int().min(1).max(50).optional(),
  intent: z.enum(['current', 'historical']).optional()
});
const SEARCH_PROPERTIES = {
  workspaceId: str('可选，限定知识库；Token 绑定时以 Token 为准'),
  spaceId: str('可选，限定空间 uuid'),
  pageId: str('可选，限定单篇笔记 uuid'),
  query: str('检索问题或关键词，1-1000 字'),
  limit: num('最多返回条数，默认 10，最多 50'),
  intent: { type: 'string', enum: ['current', 'historical'], description: '意图：current 偏向现行知识，historical 提升归档内容权重' }
};
export const schemas = {
  kb_list_workspaces: z.object({}),
  kb_list_spaces: z.object({ workspaceId: S.id }),
  kb_get_tree: z.object({ spaceId: S.id }),
  kb_get_page: z.object({ pageId: S.id }),
  kb_list_revisions: z.object({ pageId: S.id }),
  kb_restore_revision: z.object({ pageId: S.id, revisionId: S.id, idempotencyKey: S.idempotency }),
  kb_search_pages: z.object({ q: z.string().min(1).max(200), workspaceId: S.id.optional(), limit: z.number().int().min(1).max(50).optional() }),
  kb_search_fulltext: searchArgs,
  kb_search_semantic: searchArgs,
  kb_search_hybrid: searchArgs,
  kb_rag_ask: searchArgs.extend({ extendedThinking: z.boolean().optional() }),
  kb_create_page: z.object({ spaceId: S.id, title: S.text, contentJson: z.unknown().optional(), blocks: z.array(blockSchema).max(50).optional(), markdown: z.string().min(1).max(8 * 1024 * 1024).optional(), parentPageId: S.optionalId, idempotencyKey: S.idempotency }),
  kb_upload_asset: z.object({ pageId: S.id, fileName: z.string().min(1).max(200), mimeType: z.string().min(1).max(120), base64: z.string().min(1).max(14_000_000), idempotencyKey: S.idempotency }),
  kb_insert_blocks: z.object({ pageId: S.id, blocks: z.array(blockSchema).min(1).max(50), position: z.enum(['start', 'end']).optional(), afterBlockId: z.string().max(64).optional(), contentVersion: z.number().int().optional(), idempotencyKey: S.idempotency }),
  kb_update_page: z.object({ pageId: S.id, contentVersion: z.number().int(), title: z.string().min(1).max(500).optional(), contentJson: z.unknown().optional(), markdown: z.string().min(1).max(8 * 1024 * 1024).optional(), idempotencyKey: S.idempotency }),
  kb_delete_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_archive_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_unarchive_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_move_page: z.object({ pageId: S.id, parentPageId: z.string().uuid().nullable().optional(), spaceId: S.id.optional(), position: z.number().int().optional(), idempotencyKey: S.idempotency }),
  kb_create_space: z.object({ workspaceId: S.id, name: S.text, idempotencyKey: S.idempotency }),
  kb_rename_space: z.object({ spaceId: S.id, name: S.text, idempotencyKey: S.idempotency }),
  kb_archive_space: z.object({ spaceId: S.id, idempotencyKey: S.idempotency }),
  tasks_list: z.object({ workspaceId: S.id.optional(), status: z.enum(TASK_STATUSES).optional(), projectId: S.optionalId, from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }),
  tasks_get: z.object({ id: S.id }),
  tasks_list_projects: z.object({ workspaceId: S.id.optional() }),
  tasks_calendar: z.object({ from: z.string(), to: z.string(), workspaceId: S.id.optional() }),
  tasks_create: taskCreateSchema.extend({ idempotencyKey: S.idempotency }),
  tasks_update: taskPatchSchema.omit({ workspaceId: true }).extend({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_move: taskPatchSchema.omit({ workspaceId: true }).extend({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_delete: z.object({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_complete: z.object({ id: S.id, idempotencyKey: S.idempotency }),
  calendar_get_feed_url: z.object({ workspaceId: S.id.optional() }),
  ai_get_mode: z.object({}),
  ai_list_jobs: z.object({}),
  ai_claim_job: z.object({ idempotencyKey: S.idempotency }),
  ai_get_job_payload: z.object({ jobId: S.id }),
  ai_get_job_result: z.object({ jobId: S.id }),
  ai_submit_result: z.object({ jobId: S.id, result: wikiResult, idempotencyKey: S.idempotency }),
  ai_fail_job: z.object({ jobId: S.id, reason: z.string().max(500).optional(), idempotencyKey: S.idempotency }),
  ai_reindex: z.object({ workspaceId: S.id.optional(), limit: z.number().int().min(1).max(500).optional(), force: z.boolean().optional(), idempotencyKey: S.idempotency }),
  wiki_writeback: z.object({
    workspaceId: S.id, spaceId: S.id, title: z.string().min(1).max(200),
    content: z.string().min(1).max(12000), topicId: S.optionalId,
    sourceRefs: z.array(S.id).max(20).optional(), idempotencyKey: S.idempotency
  }),
  wiki_lint: z.object({ spaceId: S.id })
};

type ToolName = keyof typeof schemas;

interface ToolDef {
  name: ToolName;
  description: string;
  scope: AgentScope;
  inputSchema: Record<string, unknown>;
  run: (c: McpContext, args: Record<string, unknown>) => Promise<unknown>;
}

/** Effective workspace for task tools: token binding > explicit arg > first membership. */
async function taskWorkspace(c: McpContext, explicit?: string): Promise<string> {
  const bound = c.get('agentWorkspaceId');
  if (bound) {
    if (explicit && explicit !== bound) throw new Error('Token is not allowed to access this workspace');
    return bound;
  }
  if (explicit) { await assertWorkspace(c, explicit); return explicit; }
  return getPrimaryWorkspaceId(user(c).id);
}

type SearchArgs = {
  workspaceId?: string;
  spaceId?: string;
  pageId?: string;
  query: string;
  limit?: number;
  intent?: 'current' | 'historical';
};

async function searchWorkspace(c: McpContext, args: SearchArgs): Promise<string> {
  const workspaceId = await taskWorkspace(c, args.workspaceId);
  if (args.spaceId) {
    const found = await rows<{ workspace_id: string }>(sql`
      SELECT workspace_id FROM spaces WHERE id = ${args.spaceId}::uuid LIMIT 1
    `);
    if (!found[0] || found[0].workspace_id !== workspaceId) throw new Error('Space not found');
    if (!(await canViewSpace(user(c).id, args.spaceId))) throw new Error('Forbidden');
  }
  if (args.pageId) {
    const found = await rows<{ workspace_id: string }>(sql`
      SELECT workspace_id FROM pages WHERE id = ${args.pageId}::uuid LIMIT 1
    `);
    if (!found[0] || found[0].workspace_id !== workspaceId) throw new Error('Page not found');
    if (!(await canViewPage(user(c).id, args.pageId))) throw new Error('Forbidden');
  }
  return workspaceId;
}

async function runSearch(
  c: McpContext,
  args: SearchArgs,
  mode: 'keyword' | 'vector' | 'hybrid'
) {
  const workspaceId = await searchWorkspace(c, args);
  return {
    results: await hybridSearch({
      userId: user(c).id,
      workspaceId,
      spaceId: args.spaceId,
      query: args.query,
      limit: args.limit ?? 10,
      mode,
      intent: args.intent ?? 'current',
      pageId: args.pageId
    })
  };
}

export const TOOLS: ToolDef[] = [
  // ------------------------------------------------------------ kb read
  {
    name: 'kb_list_workspaces', description: '列出可访问的知识库', scope: 'kb:read',
    inputSchema: obj({}),
    run: async (c) => {
      scopeOf(c, 'kb:read');
      const bound = c.get('agentWorkspaceId');
      const r = await rows(sql`
        SELECT w.id, w.name, wm.role FROM workspaces w
        JOIN workspace_members wm ON wm.workspace_id = w.id
        WHERE wm.user_id = ${user(c).id}::uuid ${bound ? sql`AND w.id = ${bound}::uuid` : sql``}
        ORDER BY w.created_at DESC
      `);
      return { workspaces: r };
    }
  },
  {
    name: 'kb_list_spaces', description: '列出某知识库下的空间（不含已归档）', scope: 'kb:read',
    inputSchema: obj({ workspaceId: str('workspace uuid') }, ['workspaceId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { workspaceId } = schemas.kb_list_spaces.parse(a);
      await assertWorkspace(c, workspaceId);
      const r = await rows(sql`
        SELECT s.id, s.name, s.space_kind AS kind, s.lifecycle_status AS status
        FROM spaces s JOIN space_members sm ON sm.space_id = s.id
        WHERE s.workspace_id = ${workspaceId}::uuid AND sm.user_id = ${user(c).id}::uuid
          AND s.lifecycle_status <> 'archived'
        ORDER BY s.created_at DESC
      `);
      return { spaces: r };
    }
  },
  {
    name: 'kb_get_tree', description: '读取空间的笔记目录树', scope: 'kb:read',
    inputSchema: obj({ spaceId: str('space uuid') }, ['spaceId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { spaceId } = schemas.kb_get_tree.parse(a);
      await workspaceOfSpace(c, spaceId);
      if (!(await canViewSpace(user(c).id, spaceId))) throw new Error('Forbidden');
      return { tree: await getPageTree(spaceId) };
    }
  },
  {
    name: 'kb_get_page', description: '读取单篇笔记全文', scope: 'kb:read',
    inputSchema: obj({ pageId: str('page uuid') }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { pageId } = schemas.kb_get_page.parse(a);
      await workspaceOfPage(c, pageId);
      const page = await getPageDetail(pageId);
      if (!page) throw new Error('Page not found');
      return { page };
    }
  },
  {
    name: 'kb_search_pages', description: '按标题/正文关键词搜索笔记', scope: 'kb:read',
    inputSchema: obj({ q: str('关键词'), workspaceId: str('可选，限定知识库'), limit: num('最多返回条数，默认 20') }, ['q']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { q, workspaceId, limit } = schemas.kb_search_pages.parse(a);
      const ws = await taskWorkspace(c, workspaceId);
      const r = await rows(sql`
        SELECT id, title, space_id, status, updated_at FROM pages
        WHERE workspace_id = ${ws}::uuid AND status = 'normal'
          AND (title ILIKE ${'%' + q + '%'} OR text_content ILIKE ${'%' + q + '%'})
        ORDER BY updated_at DESC LIMIT ${limit ?? 20}
      `);
      return { pages: r };
    }
  },
  {
    name: 'kb_search_fulltext', description: '全文检索（PostgreSQL tsvector + BM25 风格打分）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const args = schemas.kb_search_fulltext.parse(a);
      return { mode: 'keyword', ...await runSearch(c, args, 'keyword') };
    }
  },
  {
    name: 'kb_search_semantic', description: '向量语义检索（pgvector 余弦相似度）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const args = schemas.kb_search_semantic.parse(a);
      return { mode: 'vector', ...await runSearch(c, args, 'vector') };
    }
  },
  {
    name: 'kb_search_hybrid', description: '混合检索（BM25 + 向量，RRF 融合并做生命周期重排）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const args = schemas.kb_search_hybrid.parse(a);
      return { mode: 'hybrid', ...await runSearch(c, args, 'hybrid') };
    }
  },
  {
    name: 'kb_rag_ask', description: '基于知识库检索结果回答，返回带引用的答案并保存会话', scope: 'kb:read',
    inputSchema: obj({ ...SEARCH_PROPERTIES, extendedThinking: { type: 'boolean', description: '是否启用扩展思考标记' } }),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.kb_rag_ask.parse(a);
      const workspaceId = await searchWorkspace(c, v);
      const answer = await askRag({
        userId: user(c).id,
        workspaceId,
        spaceId: v.spaceId,
        query: v.query,
        limit: v.limit ?? 10,
        extendedThinking: v.extendedThinking ?? false,
        pageId: v.pageId
      });
      const [session] = await db.insert(ragSessions).values({
        workspaceId,
        spaceId: v.spaceId ?? null,
        userId: user(c).id,
        query: v.query,
        answer: answer.answer,
        citations: answer.citations
      }).returning();
      if (v.spaceId) {
        for (const citation of answer.citations) {
          if (citation.topicId) {
            await recordActivity({
              workspaceId, spaceId: v.spaceId, entityType: 'topic',
              entityId: citation.topicId, eventType: 'rag_citation', userId: user(c).id
            }).catch(() => {});
          }
        }
      }
      return { ...answer, sessionId: session?.id ?? null };
    }
  },
  // ------------------------------------------------------------ kb write
  {
    name: 'kb_create_page', description: '新建笔记', scope: 'kb:write',
    inputSchema: obj({ spaceId: str('space uuid'), title: str('标题'), contentJson: { type: 'object', description: 'ProseMirror JSON，可选' }, blocks: BLOCKS_JSON_SCHEMA, markdown: str('Markdown 原文（含 GFM 表格），可选；服务端自动转成 ProseMirror JSON，推荐用于导入'), parentPageId: str('父笔记 uuid，可选'), ...idem }, ['spaceId', 'title']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_create_page.parse(a);
      await workspaceOfSpace(c, v.spaceId);
      if (!(await canEditSpace(user(c).id, v.spaceId))) throw new Error('Forbidden');
      const contentJson = v.blocks
        ? { type: 'doc', content: toProseMirrorNodes(v.blocks) }
        : v.markdown
          ? markdownToProseMirror(v.markdown)
          : (v.contentJson ?? { type: 'doc', content: [] });
      assertContentSize(contentJson);
      const { page } = await createPage(user(c), {
        spaceId: v.spaceId, title: v.title,
        contentJson,
        textContent: v.blocks ? blocksText(v.blocks) : v.markdown ? docToPlainText(contentJson as { content: Record<string, unknown>[] }) : undefined,
        parentPageId: v.parentPageId ?? null
      } as never);
      return { page };
    }
  },
  {
    name: 'kb_update_page', description: '更新笔记标题/正文；必须带当前 contentVersion 做乐观锁', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), contentVersion: num('当前版本号'), title: str('新标题，可选'), contentJson: { type: 'object', description: '新正文，可选' }, markdown: str('Markdown 原文（含 GFM 表格），可选；服务端自动转成 ProseMirror JSON'), ...idem }, ['pageId', 'contentVersion']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_update_page.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const contentJson = v.markdown ? markdownToProseMirror(v.markdown) : v.contentJson;
      assertContentSize(contentJson);
      const r = await updatePage(user(c), v.pageId, {
        contentVersion: v.contentVersion,
        ...(v.title ? { title: v.title } : {}),
        ...(contentJson !== undefined ? { contentJson } : {})
      } as never);
      if (!r.ok) throw new Error(r.reason === 'conflict' ? 'Version conflict: re-read the page and retry' : r.reason);
      return { page: (r as { page: unknown }).page };
    }
  },
  {
    name: 'kb_upload_asset', description: '把图片/PDF/音视频等二进制资源（base64）上传到笔记附件，返回可嵌入的 src URL', scope: 'kb:write',
    inputSchema: obj({
      pageId: str('目标笔记 uuid'),
      fileName: str('文件名（含扩展名），如 diagram.png'),
      mimeType: str('MIME 类型，如 image/png'),
      base64: str('文件内容的 base64，可带 data: 前缀；最大约 10MB'),
      ...idem
    }, ['pageId', 'fileName', 'mimeType', 'base64']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_upload_asset.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const meta = await rows<{ workspace_id: string; space_id: string }>(
        sql`SELECT workspace_id, space_id FROM pages WHERE id=${v.pageId}::uuid LIMIT 1`
      );
      if (!meta[0]) throw new Error('Page not found');
      const clean = v.base64.replace(/\s/g, '').replace(/^data:[^,]+,/, '');
      const buffer = Buffer.from(clean, 'base64');
      try {
        const row = await storeAttachment({
          workspaceId: meta[0].workspace_id,
          spaceId: meta[0].space_id,
          pageId: v.pageId,
          uploaderId: user(c).id,
          fileName: v.fileName,
          mimeType: v.mimeType,
          buffer,
          maxBytes: 10 * 1024 * 1024
        });
        return {
          attachmentId: row.id,
          src: attachmentSrc(row.id),
          fileName: row.fileName,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
          hint: '把 src 填进 image 块，或 media 块的 src（可同时传 attachmentId）'
        };
      } catch (err) {
        if (err instanceof AttachmentError) throw new Error(`Upload failed: ${err.message}`);
        throw err;
      }
    }
  },
  {
    name: 'kb_insert_blocks', description: '向已有笔记插入富媒体块（图片/白板 Excalidraw/draw.io/Mermaid/网页嵌入/音视频附件等），自动处理乐观锁', scope: 'kb:write',
    inputSchema: obj({
      pageId: str('笔记 uuid'),
      blocks: BLOCKS_JSON_SCHEMA,
      position: { type: 'string', enum: ['start', 'end'], description: '默认 end；追加到文末或插到开头' },
      afterBlockId: str('可选：插入到指定块 id 之后（kb_get_page 返回的 attrs.id）'),
      contentVersion: num('可选：期望的当前版本号；不一致时返回 Version conflict'),
      ...idem
    }, ['pageId', 'blocks']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_insert_blocks.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const page = await getPageDetail(v.pageId) as {
        contentJson?: unknown; contentVersion?: number; textContent?: string
      } | null;
      if (!page) throw new Error('Page not found');
      if (v.contentVersion !== undefined && v.contentVersion !== page.contentVersion) {
        throw new Error('Version conflict: re-read the page and retry');
      }
      const doc = docFrom(page.contentJson);
      const nodes = toProseMirrorNodes(v.blocks);
      let index = v.position === 'start' ? 0 : doc.content.length;
      if (v.afterBlockId) {
        const found = doc.content.findIndex(
          (n) => (n.attrs as { id?: string } | undefined)?.id === v.afterBlockId
        );
        if (found < 0) throw new Error(`afterBlockId not found: ${v.afterBlockId}`);
        index = found + 1;
      }
      doc.content.splice(index, 0, ...nodes);
      assertContentSize(doc);
      const addedText = blocksText(v.blocks);
      const textContent = [page.textContent ?? '', addedText].filter(Boolean).join('\n');
      const r = await updatePage(user(c), v.pageId, {
        contentJson: doc,
        contentVersion: page.contentVersion,
        textContent
      } as never);
      if (!r.ok) throw new Error(r.reason === 'conflict' ? 'Version conflict: re-read the page and retry' : r.reason);
      return {
        pageId: v.pageId,
        inserted: nodes.length,
        index,
        contentVersion: (r.page as { contentVersion?: number } | undefined)?.contentVersion,
        blockIds: nodes.map((n) => (n.attrs as { id?: string } | undefined)?.id).filter(Boolean)
      };
    }
  },
  {
    name: 'kb_list_revisions', description: '列出笔记的历史版本（可用于回滚）', scope: 'kb:read',
    inputSchema: obj({ pageId: str('page uuid') }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const v = schemas.kb_list_revisions.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canViewPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      return { revisions: await listRevisions(v.pageId) };
    }
  },
  {
    name: 'kb_restore_revision', description: '把笔记回滚到指定历史版本', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), revisionId: str('revision uuid'), ...idem }, ['pageId', 'revisionId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_restore_revision.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const result = await restoreRevision(user(c), v.pageId, v.revisionId);
      if (!('page' in result)) throw new Error('Revision not found');
      return { page: result.page };
    }
  },
  {
    name: 'kb_delete_page', description: '删除笔记（软删）', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), ...idem }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const { pageId } = schemas.kb_delete_page.parse(a);
      await workspaceOfPage(c, pageId);
      if (!(await canEditPage(user(c).id, pageId))) throw new Error('Forbidden');
      await deletePage(pageId);
      return { ok: true };
    }
  },
  {
    name: 'kb_archive_page', description: '归档笔记（可从归档中心恢复）', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), ...idem }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const { pageId } = schemas.kb_archive_page.parse(a);
      await workspaceOfPage(c, pageId);
      if (!(await canEditPage(user(c).id, pageId))) throw new Error('Forbidden');
      await db.execute(sql`UPDATE pages SET status='archived', updated_at=now() WHERE id=${pageId}::uuid`);
      return { ok: true };
    }
  },
  {
    name: 'kb_unarchive_page', description: '恢复已归档笔记', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), ...idem }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const { pageId } = schemas.kb_unarchive_page.parse(a);
      await workspaceOfPage(c, pageId);
      if (!(await canEditPage(user(c).id, pageId))) throw new Error('Forbidden');
      await db.execute(sql`UPDATE pages SET status='normal', updated_at=now() WHERE id=${pageId}::uuid`);
      return { ok: true };
    }
  },
  {
    name: 'kb_move_page', description: '移动笔记（改父节点/跨空间/排序位置）', scope: 'kb:write',
    inputSchema: obj({ pageId: str('page uuid'), parentPageId: str('父笔记 uuid 或 null'), spaceId: str('目标空间 uuid'), position: num('同级排序位置'), ...idem }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_move_page.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      if (v.spaceId) {
        await workspaceOfSpace(c, v.spaceId);
        if (!(await canEditSpace(user(c).id, v.spaceId))) throw new Error('Forbidden: no edit access to target space');
      }
      if (v.parentPageId === v.pageId) throw new Error('A page cannot be its own parent');
      await db.execute(sql`
        UPDATE pages SET
          parent_page_id = ${v.parentPageId === undefined ? sql`parent_page_id` : v.parentPageId === null ? sql`NULL` : sql`${v.parentPageId}::uuid`},
          space_id = ${v.spaceId === undefined ? sql`space_id` : sql`${v.spaceId}::uuid`},
          position = ${v.position === undefined ? sql`position` : v.position},
          updated_at = now()
        WHERE id = ${v.pageId}::uuid
      `);
      return { ok: true, page: await getPageDetail(v.pageId) };
    }
  },
  {
    name: 'kb_create_space', description: '新建空间', scope: 'kb:write',
    inputSchema: obj({ workspaceId: str('workspace uuid'), name: str('空间名'), ...idem }, ['workspaceId', 'name']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_create_space.parse(a);
      await assertWorkspace(c, v.workspaceId);
      const r = await rows<{ id: string }>(sql`
        INSERT INTO spaces (workspace_id, name) VALUES (${v.workspaceId}::uuid, ${v.name}) RETURNING id
      `);
      const id = r[0].id;
      await db.execute(sql`INSERT INTO space_members (space_id, user_id, role) VALUES (${id}::uuid, ${user(c).id}::uuid, 'admin')`);
      return { space: { id, name: v.name, workspaceId: v.workspaceId } };
    }
  },
  {
    name: 'kb_rename_space', description: '重命名空间', scope: 'kb:write',
    inputSchema: obj({ spaceId: str('space uuid'), name: str('新名称'), ...idem }, ['spaceId', 'name']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_rename_space.parse(a);
      await workspaceOfSpace(c, v.spaceId);
      if (!(await canEditSpace(user(c).id, v.spaceId))) throw new Error('Forbidden');
      await db.execute(sql`UPDATE spaces SET name=${v.name}, updated_at=now() WHERE id=${v.spaceId}::uuid`);
      return { ok: true };
    }
  },
  {
    name: 'kb_archive_space', description: '归档空间（从侧栏隐藏，可恢复）', scope: 'kb:write',
    inputSchema: obj({ spaceId: str('space uuid'), ...idem }, ['spaceId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const { spaceId } = schemas.kb_archive_space.parse(a);
      await workspaceOfSpace(c, spaceId);
      if (!(await canEditSpace(user(c).id, spaceId))) throw new Error('Forbidden');
      await db.execute(sql`UPDATE spaces SET lifecycle_status='archived', archived_at=now(), updated_at=now() WHERE id=${spaceId}::uuid`);
      return { ok: true };
    }
  },
  // ------------------------------------------------------------ tasks read
  {
    name: 'tasks_list', description: '列出任务，可按状态/项目/时间窗口过滤；返回 camelCase 字段', scope: 'tasks:read',
    inputSchema: obj({
      workspaceId: str('可选；不传时使用 token 绑定的知识库，否则用户最早加入的知识库'),
      status: { type: 'string', enum: [...TASK_STATUSES], description: '任务状态' },
      projectId: str('项目 uuid'),
      from: str('ISO 8601 起始，如 2026-11-06T00:00:00Z'),
      to: str('ISO 8601 结束'),
      limit: num('最多返回条数，默认 100，上限 200')
    }),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_list.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      return { tasks: await listTasks({ userId: user(c).id, workspaceId: ws }, v) };
    }
  },
  {
    name: 'tasks_get', description: '读取单个任务（camelCase 字段，含 workspaceId/projectId）', scope: 'tasks:read',
    inputSchema: obj({ id: str('task uuid') }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const { id } = schemas.tasks_get.parse(a);
      const task = await getTask(id);
      if (!task) throw new Error('Task not found');
      await assertWorkspace(c, task.workspaceId);
      return { task };
    }
  },
  {
    name: 'tasks_list_projects', description: '列出项目', scope: 'tasks:read',
    inputSchema: obj({ workspaceId: str('可选') }),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_list_projects.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      return { projects: await listProjects({ userId: user(c).id, workspaceId: ws }) };
    }
  },
  {
    name: 'tasks_calendar', description: '按时间窗口查询日程（带时间的任务）', scope: 'tasks:read',
    inputSchema: obj({ from: str('ISO 8601 起始'), to: str('ISO 8601 结束'), workspaceId: str('可选') }, ['from', 'to']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_calendar.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      return { events: await listCalendar({ userId: user(c).id, workspaceId: ws }, v.from, v.to) };
    }
  },
  // ------------------------------------------------------------ tasks write
  {
    name: 'tasks_create', description: '新建任务（与 POST /api/tasks 共用 service；支持全部字段）', scope: 'tasks:write',
    inputSchema: obj({
      title: str('标题'),
      workspaceId: str('可选；不传时的默认规则见 tasks_list'),
      notes: str('备注'),
      status: { type: 'string', enum: [...TASK_STATUSES], default: 'inbox', description: '默认 inbox' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], default: 'none', description: '默认 none' },
      projectId: str('项目 uuid 或 null'), spaceId: str('空间 uuid 或 null'),
      dueDate: str('ISO 8601，如 2026-11-06T09:00:00Z'),
      startDate: str('ISO 8601'), endDate: str('ISO 8601'),
      recurrenceEndDate: str('ISO 8601'),
      position: num('排序，默认 0'),
      recurrenceUnit: { type: 'string', enum: [...TASK_RECURRENCE_UNITS] },
      recurrenceInterval: num('重复间隔，正整数'),
      progress: num('0-100，默认 0'), estimatedDuration: num('预计时长（分钟）'),
      context: str('GTD 情境，如 @computer'),
      tags: { type: 'array', items: { type: 'string' } },
      dependencies: { type: 'array', items: { type: 'string' }, description: '依赖的任务 uuid 数组' },
      isAllDay: { type: 'boolean', default: false },
      parentTaskId: str('父任务 uuid 或 null'),
      ...idem
    }, ['title']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_create.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      if (v.projectId) {
        const p = await rows(sql`SELECT id FROM projects WHERE id=${v.projectId}::uuid AND workspace_id=${ws}::uuid LIMIT 1`);
        if (!p[0]) throw new Error('projectId does not belong to this workspace');
      }
      return { task: await createTask({ userId: user(c).id, workspaceId: ws }, v) };
    }
  },
  {
    name: 'tasks_update', description: '更新任务任意字段（与 PATCH /api/tasks/:id 共用 service）', scope: 'tasks:write',
    inputSchema: obj({
      id: str('task uuid'), title: str('新标题'), notes: str('备注'),
      status: { type: 'string', enum: [...TASK_STATUSES] },
      priority: { type: 'string', enum: [...TASK_PRIORITIES] },
      progress: num('0-100'), estimatedDuration: num('预计时长（分钟）'),
      projectId: str('项目 uuid 或 null'), spaceId: str('空间 uuid 或 null'),
      dueDate: str('ISO 8601'), startDate: str('ISO 8601'), endDate: str('ISO 8601'),
      completedAt: str('ISO 8601 或 null'),
      recurrenceUnit: { type: 'string', enum: [...TASK_RECURRENCE_UNITS] },
      recurrenceInterval: num('重复间隔'), recurrenceEndDate: str('ISO 8601'),
      context: str('GTD 情境'), tags: { type: 'array', items: { type: 'string' } },
      dependencies: { type: 'array', items: { type: 'string' } },
      isAllDay: { type: 'boolean' }, position: num('排序'), parentTaskId: str('父任务 uuid 或 null'),
      ...idem
    }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_update.parse(a);
      const ws = await taskGuard(c, v.id);
      const task = await patchTask(v.id, { userId: user(c).id, workspaceId: ws }, v);
      if (!task) throw new Error('Task not found');
      return { task };
    }
  },
  {
    name: 'tasks_move', description: '移动任务：改状态/项目/时间/排序（tasks_update 的语义别名）', scope: 'tasks:write',
    inputSchema: obj({
      id: str('task uuid'),
      status: { type: 'string', enum: [...TASK_STATUSES] },
      projectId: str('项目 uuid 或 null'),
      startDate: str('ISO 8601'), endDate: str('ISO 8601'),
      position: num('排序'), ...idem
    }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_move.parse(a);
      const ws = await taskGuard(c, v.id);
      if (v.projectId) {
        const p = await rows(sql`SELECT id FROM projects WHERE id=${v.projectId}::uuid AND workspace_id=${ws}::uuid LIMIT 1`);
        if (!p[0]) throw new Error('projectId does not belong to this workspace');
      }
      const task = await patchTask(v.id, { userId: user(c).id, workspaceId: ws }, v);
      if (!task) throw new Error('Task not found');
      return { task };
    }
  },
  {
    name: 'tasks_delete', description: '删除任务', scope: 'tasks:write',
    inputSchema: obj({ id: str('task uuid'), ...idem }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const { id } = schemas.tasks_delete.parse(a);
      const ws = await taskGuard(c, id);
      await deleteTask(id, { userId: user(c).id, workspaceId: ws });
      return { ok: true };
    }
  },
  {
    name: 'tasks_complete', description: '标记任务完成（status=done, progress=100）', scope: 'tasks:write',
    inputSchema: obj({ id: str('task uuid'), ...idem }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const { id } = schemas.tasks_complete.parse(a);
      const ws = await taskGuard(c, id);
      const task = await completeTask(id, { userId: user(c).id, workspaceId: ws });
      if (!task) throw new Error('Task not found');
      return { task };
    }
  },
  {
    name: 'calendar_get_feed_url', description: '返回 CalDAV 与 .ics 订阅地址', scope: 'calendar:read',
    inputSchema: obj({ workspaceId: str('可选') }),
    run: async (c, a) => {
      scopeOf(c, 'calendar:read');
      const v = schemas.calendar_get_feed_url.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
      return {
        caldavUrl: `${base}/caldav/${user(c).id}/calendars/${ws}/`,
        icsUrl: `${base}/caldav/${user(c).id}/calendars/${ws}/feed.ics`,
        hint: 'CalDAV 客户端用 Agent Token 作为密码（Basic）或在 Authorization 头传 Bearer'
      };
    }
  },
  // ------------------------------------------------------------ external AI jobs
  {
    name: 'ai_get_mode', description: '查看 AI 整理执行方式：internal（服务端接口）/ external（桌面智能体）', scope: 'ai:claim',
    inputSchema: obj({}),
    run: async (c) => {
      scopeOf(c, 'ai:claim');
      return { ...(await getExternalMode()), hint: '仅 external 模式会产生 ai 作业' };
    }
  },
  {
    name: 'ai_list_jobs', description: '列出待处理的外部 AI 作业（external.*，pending/running）', scope: 'ai:claim',
    inputSchema: obj({}),
    run: async (c) => {
      scopeOf(c, 'ai:claim');
      schemas.ai_list_jobs.parse({});
      return { jobs: await listExternalJobs(aiActor(c)) };
    }
  },
  {
    name: 'ai_claim_job', description: '领取一个外部 AI 作业（10 分钟租约，无作业返回 null）', scope: 'ai:claim',
    inputSchema: obj({ ...idem }),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      schemas.ai_claim_job.parse(a);
      return { job: await claimExternalJob(aiActor(c)) };
    }
  },
  {
    name: 'ai_get_job_payload', description: '取作业原文与提示词、outputSchema；页面版本变化返回 409 语义错误', scope: 'ai:claim',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_get_job_payload.parse(a);
      return await getExternalJobPayload(aiActor(c), v.jobId);
    }
  },
  {
    name: 'ai_get_job_result', description: '读取该作业最近一次提交的结构化结果', scope: 'ai:claim',
    inputSchema: obj({ jobId: str('job uuid') }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_get_job_result.parse(a);
      return { result: await getExternalJobResult(v.jobId) };
    }
  },
  {
    name: 'ai_submit_result', description: '提交摘要/主题候选/论断/标签；服务端校验后写入笔记 AI 档案与 LLM Wiki 候选', scope: 'ai:submit',
    inputSchema: obj({
      jobId: str('job uuid'),
      result: {
        type: 'object',
        description: '结构化结果：summary(≤4000字), topics[{title,summary,confidence}], claims[], tags[]；topics 必填',
        properties: {
          summary: str('笔记摘要'),
          topics: { type: 'array', items: { type: 'object', properties: { title: str('主题名'), summary: str('简述'), confidence: num('0-1') }, required: ['title'] } },
          claims: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['topics']
      },
      ...idem
    }, ['jobId', 'result']),
    run: async (c, a) => {
      scopeOf(c, 'ai:submit');
      const v = schemas.ai_submit_result.parse(a);
      return await submitExternalResult(aiActor(c), v.jobId, v.result);
    }
  },
  {
    name: 'ai_fail_job', description: '标记作业失败并放回 pending 供重试', scope: 'ai:submit',
    inputSchema: obj({ jobId: str('job uuid'), reason: str('失败原因'), ...idem }, ['jobId']),
    run: async (c, a) => {
      scopeOf(c, 'ai:submit');
      const v = schemas.ai_fail_job.parse(a);
      return await failExternalJob(aiActor(c), v.jobId, v.reason ?? 'agent failed');
    }
  },
  {
    name: 'ai_reindex', description: '补排外部 AI 作业；force=true 可用新版提示词重新整理已完成的笔记', scope: 'ai:claim',
    inputSchema: obj({ workspaceId: str('可选，限定知识库'), limit: num('最多排队数，默认 100'), force: { type: 'boolean', description: '为 true 时重新排队已有成功结果的笔记（用于应用新版提取规则）' }, ...idem }),
    run: async (c, a) => {
      scopeOf(c, 'ai:claim');
      const v = schemas.ai_reindex.parse(a);
      return { queued: await reindexExternalJobs(aiActor(c), v.workspaceId, v.limit ?? 100, v.force ?? false) };
    }
  },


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
      if (!(await canViewSpace(user(c).id, v.spaceId))) throw new Error('Forbidden');
      return await lintWiki(v.spaceId);
    }
  },
];

async function taskGuard(c: McpContext, taskId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM tasks WHERE id=${taskId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Task not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}

export function toolDescriptors() {
  return TOOLS.map((t) => ({
    name: t.name, description: t.description, inputSchema: t.inputSchema
  }));
}

export async function callTool(c: McpContext, name: string, args: Record<string, unknown>) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const payload = args ?? {};
  if (payload.dryRun === true) {
    const { dryRun: _dry, ...rest } = payload;
    const validated = schemas[tool.name].parse(rest);
    return {
      dryRun: true, tool: name, validated,
      note: '参数校验通过；未执行写操作，未产生任何实体'
    };
  }
  return tool.run(c, payload);
}
