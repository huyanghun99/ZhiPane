import { api, post, patch, del } from '../../api';

/**
 * Task model mirrors ZenithFlow's, extended with ZhiPane's `today` status and
 * `priority` field. `scheduled` places a task on the calendar/gantt timeline.
 */
export type TaskStatus = 'inbox' | 'today' | 'next' | 'waiting' | 'someday' | 'done' | 'scheduled' | 'cancelled';
export type TaskPriority = 'none' | 'low' | 'medium' | 'high';
export type RecurrenceUnit = 'day' | 'week' | 'month' | 'year';
export type ViewMode = 'calendar' | 'gantt' | 'kanban';
export type CalendarMode = 'day' | 'week' | 'month';

export interface Project {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  name: string;
  color: string;
  description: string | null;
  position: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  workspaceId: string;
  spaceId: string | null;
  projectId: string | null;
  /** Page in the knowledge base this task was captured from. */
  pageId: string | null;
  createdById: string;
  title: string;
  notes: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  /** Start of the scheduled block (calendar / gantt). */
  startDate: string | null;
  /** End of the scheduled block. */
  endDate: string | null;
  completedAt: string | null;
  position: number;
  recurrenceUnit: RecurrenceUnit | null;
  recurrenceInterval: number | null;
  recurrenceEndDate: string | null;
  focusSeconds: number;
  /** 0-100 completion, drives gantt bars and card meters. */
  progress: number;
  /** Minutes; calendar block height and gantt weighting. */
  estimatedDuration: number;
  /** GTD context tag, e.g. "@computer". */
  context: string | null;
  tags: string[];
  dependencies: string[];
  isAllDay: boolean;
  /** Multi-session execution: child sessions point at the origin task. */
  parentTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GTD buckets shown in the sidebar and as kanban columns. */
export const GTD_COLUMNS: { key: TaskStatus; label: string; hint: string }[] = [
  { key: 'inbox', label: '收件箱', hint: '临时捕获，待处理' },
  { key: 'today', label: '今日计划', hint: '手动安排的今日任务' },
  { key: 'next', label: '下一步', hint: '可立即行动' },
  { key: 'scheduled', label: '已排期', hint: '已安排到日历' },
  { key: 'waiting', label: '等待中', hint: '等待他人/外部' },
  { key: 'someday', label: '将来/也许', hint: '有空再做' },
  { key: 'done', label: '已完成', hint: '已归档' },
  { key: 'cancelled', label: '已取消', hint: '不再执行，不计入完成率' }
];

export const PRIORITY_META: Record<TaskPriority, { label: string; weight: number; color: string }> = {
  none: { label: '无', weight: 0, color: 'var(--muted)' },
  low: { label: '低', weight: 1, color: 'var(--info)' }, // --info is the neutral "low priority" accent (tokens.css)
  medium: { label: '中', weight: 2, color: 'var(--warn)' },
  high: { label: '高', weight: 3, color: 'var(--danger)' }
};

/** ZenithFlow's project palette. */
export const PRESET_COLORS = [
  '#22C55E', '#10B981', '#3B82F6', '#6366F1', '#8B5CF6',
  '#EC4899', '#F43F5E', '#F59E0B', '#EAB308', '#71717A'
];

export const RECURRENCE_LABELS: Record<string, string> = {
  day: '每日',
  week: '每周',
  month: '每月',
  year: '每年'
};

// Every request carries the workspace explicitly so a first paint or a fast
// workspace switch can never send a stale / empty scope from module state.
function wsParams(workspaceId: string, base: URLSearchParams = new URLSearchParams()): URLSearchParams {
  base.set('workspaceId', workspaceId);
  return base;
}
function wsBody<T extends object>(workspaceId: string, body: T): T & { workspaceId: string } {
  return { ...body, workspaceId };
}

// ------------------------------------------------------------- projects
export function listProjects(workspaceId: string): Promise<{ projects: Project[] }> {
  return api(`/api/tasks/projects?${wsParams(workspaceId)}`);
}
export function createProject(workspaceId: string, input: Partial<Project>): Promise<{ project: Project }> {
  return post('/api/tasks/projects', wsBody(workspaceId, input));
}
export function updateProject(workspaceId: string, id: string, input: Partial<Project>): Promise<{ project: Project }> {
  return patch(`/api/tasks/projects/${id}`, wsBody(workspaceId, input));
}
export function deleteProject(workspaceId: string, id: string): Promise<{ ok: boolean }> {
  return del(`/api/tasks/projects/${id}?${wsParams(workspaceId)}`);
}

// ---------------------------------------------------------------- tasks
export interface TaskQuery {
  status?: TaskStatus;
  projectId?: string;
  /** ISO datetime; returns tasks overlapping [from, to] for calendar/gantt. */
  from?: string;
  to?: string;
  /** Offset pagination; the server also returns total / hasMore. */
  offset?: number;
  limit?: number;
}

export interface TaskListResponse {
  tasks: Task[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
}

export function listTasks(workspaceId: string, q: TaskQuery = {}): Promise<TaskListResponse> {
  const p = wsParams(workspaceId);
  if (q.status) p.set('status', q.status);
  if (q.projectId) p.set('projectId', q.projectId);
  if (q.from) p.set('from', q.from);
  if (q.to) p.set('to', q.to);
  if (q.offset !== undefined) p.set('offset', String(q.offset));
  if (q.limit !== undefined) p.set('limit', String(q.limit));
  return api(`/api/tasks?${p}`);
}
/** Independent date-window query (long events included, cancelled excluded). */
export function getCalendarTasks(workspaceId: string, q: {
  from: string; to: string; projectId?: string; includeCompleted?: boolean; offset?: number; limit?: number;
}): Promise<TaskListResponse> {
  const p = wsParams(workspaceId);
  p.set('from', q.from);
  p.set('to', q.to);
  if (q.projectId) p.set('projectId', q.projectId);
  if (q.includeCompleted !== undefined) p.set('includeCompleted', String(q.includeCompleted));
  if (q.offset !== undefined) p.set('offset', String(q.offset));
  if (q.limit !== undefined) p.set('limit', String(q.limit));
  return api(`/api/tasks/calendar?${p}`);
}

export interface TaskReviewStats {
  completedThisWeek: number; overdue: number; waitingStalled: number; stalledProjects: number; total: number;
}

export function getTaskReviewStats(workspaceId: string, since?: string): Promise<TaskReviewStats> {
  const p = wsParams(workspaceId);
  if (since) p.set('since', since);
  return api(`/api/tasks/review-stats?${p}`);
}

/** Direct deep-link lookup: a task may exist but fall outside the loaded page. */
export function getTask(workspaceId: string, id: string): Promise<{ task: Task }> {
  return api(`/api/tasks/${id}?${wsParams(workspaceId)}`);
}
export function createTask(workspaceId: string, input: Partial<Task>): Promise<{ task: Task }> {
  return post('/api/tasks', wsBody(workspaceId, input));
}
export function updateTask(workspaceId: string, id: string, input: Partial<Task>): Promise<{ task: Task }> {
  return patch(`/api/tasks/${id}`, wsBody(workspaceId, input));
}
export function deleteTask(workspaceId: string, id: string): Promise<{ ok: boolean }> {
  return del(`/api/tasks/${id}?${wsParams(workspaceId)}`);
}
/** Copy a task, applying overrides (ctrl-drag on calendar, session splitting). */
export function duplicateTask(workspaceId: string, id: string, overrides: Partial<Task> = {}): Promise<{ task: Task }> {
  return post(`/api/tasks/${id}/duplicate`, wsBody(workspaceId, overrides));
}

// ------------------------------------------------------- task ↔ page links
/** The role a page plays for a task. Mirrors the backend's task_page_links. */
export type TaskPageRelation = 'source' | 'reference' | 'output';

export interface TaskPageLink {
  linkId: string;
  pageId: string;
  title: string;
  spaceId: string;
  relationType: TaskPageRelation;
  sourceBlockId: string | null;
  updatedAt: string;
}

/** A task attached to a note (the note-side view of the same link table). */
export interface PageTaskLink {
  linkId: string;
  taskId: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  projectId: string | null;
  relationType: TaskPageRelation;
  sourceBlockId: string | null;
  /** Only anchored source links keep a tombstone row for deleted tasks. */
  taskDeleted?: boolean;
}

export function listTaskLinks(workspaceId: string, taskId: string): Promise<{ links: TaskPageLink[] }> {
  return api(`/api/tasks/${taskId}/links?${wsParams(workspaceId)}`);
}
export function linkTaskPage(
  workspaceId: string,
  taskId: string,
  input: { pageId: string; relationType: TaskPageRelation }
): Promise<{ link: TaskPageLink }> {
  return post(`/api/tasks/${taskId}/links`, wsBody(workspaceId, input));
}
export function unlinkTaskPage(workspaceId: string, taskId: string, linkId: string): Promise<{ ok: boolean }> {
  return del(`/api/tasks/${taskId}/links/${linkId}?${wsParams(workspaceId)}`);
}
export function listPageTasks(workspaceId: string, pageId: string): Promise<{ tasks: PageTaskLink[] }> {
  return api(`/api/pages/${pageId}/tasks?${wsParams(workspaceId)}`);
}
export function createTaskFromPage(
  workspaceId: string,
  pageId: string,
  input: { title: string; status?: TaskStatus; priority?: TaskPriority; projectId?: string; dueDate?: string }
): Promise<{ task: Task }> {
  return post(`/api/pages/${pageId}/tasks`, wsBody(workspaceId, input));
}

/** Create/reuse a task for a saved note todo. Scope is derived from the page. */
export function createTaskFromBlock(
  pageId: string,
  input: { sourceBlockId: string; contentVersion: number }
): Promise<{ task: Task; source: { pageId: string; sourceBlockId: string }; reused: boolean }> {
  return post(`/api/pages/${pageId}/tasks/from-block`, input);
}

// ------------------------------------------------------------------- AI
// Backed by ZhiPane's unified (encrypted) AI configuration rather than
// ZenithFlow's localStorage settings.
export function aiBreakdown(workspaceId: string, input: { taskId: string; title: string; notes?: string; count?: number }): Promise<{
  subtasks: { title: string; estimatedDuration: number }[];
}> {
  return post('/api/tasks/ai/breakdown', wsBody(workspaceId, input));
}
export function aiPrioritize(workspaceId: string, taskIds?: string[]): Promise<{ ranking: { id: string; reason: string }[] }> {
  return post('/api/tasks/ai/prioritize', wsBody(workspaceId, taskIds ? { taskIds } : {}));
}
