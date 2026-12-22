import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../../env';
import { markdownToProseMirror, proseMirrorToMarkdown } from '../../utils/markdown';
import { assertHtmlBlockSizes, extractTextFromProseMirrorJson } from '../../utils/text';
import { enqueueOutputKnowledgeReview } from '../../services/wiki-curation.service';
import {
  TASK_STATUSES, TASK_PRIORITIES, TASK_RECURRENCE_UNITS,
  taskCreateSchema, taskPatchSchema, createTask, patchTask, deleteTask, completeTask,
  listTasks, getTask, listProjects, countTasks, queryCalendar
} from '../../services/task-write.service';
import { listLinksByTask, linkTaskPage, unlinkTaskPage } from '../../services/task-link.service';
import { getProjectContext } from '../../services/project-context.service';
import { createPage, getPageDetail } from '../../services/page.service';
import { canEditSpace, canViewPage, canEditPage } from '../../services/permission.service';
import { BLOCKS_JSON_SCHEMA, toProseMirrorNodes, blocksText, blockSchema } from '../blocks';
import {
  obj, str, num, idem, S, type ToolDef, rows, user,
  assertWorkspace, workspaceOfPage, assertContentSize, scopeOf,
  taskWorkspace, taskGuard, toTaskPageRelation,
  delegate,
} from './_shared';

export const taskSchemas = {
  tasks_list: z.object({ workspaceId: S.id.optional(), status: z.enum(TASK_STATUSES).optional(), projectId: S.optionalId, from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() }),
  tasks_get: z.object({ id: S.id }),
  tasks_list_projects: z.object({ workspaceId: S.id.optional() }),
  tasks_calendar: z.object({
    from: z.string(), to: z.string(), workspaceId: S.id.optional(), projectId: S.optionalId,
    includeCompleted: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional()
  }),
  tasks_create: taskCreateSchema.extend({ idempotencyKey: S.idempotency }),
  tasks_update: taskPatchSchema.omit({ workspaceId: true }).extend({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_delete: z.object({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_complete: z.object({ id: S.id, idempotencyKey: S.idempotency }),
  tasks_get_context: z.object({ taskId: S.id }),
  tasks_link_page: z.object({ taskId: S.id, pageId: S.id, relationType: z.string().min(1).max(120) }),
  tasks_unlink_page: z.object({ taskId: S.id, pageId: S.id, relationType: z.string().min(1).max(120) }),
  tasks_submit_output: z.object({
    taskId: S.id, title: S.text,
    blocks: z.array(blockSchema).max(50).optional(),
    markdown: z.string().min(1).max(8 * 1024 * 1024).optional(),
    contentJson: z.unknown().optional(),
    spaceId: S.optionalId, markDone: z.boolean().optional(),
    idempotencyKey: S.idempotency
  }),
  projects_get_context: z.object({ projectId: S.id }),
  calendar_get_feed_url: z.object({ workspaceId: S.id.optional() }),
};

const schemas = taskSchemas as Record<string, z.ZodTypeAny>;
export const taskTools: ToolDef[] = [
  {
    name: 'tasks_list', description: '列出任务，可按状态/项目/时间窗口过滤；返回 camelCase 字段', scope: 'tasks:read',
    inputSchema: obj({
      workspaceId: str('可选；不传时使用 token 绑定的知识库，否则用户最早加入的知识库'),
      status: { type: 'string', enum: [...TASK_STATUSES], description: '任务状态' },
      projectId: str('项目 uuid'),
      from: str('ISO 8601 起始，如 2026-11-06T00:00:00Z'),
      to: str('ISO 8601 结束'),
      limit: num('最多返回条数，默认 100，上限 200'),
      offset: num('分页起点（0 起）；返回 nextCursor 可继续翻页')
    }),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_list.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      const scope = { userId: user(c).id, workspaceId: ws };
      const [tasks, total] = await Promise.all([
        listTasks(scope, v), countTasks(scope, v)
      ]);
      const nextOffset = (v.offset ?? 0) + tasks.length;
      return {
        tasks, total,
        nextCursor: nextOffset < total ? String(nextOffset) : null,
        hasMore: nextOffset < total
      };
    }
  },
  {
    name: 'tasks_get', description: '读取单个任务（camelCase 字段，含 workspaceId/projectId）', scope: 'tasks:read',
    inputSchema: obj({ id: str('task uuid') }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const { id } = schemas.tasks_get.parse(a);
      const task = await getTask(id);
      if (!task) throw new Error('Task not found');
      await assertWorkspace(c, task.workspaceId);
      return { task };
    }
  },
  {
    name: 'tasks_list_projects', description: '列出项目', scope: 'tasks:read',
    inputSchema: obj({ workspaceId: str('可选') }),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_list_projects.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      return { projects: await listProjects({ userId: user(c).id, workspaceId: ws }) };
    }
  },
  {
    name: 'tasks_calendar', description: '按时间窗口查询日程（带时间的任务）', scope: 'tasks:read',
    inputSchema: obj({
      from: str('ISO 8601 起始'), to: str('ISO 8601 结束'), workspaceId: str('可选'),
      projectId: str('项目 uuid（可选）'), includeCompleted: { type: 'boolean', description: '是否包含已完成任务，默认 true' },
      limit: num('最多返回条数，默认 200，上限 200；超限用 offset/nextCursor 翻页'),
      offset: num('分页起点（0 起）')
    }, ['from', 'to']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const v = schemas.tasks_calendar.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      const result = await queryCalendar({ userId: user(c).id, workspaceId: ws }, v);
      const nextOffset = result.offset + result.tasks.length;
      return {
        events: result.tasks, total: result.total,
        nextCursor: nextOffset < result.total ? String(nextOffset) : null,
        hasMore: nextOffset < result.total,
        limitExceeded: result.total > result.limit
      };
    }
  },
  // ------------------------------------------------------------ tasks write
  {
    name: 'tasks_create', description: '新建任务（与 POST /api/tasks 共用 service；支持全部字段）', scope: 'tasks:write',
    inputSchema: obj({
      title: str('标题'),
      workspaceId: str('可选；不传时的默认规则见 tasks_list'),
      notes: str('备注'),
      status: { type: 'string', enum: [...TASK_STATUSES], default: 'inbox', description: '默认 inbox' },
      priority: { type: 'string', enum: [...TASK_PRIORITIES], default: 'none', description: '默认 none' },
      projectId: str('项目 uuid 或 null'), spaceId: str('空间 uuid 或 null'),
      dueDate: str('ISO 8601，如 2026-11-06T09:00:00Z'),
      startDate: str('ISO 8601'), endDate: str('ISO 8601'),
      recurrenceEndDate: str('ISO 8601'),
      position: num('排序，默认 0'),
      recurrenceUnit: { type: 'string', enum: [...TASK_RECURRENCE_UNITS] },
      recurrenceInterval: num('重复间隔，正整数'),
      progress: num('0-100，默认 0'), estimatedDuration: num('预计时长（分钟）'),
      context: str('GTD 情境，如 @computer'),
      tags: { type: 'array', items: { type: 'string' } },
      dependencies: { type: 'array', items: { type: 'string' }, description: '依赖的任务 uuid 数组' },
      isAllDay: { type: 'boolean', default: false },
      parentTaskId: str('父任务 uuid 或 null'),
      ...idem
    }, ['title']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_create.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      if (v.projectId) {
        const p = await rows(sql`SELECT id FROM projects WHERE id=${v.projectId}::uuid AND workspace_id=${ws}::uuid LIMIT 1`);
        if (!p[0]) throw new Error('projectId does not belong to this workspace');
      }
      return { task: await createTask({ userId: user(c).id, workspaceId: ws }, v) };
    }
  },
  {
    name: 'tasks_update', description: '更新任务任意字段（与 PATCH /api/tasks/:id 共用 service）', scope: 'tasks:write',
    inputSchema: obj({
      id: str('task uuid'), title: str('新标题'), notes: str('备注'),
      status: { type: 'string', enum: [...TASK_STATUSES] },
      priority: { type: 'string', enum: [...TASK_PRIORITIES] },
      progress: num('0-100'), estimatedDuration: num('预计时长（分钟）'),
      projectId: str('项目 uuid 或 null'), spaceId: str('空间 uuid 或 null'),
      dueDate: str('ISO 8601'), startDate: str('ISO 8601'), endDate: str('ISO 8601'),
      completedAt: str('ISO 8601 或 null'),
      recurrenceUnit: { type: 'string', enum: [...TASK_RECURRENCE_UNITS] },
      recurrenceInterval: num('重复间隔'), recurrenceEndDate: str('ISO 8601'),
      context: str('GTD 情境'), tags: { type: 'array', items: { type: 'string' } },
      dependencies: { type: 'array', items: { type: 'string' } },
      isAllDay: { type: 'boolean' }, position: num('排序'), parentTaskId: str('父任务 uuid 或 null'),
      ...idem
    }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_update.parse(a);
      const ws = await taskGuard(c, v.id);
      // Validate projectId uniformly now that move/update are one tool.
      if (v.projectId) {
        const p = await rows(sql`SELECT id FROM projects WHERE id=${v.projectId}::uuid AND workspace_id=${ws}::uuid LIMIT 1`);
        if (!p[0]) throw new Error('projectId does not belong to this workspace');
      }
      const task = await patchTask(v.id, { userId: user(c).id, workspaceId: ws }, v);
      if (!task) throw new Error('Task not found');
      return { task };
    }
  },
  {
    name: 'tasks_delete', description: '删除任务', scope: 'tasks:write',
    inputSchema: obj({ id: str('task uuid'), ...idem }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const { id } = schemas.tasks_delete.parse(a);
      const ws = await taskGuard(c, id);
      await deleteTask(id, { userId: user(c).id, workspaceId: ws });
      return { ok: true };
    }
  },
  {
    name: 'tasks_complete', description: '标记任务完成（status=done, progress=100）', scope: 'tasks:write',
    inputSchema: obj({ id: str('task uuid'), ...idem }, ['id']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const { id } = schemas.tasks_complete.parse(a);
      const ws = await taskGuard(c, id);
      const task = await completeTask(id, { userId: user(c).id, workspaceId: ws });
      if (!task) throw new Error('Task not found');
      return { task };
    }
  },
  {
    name: 'tasks_get_context',
    description: '读取任务完整上下文：任务详情、项目与空间信息，以及 source/reference/output 关联笔记及其 Markdown 正文',
    scope: 'tasks:read',
    inputSchema: obj({ taskId: str('task uuid') }, ['taskId']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const { taskId } = schemas.tasks_get_context.parse(a);
      const task = await getTask(taskId);
      if (!task) throw new Error('Task not found');
      const workspaceId = task.workspaceId;
      await assertWorkspace(c, workspaceId);

      const project = task.projectId
        ? (await rows<{
            id: string; name: string; description: string | null;
            space_id: string | null; color: string; archived: boolean
          }>(sql`SELECT id, name, description, space_id, color, archived FROM projects WHERE id = ${task.projectId}::uuid LIMIT 1`))[0] ?? null
        : null;
      const spaceId = task.spaceId ?? project?.space_id ?? null;
      const space = spaceId
        ? (await rows<{ id: string; name: string; description: string | null; lifecycle_status: string }>(
            sql`SELECT id, name, description, lifecycle_status FROM spaces WHERE id = ${spaceId}::uuid LIMIT 1`
          ))[0] ?? null
        : null;

      type ContextLink = {
        pageId: string; title: string; spaceId: string; contentVersion: number;
        relationType: string; markdown: string;
      };
      const grouped: { source: ContextLink[]; reference: ContextLink[]; output: ContextLink[] } = {
        source: [], reference: [], output: []
      };
      const raw = await listLinksByTask(workspaceId, taskId, user(c).id);
      const links = (Array.isArray(raw) ? raw : (raw as { links?: unknown } | null)?.links ?? []) as Array<Record<string, unknown>>;
      for (const link of links) {
        const pageId = typeof link.pageId === 'string' ? link.pageId
          : typeof link.targetId === 'string' ? link.targetId
          : typeof link.id === 'string' ? link.id : null;
        if (!pageId) continue;
        const relationType = String(link.relationType ?? link.relation ?? '');
        const lower = relationType.toLowerCase();
        const bucket = lower.includes('source') ? 'source'
          : lower.includes('output') ? 'output' : 'reference';
        const page = await getPageDetail(pageId) as {
          id: string; title: string; spaceId: string; contentVersion: number; contentJson?: unknown
        } | null;
        if (!page || !(await canViewPage(user(c).id, pageId))) continue;
        grouped[bucket].push({
          pageId, title: page.title, spaceId: page.spaceId,
          contentVersion: page.contentVersion, relationType,
          markdown: proseMirrorToMarkdown(page.contentJson)
        });
      }
      return {
        task, project, space,
        links: grouped,
        hint: 'source/reference/output notes are grouped by relation; markdown is derived from contentJson'
      };
    }
  },
  {
    name: 'tasks_link_page',
    description: '把已有笔记关联到任务（relationType 如 source / reference / output）',
    scope: 'tasks:write',
    inputSchema: obj({
      taskId: str('task uuid'), pageId: str('page uuid'),
      relationType: { type: 'string', enum: ['source', 'reference', 'output'], description: '关联类型' }
    }, ['taskId', 'pageId', 'relationType']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_link_page.parse(a);
      const ws = await taskGuard(c, v.taskId);
      const pageWs = await workspaceOfPage(c, v.pageId);
      if (pageWs !== ws) throw new Error('Task and page must belong to the same workspace');
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const link = await linkTaskPage(ws, v.taskId, v.pageId, toTaskPageRelation(v.relationType), user(c).id);
      return { ok: true, link };
    }
  },
  {
    name: 'tasks_unlink_page',
    description: '移除任务与笔记的指定关联（relationType 须与建立时一致）',
    scope: 'tasks:write',
    inputSchema: obj({
      taskId: str('task uuid'), pageId: str('page uuid'),
      relationType: { type: 'string', enum: ['source', 'reference', 'output'], description: '关联类型' }
    }, ['taskId', 'pageId', 'relationType']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_unlink_page.parse(a);
      const ws = await taskGuard(c, v.taskId);
      const pageWs = await workspaceOfPage(c, v.pageId);
      if (pageWs !== ws) throw new Error('Task and page must belong to the same workspace');
      if (!(await canEditPage(user(c).id, v.pageId))) throw new Error('Forbidden');
      const result = await unlinkTaskPage(ws, {
        taskId: v.taskId, pageId: v.pageId, relationType: toTaskPageRelation(v.relationType)
      }, user(c).id);
      return { ok: true, result };
    }
  },
  {
    name: 'tasks_submit_output',
    description: '为任务创建产出笔记（自动关联 relationType=output），可选标记任务完成，并异步触发知识更新检查',
    scope: 'tasks:write',
    inputSchema: obj({
      taskId: str('task uuid'), title: str('产出笔记标题'),
      blocks: BLOCKS_JSON_SCHEMA,
      contentJson: { type: 'object', description: '结构化 ProseMirror JSON，可选' },
      markdown: str('Markdown 原文，可选'),
      spaceId: str('目标空间 uuid，可选；默认取任务或项目的空间'),
      markDone: { type: 'boolean', description: '为 true 时同时把任务标记为完成' },
      ...idem
    }, ['taskId', 'title']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:write');
      const v = schemas.tasks_submit_output.parse(a);
      const workspaceId = await taskGuard(c, v.taskId);
      const task = await getTask(v.taskId);
      if (!task) throw new Error('Task not found');
      const project = task.projectId
        ? (await rows<{ space_id: string | null }>(
            sql`SELECT space_id FROM projects WHERE id = ${task.projectId}::uuid LIMIT 1`
          ))[0] ?? null
        : null;
      const spaceId = v.spaceId ?? task.spaceId ?? project?.space_id ?? null;
      if (!spaceId) throw new Error('No space available for the output page; pass spaceId');
      const [spaceRow] = await rows<{ workspace_id: string }>(
        sql`SELECT workspace_id FROM spaces WHERE id = ${spaceId}::uuid LIMIT 1`
      );
      if (!spaceRow) throw new Error('Space not found');
      if (spaceRow.workspace_id !== workspaceId) throw new Error('Task and space must belong to the same workspace');
      await assertWorkspace(c, spaceRow.workspace_id);
      if (!(await canEditSpace(user(c).id, spaceId))) throw new Error('Forbidden');

      const contentJson = v.blocks
        ? { type: 'doc', content: toProseMirrorNodes(v.blocks) }
        : v.markdown ? markdownToProseMirror(v.markdown)
        : (v.contentJson ?? { type: 'doc', content: [] });
      assertContentSize(contentJson);
      assertHtmlBlockSizes(contentJson);
      const textContent = v.blocks ? blocksText(v.blocks)
        : v.markdown ? extractTextFromProseMirrorJson(contentJson) : undefined;
      const { page } = await createPage(user(c), {
        spaceId, title: v.title, contentJson, textContent, parentPageId: null
      } as never);
      const pageId = (page as { id: string }).id;
      const link = await linkTaskPage(workspaceId, v.taskId, pageId, 'output', user(c).id);
      const updatedTask = v.markDone
        ? await completeTask(v.taskId, { userId: user(c).id, workspaceId })
        : task;

      // T14: ask the wiki side to schedule a knowledge-update review for this output.
      const knowledgeCheck = await enqueueOutputKnowledgeReview({
        workspaceId, spaceId, taskId: v.taskId, outputPageId: pageId
      });
      const job = knowledgeCheck as { jobId?: string; reused?: boolean } | undefined;
      return {
        page, link, task: updatedTask,
        knowledgeCheck,
        knowledgeCheckJobId: job?.jobId ?? null,
        knowledgeCheckReused: job?.reused ?? false
      };
    }
  },
  {
    name: 'projects_get_context',
    description: '读取项目上下文：项目详情、关联任务与空间信息（由 project-context 服务聚合）',
    scope: 'tasks:read',
    inputSchema: obj({ projectId: str('project uuid') }, ['projectId']),
    run: async (c, a) => {
      scopeOf(c, 'tasks:read');
      const { projectId } = schemas.projects_get_context.parse(a);
      const found = await rows<{ workspace_id: string }>(
        sql`SELECT workspace_id FROM projects WHERE id = ${projectId}::uuid LIMIT 1`
      );
      if (!found[0]) throw new Error('Project not found');
      await assertWorkspace(c, found[0].workspace_id);
      const context = await getProjectContext(user(c).id, found[0].workspace_id, projectId);
      return { context };
    }
  },
  {
    name: 'calendar_get_feed_url', description: '返回 CalDAV 与 .ics 订阅地址', scope: 'calendar:read',
    inputSchema: obj({ workspaceId: str('可选') }),
    run: async (c, a) => {
      scopeOf(c, 'calendar:read');
      const v = schemas.calendar_get_feed_url.parse(a);
      const ws = await taskWorkspace(c, v.workspaceId);
      const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
      return {
        caldavUrl: `${base}/caldav/${user(c).id}/calendars/${ws}/`,
        icsUrl: `${base}/caldav/${user(c).id}/calendars/${ws}/feed.ics`,
        hint: 'CalDAV 客户端用 Agent Token 作为密码（Basic）或在 Authorization 头传 Bearer'
      };
    }
  },
];

// ---------------------------------------------------------- canonical surface (8 tools)
export const taskPublicSchemas = {
  tasks_list: z.object({
    view: z.enum(['list', 'calendar']).default('list'),
    workspaceId: S.id.optional(), status: z.enum(TASK_STATUSES).optional(),
    projectId: S.optionalId, from: z.string().optional(), to: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional(),
    includeCompleted: z.boolean().optional()
  }).refine((v) => v.view !== 'calendar' || (!!v.from && !!v.to), {
    message: 'view=calendar requires from and to'
  }),
  tasks_get: z.object({ taskId: S.id, includeContext: z.boolean().default(false) }),
  projects_get: z.object({ projectId: S.optionalId, workspaceId: S.id.optional() }),
  tasks_update: taskSchemas.tasks_update,
  tasks_manage: z.object({
    action: z.enum(['complete', 'delete', 'link_page', 'unlink_page']),
    taskId: S.id, pageId: S.optionalId,
    relationType: z.enum(['source', 'reference', 'output']).optional(),
    idempotencyKey: S.idempotency
  }).refine(
    (v) => !['link_page', 'unlink_page'].includes(v.action) || (!!v.pageId && !!v.relationType),
    { message: 'link_page/unlink_page require pageId and relationType' }
  ),
  tasks_create: taskSchemas.tasks_create,
  tasks_submit_output: taskSchemas.tasks_submit_output,
  calendar_get_feed_url: taskSchemas.calendar_get_feed_url
};

export const taskPublicTools: ToolDef[] = [
  {
    name: 'tasks_list', scope: 'tasks:read',
    description: '列出任务或日程：view=list(默认)/calendar(需 from/to)',
    inputSchema: obj({
      view: { type: 'string', enum: ['list', 'calendar'], description: '默认 list' },
      workspaceId: str('可选'), status: { type: 'string', enum: [...TASK_STATUSES] },
      projectId: str('项目 uuid'), from: str('ISO 8601 起始'), to: str('ISO 8601 结束'),
      limit: num('最多返回条数，默认 100'), offset: num('分页起点；用 nextCursor 继续'),
      includeCompleted: { type: 'boolean', description: 'calendar 是否包含已完成任务' }
    }),
    run: async (c, a) => {
      const v = taskPublicSchemas.tasks_list.parse(a);
      return v.view === 'calendar'
        ? delegate(taskTools, 'tasks_calendar').run(c, {
          from: v.from, to: v.to, workspaceId: v.workspaceId, projectId: v.projectId,
          limit: v.limit, offset: v.offset, includeCompleted: v.includeCompleted
        })
        : delegate(taskTools, 'tasks_list').run(c, v);
    }
  },
  {
    name: 'tasks_get', scope: 'tasks:read',
    description: '读取单个任务；includeContext=true 时聚合项目/空间与关联笔记 Markdown',
    inputSchema: obj({
      taskId: str('task uuid'),
      includeContext: { type: 'boolean', description: '默认 false；true 等价原 tasks_get_context' }
    }, ['taskId']),
    run: async (c, a) => {
      const v = taskPublicSchemas.tasks_get.parse(a);
      return v.includeContext
        ? delegate(taskTools, 'tasks_get_context').run(c, { taskId: v.taskId })
        : delegate(taskTools, 'tasks_get').run(c, { id: v.taskId });
    }
  },
  {
    name: 'projects_get', scope: 'tasks:read',
    description: '不传 projectId 返回项目列表；传入则返回单项目完整上下文',
    inputSchema: obj({
      projectId: str('project uuid，可选'), workspaceId: str('可选')
    }),
    run: async (c, a) => {
      const v = taskPublicSchemas.projects_get.parse(a);
      return v.projectId
        ? delegate(taskTools, 'projects_get_context').run(c, { projectId: v.projectId })
        : delegate(taskTools, 'tasks_list_projects').run(c, { workspaceId: v.workspaceId });
    }
  },
  delegate(taskTools, 'calendar_get_feed_url'),
  delegate(taskTools, 'tasks_create'),
  delegate(taskTools, 'tasks_update'),
  {
    name: 'tasks_manage', scope: 'tasks:write',
    description: '任务动作：action=complete/delete/link_page/unlink_page',
    inputSchema: obj({
      action: { type: 'string', enum: ['complete', 'delete', 'link_page', 'unlink_page'] },
      taskId: str('task uuid'), pageId: str('关联/解绑时必填'),
      relationType: { type: 'string', enum: ['source', 'reference', 'output'], description: '关联/解绑时必填' },
      ...idem
    }, ['action', 'taskId']),
    run: async (c, a) => {
      const v = taskPublicSchemas.tasks_manage.parse(a);
      const names = {
        complete: 'tasks_complete', delete: 'tasks_delete',
        link_page: 'tasks_link_page', unlink_page: 'tasks_unlink_page'
      } as const;
      const args = v.action === 'complete' || v.action === 'delete'
        ? { id: v.taskId, idempotencyKey: v.idempotencyKey }
        : { taskId: v.taskId, pageId: v.pageId, relationType: v.relationType };
      return { action: v.action, ...(await delegate(taskTools, names[v.action]).run(c, args)) as object };
    }
  },
  delegate(taskTools, 'tasks_submit_output')
];
