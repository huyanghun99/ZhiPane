import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { and, eq, sql } from 'drizzle-orm';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { db } from '../db/client';
import { pages, projects, spaces, tasks, workspaceMembers, workspaces } from '@zhipane/db';
import { restoreDeletedPage } from '../services/page.service';
import { restoreTask, type TaskScope } from '../services/task-write.service';

export const trashRoutes = new Hono<AppEnv>();
trashRoutes.use('*', authMiddleware);

const restoreSchema = z.object({
  entityType: z.enum(['workspace', 'space', 'page', 'task', 'project']),
  id: z.string().uuid(),
  workspaceId: z.string().uuid().optional()
});

/** Membership check that still works while a workspace itself is soft-deleted. */
async function memberOfWorkspace(userId: string, workspaceId: string, manageOnly = false) {
  const [row] = await db.select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(
      eq(workspaceMembers.userId, userId),
      eq(workspaceMembers.workspaceId, workspaceId)
    ))
    .limit(1);
  if (!row) return false;
  return !manageOnly || row.role === 'owner' || row.role === 'admin';
}

trashRoutes.get('/', async (c) => {
  const user = c.get('user');
  const workspaceId = c.req.query('workspaceId');
  if (!workspaceId || !/^[0-9a-f-]{36}$/i.test(workspaceId)) {
    return c.json({ error: 'valid workspaceId is required' }, 400);
  }
  if (!(await memberOfWorkspace(user.id, workspaceId))) return c.json({ error: 'Forbidden' }, 403);

  const result = await db.execute(sql`
    SELECT 'workspace' AS "entityType", w.id, w.name AS title, NULL::uuid AS "spaceId", w.deleted_at AS "deletedAt"
    FROM workspaces w WHERE w.id = ${workspaceId}::uuid AND w.deleted_at IS NOT NULL
    UNION ALL
    SELECT 'space' AS "entityType", s.id, s.name AS title, NULL::uuid AS "spaceId", s.deleted_at AS "deletedAt"
    FROM spaces s WHERE s.workspace_id = ${workspaceId}::uuid AND s.deleted_at IS NOT NULL
    UNION ALL
    SELECT 'page' AS "entityType", p.id, p.title, p.space_id AS "spaceId", p.deleted_at AS "deletedAt"
    FROM pages p WHERE p.workspace_id = ${workspaceId}::uuid AND p.deleted_at IS NOT NULL
    UNION ALL
    SELECT 'task' AS "entityType", t.id, t.title, t.space_id AS "spaceId", t.deleted_at AS "deletedAt"
    FROM tasks t WHERE t.workspace_id = ${workspaceId}::uuid AND t.deleted_at IS NOT NULL
    UNION ALL
    SELECT 'project' AS "entityType", pr.id, pr.name AS title, pr.space_id AS "spaceId", pr.deleted_at AS "deletedAt"
    FROM projects pr WHERE pr.workspace_id = ${workspaceId}::uuid AND pr.deleted_at IS NOT NULL
    ORDER BY "deletedAt" DESC
  `);
  return c.json({ items: result.rows });
});

trashRoutes.post('/restore', zValidator('json', restoreSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  const { entityType, id } = input;

  let workspaceId = input.workspaceId ?? '';
  if (!workspaceId) {
    if (entityType === 'workspace') {
      const [row] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, id)).limit(1);
      workspaceId = row?.id ?? '';
    } else if (entityType === 'space') {
      const [row] = await db.select({ workspaceId: spaces.workspaceId }).from(spaces).where(eq(spaces.id, id)).limit(1);
      workspaceId = row?.workspaceId ?? '';
    } else if (entityType === 'page') {
      const [row] = await db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, id)).limit(1);
      workspaceId = row?.workspaceId ?? '';
    } else if (entityType === 'task') {
      const [row] = await db.select({ workspaceId: tasks.workspaceId }).from(tasks).where(eq(tasks.id, id)).limit(1);
      workspaceId = row?.workspaceId ?? '';
    } else {
      const [row] = await db.select({ workspaceId: projects.workspaceId }).from(projects).where(eq(projects.id, id)).limit(1);
      workspaceId = row?.workspaceId ?? '';
    }
  }
  if (!workspaceId || !(await memberOfWorkspace(user.id, workspaceId, entityType === 'workspace'))) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  const scope: TaskScope = { userId: user.id, workspaceId };

  if (entityType === 'workspace') {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE pages SET status = 'normal', deleted_at = NULL, updated_at = now()
        WHERE workspace_id = ${workspaceId}::uuid AND deleted_at IS NOT NULL
      `);
      await tx.execute(sql`UPDATE spaces SET deleted_at = NULL, updated_at = now() WHERE workspace_id = ${workspaceId}::uuid`);
      await tx.execute(sql`UPDATE tasks SET deleted_at = NULL, updated_at = now() WHERE workspace_id = ${workspaceId}::uuid`);
      await tx.execute(sql`UPDATE projects SET deleted_at = NULL, updated_at = now() WHERE workspace_id = ${workspaceId}::uuid`);
      await tx.execute(sql`UPDATE workspaces SET deleted_at = NULL, updated_at = now() WHERE id = ${workspaceId}::uuid`);
    });
  } else if (entityType === 'space') {
    const [row] = await db.select().from(spaces).where(eq(spaces.id, id)).limit(1);
    if (!row || row.workspaceId !== workspaceId) return c.json({ error: 'Not found' }, 404);
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE pages SET status = 'normal', deleted_at = NULL, updated_at = now()
        WHERE space_id = ${id}::uuid AND deleted_at IS NOT NULL
      `);
      await tx.execute(sql`UPDATE tasks SET deleted_at = NULL, updated_at = now() WHERE space_id = ${id}::uuid`);
      await tx.execute(sql`UPDATE projects SET deleted_at = NULL, updated_at = now() WHERE space_id = ${id}::uuid`);
      await tx.execute(sql`UPDATE spaces SET deleted_at = NULL, updated_at = now() WHERE id = ${id}::uuid`);
    });
  } else if (entityType === 'page') {
    const [row] = await db.select().from(pages).where(eq(pages.id, id)).limit(1);
    if (!row || row.workspaceId !== workspaceId) return c.json({ error: 'Not found' }, 404);
    await restoreDeletedPage(id);
  } else if (entityType === 'task') {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!row || row.workspaceId !== workspaceId) return c.json({ error: 'Not found' }, 404);
    await restoreTask(id, scope);
  } else {
    const [row] = await db.update(projects)
      .set({ deletedAt: null, updatedAt: sql`now()` })
      .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
      .returning({ id: projects.id });
    if (!row) return c.json({ error: 'Not found' }, 404);
  }

  return c.json({ ok: true, entityType, id });
});
