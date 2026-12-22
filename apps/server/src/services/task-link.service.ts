import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pages, taskPageLinks, tasks } from '@zhipane/db';
import { canViewPage, canViewSpace, canViewWorkspace } from './permission.service';
import { taskCreateSchema, taskInsertValues, type TaskCreateInput } from './task-write.service';

export type TaskPageRelation = 'source' | 'reference' | 'output';

export class TaskLinkError extends Error {
  constructor(public status: 400 | 403 | 404, message: string) {
    super(message);
  }
}

async function loadTask(workspaceId: string, taskId: string, userId?: string) {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!row) throw new TaskLinkError(404, 'task not found');
  if (row.workspaceId !== workspaceId) throw new TaskLinkError(403, 'task does not belong to this workspace');
  if (row.deletedAt) throw new TaskLinkError(404, 'task not found');
  if (userId && !(await canViewWorkspace(userId, workspaceId))) throw new TaskLinkError(403, 'Forbidden');
  return row;
}

async function loadPage(workspaceId: string, pageId: string, userId?: string) {
  const [row] = await db.select().from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!row) throw new TaskLinkError(404, 'page not found');
  if (row.workspaceId !== workspaceId) throw new TaskLinkError(403, 'page does not belong to this workspace');
  if (row.deletedAt || row.status === 'deleted') throw new TaskLinkError(404, 'page not found');
  // Workspace membership alone never grants private-space page content.
  if (userId && !(await canViewPage(userId, pageId))) throw new TaskLinkError(403, 'Forbidden');
  return row;
}

export async function listLinksByTask(workspaceId: string, taskId: string, userId: string) {
  await loadTask(workspaceId, taskId, userId);
  const rows = await db
    .select({
      linkId: taskPageLinks.id,
      pageId: pages.id,
      title: pages.title,
      spaceId: pages.spaceId,
      relationType: taskPageLinks.relationType,
      sourceBlockId: taskPageLinks.sourceBlockId,
      updatedAt: pages.updatedAt
    })
    .from(taskPageLinks)
    .innerJoin(pages, eq(pages.id, taskPageLinks.pageId))
    .where(and(
      eq(taskPageLinks.workspaceId, workspaceId),
      eq(taskPageLinks.taskId, taskId),
      isNull(pages.deletedAt),
      sql`${pages.status} <> 'deleted'`
    ))
    .orderBy(asc(taskPageLinks.relationType), asc(pages.title));
  const visible = [];
  for (const row of rows) {
    if (await canViewPage(userId, row.pageId)) visible.push(row);
  }
  return visible;
}

export async function listTasksByPage(workspaceId: string, pageId: string, userId: string) {
  await loadPage(workspaceId, pageId, userId);
  const rows = await db
    .select({
      linkId: taskPageLinks.id,
      taskId: tasks.id,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      projectId: tasks.projectId,
      spaceId: tasks.spaceId,
      relationType: taskPageLinks.relationType,
      sourceBlockId: taskPageLinks.sourceBlockId,
      // Anchored source links keep a tombstone row so the note can say
      // "task deleted"; legacy links still hide deleted tasks entirely.
      taskDeleted: sql<boolean>`${tasks.deletedAt} IS NOT NULL`
    })
    .from(taskPageLinks)
    .innerJoin(tasks, eq(tasks.id, taskPageLinks.taskId))
    .where(and(
      eq(taskPageLinks.workspaceId, workspaceId),
      eq(taskPageLinks.pageId, pageId),
      sql`(tasks.deleted_at IS NULL OR (task_page_links.relation_type = 'source' AND task_page_links.source_block_id IS NOT NULL))`
    ))
    .orderBy(asc(tasks.status), asc(tasks.title));
  const visible = [];
  for (const row of rows) {
    if (!row.spaceId || (await canViewSpace(userId, row.spaceId))) visible.push(row);
  }
  return visible;
}

export async function linkTaskPage(
  workspaceId: string,
  taskId: string,
  pageId: string,
  relationType: TaskPageRelation,
  userId: string
) {
  const task = await loadTask(workspaceId, taskId, userId);
  await loadPage(workspaceId, pageId, userId);
  if (!['source', 'reference', 'output'].includes(relationType)) {
    throw new TaskLinkError(400, 'relationType must be source, reference or output');
  }

  const link = await db.transaction(async (tx) => {
    await tx.insert(taskPageLinks).values({
      workspaceId,
      taskId,
      pageId,
      relationType,
      createdBy: userId
    }).onConflictDoNothing();
    // Keep the legacy single pointer useful for old clients.
    if (!task.pageId && (relationType === 'reference' || relationType === 'source')) {
      await tx.update(tasks)
        .set({ pageId, updatedAt: sql`now()` })
        .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)));
    }
    const [row] = await tx.select().from(taskPageLinks).where(and(
      eq(taskPageLinks.taskId, taskId),
      eq(taskPageLinks.pageId, pageId),
      eq(taskPageLinks.relationType, relationType)
    )).limit(1);
    return row;
  });
  return link;
}

/** Upsert the legacy `tasks.pageId` pointer into the typed reference relation. */
export async function syncTaskPageIdLink(workspaceId: string, taskId: string, pageId: string | null, userId: string) {
  if (!pageId) return;
  await linkTaskPage(workspaceId, taskId, pageId, 'reference', userId);
}

export async function unlinkTaskPage(
  workspaceId: string,
  filter: { linkId: string } | { taskId: string; pageId: string; relationType?: TaskPageRelation },
  userId: string
) {
  let taskId: string;
  let pageId: string;
  if ('linkId' in filter) {
    const [link] = await db.select().from(taskPageLinks)
      .where(and(eq(taskPageLinks.id, filter.linkId), eq(taskPageLinks.workspaceId, workspaceId)))
      .limit(1);
    if (!link) throw new TaskLinkError(404, 'link not found');
    taskId = link.taskId;
    pageId = link.pageId;
  } else {
    taskId = filter.taskId;
    pageId = filter.pageId;
  }
  // Authorize the actual objects, not just the declared workspace.
  await loadTask(workspaceId, taskId, userId);
  await loadPage(workspaceId, pageId, userId);
  await db.transaction(async (tx) => {
    if ('linkId' in filter) {
      await tx.delete(taskPageLinks).where(eq(taskPageLinks.id, filter.linkId));
    } else {
      const conditions = [
        eq(taskPageLinks.workspaceId, workspaceId),
        eq(taskPageLinks.taskId, taskId),
        eq(taskPageLinks.pageId, pageId)
      ];
      if (filter.relationType) conditions.push(eq(taskPageLinks.relationType, filter.relationType));
      await tx.delete(taskPageLinks).where(and(...conditions));
    }

    const [task] = await tx.select().from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
      .limit(1);
    if (task?.pageId === pageId) {
      const [remaining] = await tx.select({ pageId: taskPageLinks.pageId })
        .from(taskPageLinks)
        .where(and(eq(taskPageLinks.taskId, taskId), eq(taskPageLinks.workspaceId, workspaceId)))
        .orderBy(asc(taskPageLinks.createdAt))
        .limit(1);
      await tx.update(tasks)
        .set({ pageId: remaining?.pageId ?? null, updatedAt: sql`now()` })
        .where(eq(tasks.id, taskId));
    }
  });
  return { ok: true as const };
}

export async function createTaskFromPage(
  workspaceId: string,
  pageId: string,
  taskInput: Partial<TaskCreateInput> & { title: string },
  userId: string
) {
  const page = await loadPage(workspaceId, pageId, userId);
  const scope = { workspaceId, userId };
  const parsed = taskCreateSchema.parse({
    ...taskInput,
    workspaceId,
    // A task created from a note always inherits that note's space.
    spaceId: page.spaceId,
    pageId
  });
  const task = await db.transaction(async (tx) => {
    const [row] = await tx.insert(tasks).values(taskInsertValues(scope, parsed)).returning();
    await tx.insert(taskPageLinks).values({
      workspaceId,
      taskId: row.id,
      pageId,
      relationType: 'source',
      createdBy: userId
    }).onConflictDoNothing();
    return row;
  });
  return task;
}
