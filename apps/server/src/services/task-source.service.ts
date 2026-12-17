import { tasks } from '@zhipane/db';
import { isUuid, parseTaskItemSource, TaskItemSourceError } from '../utils/task-item-source';
import { canEditPage } from './permission.service';
import { taskInsertValues } from './task-write.service';
import * as repo from '../repositories/task-source.repository';
import { db } from '../db/client';

export type TaskSourceStatus = 400 | 403 | 404 | 409 | 410;

export class TaskSourceError extends Error {
  constructor(public status: TaskSourceStatus, public code: string, message: string) {
    super(message);
    this.name = 'TaskSourceError';
  }
}

export interface CreateTaskFromBlockInput {
  userId: string;
  pageId: string;
  sourceBlockId: string;
  contentVersion: number;
}

export interface CreatedTaskFromBlock {
  task: typeof tasks.$inferSelect;
  source: { pageId: string; sourceBlockId: string };
  reused: boolean;
}

function isUniqueViolation(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === '23505';
}

function isPageActive(page: { deletedAt?: unknown; status?: string } | null): boolean {
  return !!page && !page.deletedAt && page.status !== 'deleted';
}

/**
 * Idempotent conversion of a saved note todo into a task.
 * `workspaceId`/`spaceId` are always derived from the persisted page; the
 * caller supplies neither. The page row lock plus the partial unique index
 * make concurrent requests return the same task without orphan rows.
 */
export async function createTaskFromBlock(input: {
  userId: string;
  pageId: string;
  sourceBlockId: string;
  contentVersion: number;
}, allowRetry = true): Promise<CreatedTaskFromBlock> {
  const { userId, pageId, sourceBlockId, contentVersion } = input;
  if (!isUuid(userId) || !isUuid(pageId) || !isUuid(sourceBlockId)) {
    throw new TaskSourceError(400, 'invalid_input', 'userId, pageId and sourceBlockId must be UUIDs');
  }
  if (!Number.isInteger(contentVersion) || contentVersion < 1) {
    throw new TaskSourceError(400, 'invalid_input', 'contentVersion must be a positive integer');
  }

  const page = await repo.getPageForSource(pageId);
  if (!page || page.deletedAt || page.status === 'deleted') {
    throw new TaskSourceError(404, 'page_not_found', 'page not found');
  }
  if (!(await canEditPage(userId, pageId))) {
    throw new TaskSourceError(403, 'forbidden', 'page is not editable');
  }

  try {
    return await db.transaction(async (tx) => {
      const locked = await repo.lockPageForSource(pageId, tx);
      if (!isPageActive(locked)) {
        throw new TaskSourceError(404, 'page_not_found', 'page not found');
      }
      if (locked!.workspaceId !== page.workspaceId) {
        throw new TaskSourceError(403, 'forbidden', 'page workspace changed');
      }

      const existing = await repo.findSourceLink(page.workspaceId, pageId, sourceBlockId, tx);
      if (existing) {
        if (existing.task.deletedAt) {
          throw new TaskSourceError(410, 'task_deleted', 'original task has been deleted');
        }
        return { task: existing.task, source: { pageId, sourceBlockId }, reused: true };
      }

      if (locked!.contentVersion !== contentVersion) {
        throw new TaskSourceError(409, 'version_conflict', 'page has been updated');
      }

      let source;
      try {
        source = parseTaskItemSource(locked!.contentJson, sourceBlockId);
      } catch (err) {
        if (err instanceof TaskItemSourceError) {
          throw new TaskSourceError(400, err.code, err.message);
        }
        throw err;
      }

      const values = taskInsertValues(
        { workspaceId: page.workspaceId, userId },
        {
          title: source.title,
          priority: 'none',
          status: source.checked ? 'done' : 'inbox',
          progress: source.checked ? 100 : 0,
          spaceId: page.spaceId,
          pageId
        }
      );
      if (source.checked) values.completedAt = new Date();

      const task = await repo.insertSourceTask(values, tx);
      await repo.insertSourceLink({
        workspaceId: page.workspaceId,
        taskId: task.id,
        pageId,
        sourceBlockId,
        createdBy: userId
      }, tx);

      return { task, source: { pageId, sourceBlockId }, reused: false };
    });
  } catch (err) {
    if (isUniqueViolation(err) && allowRetry) {
      // Another writer created the link outside the page lock path; re-run so
      // the existing mapping wins and no orphan task remains.
      return createTaskFromBlock(input, false);
    }
    throw err;
  }
}
