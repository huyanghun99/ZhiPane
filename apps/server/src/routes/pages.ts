import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { MAX_CONTENT_JSON_BYTES, CONTENT_TOO_LARGE_MESSAGE, contentJsonTooLarge } from '../services/page-limits';
import { zValidator } from '@hono/zod-validator';
import { taskCreateSchema } from '../services/task-write.service';
import {
  listTasksByPage, createTaskFromPage, TaskLinkError
} from '../services/task-link.service';
import { createTaskFromBlock, TaskSourceError } from '../services/task-source.service';
import { createPageSchema, updatePageSchema, restoreRevisionSchema } from '@zhipane/shared';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { canEditPage, canEditSpace, canViewPage, canViewSpace, canViewWorkspace } from '../services/permission.service';
import { db } from '../db/client';
import { eq, sql } from 'drizzle-orm';
import { pages, pageAiProfiles, llmSuggestions } from '@zhipane/db';
import {
  createPage,
  deletePage,
  getPageDetail,
  getPageTree,
  listPagesLight,
  listDeletedPages,
  listRevisions,
  purgeDeletedPage,
  restoreDeletedPage,
  restoreRevision,
  updatePage
} from '../services/page.service';

export const pageRoutes = new Hono<AppEnv>();
pageRoutes.use('*', authMiddleware);

// Lightweight list: NO contentJson / textContent. Full body only via GET /:id.
pageRoutes.get('/', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.query('spaceId');
  if (!spaceId) return c.json({ error: 'spaceId is required' }, 400);
  if (!(await canViewSpace(user.id, spaceId))) return c.json({ error: 'Forbidden' }, 403);
  const pages = await listPagesLight(spaceId);
  return c.json({ pages });
});

// Workspace-scoped list of archived notes for the Archive Center. Must be
// registered BEFORE GET /:pageId or "archived" would be parsed as an id.
pageRoutes.get('/archived', async (c) => {
  const user = c.get('user');
  const workspaceId = c.req.query('workspaceId');
  if (!workspaceId || !/^[0-9a-f-]{36}$/i.test(workspaceId)) {
    return c.json({ error: 'valid workspaceId is required' }, 400);
  }
  const rows = await db.execute(sql`
    SELECT p.id, p.title, p.icon, p.space_id AS "spaceId", s.name AS "spaceName",
           p.updated_at AS "updatedAt"
    FROM pages p
    JOIN spaces s ON s.id = p.space_id
    JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${user.id}
    WHERE p.workspace_id = ${workspaceId}::uuid AND p.status = 'archived'
    ORDER BY p.updated_at DESC
  `);
  return c.json({ pages: rows.rows });
});

// Favorites (cross-device). Must be registered before GET /:pageId.
pageRoutes.get('/favorites', async (c) => {
  const user = c.get('user');
  const rows = await db.execute(sql`
    SELECT uf.page_id AS "pageId"
    FROM user_favorites uf
    JOIN pages p ON p.id = uf.page_id AND p.deleted_at IS NULL
    WHERE uf.user_id = ${user.id}::uuid
  `);
  return c.json({ favorites: rows.rows.map((r) => r.pageId) });
});

pageRoutes.post('/:pageId/favorite', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const [row] = await db.select({ spaceId: pages.spaceId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!(await canViewSpace(user.id, row.spaceId))) return c.json({ error: 'Forbidden' }, 403);
  await db.execute(sql`
    INSERT INTO user_favorites (user_id, page_id)
    VALUES (${user.id}::uuid, ${pageId}::uuid)
    ON CONFLICT DO NOTHING
  `);
  return c.json({ ok: true, favorite: true });
});

pageRoutes.delete('/:pageId/favorite', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  await db.execute(sql`
    DELETE FROM user_favorites
    WHERE user_id = ${user.id}::uuid AND page_id = ${pageId}::uuid
  `);
  return c.json({ ok: true, favorite: false });
});

// Recycle bin. Must be registered before GET /:pageId.
pageRoutes.get('/deleted', async (c) => {
  const user = c.get('user');
  const workspaceId = c.req.query('workspaceId');
  if (!workspaceId || !/^[0-9a-f-]{36}$/i.test(workspaceId)) {
    return c.json({ error: 'valid workspaceId is required' }, 400);
  }
  if (!(await canViewWorkspace(user.id, workspaceId))) return c.json({ error: 'Forbidden' }, 403);
  return c.json({ pages: await listDeletedPages(workspaceId, user.id) });
});

pageRoutes.post('/deleted/:pageId/restore', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const [row] = await db.select({ spaceId: pages.spaceId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!(await canEditSpace(user.id, row.spaceId))) return c.json({ error: 'Forbidden' }, 403);
  await restoreDeletedPage(pageId);
  return c.json({ ok: true });
});

pageRoutes.post('/deleted/:pageId/purge', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const [row] = await db.select({ spaceId: pages.spaceId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!(await canEditSpace(user.id, row.spaceId))) return c.json({ error: 'Forbidden' }, 403);
  await purgeDeletedPage(pageId);
  return c.json({ ok: true });
});

// -------------------------------------------------------- page ↔ task links
const pageTaskInput = taskCreateSchema.omit({ workspaceId: true }).pick({
  title: true, status: true, priority: true, projectId: true, dueDate: true
});

function taskLinkError(c: Context, err: unknown) {
  if (err instanceof TaskLinkError) return c.json({ error: err.message }, err.status);
  if (err instanceof TaskSourceError) return c.json({ error: err.message }, err.status);
  throw err;
}

pageRoutes.get('/:pageId/tasks', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const [page] = await db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return c.json({ error: 'Not found' }, 404);
  // Reading task links follows page read permission, not just workspace membership.
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  try {
    return c.json({ tasks: await listTasksByPage(page.workspaceId, pageId, user.id) });
  } catch (err) { return taskLinkError(c, err); }
});

pageRoutes.post('/:pageId/tasks', zValidator('json', pageTaskInput), async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const [page] = await db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return c.json({ error: 'Not found' }, 404);
  // Creating a task from a whole page requires edit permission on that page.
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  try {
    const task = await createTaskFromPage(page.workspaceId, pageId, c.req.valid('json'), user.id);
    return c.json({ task }, 201);
  } catch (err) { return taskLinkError(c, err); }
});

const fromBlockInput = z.object({
  sourceBlockId: z.string().uuid(),
  contentVersion: z.number().int().positive()
});

pageRoutes.post('/:pageId/tasks/from-block', zValidator('json', fromBlockInput), async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const { sourceBlockId, contentVersion } = c.req.valid('json');
  try {
    const result = await createTaskFromBlock({ userId: user.id, pageId, sourceBlockId, contentVersion });
    return c.json(result, result.reused ? 200 : 201);
  } catch (err) { return taskLinkError(c, err); }
});

// Reversible archiving. `page_status` already has 'archived', but no write
// path existed — the Archive Center could only recover Topics and Spaces.
pageRoutes.post('/:pageId/archive', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const [row] = await db.update(pages)
    .set({ status: 'archived', updatedAt: sql`now()` })
    .where(eq(pages.id, pageId)).returning({ id: pages.id });
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json({ ok: true });
});

pageRoutes.post('/:pageId/unarchive', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const [row] = await db.update(pages)
    .set({ status: 'normal', updatedAt: sql`now()` })
    .where(eq(pages.id, pageId)).returning({ id: pages.id });
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json({ ok: true });
});

pageRoutes.post('/', zValidator('json', createPageSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  if (contentJsonTooLarge(input.contentJson)) {
    return c.json({ error: CONTENT_TOO_LARGE_MESSAGE, limit: MAX_CONTENT_JSON_BYTES }, 413);
  }

  // Space write permission is checked up-front so we can return 403 (the
  // service throws a generic error for missing space / bad parent).
  if (!(await canEditSpace(user.id, input.spaceId))) return c.json({ error: 'Forbidden' }, 403);

  try {
    const { page } = await createPage(user, input);
    return c.json({ page }, 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('does not belong to this space')) return c.json({ error: msg }, 400);
    if (msg.includes('Space not found')) return c.json({ error: msg }, 404);
    throw err;
  }
});

// Lightweight tree: NO contentJson / textContent; includes parentPageId,
// position and hasChildren so the UI can render and order without the body.
pageRoutes.get('/tree', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.query('spaceId');
  if (!spaceId) return c.json({ error: 'spaceId is required' }, 400);
  if (!(await canViewSpace(user.id, spaceId))) return c.json({ error: 'Forbidden' }, 403);
  const tree = await getPageTree(spaceId);
  return c.json({ tree });
});

pageRoutes.get('/:pageId', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const page = await getPageDetail(pageId);
  if (!page) return c.json({ error: 'Not found' }, 404);
  return c.json({ page });
});

// Backlinks: pages in the same workspace that reference this page via [[title]].
pageRoutes.get('/:pageId/backlinks', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const [target] = await db.select({ title: pages.title, workspaceId: pages.workspaceId })
    .from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!target) return c.json({ error: 'Not found' }, 404);
  const needle = `%[[${target.title}]]%`;
  const rows = await db.execute(sql`
    SELECT p.id, p.title, p.icon, p.space_id AS "spaceId", p.updated_at AS "updatedAt"
    FROM pages p
    JOIN spaces s ON s.id = p.space_id
    JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${user.id}
    WHERE p.workspace_id = ${target.workspaceId}::uuid
      AND p.id <> ${pageId}::uuid
      AND p.status = 'normal'
      AND p.text_content LIKE ${needle}
    ORDER BY p.updated_at DESC
    LIMIT 50
  `);
  return c.json({ pages: rows.rows });
});

// Per-page AI profile powering the right-panel summary / tags. Falls back to a
// text slice when the page has not been LLM-processed yet.
pageRoutes.get('/:pageId/ai-profile', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const [profile] = await db.select().from(pageAiProfiles).where(eq(pageAiProfiles.pageId, pageId)).limit(1);
  if (profile) {
    return c.json({ profile: { summary: profile.summary, tags: profile.tags, keywords: profile.keywords } });
  }
  const [page] = await db.select({ text: pages.textContent }).from(pages).where(eq(pages.id, pageId)).limit(1);
  const summary = (page?.text ?? '').slice(0, 240);
  return c.json({ profile: { summary, tags: [], keywords: [] } });
});

// Phase 4: let the user manage (add / remove) tags on a page's AI profile.
// This is a plain CRUD on the tags column — not an AI generation feature —
// so the user stays in control of their own labels without "secret" edits.
pageRoutes.patch('/:pageId/ai-profile', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const body = await c.req.json<{ tags?: unknown }>().catch(() => ({}) as { tags?: unknown });
  if (!Array.isArray(body.tags)) return c.json({ error: 'tags must be an array' }, 400);
  const tags = (body.tags as unknown[])
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .map((t) => t.trim())
    .slice(0, 50);
  const [page] = await db.select({ workspaceId: pages.workspaceId, spaceId: pages.spaceId })
    .from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return c.json({ error: 'Not found' }, 404);
  await db.insert(pageAiProfiles)
    .values({ pageId, workspaceId: page.workspaceId, spaceId: page.spaceId, tags })
    .onConflictDoUpdate({ target: pageAiProfiles.pageId, set: { tags, updatedAt: sql`now()` } });
  return c.json({ ok: true, tags });
});

// Phase 4: dismiss a page from the LLM inbox (mark it as not-to-be-processed)
// without deleting it. Used by the "全部忽略" bulk action in the Review Center.
pageRoutes.post('/:pageId/skip-llm', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  await db.update(pages).set({ llmProcessStatus: 'ignored', updatedAt: sql`now()` }).where(eq(pages.id, pageId));
  return c.json({ ok: true });
});

// Pending AI suggestions that concern this specific page (right-panel "主题建议").
pageRoutes.get('/:pageId/suggestions', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const rows = await db.select().from(llmSuggestions).where(sql`page_id = ${pageId}::uuid AND status = 'pending'`).limit(100);
  return c.json({ suggestions: rows });
});

pageRoutes.put('/:pageId', zValidator('json', updatePageSchema), async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const input = c.req.valid('json');
  // Guard the body size before the service call (413 instead of an opaque 500).
  if (contentJsonTooLarge(input.contentJson)) {
    return c.json({ error: CONTENT_TOO_LARGE_MESSAGE, limit: MAX_CONTENT_JSON_BYTES }, 413);
  }
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);

  const result = await updatePage(user, pageId, input);
  if (!result.ok) {
    if (result.reason === 'notfound') return c.json({ error: 'Not found' }, 404);
    if (result.reason === 'forbidden') return c.json({ error: 'Forbidden' }, 403);
    if (result.reason === 'bad_parent') return c.json({ error: '目标父页面无效或会形成循环' }, 400);
    if (result.reason === 'cross_space_moves_disabled') return c.json({ error: '跨空间/跨工作区移动暂不支持' }, 400);
    if (result.reason === 'version_required') {
      return c.json({ error: 'contentVersion is required for a body update' }, 400);
    }
    if (result.reason === 'conflict') {
      const cur = await getPageDetail(pageId);
      return c.json({ error: 'Version conflict', serverVersion: cur?.contentVersion }, 409);
    }
  }
  return c.json({ page: (result as { page: unknown }).page });
});

pageRoutes.delete('/:pageId', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  await deletePage(pageId);
  return c.json({ ok: true });
});

pageRoutes.get('/:pageId/revisions', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const revisions = await listRevisions(pageId);
  return c.json({ revisions });
});

pageRoutes.post('/:pageId/restore-revision', zValidator('json', restoreRevisionSchema), async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  const input = c.req.valid('json');
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const result = await restoreRevision(user, pageId, input.revisionId, input.expectedContentVersion);
  if (!('page' in result)) {
    if (result.reason === 'conflict') {
      const cur = await getPageDetail(pageId);
      return c.json({ error: 'Version conflict', serverVersion: cur?.contentVersion ?? result.serverVersion }, 409);
    }
    return c.json({ error: 'Revision not found' }, 404);
  }
  return c.json({ page: result.page });
});
