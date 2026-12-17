import { and, eq, isNull } from 'drizzle-orm';
import { pages, taskPageLinks, tasks } from '@zhipane/db';
import { db } from '../db/client';

/** All DB access for task-from-block lives here; services own the transaction. */
type Executor = any;

export async function getPageForSource(pageId: string, exec: Executor = db) {
  const [row] = await exec.select().from(pages).where(eq(pages.id, pageId)).limit(1);
  return row ?? null;
}

/** Row-level lock serialises concurrent conversions of the same note. */
export async function lockPageForSource(pageId: string, exec: Executor = db) {
  const [row] = await exec.select().from(pages).where(eq(pages.id, pageId)).limit(1).for('update');
  return row ?? null;
}

export async function findSourceLink(
  workspaceId: string,
  pageId: string,
  sourceBlockId: string,
  exec: Executor = db
) {
  const [row] = await exec
    .select({
      linkId: taskPageLinks.id,
      taskId: taskPageLinks.taskId,
      sourceBlockId: taskPageLinks.sourceBlockId,
      task: tasks
    })
    .from(taskPageLinks)
    .innerJoin(tasks, eq(tasks.id, taskPageLinks.taskId))
    .where(and(
      eq(taskPageLinks.workspaceId, workspaceId),
      eq(taskPageLinks.pageId, pageId),
      eq(taskPageLinks.sourceBlockId, sourceBlockId),
      eq(taskPageLinks.relationType, 'source')
    ))
    .limit(1);
  return row ?? null;
}

export async function insertSourceTask(values: typeof tasks.$inferInsert, exec: Executor = db) {
  const [row] = await exec.insert(tasks).values(values).returning();
  return row;
}

export async function insertSourceLink(values: {
  workspaceId: string;
  taskId: string;
  pageId: string;
  sourceBlockId: string;
  createdBy: string;
}, exec: Executor = db) {
  const [row] = await exec.insert(taskPageLinks).values({
    workspaceId: values.workspaceId,
    taskId: values.taskId,
    pageId: values.pageId,
    relationType: 'source',
    sourceBlockId: values.sourceBlockId,
    createdBy: values.createdBy
  }).returning();
  return row;
}

export async function countActiveTasks(workspaceId: string, exec: Executor = db) {
  const rows = await exec.select({ id: tasks.id }).from(tasks).where(and(
    eq(tasks.workspaceId, workspaceId),
    isNull(tasks.deletedAt)
  ));
  return rows.length;
}
