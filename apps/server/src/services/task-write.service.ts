import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import { projects, tasks, workspaceMembers, workspaces } from '@zhipane/db';
import { db } from '../db/client';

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

export async function createTask(scope: TaskScope, input: TaskCreateInput) {
  const rows = await buildTaskInsert(scope, input);
  return rows[0];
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

export async function patchTask(id: string, scope: TaskScope, patch: TaskPatchInput) {
  const set = buildTaskUpdateSet(patch);
  return db.transaction(async (tx) => {
    const where = and(eq(tasks.id, id), eq(tasks.workspaceId, scope.workspaceId), isNull(tasks.deletedAt));
    if (patch.status === 'done') {
      // Claim the transition with a guarded UPDATE. Only the caller that
      // actually moved the row out of a non-done status may derive the next
      // recurring instance, so concurrent PATCHes cannot create duplicates.
      const claimed = await tx.update(tasks).set(set)
        .where(and(where, ne(tasks.status, 'done'))).returning();
      if (claimed[0]) {
        const row = claimed[0];
        if (row.recurrenceUnit) {
          const next = nextRecurrenceInput(row);
          if (next) await tx.insert(tasks).values(taskInsertValues(scope, next));
        }
        return row;
      }
    }
    const updated = await tx.update(tasks).set(set).where(where).returning();
    return updated[0] ?? null;
  });
}

export async function deleteTask(id: string, scope: TaskScope) {
  await db.transaction(async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`
      WITH RECURSIVE subtree AS (
        SELECT id FROM tasks WHERE id = ${id}::uuid AND workspace_id = ${scope.workspaceId}::uuid
        UNION ALL
        SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
        WHERE t.workspace_id = ${scope.workspaceId}::uuid
      )
      SELECT id FROM subtree
    `);
    const ids = result.rows.map((r) => r.id);
    if (!ids.length) return;
    // Soft-delete children in the same transaction as the parent so the task
    // tree cannot leave visible orphans behind.
    await tx.update(tasks)
      .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(inArray(tasks.id, ids), eq(tasks.workspaceId, scope.workspaceId)));
  });
}

export async function restoreTask(id: string, scope: TaskScope) {
  await db.transaction(async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`
      WITH RECURSIVE subtree AS (
        SELECT id FROM tasks WHERE id = ${id}::uuid AND workspace_id = ${scope.workspaceId}::uuid
        UNION ALL
        SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
        WHERE t.workspace_id = ${scope.workspaceId}::uuid
      )
      SELECT id FROM subtree
    `);
    const ids = result.rows.map((r) => r.id);
    if (!ids.length) return;
    await tx.update(tasks)
      .set({ deletedAt: null, updatedAt: sql`now()` })
      .where(and(inArray(tasks.id, ids), eq(tasks.workspaceId, scope.workspaceId)));
  });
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
    if (row && row.recurrenceUnit) {
      const next = nextRecurrenceInput(row);
      if (next) await tx.insert(tasks).values(taskInsertValues(scope, next));
    }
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
