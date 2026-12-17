import type { Task } from './api';
import { endOfDay } from './dateUtils';

export type CandidateBucket = 'all' | 'inbox' | 'next' | 'today';

function validDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * "今日关注" (focus): manual today, today's start/due, or overdue.
 * Distinct from the `today` candidate bucket, which means manual plan only.
 */
export function isTodayTask(task: Task, now: Date = new Date()): boolean {
  if (task.status === 'done' || task.status === 'cancelled') return false;
  if (task.status === 'today') return true;
  if (Number.isNaN(now.getTime())) return false;
  const todayKey = now.toDateString();
  const start = validDate(task.startDate);
  if (start && start.toDateString() === todayKey) return true;
  const due = validDate(task.dueDate);
  return !!due && due.getTime() <= endOfDay(now).getTime();
}

/** A task occupies a calendar slot only when it has a valid start and is placed. */
export function isPlacedTask(task: Task): boolean {
  return !!validDate(task.startDate) && (task.status === 'scheduled' || task.status === 'done');
}

/** Project scoping alone; completed/cancelled tasks are kept for calendars. */
export function tasksInProject(tasks: Task[], projectId: string | null): Task[] {
  if (projectId === null) return tasks;
  return tasks.filter((t) => t.projectId === projectId);
}

export function isCalendarTask(task: Task, projectId: string | null): boolean {
  return (projectId === null || task.projectId === projectId) && isPlacedTask(task);
}

/**
 * Unscheduled candidate pool. The `today` bucket is the manual plan status,
 * NOT the focus rule used by isTodayTask.
 */
export function isCandidateTask(task: Task, bucket: CandidateBucket): boolean {
  if (task.status === 'done' || task.status === 'cancelled' || isPlacedTask(task)) return false;
  if (bucket === 'today') return task.status === 'today';
  if (bucket === 'inbox') return task.status === 'inbox';
  if (bucket === 'next') return task.status === 'next';
  return true; // 'all' includes every non-placed, active task
}

export function selectCandidates(tasks: Task[], projectId: string | null, bucket: CandidateBucket): Task[] {
  return tasksInProject(tasks, projectId).filter((t) => isCandidateTask(t, bucket));
}

export function selectCalendarTasks(tasks: Task[], projectId: string | null): Task[] {
  return tasksInProject(tasks, projectId).filter((t) => isPlacedTask(t));
}
