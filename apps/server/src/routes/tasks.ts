import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { db } from '../db/client';
import {
  tasks, projects, spaces, spaceMembers, taskPageLinks
} from '@zhipane/db';
import { createAiProviderForContext, isAiDisabledError, resolveWorkspaceRuntimeConfig } from '../services/ai.service';
import {
  taskCreateSchema, taskPatchSchema, createTask, patchTask, deleteTask, listTasks,
  countTasks, normalizeTaskPage, TASK_SCALARS, TASK_DATES,
  assertTaskRelations, TaskRelationError, queryCalendar, getTaskReviewStats
} from '../services/task-write.service';
import { canManageWorkspace, canViewPage, canViewSpace, canViewWorkspace } from '../services/permission.service';
import { getPageById, getSpaceById } from '../repositories/page.repository';
import { getProjectContext } from '../services/project-context.service';
import {
  listLinksByTask, linkTaskPage, unlinkTaskPage, TaskLinkError
} from '../services/task-link.service';

export const taskRoutes = new Hono<AppEnv>();
taskRoutes.use('*', authMiddleware);

/**
 * REST workbench scope comes from the request, not from "first workspace".
 * MCP/Agent keep using getPrimaryWorkspaceId when no UI context exists.
 */
async function resolveWorkspace(c: Context, userId: string): Promise<string> {
  let raw = c.req.query('workspaceId');
  if (!raw && c.req.method !== 'GET') {
    try {
      const body = await c.req.json() as { workspaceId?: unknown };
      if (typeof body?.workspaceId === 'string') raw = body.workspaceId;
    } catch { /* bodyless DELETE / empty body */ }
  }
  if (!raw || !/^[0-9a-f-]{36}$/i.test(raw) || !(await canViewWorkspace(userId, raw))) {
    throw new HTTPException(403, { message: 'workspaceId is missing or not accessible' });
  }
  return raw;
}

function linkErrorResponse(c: Context, err: unknown) {
  if (err instanceof TaskLinkError) return c.json({ error: err.message }, err.status);
  if (err instanceof TaskRelationError) return c.json({ error: err.message }, err.status);
  throw err;
}

function taskWriteError(c: Context, err: unknown) {
  if (err instanceof TaskRelationError) return c.json({ error: err.message }, err.status);
  throw err;
}

// ---------------------------------------------------------------- projects
const projectInput = z.object({
  name: z.string().min(1).max(200),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#22c55e'),
  description: z.string().max(2000).optional(),
  spaceId: z.string().uuid().optional().nullable(),
  archived: z.boolean().optional()
});

taskRoutes.get('/projects', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const rows = await db
    .select({
      id: projects.id,
      workspaceId: projects.workspaceId,
      spaceId: projects.spaceId,
      name: projects.name,
      color: projects.color,
      description: projects.description,
      position: projects.position,
      archived: projects.archived,
      createdAt: projects.createdAt,
      updatedAt: projects.updatedAt,
      spaceName: spaces.name
    })
    .from(projects)
    .leftJoin(spaces, and(eq(spaces.id, projects.spaceId), isNull(spaces.deletedAt)))
    .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
    .orderBy(projects.position, projects.name);
  return c.json({ projects: rows });
});

taskRoutes.post('/projects', zValidator('json', projectInput), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const body = c.req.valid('json');
  const [row] = await db
    .insert(projects)
    .values({
      workspaceId,
      name: body.name,
      color: body.color,
      description: body.description ?? null,
      spaceId: body.spaceId ?? null,
      archived: body.archived ?? false
    })
    .returning();
  return c.json({ project: row }, 201);
});

taskRoutes.patch('/projects/:id', zValidator('json', projectInput.partial()), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const [row] = await db
    .update(projects)
    .set({ ...body, updatedAt: new Date() })
    .where(and(
      eq(projects.id, id),
      eq(projects.workspaceId, workspaceId),
      isNull(projects.deletedAt)
    ))
    .returning();
  if (!row) return c.json({ error: 'project not found' }, 404);
  return c.json({ project: row });
});

taskRoutes.post('/projects/:id/bind-space', zValidator('json', z.object({
  spaceId: z.string().uuid().optional(),
  createNew: z.boolean().optional(),
  name: z.string().min(1).max(200).optional()
})), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  if (!(await canManageWorkspace(user.id, workspaceId))) return c.json({ error: 'Forbidden' }, 403);
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const [project] = await db.select().from(projects).where(and(
    eq(projects.id, id),
    eq(projects.workspaceId, workspaceId),
    isNull(projects.deletedAt)
  )).limit(1);
  if (!project) return c.json({ error: 'project not found' }, 404);

  let spaceId: string | null = body.spaceId ?? null;
  if (body.createNew) {
    const [space] = await db.insert(spaces).values({
      workspaceId,
      name: body.name?.trim() || `${project.name} 知识空间`,
      spaceKind: 'project',
      lifecycleStatus: 'active'
    }).returning();
    await db.insert(spaceMembers).values({ spaceId: space.id, userId: user.id, role: 'admin' });
    spaceId = space.id;
  } else if (spaceId) {
    const [space] = await db.select({ id: spaces.id }).from(spaces).where(and(
      eq(spaces.id, spaceId),
      eq(spaces.workspaceId, workspaceId),
      isNull(spaces.deletedAt)
    )).limit(1);
    if (!space) return c.json({ error: 'spaceId does not belong to this workspace' }, 400);
  } else {
    return c.json({ error: 'spaceId or createNew is required' }, 400);
  }

  const [row] = await db.update(projects)
    .set({ spaceId, updatedAt: new Date() })
    .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
    .returning();
  return c.json({ project: row });
});

taskRoutes.get('/projects/:id/context', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const context = await getProjectContext(user.id, workspaceId, c.req.param('id'));
  if (!context) return c.json({ error: 'project not found' }, 404);
  return c.json(context);
});

taskRoutes.delete('/projects/:id', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const id = c.req.param('id');
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx.update(projects)
      .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
      .returning({ id: projects.id });
    if (rows[0]) {
      // Match the UI wording: related tasks become uncategorised instead of
      // pointing at a soft-deleted project.
      await tx.update(tasks)
        .set({ projectId: null, updatedAt: sql`now()` })
        .where(and(eq(tasks.projectId, id), eq(tasks.workspaceId, workspaceId)));
    }
    return rows;
  });
  if (!deleted[0]) return c.json({ error: 'project not found' }, 404);
  return c.json({ ok: true });
});

// ------------------------------------------------------- task ↔ page links
taskRoutes.get('/:id/links', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  try {
    const links = await listLinksByTask(workspaceId, c.req.param('id'), user.id);
    return c.json({ links });
  } catch (err) { return linkErrorResponse(c, err); }
});

taskRoutes.post('/:id/links', zValidator('json', z.object({
  pageId: z.string().uuid(),
  relationType: z.enum(['source', 'reference', 'output'])
})), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const body = c.req.valid('json');
  try {
    const link = await linkTaskPage(workspaceId, c.req.param('id'), body.pageId, body.relationType, user.id);
    return c.json({ link }, 201);
  } catch (err) { return linkErrorResponse(c, err); }
});

taskRoutes.delete('/:id/links/:linkId', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  try {
    await unlinkTaskPage(workspaceId, { linkId: c.req.param('linkId') }, user.id);
    return c.json({ ok: true });
  } catch (err) { return linkErrorResponse(c, err); }
});

// ------------------------------------------------------------------- tasks
// `scheduled` places a task on the calendar/gantt timeline (ZenithFlow parity);
// `today` and `priority` are ZhiPane extensions kept on top of that model.
// Schema + writes live in task-write.service so REST and MCP stay identical.
// REST deliberately strips workspaceId: a session may only write to its own
// primary workspace (MCP resolves it from the token binding instead).
const taskInput = taskCreateSchema.omit({ workspaceId: true });

taskRoutes.get('/', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const num = (key: string) => {
    const raw = c.req.query(key);
    if (raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const filter = {
    status: c.req.query('status'),
    projectId: c.req.query('projectId'),
    // Calendar / gantt fetch a window of scheduled work via ?from=&to=.
    from: c.req.query('from'),
    to: c.req.query('to'),
    limit: num('limit'),
    offset: num('offset')
  };
  const { limit, offset } = normalizeTaskPage(filter);
  const [rows, total] = await Promise.all([
    listTasks({ userId: user.id, workspaceId }, filter),
    countTasks({ userId: user.id, workspaceId }, filter)
  ]);
  return c.json({ tasks: rows, total, hasMore: offset + rows.length < total, offset, limit });
});

// Independent calendar window: includes long events crossing the window and
// excludes deleted/cancelled tasks. This is NOT derived from the paged list.
taskRoutes.get('/calendar', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const q = c.req.query();
  if (!q.from || !q.to) return c.json({ error: 'from and to are required' }, 400);
  try {
    return c.json(await queryCalendar({ userId: user.id, workspaceId }, {
      from: q.from, to: q.to, projectId: q.projectId,
      includeCompleted: q.includeCompleted !== 'false',
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined
    }));
  } catch (err) { return taskWriteError(c, err); }
});

/** Weekly review counters come from SQL aggregation over the whole workspace. */
taskRoutes.get('/review-stats', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const since = c.req.query('since') ?? new Date(Date.now() - 7 * 86_400_000).toISOString();
  return c.json(await getTaskReviewStats({ userId: user.id, workspaceId }, since));
});

taskRoutes.post('/', zValidator('json', taskInput), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const body = c.req.valid('json');
  // A stale client-side filter (e.g. a project deleted earlier) used to send a
  // dangling projectId and blow up with an opaque FK 500. Reject it clearly so
  // the UI can recover instead of showing a generic "创建失败".
  if (body.projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, body.projectId), eq(projects.workspaceId, workspaceId))).limit(1);
    if (!project) return c.json({ error: 'projectId does not belong to this workspace' }, 400);
  }
  try {
    const row = await createTask({ userId: user.id, workspaceId }, body);
    return c.json({ task: row }, 201);
  } catch (err) { return taskWriteError(c, err); }
});

taskRoutes.get('/:id', async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const id = c.req.param('id');
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
    .limit(1);
  if (!row) return c.json({ error: 'task not found' }, 404);
  return c.json({ task: row });
});

taskRoutes.patch('/:id', zValidator('json', taskPatchSchema.omit({ workspaceId: true })), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const body = c.req.valid('json');
  try {
    const row = await patchTask(c.req.param('id'), { userId: user.id, workspaceId }, body);
    if (!row) return c.json({ error: 'task not found' }, 404);
    return c.json({ task: row });
  } catch (err) { return taskWriteError(c, err); }
});

taskRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  await deleteTask(c.req.param('id'), { userId: user.id, workspaceId: await resolveWorkspace(c, user.id) });
  return c.json({ ok: true });
});

/**
 * Duplicate a task, optionally overriding fields. Parent/child session links
 * are paused: copies are independent tasks, not execution segments.
 */
taskRoutes.post('/:id/duplicate', zValidator('json', taskInput.partial()), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const id = c.req.param('id');
  const overrides = c.req.valid('json');

  const [src] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
    .limit(1);
  if (!src) return c.json({ error: 'task not found' }, 404);

  const { id: _id, createdAt: _c, updatedAt: _u, seriesId: _s, occurrenceIndex: _o, ...rest } = src;
  const values: Record<string, unknown> = { ...rest, completedAt: null, parentTaskId: null };
  for (const k of TASK_SCALARS) {
    if (overrides[k] !== undefined) values[k] = overrides[k];
  }
  // Client-supplied parent links are never accepted while this model is paused.
  values.parentTaskId = null;
  for (const k of TASK_DATES) {
    const v = overrides[k as keyof typeof overrides] as string | null | undefined;
    if (v !== undefined) values[k] = v ? new Date(v) : null;
  }
  try {
    await assertTaskRelations({ userId: user.id, workspaceId }, {
      projectId: values.projectId as string | null | undefined,
      pageId: values.pageId as string | null | undefined,
      spaceId: values.spaceId as string | null | undefined,
      dependencies: values.dependencies as string[] | undefined
    });
    const row = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(tasks).values(values as typeof tasks.$inferInsert).returning();
      if (inserted?.pageId) {
        await tx.insert(taskPageLinks).values({
          workspaceId, taskId: inserted.id, pageId: inserted.pageId,
          relationType: 'reference', createdBy: user.id
        }).onConflictDoNothing();
      }
      return inserted;
    });
    return c.json({ task: row }, 201);
  } catch (err) { return taskWriteError(c, err); }
});

// --------------------------------------------------------------------- AI
// ZenithFlow shipped its own AI settings in localStorage. Here the task AI
// features go through ZhiPane's unified, encrypted AI config instead, so the
// Space privacy policy (cloud_allowed / local_only / disabled) is honoured.

/** Extract a JSON value from a model reply that may be fenced or prose-wrapped. */
function parseJsonReply<T>(raw: string): T | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : raw).trim();
  const start = candidate.search(/[[{]/);
  if (start === -1) return null;
  const end = Math.max(candidate.lastIndexOf(']'), candidate.lastIndexOf('}'));
  if (end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/**
 * The task record is the only trusted source of AI scope. A missing taskId or
 * a task without a readable space is rejected instead of falling back to a
 * workspace-wide cloud context.
 */
async function resolveTaskAiSpace(
  userId: string, workspaceId: string, taskId: string
): Promise<{ denied: true } | { denied: false; spaceId: string; task: typeof tasks.$inferSelect }> {
  const [task] = await db.select().from(tasks).where(and(
    eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)
  )).limit(1);
  if (!task || !task.spaceId) return { denied: true };
  const space = await getSpaceById(task.spaceId);
  if (!space || space.workspaceId !== workspaceId || !(await canViewSpace(userId, task.spaceId))) {
    return { denied: true };
  }
  return { spaceId: task.spaceId, task, denied: false };
}

/** Read only pages the caller can actually view, for the task prompt. */
async function readableTaskSourceText(userId: string, workspaceId: string, taskId: string): Promise<string[]> {
  const links = await listLinksByTask(workspaceId, taskId, userId);
  const texts: string[] = [];
  for (const link of links) {
    if (link.relationType === 'output') continue;
    if (!(await canViewPage(userId, link.pageId))) continue;
    const page = await getPageById(link.pageId);
    if (!page || page.deletedAt || page.status === 'deleted') continue;
    if (page.workspaceId !== workspaceId || page.spaceId !== link.spaceId) continue;
    texts.push(`[${link.relationType}] ${page.title}\n${(page.textContent ?? '').slice(0, 4000)}`);
  }
  return texts;
}

async function spaceAiPolicy(workspaceId: string, spaceId: string, userId: string) {
  const config = await resolveWorkspaceRuntimeConfig({ workspaceId, spaceId, userId });
  return config.policy;
}

/** Break a goal into concrete, actionable subtasks. */
taskRoutes.post('/ai/breakdown', zValidator('json', z.object({
  title: z.string().min(1).max(500),
  notes: z.string().max(5000).optional(),
  count: z.number().int().min(2).max(10).default(5),
  taskId: z.string().uuid()
})), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const { title, notes, count, taskId } = c.req.valid('json');
  const source = await resolveTaskAiSpace(user.id, workspaceId, taskId);
  if (source.denied) return c.json({ error: 'Forbidden' }, 403);
  if (await spaceAiPolicy(workspaceId, source.spaceId, user.id) === 'disabled') {
    return c.json({ error: '当前空间已禁用 AI' }, 403);
  }

  try {
    const sourceText = await readableTaskSourceText(user.id, workspaceId, taskId);
    const ai = await createAiProviderForContext({ workspaceId, spaceId: source.spaceId, userId: user.id });
    const reply = await ai.generateText([
      {
        role: 'system',
        content:
          '你是一位 GTD 任务拆解专家。把目标拆成可立即执行的具体子任务。' +
          '只返回 JSON 数组，每项形如 {"title": string, "estimatedDuration": number}，' +
          'estimatedDuration 为预计分钟数。不要输出任何解释。'
      },
      {
        role: 'user',
        content: [
          `目标：${title}`,
          notes ? `补充说明：${notes}` : '',
          ...sourceText.map((text, i) => `[来源${i + 1}] ${text}`),
          `请拆解为最多 ${count} 个子任务。`
        ].filter(Boolean).join('\n')
      }
    ]);

    const parsed = parseJsonReply<{ title: string; estimatedDuration?: number }[]>(reply);
    if (!parsed || !Array.isArray(parsed)) {
      return c.json({ error: 'AI 返回格式无法解析', raw: reply.slice(0, 500) }, 502);
    }
    const subtasks = parsed
      .filter((s) => s && typeof s.title === 'string' && s.title.trim())
      .slice(0, count)
      .map((s) => ({
        title: s.title.trim().slice(0, 500),
        estimatedDuration: Number.isFinite(s.estimatedDuration) ? Math.max(0, Math.round(s.estimatedDuration!)) : 30
      }));
    return c.json({ subtasks });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: '当前空间已禁用 AI' }, 403);
    return c.json({ error: (err as Error).message }, 500);
  }
});

/** Rank the caller's open tasks by urgency and explain the ordering. */
taskRoutes.post('/ai/prioritize', zValidator('json', z.object({
  taskIds: z.array(z.string().uuid()).min(1).max(50).optional()
}).optional().default({})), async (c) => {
  const user = c.get('user');
  const workspaceId = await resolveWorkspace(c, user.id);
  const body = c.req.valid('json');

  const conditions = [eq(tasks.workspaceId, workspaceId), ne(tasks.status, 'done')];
  if (body?.taskIds?.length) conditions.push(inArray(tasks.id, body.taskIds));
  const rows = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      estimatedDuration: tasks.estimatedDuration,
      spaceId: tasks.spaceId,
      pageId: tasks.pageId
    })
    .from(tasks)
    .where(and(...conditions))
    .limit(50);

  // Only tasks with a real, readable source space may enter the prompt. A
  // missing spaceId must never be interpreted as "cloud_allowed".
  const sourceVisible: typeof rows = [];
  for (const row of rows) {
    if (!row.spaceId) continue;
    if (!(await canViewSpace(user.id, row.spaceId))) continue;
    if (row.pageId && !(await canViewPage(user.id, row.pageId))) continue;
    sourceVisible.push(row);
  }
  const allowedRows = sourceVisible;
  if (allowedRows.length === 0) return c.json({ ranking: [] });

  // Never send tasks from a disabled Space to any model. If a source Space is
  // local_only, use that strict context for the whole batch so no cloud call
  // can see other tasks' content.
  const policies = new Map<string, string>();
  const spaceIds = new Set(allowedRows.map((r) => r.spaceId).filter((id): id is string => !!id));
  for (const spaceId of spaceIds) {
    policies.set(spaceId, await spaceAiPolicy(workspaceId, spaceId, user.id));
  }
  const allowed = allowedRows.filter((r) => !r.spaceId || policies.get(r.spaceId) !== 'disabled');
  if (allowed.length === 0) return c.json({ ranking: [] });
  // A restricted source forbids cloud for the whole mixed batch.
  const strict = allowed.find((r) => r.spaceId && policies.get(r.spaceId) === 'local_only');
  const strictSpace = strict?.spaceId ?? undefined;

  try {
    const ai = await createAiProviderForContext({ workspaceId, spaceId: strictSpace, userId: user.id });
    const reply = await ai.generateText([
      {
        role: 'system',
        content:
          '你是一位 GTD 效率顾问。根据截止时间、优先级与预计耗时对任务排序，最紧急的排在最前。' +
          '只返回 JSON 数组，每项形如 {"id": string, "reason": string}，reason 用一句中文说明理由。不要输出解释。'
      },
      {
        role: 'user',
        content: `今天是 ${new Date().toISOString().slice(0, 10)}。请对以下任务排序：\n${JSON.stringify(allowed)}`
      }
    ]);

    const parsed = parseJsonReply<{ id: string; reason?: string }[]>(reply);
    if (!parsed || !Array.isArray(parsed)) {
      return c.json({ error: 'AI 返回格式无法解析', raw: reply.slice(0, 500) }, 502);
    }
    // Only echo back ids that actually belong to this workspace.
    const known = new Set(allowed.map((r) => r.id));
    const ranking = parsed
      .filter((r) => r && known.has(r.id))
      .map((r) => ({ id: r.id, reason: typeof r.reason === 'string' ? r.reason : '' }));
    return c.json({ ranking });
  } catch (err) {
    if (isAiDisabledError(err)) return c.json({ error: '当前空间已禁用 AI' }, 403);
    return c.json({ error: (err as Error).message }, 500);
  }
});
