import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import { pages, projects, spaces, taskPageLinks, tasks, workspaceMembers, workspaces } from '@zhipane/db';
import { db } from '../db/client';
import { canViewPage, canViewSpace, canViewWorkspace } from './permission.service';

/**
 * Single source of truth for task writes (and reads) — used by BOTH the REST
 * routes and the MCP tools. Previously the two paths had separate SQL, which is
 * why `/api/tasks` returned 201 while `tasks_create` failed with
 * "column status is of type task_status but expression is of type text":
 * the MCP raw SQL used COALESCE($1, 'inbox') (text), while Drizzle binds the
 * pgEnum column correctly.
 *
 * Drizzle's query builder is also the input to the startup self-test, so the
 * probe executes exactly the SQL production writes use.
 */

export const TASK_STATUSES = ['inbox', 'today', 'next', 'waiting', 'someday', 'done', 'scheduled', 'cancelled'] as const;
export const TASK_PRIORITIES = ['none', 'low', 'medium', 'high'] as const;
export const TASK_RECURRENCE_UNITS = ['day', 'week', 'month', 'year'] as const;

const isoDate = z.string().datetime();

export const taskCreateSchema = z.object({
  title: z.string().min(1).max(500),
  // MCP-only: explicit workspace. REST resolves it from the session.
  workspaceId: z.string().uuid().optional(),
  notes: z.string().max(5000).optional(),
  status: z.enum(TASK_STATUSES).default('inbox'),
  priority: z.enum(TASK_PRIORITIES).default('none'),
  projectId: z.string().uuid().nullable().optional(),
  pageId: z.string().uuid().nullable().optional(),
  spaceId: z.string().uuid().nullable().optional(),
  dueDate: isoDate.nullable().optional(),
  startDate: isoDate.nullable().optional(),
  endDate: isoDate.nullable().optional(),
  position: z.number().int().optional(),
  recurrenceUnit: z.enum(TASK_RECURRENCE_UNITS).nullable().optional(),
  recurrenceInterval: z.number().int().positive().nullable().optional(),
  recurrenceEndDate: isoDate.nullable().optional(),
  progress: z.number().int().min(0).max(100).optional(),
  estimatedDuration: z.number().int().nonnegative().optional(),
  context: z.string().max(100).nullable().optional(),
  tags: z.array(z.string().max(50)).optional(),
  dependencies: z.array(z.string().uuid()).optional(),
  isAllDay: z.boolean().optional(),
  parentTaskId: z.string().uuid().nullable().optional()
});

// `.partial()` on a field with `.default()` would still inject the default on
// parse, silently resetting status/priority on every PATCH. Re-declare them as
// plain optionals so "absent" really means "leave unchanged".
export const taskPatchSchema = taskCreateSchema.partial().extend({
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  completedAt: isoDate.nullable().optional()
});

export type TaskCreateInput = z.infer<typeof taskCreateSchema>;
export type TaskPatchInput = z.infer<typeof taskPatchSchema>;

/** Scalar columns copied straight from the request body (also used by /duplicate). */
export const TASK_SCALARS = [
  'title', 'notes', 'status', 'priority', 'projectId', 'pageId', 'spaceId', 'position',
  'recurrenceUnit', 'recurrenceInterval', 'progress', 'estimatedDuration',
  'context', 'tags', 'dependencies', 'isAllDay', 'parentTaskId'
] as const;

export const TASK_DATES = ['dueDate', 'startDate', 'endDate', 'recurrenceEndDate', 'completedAt'] as const;

function toDate(v: string | null | undefined): Date | null {
  return v ? new Date(v) : null;
}

export interface TaskScope { userId: string; workspaceId: string }

/** Identical default-workspace rule for REST and MCP when no id is given. */
export async function getPrimaryWorkspaceId(userId: string): Promise<string> {
  const [wm] = await db
    .select({ workspaceId: workspaces.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaceMembers.userId, userId), isNull(workspaces.deletedAt)))
    .orderBy(workspaces.createdAt)
    .limit(1);
  if (!wm) throw new Error('No workspace found for user');
  return wm.workspaceId;
}


/** Column values for a task INSERT — shared by REST, MCP and recurrence derivation. */
export function taskInsertValues(scope: TaskScope, input: TaskCreateInput): typeof tasks.$inferInsert {
  return {
    workspaceId: scope.workspaceId,
    createdById: scope.userId,
    title: input.title,
    notes: input.notes ?? null,
    status: input.status ?? 'inbox',
    priority: input.priority ?? 'none',
    projectId: input.projectId ?? null,
    pageId: input.pageId ?? null,
    spaceId: input.spaceId ?? null,
    dueDate: toDate(input.dueDate),
    startDate: toDate(input.startDate),
    endDate: toDate(input.endDate),
    position: input.position ?? 0,
    recurrenceUnit: input.recurrenceUnit ?? null,
    recurrenceInterval: input.recurrenceInterval ?? null,
    recurrenceEndDate: toDate(input.recurrenceEndDate),
    progress: input.progress ?? 0,
    estimatedDuration: input.estimatedDuration ?? 0,
    context: input.context ?? null,
    tags: input.tags ?? [],
    dependencies: input.dependencies ?? [],
    isAllDay: input.isAllDay ?? false,
    parentTaskId: input.parentTaskId ?? null
  };
}

/** Exposed so tools-selftest can run the exact production INSERT in a rolled-back tx. */
export function buildTaskInsert(scope: TaskScope, input: TaskCreateInput) {
  return db.insert(tasks).values(taskInsertValues(scope, input)).returning();
}

/**
 * Derive the next instance when a recurring task is completed. The old instance
 * keeps its completedAt; the new one is scheduled at the next period. A missing
 * recurrenceEndDate means "keep generating one more instance" rather than
 * expanding a fixed series up front.
 */
export function nextRecurrenceInput(row: typeof tasks.$inferSelect): TaskCreateInput | null {
  if (!row.recurrenceUnit) return null;
  const interval = Math.max(1, row.recurrenceInterval ?? 1);
  const base = row.startDate ?? row.dueDate ?? row.createdAt ?? new Date();
  const next = new Date(base);
  switch (row.recurrenceUnit) {
    case 'day': next.setDate(next.getDate() + interval); break;
    case 'week': next.setDate(next.getDate() + 7 * interval); break;
    case 'month': {
      // Jan 31 + 1 month must land on Feb 28/29, not spill into March.
      const day = next.getDate();
      next.setDate(1);
      next.setMonth(next.getMonth() + interval);
      const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
      next.setDate(Math.min(day, lastDay));
      break;
    }
    case 'year': {
      // 2024-02-29 + 1 year must clamp to 2025-02-28, not spill into March.
      const day = next.getDate();
      const month = next.getMonth();
      next.setDate(1);
      next.setFullYear(next.getFullYear() + interval);
      const lastDay = new Date(next.getFullYear(), month + 1, 0).getDate();
      next.setDate(Math.min(day, lastDay));
      break;
    }
    default: return null;
  }
  if (row.recurrenceEndDate && next.getTime() > row.recurrenceEndDate.getTime()) return null;
  const durationMs = row.startDate && row.endDate
    ? row.endDate.getTime() - row.startDate.getTime()
    : (row.estimatedDuration ?? 30) * 60_000;
  const shift = next.getTime() - base.getTime();
  return {
    title: row.title,
    notes: row.notes ?? undefined,
    status: 'scheduled',
    priority: row.priority,
    projectId: row.projectId ?? undefined,
    spaceId: row.spaceId ?? undefined,
    dueDate: row.dueDate ? new Date(row.dueDate.getTime() + shift).toISOString() : undefined,
    startDate: next.toISOString(),
    endDate: new Date(next.getTime() + durationMs).toISOString(),
    progress: 0,
    estimatedDuration: row.estimatedDuration ?? 0,
    context: row.context ?? undefined,
    tags: row.tags ?? [],
    dependencies: row.dependencies ?? [],
    isAllDay: row.isAllDay ?? false,
    recurrenceUnit: row.recurrenceUnit,
    recurrenceInterval: interval,
    recurrenceEndDate: row.recurrenceEndDate?.toISOString() ?? undefined,
    parentTaskId: row.parentTaskId ?? row.id
  };
}

export class TaskRelationError extends Error {
  constructor(message: string, readonly status: 400 | 403 = 400) {
    super(message);
    this.name = 'TaskRelationError';
  }
}

type TaskRelationInput = Pick<TaskCreateInput, 'projectId' | 'pageId' | 'spaceId' | 'parentTaskId' | 'dependencies'>;

/**
 * Validate the ACTUAL referenced objects for every task write path. Workspace
 * membership alone is not enough for private pages/spaces, and a client must
 * not be able to create parent/child execution relationships through the
 * generic task API while that model is paused.
 */
export async function assertTaskRelations(scope: TaskScope, input: TaskRelationInput): Promise<void> {
  if (!(await canViewWorkspace(scope.userId, scope.workspaceId))) {
    throw new TaskRelationError('Forbidden', 403);
  }
  if (input.projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects).where(and(
      eq(projects.id, input.projectId), eq(projects.workspaceId, scope.workspaceId), isNull(projects.deletedAt)
    )).limit(1);
    if (!project) throw new TaskRelationError('projectId is invalid or not visible');
  }
  if (input.spaceId) {
    const [space] = await db.select({ id: spaces.id }).from(spaces).where(and(
      eq(spaces.id, input.spaceId), eq(spaces.workspaceId, scope.workspaceId), isNull(spaces.deletedAt)
    )).limit(1);
    if (!space || !(await canViewSpace(scope.userId, input.spaceId))) {
      throw new TaskRelationError('spaceId is invalid or not visible', 403);
    }
  }
  if (input.pageId) {
    const [page] = await db.select({ id: pages.id, spaceId: pages.spaceId }).from(pages).where(and(
      eq(pages.id, input.pageId), eq(pages.workspaceId, scope.workspaceId),
      isNull(pages.deletedAt), sql`${pages.status} <> 'deleted'`
    )).limit(1);
    if (!page || !(await canViewPage(scope.userId, input.pageId))) {
      throw new TaskRelationError('pageId is invalid or not visible', 403);
    }
    if (input.spaceId && page.spaceId !== input.spaceId) {
      throw new TaskRelationError('pageId does not belong to spaceId');
    }
  }
  if (input.parentTaskId) {
    throw new TaskRelationError('parentTaskId is managed internally and cannot be set by clients');
  }
  if (input.dependencies?.length) {
    if (input.dependencies.length > 50) throw new TaskRelationError('Too many dependencies');
    const found = await db.select({ id: tasks.id }).from(tasks).where(and(
      inArray(tasks.id, input.dependencies), eq(tasks.workspaceId, scope.workspaceId), isNull(tasks.deletedAt)
    ));
    if (found.length !== new Set(input.dependencies).size) {
      throw new TaskRelationError('dependencies contain invalid tasks');
    }
  }
}

async function applyTaskPageLink(tx: any, scope: TaskScope, taskId: string, pageId?: string | null): Promise<void> {
  if (!pageId) return;
  await tx.insert(taskPageLinks).values({
    workspaceId: scope.workspaceId, taskId, pageId, relationType: 'reference', createdBy: scope.userId
  }).onConflictDoNothing();
}

export async function createTask(scope: TaskScope, input: TaskCreateInput) {
  await assertTaskRelations(scope, input);
  return db.transaction(async (tx) => {
    const rows = await tx.insert(tasks).values(taskInsertValues(scope, input)).returning();
    if (rows[0]) await applyTaskPageLink(tx, scope, rows[0].id, input.pageId);
    return rows[0];
  });
}

/** Extracted for the self-test as well, so an UPDATE type regression is caught. */
export function buildTaskUpdateSet(patch: TaskPatchInput): Record<string, unknown> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  for (const k of TASK_SCALARS) {
    const v = patch[k as keyof TaskPatchInput];
    if (v !== undefined) set[k] = v;
  }
  for (const k of TASK_DATES) {
    const v = patch[k as keyof TaskPatchInput] as string | null | undefined;
    if (v !== undefined) set[k] = toDate(v);
  }
  // Keep completion state coherent: finishing fills the progress bar,
  // reopening clears the completion stamp.
  if (patch.status !== undefined && patch.completedAt === undefined) {
    if (patch.status === 'done') {
      set.completedAt = new Date();
      if (patch.progress === undefined) set.progress = 100;
    } else {
      set.completedAt = null;
    }
  }
  return set;
}

export function buildTaskUpdate(id: string, scope: TaskScope, patch: TaskPatchInput) {
  return db.update(tasks).set(buildTaskUpdateSet(patch))
    .where(and(
      eq(tasks.id, id),
      eq(tasks.workspaceId, scope.workspaceId),
      isNull(tasks.deletedAt)
    ))
    .returning();
}

/** Trusted internal path: one occurrence per (series, index), across retries. */
async function insertNextOccurrence(tx: any, scope: TaskScope, row: typeof tasks.$inferSelect) {
  const next = nextRecurrenceInput(row);
  if (!next) return;
  const values = taskInsertValues(scope, next);
  values.seriesId = row.seriesId ?? row.id;
  values.occurrenceIndex = (row.occurrenceIndex ?? 0) + 1;
  await tx.insert(tasks).values(values).onConflictDoNothing();
}

export async function patchTask(id: string, scope: TaskScope, patch: TaskPatchInput) {
  await assertTaskRelations(scope, patch);
  const set = buildTaskUpdateSet(patch);
  return db.transaction(async (tx) => {
    const where = and(eq(tasks.id, id), eq(tasks.workspaceId, scope.workspaceId), isNull(tasks.deletedAt));
    let updatedRow: typeof tasks.$inferSelect | null = null;
    if (patch.status === 'done') {
      // Claim the transition with a guarded UPDATE. Only the caller that
      // actually moved the row out of a non-done status may derive the next
      // recurring instance, so concurrent PATCHes cannot create duplicates.
      const claimed = await tx.update(tasks).set(set)
        .where(and(where, ne(tasks.status, 'done'))).returning();
      if (claimed[0]) {
        updatedRow = claimed[0];
        if (updatedRow.recurrenceUnit) await insertNextOccurrence(tx, scope, updatedRow);
      }
    }
    if (!updatedRow) {
      const updated = await tx.update(tasks).set(set).where(where).returning();
      updatedRow = updated[0] ?? null;
    }
    if (updatedRow && patch.pageId !== undefined) {
      // Link write and task update commit together; no half-updated task.
      if (patch.pageId) await applyTaskPageLink(tx, scope, id, patch.pageId);
      else await tx.delete(taskPageLinks).where(and(
        eq(taskPageLinks.taskId, id), eq(taskPageLinks.workspaceId, scope.workspaceId),
        eq(taskPageLinks.relationType, 'reference')
      ));
    }
    return updatedRow;
  });
}

/** Soft-delete exactly one task; historical parent links are left untouched. */
export async function deleteTask(id: string, scope: TaskScope) {
  await db.update(tasks)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, scope.workspaceId), isNull(tasks.deletedAt)));
}

/** Restore exactly one task; other occurrences of a series stay as they were. */
export async function restoreTask(id: string, scope: TaskScope) {
  await db.update(tasks)
    .set({ deletedAt: null, updatedAt: sql`now()` })
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, scope.workspaceId), isNotNull(tasks.deletedAt)));
}

export async function completeTask(id: string, scope: TaskScope) {
  return db.transaction(async (tx) => {
    // Claim the transition atomically: the guarded UPDATE returns a row only
    // to the caller that actually moved the task out of a non-done status,
    // so concurrent completions can derive at most one recurring instance.
    const rows = await tx.update(tasks)
      .set({ status: 'done', progress: 100, completedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(tasks.id, id),
        eq(tasks.workspaceId, scope.workspaceId),
        isNull(tasks.deletedAt),
        ne(tasks.status, 'done')
      ))
      .returning();
    const row = rows[0];
    if (row && row.recurrenceUnit) await insertNextOccurrence(tx, scope, row);
    return row ?? null;
  });
}

// ------------------------------------------------------------------ reads
export interface TaskListFilter {
  status?: string; projectId?: string; from?: string; to?: string;
  limit?: number; offset?: number;
}

function taskListConditions(scope: TaskScope, filter: TaskListFilter) {
  const conditions = [eq(tasks.workspaceId, scope.workspaceId), isNull(tasks.deletedAt)];
  if (filter.status) conditions.push(eq(tasks.status, filter.status as never));
  if (filter.projectId) conditions.push(eq(tasks.projectId, filter.projectId));
  if (filter.from) conditions.push(gte(sql`COALESCE(${tasks.endDate}, ${tasks.startDate})`, new Date(filter.from)));
  if (filter.to) conditions.push(lte(tasks.startDate, new Date(filter.to)));
  return conditions;
}

export function normalizeTaskPage(filter: TaskListFilter): { limit: number; offset: number } {
  return {
    limit: Math.min(Math.max(1, Math.floor(filter.limit ?? 200)), 500),
    offset: Math.max(0, Math.floor(filter.offset ?? 0))
  };
}

export async function countTasks(scope: TaskScope, filter: TaskListFilter): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` })
    .from(tasks).where(and(...taskListConditions(scope, filter)));
  return Number(row?.count ?? 0);
}

/** Deterministic order (id tie-break) so offset pagination cannot skip/duplicate. */
export async function listTasks(scope: TaskScope, filter: TaskListFilter) {
  const { limit, offset } = normalizeTaskPage(filter);
  return db.select().from(tasks).where(and(...taskListConditions(scope, filter)))
    .orderBy(tasks.position, desc(tasks.createdAt), asc(tasks.id))
    .limit(limit).offset(offset);
}

export async function getTask(id: string) {
  const [row] = await db.select().from(tasks).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))).limit(1);
  return row ?? null;
}

export async function listProjects(scope: TaskScope) {
  return db.select().from(projects).where(and(
    eq(projects.workspaceId, scope.workspaceId),
    isNull(projects.deletedAt)
  ))
    .orderBy(projects.position, projects.name);
}

export async function listCalendar(scope: TaskScope, from: string, to: string) {
  return db.select().from(tasks).where(and(
    eq(tasks.workspaceId, scope.workspaceId),
    gte(sql`COALESCE(${tasks.endDate}, ${tasks.startDate}, ${tasks.dueDate})`, new Date(from)),
    lte(sql`COALESCE(${tasks.startDate}, ${tasks.dueDate})`, new Date(to))
  )).orderBy(sql`COALESCE(${tasks.startDate}, ${tasks.dueDate})`);
}

/**
 * Independent calendar window query. Long events that START before `from`
 * but are still active are included; deleted/cancelled tasks never are.
 */
export async function queryCalendar(scope: TaskScope, input: {
  from: string; to: string; projectId?: string; includeCompleted?: boolean; limit?: number; offset?: number;
}) {
  const fromDate = new Date(input.from);
  const toDate = new Date(input.to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
    throw new TaskRelationError('Invalid calendar window');
  }
  const conditions = [
    eq(tasks.workspaceId, scope.workspaceId),
    isNull(tasks.deletedAt),
    ne(tasks.status, 'cancelled'),
    gte(sql`COALESCE(${tasks.endDate}, ${tasks.startDate}, ${tasks.dueDate})`, fromDate),
    lte(sql`COALESCE(${tasks.startDate}, ${tasks.dueDate})`, toDate)
  ];
  if (input.projectId) conditions.push(eq(tasks.projectId, input.projectId));
  if (input.includeCompleted === false) conditions.push(ne(tasks.status, 'done'));
  const { limit, offset } = normalizeTaskPage({ limit: input.limit, offset: input.offset });
  const [rows, countRow] = await Promise.all([
    db.select().from(tasks).where(and(...conditions))
      .orderBy(sql`COALESCE(${tasks.startDate}, ${tasks.dueDate})`, asc(tasks.id))
      .limit(limit).offset(offset),
    db.select({ count: sql<number>`count(*)::int` }).from(tasks).where(and(...conditions))
  ]);
  return { tasks: rows, total: Number(countRow[0]?.count ?? 0), limit, offset };
}

/** Server-side weekly review facts — never derived from a loaded task page. */
export async function getTaskReviewStats(scope: TaskScope, since: string) {
  const sinceDate = new Date(since);
  const result = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE status = 'done' AND completed_at >= ${sinceDate}::timestamptz)::int AS completed_this_week,
      count(*) FILTER (WHERE status NOT IN ('done','cancelled') AND due_date < now())::int AS overdue,
      count(*) FILTER (WHERE status = 'waiting' AND updated_at < now() - interval '7 days')::int AS waiting_stalled,
      count(DISTINCT project_id) FILTER (WHERE status = 'waiting' AND updated_at < now() - interval '7 days')::int AS stalled_projects,
      count(*) FILTER (WHERE status <> 'cancelled')::int AS total
    FROM tasks
    WHERE workspace_id = ${scope.workspaceId}::uuid AND deleted_at IS NULL
  `);
  const r = (result as unknown as { rows: Record<string, number>[] }).rows?.[0] ?? {};
  return {
    completedThisWeek: Number(r.completed_this_week ?? 0),
    overdue: Number(r.overdue ?? 0),
    waitingStalled: Number(r.waiting_stalled ?? 0),
    stalledProjects: Number(r.stalled_projects ?? 0),
    total: Number(r.total ?? 0)
  };
}
