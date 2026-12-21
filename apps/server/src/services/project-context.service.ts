import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pages, projects, spaces, taskPageLinks, tasks } from '@zhipane/db';
import { getPageTree } from './page.service';
import { canViewSpace, getReadableSpaceIds } from './permission.service';

/** Aggregate a project with only the spaces and outputs the caller can read. */
export async function getProjectContext(userId: string, workspaceId: string, projectId: string) {
  const readableSpaceIds = await getReadableSpaceIds(userId, workspaceId);
  const [project] = await db.select().from(projects).where(and(
    eq(projects.id, projectId),
    eq(projects.workspaceId, workspaceId),
    isNull(projects.deletedAt)
  )).limit(1);
  if (!project) return null;

  let space = null;
  let pageTree: unknown[] = [];
  if (project.spaceId) {
    const [row] = await db.select().from(spaces).where(and(
      eq(spaces.id, project.spaceId),
      eq(spaces.workspaceId, workspaceId),
      isNull(spaces.deletedAt)
    )).limit(1);
    space = row ?? null;
    if (space && await canViewSpace(userId, space.id)) pageTree = await getPageTree(space.id);
  }

  const projectTasks = await db.select().from(tasks).where(and(
    eq(tasks.workspaceId, workspaceId),
    eq(tasks.projectId, projectId),
    isNull(tasks.deletedAt)
  )).orderBy(tasks.position, tasks.title);

  const outputs = await db.select({
    linkId: taskPageLinks.id,
    taskId: tasks.id,
    taskTitle: tasks.title,
    pageId: pages.id,
    title: pages.title,
    spaceId: pages.spaceId,
    updatedAt: pages.updatedAt
  })
    .from(taskPageLinks)
    .innerJoin(tasks, eq(tasks.id, taskPageLinks.taskId))
    .innerJoin(pages, eq(pages.id, taskPageLinks.pageId))
    .where(and(
      eq(taskPageLinks.workspaceId, workspaceId),
      eq(taskPageLinks.relationType, 'output'),
      eq(tasks.projectId, projectId),
      isNull(tasks.deletedAt),
      isNull(pages.deletedAt),
      sql`${pages.status} <> 'deleted'`,
      readableSpaceIds.length
        ? inArray(pages.spaceId, readableSpaceIds)
        : sql`false`
    ))
    .orderBy(sql`${pages.updatedAt} DESC`);

  return {
    project,
    space,
    pageTree,
    tasks: projectTasks,
    outputs
  };
}
