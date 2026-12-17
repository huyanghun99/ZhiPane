import type { Task } from './api';

/**
 * Pure patch builders for calendar drag/resize. Moving a task must never
 * reset its progress or completion state; the backend owns completedAt.
 */

export function canScheduleTask(task: Task | undefined, workspaceId?: string): task is Task {
  if (!task) return false;
  if (task.status === 'cancelled') return false;
  if (workspaceId && task.workspaceId && task.workspaceId !== workspaceId) return false;
  return true;
}

/** Dates only; no fabricated completion timestamp, no status/progress rewrite. */
export function buildMovePatch(task: Task, start: Date, durationMinutes: number): Partial<Task> {
  const duration = Math.max(1, durationMinutes || task.estimatedDuration || 30);
  const patch: Partial<Task> = {
    startDate: start.toISOString(),
    endDate: new Date(start.getTime() + duration * 60_000).toISOString()
  };
  if (task.status === 'done') {
    // Keep the completed status and original completedAt untouched.
    return patch;
  }
  return { ...patch, status: 'scheduled' };
}

/** Copy creates a fresh scheduled task; the source keeps its status/progress. */
export function buildCopyPatch(task: Task, start: Date, durationMinutes: number): Partial<Task> {
  const duration = durationMinutes > 0 ? durationMinutes : (task.estimatedDuration || 30);
  const end = new Date(start.getTime() + duration * 60000);
  return {
    title: task.title,
    status: 'scheduled',
    projectId: task.projectId,
    spaceId: task.spaceId,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    estimatedDuration: duration,
    priority: task.priority,
    progress: 0,
    notes: task.notes,
    dueDate: task.dueDate,
    context: task.context,
    tags: task.tags,
    isAllDay: task.isAllDay
  };
}
