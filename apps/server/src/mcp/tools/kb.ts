import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { markdownToProseMirror, proseMirrorToMarkdown, hasComplexBlocks } from '../../utils/markdown';
import { assertHtmlBlockSizes, extractTextFromProseMirrorJson } from '../../utils/text';
import {
  createPage, updatePage, deletePage, getPageDetail, getPageTree,
  listRevisions, restoreRevision
} from '../../services/page.service';
import { canViewSpace, canEditSpace, canEditPage, canViewPage, getReadableSpaceIds } from '../../services/permission.service';
import { askRag, RagScopeError, resolveRagScope } from '../../services/rag.service';
import { ragSessions } from '@zhipane/db';
import { recordActivity } from '../../services/activity.service';
import { AttachmentError, attachmentSrc, storeAttachment } from '../../services/attachments.service';
import {
  blockSchema, toProseMirrorNodes, blocksText, docFrom, BLOCKS_JSON_SCHEMA
} from '../blocks';
import {
  obj, str, num, idem, S, searchArgs, SEARCH_PROPERTIES,
  type ToolDef, rows, user, assertWorkspace,
  workspaceOfSpace, workspaceOfPage, assertContentSize, scopeOf,
  taskWorkspace, searchWorkspace, runSearch,
  delegate,
} from './_shared';

export const kbSchemas = {
  kb_list_workspaces: z.object({}),
  kb_list_spaces: z.object({ workspaceId: S.id }),
  kb_get_tree: z.object({ spaceId: S.id }),
  kb_get_page: z.object({ pageId: S.id, includeMarkdown: z.boolean().optional().default(true) }),
  kb_list_revisions: z.object({ pageId: S.id }),
  kb_restore_revision: z.object({
    pageId: S.id, revisionId: S.id,
    expectedContentVersion: z.number().int().positive().optional(),
    idempotencyKey: S.idempotency
  }),
  kb_search_pages: z.object({ q: z.string().min(1).max(200), workspaceId: S.id.optional(), limit: z.number().int().min(1).max(50).optional() }),
  kb_search_fulltext: searchArgs,
  kb_search_semantic: searchArgs,
  kb_search_hybrid: searchArgs,
  kb_rag_ask: searchArgs.extend({ extendedThinking: z.boolean().optional() })
    .refine((v) => !!v.spaceId, { message: 'spaceId is required for RAG' }),
  kb_create_page: z.object({ spaceId: S.id, title: S.text, contentJson: z.unknown().optional(), blocks: z.array(blockSchema).max(50).optional(), markdown: z.string().min(1).max(8 * 1024 * 1024).optional(), parentPageId: S.optionalId, idempotencyKey: S.idempotency }),
  kb_upload_asset: z.object({ pageId: S.id, fileName: z.string().min(1).max(200), mimeType: z.string().min(1).max(120), base64: z.string().min(1).max(14_000_000), idempotencyKey: S.idempotency }),
  kb_insert_blocks: z.object({ pageId: S.id, blocks: z.array(blockSchema).min(1).max(50), position: z.enum(['start', 'end']).optional(), afterBlockId: z.string().max(64).optional(), contentVersion: z.number().int().optional(), idempotencyKey: S.idempotency }),
  kb_update_page: z.object({
    pageId: S.id, contentVersion: z.number().int(), title: z.string().min(1).max(500).optional(),
    contentJson: z.unknown().optional(), blocks: z.array(blockSchema).max(50).optional(),
    markdown: z.string().min(1).max(8 * 1024 * 1024).optional(), forceOverwrite: z.boolean().optional(),
    idempotencyKey: S.idempotency
  }),
  kb_delete_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_archive_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_unarchive_page: z.object({ pageId: S.id, idempotencyKey: S.idempotency }),
  kb_move_page: z.object({ pageId: S.id, parentPageId: z.string().uuid().nullable().optional(), spaceId: S.id.optional(), position: z.number().int().optional(), idempotencyKey: S.idempotency }),
  kb_create_space: z.object({ workspaceId: S.id, name: S.text, idempotencyKey: S.idempotency }),
  kb_rename_space: z.object({ spaceId: S.id, name: S.text, idempotencyKey: S.idempotency }),
  kb_archive_space: z.object({ spaceId: S.id, idempotencyKey: S.idempotency }),
};

const schemas = kbSchemas as Record<string, z.ZodTypeAny>;
export const kbTools: ToolDef[] = [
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
    name: 'kb_get_page', description: '读取单篇笔记全文（默认同时返回 contentJson 与等价 markdown）', scope: 'kb:read',
    inputSchema: obj({
      pageId: str('page uuid'),
      includeMarkdown: { type: 'boolean', description: '默认 true；设为 false 可省略 markdown 字段' }
    }, ['pageId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { pageId, includeMarkdown } = schemas.kb_get_page.parse(a);
      await workspaceOfPage(c, pageId);
      if (!(await canViewPage(user(c).id, pageId))) throw new Error('Forbidden');
      const page = await getPageDetail(pageId);
      if (!page) throw new Error('Page not found');
      return {
        page,
        ...(includeMarkdown
          ? { markdown: proseMirrorToMarkdown((page as { contentJson?: unknown }).contentJson) }
          : {})
      };
    }
  },
  {
    name: 'kb_search_pages', description: '按标题/正文关键词搜索笔记', scope: 'kb:read',
    inputSchema: obj({ q: str('关键词'), workspaceId: str('可选，限定知识库'), limit: num('最多返回条数，默认 20') }, ['q']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const { q, workspaceId, limit } = schemas.kb_search_pages.parse(a);
      const ws = await taskWorkspace(c, workspaceId);
      // Fix: substring search used to filter only by workspace, leaking pages
      // from spaces the caller cannot view. Restrict to readable spaces.
      const readable = await getReadableSpaceIds(user(c).id, ws);
      if (!readable.length) return { pages: [] };
      const r = await rows(sql`
        SELECT id, title, space_id, status, updated_at FROM pages
        WHERE workspace_id = ${ws}::uuid AND status = 'normal'
          AND space_id IN (${sql.join(readable.map((id) => sql`${id}::uuid`), sql`, `)})
          AND (title ILIKE ${'%' + q + '%'} OR text_content ILIKE ${'%' + q + '%'})
        ORDER BY updated_at DESC LIMIT ${limit ?? 20}
      `);
      return { pages: r };
    }
  },
  {
    name: 'kb_search_fulltext', description: '全文检索（PostgreSQL tsvector + BM25 风格打分）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES, ['query']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const args = schemas.kb_search_fulltext.parse(a);
      return { mode: 'keyword', ...await runSearch(c, args, 'keyword') };
    }
  },
  {
    name: 'kb_search_semantic', description: '向量语义检索（pgvector 余弦相似度）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES, ['query']),
    run: async (c, a) => {
      scopeOf(c, 'kb:read');
      const args = schemas.kb_search_semantic.parse(a);
      return { mode: 'vector', ...await runSearch(c, args, 'vector') };
    }
  },
  {
    name: 'kb_search_hybrid', description: '混合检索（BM25 + 向量，RRF 融合并做生命周期重排）', scope: 'kb:read',
    inputSchema: obj(SEARCH_PROPERTIES, ['query']),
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
      let scope;
      try {
        scope = await resolveRagScope({
          userId: user(c).id, workspaceId, spaceId: v.spaceId, pageId: v.pageId
        });
      } catch (err) {
        if (err instanceof RagScopeError) throw new Error(err.message);
        throw err;
      }
      const answer = await askRag({
        userId: user(c).id,
        workspaceId,
        ...scope,
        query: v.query,
        limit: v.limit ?? 10,
        extendedThinking: v.extendedThinking ?? false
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
      assertHtmlBlockSizes(contentJson);
      const { page } = await createPage(user(c), {
        spaceId: v.spaceId, title: v.title,
        contentJson,
        textContent: v.blocks ? blocksText(v.blocks) : v.markdown ? extractTextFromProseMirrorJson(contentJson) : undefined,
        parentPageId: v.parentPageId ?? null
      } as never);
      return { page };
    }
  },
  {
    name: 'kb_update_page', description: '更新笔记标题/正文；必须带当前 contentVersion 做乐观锁。可用 blocks / markdown / contentJson 写入；仅传 markdown 且目标页含富块时需 forceOverwrite=true', scope: 'kb:write',
    inputSchema: obj({
      pageId: str('page uuid'), contentVersion: num('当前版本号'), title: str('新标题，可选'),
      contentJson: { type: 'object', description: '新正文（结构化 ProseMirror JSON），可选' },
      blocks: BLOCKS_JSON_SCHEMA,
      markdown: str('Markdown 原文（含 GFM 表格），可选；服务端自动转成 ProseMirror JSON'),
      forceOverwrite: { type: 'boolean', description: '目标页含 excalidraw/table/mermaid 等富块时，确认用 markdown 覆盖整个正文' },
      ...idem
    }, ['pageId', 'contentVersion']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_update_page.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      // A markdown-only overwrite cannot faithfully round-trip rich blocks.
      // Refuse it unless the caller explicitly opts in, and point them at the
      // append/structured alternatives instead of silently destroying content.
      const onlyMarkdown = !!v.markdown && !v.blocks && v.contentJson === undefined;
      if (onlyMarkdown && !v.forceOverwrite) {
        const current = await getPageDetail(v.pageId) as { contentJson?: unknown } | null;
        if (current && hasComplexBlocks(current.contentJson)) {
          throw new Error('Target page contains rich/complex blocks (e.g. excalidraw/table/mermaid). Use kb_insert_blocks to append, pass structured blocks/contentJson, or set forceOverwrite=true.');
        }
      }
      const contentJson = v.blocks
        ? { type: 'doc', content: toProseMirrorNodes(v.blocks) }
        : v.markdown ? markdownToProseMirror(v.markdown) : v.contentJson;
      assertContentSize(contentJson);
      assertHtmlBlockSizes(contentJson);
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
      assertHtmlBlockSizes({ type: 'doc', content: nodes });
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
    inputSchema: obj({
      pageId: str('page uuid'), revisionId: str('revision uuid'),
      expectedContentVersion: num('客户端看到的内容版本（可选；缺省时由服务端读取）'), ...idem
    }, ['pageId', 'revisionId']),
    run: async (c, a) => {
      scopeOf(c, 'kb:write');
      const v = schemas.kb_restore_revision.parse(a);
      await workspaceOfPage(c, v.pageId);
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const expected = v.expectedContentVersion ?? (await getPageDetail(v.pageId))?.contentVersion;
      if (!expected) throw new Error('Page not found');
      const result = await restoreRevision(user(c), v.pageId, v.revisionId, expected);
      if (!('page' in result)) {
        throw new Error(result.reason === 'conflict'
          ? `Version conflict: current version is ${result.serverVersion}`
          : 'Revision not found');
      }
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
      // Same-space moves only; the shared service rejects cross-space /
      // cross-workspace moves and self/descendant cycles before any write.
      const result = await updatePage(user(c), v.pageId, {
        ...(v.parentPageId !== undefined ? { parentPageId: v.parentPageId } : {}),
        ...(v.spaceId !== undefined ? { spaceId: v.spaceId } : {}),
        ...(v.position !== undefined ? { position: v.position } : {})
      });
      if (!result.ok) throw new Error(result.reason === 'bad_parent'
        ? 'Target parent is invalid or would create a cycle'
        : result.reason === 'cross_space_moves_disabled'
          ? 'Cross-space / cross-workspace moves are disabled'
          : `Move failed: ${result.reason}`);
      return { ok: true, page: result.page };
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
];

// ---------------------------------------------------------- canonical surface (10 tools)
export const kbPublicSchemas = {
  kb_browse: z.object({
    target: z.enum(['workspaces', 'spaces', 'tree']).default('workspaces'),
    workspaceId: S.id.optional(), spaceId: S.optionalId
  }).refine((v) => v.target !== 'spaces' || !!v.workspaceId, {
    message: 'target=spaces requires workspaceId'
  }).refine((v) => v.target !== 'tree' || !!v.spaceId, {
    message: 'target=tree requires spaceId'
  }),
  kb_get_page: z.object({
    pageId: S.id,
    view: z.enum(['detail', 'revisions']).default('detail'),
    includeMarkdown: z.boolean().default(true)
  }),
  kb_search: z.object({
    query: z.string().min(1).max(1000),
    mode: z.enum(['hybrid', 'fulltext', 'semantic', 'substring']).default('hybrid'),
    workspaceId: S.id.optional(), spaceId: S.optionalId, pageId: S.optionalId,
    limit: z.number().int().min(1).max(50).optional(),
    intent: z.enum(['current', 'historical']).optional()
  }),
  kb_manage_page: z.object({
    action: z.enum(['move', 'archive', 'unarchive', 'delete', 'restore_revision']),
    pageId: S.id,
    parentPageId: z.string().uuid().nullable().optional(),
    spaceId: S.id.optional(), position: z.number().int().optional(),
    revisionId: S.id.optional(), expectedContentVersion: z.number().int().positive().optional(),
    idempotencyKey: S.idempotency
  }).refine((v) => v.action !== 'restore_revision' || !!v.revisionId, {
    message: 'action=restore_revision requires revisionId'
  }),
  kb_manage_space: z.object({
    action: z.enum(['create', 'rename', 'archive']),
    workspaceId: S.id.optional(), spaceId: S.id.optional(),
    name: S.text.optional(), idempotencyKey: S.idempotency
  }).refine(
    (v) => v.action === 'create' ? !!v.workspaceId && !!v.name : !!v.spaceId,
    { message: 'create requires workspaceId+name; rename/archive require spaceId' }
  ),
  kb_rag_ask: kbSchemas.kb_rag_ask,
  kb_create_page: kbSchemas.kb_create_page,
  kb_update_page: kbSchemas.kb_update_page,
  kb_insert_blocks: kbSchemas.kb_insert_blocks,
  kb_upload_asset: kbSchemas.kb_upload_asset
};

export const kbPublicTools: ToolDef[] = [
  {
    name: 'kb_browse', scope: 'kb:read',
    description: '浏览知识库结构：target=workspaces(工作区列表)/spaces(空间列表)/tree(目录树)',
    inputSchema: obj({
      target: { type: 'string', enum: ['workspaces', 'spaces', 'tree'], description: '默认 workspaces' },
      workspaceId: str('target=spaces 时必填'), spaceId: str('target=tree 时必填')
    }, ['target']),
    run: async (c, a) => {
      const v = kbPublicSchemas.kb_browse.parse(a);
      const args = v.target === 'tree' ? { spaceId: v.spaceId } : { workspaceId: v.workspaceId };
      const name = { workspaces: 'kb_list_workspaces', spaces: 'kb_list_spaces', tree: 'kb_get_tree' }[v.target];
      return { target: v.target, ...(await delegate(kbTools, name).run(c, args)) as object };
    }
  },
  {
    name: 'kb_get_page', scope: 'kb:read',
    description: '读取笔记详情或历史版本：view=detail(默认，含正文)/revisions(仅版本列表，零正文开销)',
    inputSchema: obj({
      pageId: str('page uuid'),
      view: { type: 'string', enum: ['detail', 'revisions'], description: '默认 detail' },
      includeMarkdown: { type: 'boolean', description: 'detail 模式下是否返回 markdown，默认 true' }
    }, ['pageId']),
    run: async (c, a) => {
      const v = kbPublicSchemas.kb_get_page.parse(a);
      return v.view === 'revisions'
        ? delegate(kbTools, 'kb_list_revisions').run(c, { pageId: v.pageId })
        : delegate(kbTools, 'kb_get_page').run(c, { pageId: v.pageId, includeMarkdown: v.includeMarkdown });
    }
  },
  {
    name: 'kb_search', scope: 'kb:read',
    description: '统一检索：mode=hybrid(混合RRF,默认)/fulltext(全文)/semantic(向量)/substring(标题正文子串)',
    inputSchema: obj({
      ...SEARCH_PROPERTIES,
      query: str('检索问题或关键词，1-1000 字'),
      mode: { type: 'string', enum: ['hybrid', 'fulltext', 'semantic', 'substring'], description: '默认 hybrid' }
    }, ['query']),
    run: async (c, a) => {
      const v = kbPublicSchemas.kb_search.parse(a);
      const names = {
        hybrid: 'kb_search_hybrid', fulltext: 'kb_search_fulltext',
        semantic: 'kb_search_semantic', substring: 'kb_search_pages'
      } as const;
      const args = v.mode === 'substring'
        ? { q: v.query, workspaceId: v.workspaceId, limit: v.limit }
        : { query: v.query, workspaceId: v.workspaceId, spaceId: v.spaceId, pageId: v.pageId, limit: v.limit, intent: v.intent };
      return { ...(await delegate(kbTools, names[v.mode]).run(c, args)) as object, mode: v.mode };
    }
  },
  delegate(kbTools, 'kb_rag_ask'),
  delegate(kbTools, 'kb_create_page'),
  delegate(kbTools, 'kb_update_page'),
  delegate(kbTools, 'kb_insert_blocks'),
  delegate(kbTools, 'kb_upload_asset'),
  {
    name: 'kb_manage_page', scope: 'kb:write',
    description: '笔记生命周期：action=move/archive/unarchive/delete/restore_revision',
    inputSchema: obj({
      action: { type: 'string', enum: ['move', 'archive', 'unarchive', 'delete', 'restore_revision'] },
      pageId: str('page uuid'), parentPageId: str('父笔记 uuid 或 null'),
      spaceId: str('目标空间 uuid'), position: num('排序位置'),
      revisionId: str('action=restore_revision 时的 revision uuid'),
      expectedContentVersion: num('action=restore_revision 时的客户端内容版本（可选）'), ...idem
    }, ['action', 'pageId']),
    run: async (c, a) => {
      const v = kbPublicSchemas.kb_manage_page.parse(a);
      const names = {
        move: 'kb_move_page', archive: 'kb_archive_page', unarchive: 'kb_unarchive_page',
        delete: 'kb_delete_page', restore_revision: 'kb_restore_revision'
      } as const;
      return { action: v.action, ...(await delegate(kbTools, names[v.action]).run(c, v)) as object };
    }
  },
  {
    name: 'kb_manage_space', scope: 'kb:write',
    description: '空间管理：action=create/rename/archive',
    inputSchema: obj({
      action: { type: 'string', enum: ['create', 'rename', 'archive'] },
      workspaceId: str('create 必填'), spaceId: str('rename/archive 必填'),
      name: str('create/rename 必填'), ...idem
    }, ['action']),
    run: async (c, a) => {
      const v = kbPublicSchemas.kb_manage_space.parse(a);
      const names = { create: 'kb_create_space', rename: 'kb_rename_space', archive: 'kb_archive_space' } as const;
      return { action: v.action, ...(await delegate(kbTools, names[v.action]).run(c, v)) as object };
    }
  }
];
