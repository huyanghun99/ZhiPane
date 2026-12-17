import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { taskPageLinks, tasks } from '@zhipane/db';
import { db } from '../db/client';

/** One batched query for all pages in an export/share request. */
type Executor = any;

export interface SourceStatusRow {
  pageId: string;
  sourceBlockId: string;
  taskStatus: string;
  taskDeletedAt: Date | null;
}

export async function listSourceStatuses(pageIds: string[], exec: Executor = db): Promise<SourceStatusRow[]> {
  if (!pageIds.length) return [];
  return exec
    .select({
      pageId: taskPageLinks.pageId,
      sourceBlockId: taskPageLinks.sourceBlockId,
      taskStatus: tasks.status,
      taskDeletedAt: tasks.deletedAt
    })
    .from(taskPageLinks)
    .innerJoin(tasks, eq(tasks.id, taskPageLinks.taskId))
    .where(and(
      inArray(taskPageLinks.pageId, pageIds),
      eq(taskPageLinks.relationType, 'source'),
      isNotNull(taskPageLinks.sourceBlockId)
    ));
}
